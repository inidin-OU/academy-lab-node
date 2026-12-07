/** Runs isolated interactive lab sessions and manages their workspaces and container lifecycles. */
import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { chown, lstat, mkdir, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { Duplex, type Readable } from "node:stream";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { packTar, unpackTar } from "./tar.js";
import { LAB_FILE_NAME } from "../protocol/lab.js";
import { MODEL_BRIDGE } from "../protocol/node-protocol.js";
import type { TerminalSession } from "./sandbox.js";
import { ENV_IMAGE_NAME, OUTPUT_LIMIT } from "./sandbox.js";

import type { ExecResult, RelayChannel, SessionHost, SessionService, SessionSpec } from "./session-types.js";
export type { ExecResult, RelayChannel, SessionHost, SessionService, SessionSpec } from "./session-types.js";

const run = promisify(execFile);

/**
 * Sessions on a lab node (ADR 0184): a container of the environment's image that lives while its
 * person works, under gVisor, without network, as nobody, with its working folder on the node.
 * Services (a database) start inside it. Files go in and come back through the node, never only
 * kept here.
 */

/**
 * Sets up Git in a session: origin is a bare repository under .data with the platform repository's
 * branches and tags; a working folder without .git gets one, and the main branch when origin has it.
 */
export const GIT_IN_SCRIPT = [
  "set -e",
  "cd /workspace",
  'git config --global user.name "$ACADEMY_GIT_NAME"',
  'git config --global user.email "$ACADEMY_GIT_EMAIL"',
  "git config --global init.defaultBranch main",
  "git config --global safe.directory '*'",
  "rm -rf .data/origin.git && git init -q --bare .data/origin.git",
  "if [ -s .data/academy-in.bundle ]; then git -C .data/origin.git fetch -q /workspace/.data/academy-in.bundle '+refs/heads/*:refs/heads/*' '+refs/tags/*:refs/tags/*'; fi",
  "rm -f .data/academy-in.bundle",
  "git -C .data/origin.git symbolic-ref HEAD refs/heads/main",
  "fresh=; if [ ! -d .git ]; then git init -q -b main; fresh=1; fi",
  // The platform's folders in the working folder are no part of the project's history.
  'mkdir -p .git/info && for p in /.data/ /.home/; do grep -qxF "$p" .git/info/exclude 2>/dev/null || echo "$p" >> .git/info/exclude; done',
  "if git remote get-url origin >/dev/null 2>&1; then git remote set-url origin /workspace/.data/origin.git; else git remote add origin /workspace/.data/origin.git; fi",
  "git fetch -q --prune --tags origin",
  'if [ -n "$fresh" ] && git rev-parse -q --verify refs/remotes/origin/main >/dev/null; then git checkout -q -f -B main origin/main; git branch -q -u origin/main main; fi',
  "echo ready",
].join("\n");

/** Folders that never go back into the project: services' data, installed packages, the shell's home. */
// Tools' caches too, now that a name may start with a dot (ADR 0505 of the portal): they aren't the project.
const SKIPPED = new Set([
  ".data",
  ".home",
  "vendor",
  "node_modules",
  ".venv",
  "__pycache__",
  ".git",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  ".npm",
]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 2000;
const NOBODY = 65534;
/** A saved state holds at most this much (before compressing). */
export const STATE_MAX_BYTES = 50 * 1024 * 1024;
const SAFE_PATH = /^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_.][A-Za-z0-9_./-]*$/;
const SESSION_ID = /^[0-9a-f-]{36}$/;

/** Starts the services (first-run commands once), then waits; the session ends when its container does. */
export function supervisorScript(services: SessionService[]): string {
  const lines = ["mkdir -p /workspace/.data /workspace/.home"];
  for (const s of services) {
    const name = s.name.replace(/[^a-z0-9-]/g, "");
    lines.push(
      `if [ ! -e /workspace/.data/.${name}-ready ]; then (${s.init}) > /workspace/.data/${name}-init.log 2>&1 && touch /workspace/.data/.${name}-ready; fi`,
    );
    lines.push(`(${s.start}) > /workspace/.data/${name}.log 2>&1 &`);
    // A saved state's dump goes back in once, after the fresh service answers (ADR 0187).
    if (s.ready && s.restore)
      lines.push(
        `(for i in $(seq 1 60); do (${s.ready}) >/dev/null 2>&1 && break; sleep 1; done; if [ -f /workspace/.data/dumps/${name}.sql ] && [ ! -e /workspace/.data/.${name}-restored ]; then (${s.restore}) < /workspace/.data/dumps/${name}.sql > /workspace/.data/${name}-restore.log 2>&1 && touch /workspace/.data/.${name}-restored; fi) &`,
      );
  }
  lines.push("exec sleep infinity");
  return lines.join("\n");
}

const capped = (b: Buffer[]) => {
  const all = Buffer.concat(b);
  return all.length > OUTPUT_LIMIT
    ? `${all.subarray(0, OUTPUT_LIMIT).toString("utf8")}\n… output truncated`
    : all.toString("utf8");
};

/** Implements isolated session operations using the configured Docker binary and OCI runtime. */
export class DockerSessionHost implements SessionHost {
  private readonly docker: string;
  private readonly runtime: string;

  constructor(private readonly opts: { root: string; docker?: string; runtime?: string; labels?: boolean }) {
    this.docker = opts.docker ?? "docker";
    this.runtime = opts.runtime ?? "runsc";
  }

  private dir(id: string): string {
    if (!SESSION_ID.test(id)) throw new Error(`not a session id: ${id}`);
    return join(this.opts.root, id, "workspace");
  }

  private name = (id: string) => `academy-session-${id}`;

  async start(spec: SessionSpec): Promise<void> {
    if (!ENV_IMAGE_NAME.test(spec.image)) throw new Error(`not an environment image: ${spec.image}`);
    const dir = this.dir(spec.id);
    await mkdir(dir, { recursive: true });
    await chown(dir, NOBODY, NOBODY);
    await this.writeFiles(spec.id, spec.files, []);
    if (spec.state?.length) await this.restoreState(spec.id, spec.state);
    const mount = `${dir}:/workspace${this.opts.labels === false ? "" : ":Z"}`;
    await run(
      this.docker,
      [
        "run",
        "-d",
        "--pull=never",
        "--name",
        this.name(spec.id),
        "--label",
        "academy.session=1",
        ...(spec.modelBridge ? ["--label", "academy.model-bridge=1"] : []),
        `--runtime=${this.runtime}`,
        "--network=none",
        "--hostname=lab",
        "--user=65534:65534",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        ...(this.opts.labels === false ? ["--security-opt=label=disable"] : []),
        `--memory=${spec.memoryMb}m`,
        `--memory-swap=${spec.memoryMb}m`,
        `--cpus=${spec.cpus}`,
        "--pids-limit=512",
        "--ulimit",
        "nofile=1024:1024",
        "--log-driver=none",
        "-v",
        mount,
        "--workdir=/workspace",
        "-e",
        "HOME=/workspace/.home",
        "-e",
        "LANG=C.UTF-8",
        ...(spec.modelBridge
          ? ["-e", `OPENAI_BASE_URL=${MODEL_BRIDGE.baseUrl}`, "-e", `OPENAI_API_KEY=${MODEL_BRIDGE.apiKey}`]
          : []),
        "--entrypoint",
        "/bin/sh",
        spec.image,
        "-c",
        supervisorScript(spec.services),
      ],
      { timeout: 60_000 },
    );
  }

  async stop(id: string): Promise<void> {
    await run(this.docker, ["rm", "-f", this.name(id)], { timeout: 60_000 }).catch(() => {});
    await rm(join(this.opts.root, id), { recursive: true, force: true });
  }

  exec(id: string, command: string, timeoutMs: number): Promise<ExecResult> {
    return this.dockerExec(id, ["sh", "-c", command], timeoutMs);
  }

  execArgv(id: string, argv: readonly string[], timeoutMs: number): Promise<ExecResult> {
    return this.dockerExec(id, argv, timeoutMs);
  }

  /**
   * `docker exec` of a program with its arguments as they are (ADR 0004): docker hands them to `timeout`, which
   * starts the program itself, so no shell reads them. The variables in `env` go in through docker's `-e`.
   */
  private dockerExec(
    id: string,
    argv: readonly string[],
    timeoutMs: number,
    env: Record<string, string> = {},
  ): Promise<ExecResult> {
    const seconds = Math.ceil(timeoutMs / 1000);
    const started = Date.now();
    const unanswered = (): ExecResult => ({
      exitCode: null,
      stdout: "",
      stderr: "the session did not answer",
      durationMs: Date.now() - started,
      timedOut: false,
    });
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(
        this.docker,
        [
          "exec",
          "-i",
          "--user=65534:65534",
          "--workdir=/workspace",
          ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
          this.name(id),
          "timeout",
          "-k",
          "2",
          String(seconds),
          ...argv,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch {
      // An argument the system can't pass (a NUL byte): nothing ran.
      return Promise.resolve(unanswered());
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    child.stdout.on("data", (b: Buffer) => outBytes <= OUTPUT_LIMIT && (out.push(b), (outBytes += b.length)));
    child.stderr.on("data", (b: Buffer) => errBytes <= OUTPUT_LIMIT && (err.push(b), (errBytes += b.length)));
    const guard = setTimeout(() => child.kill("SIGKILL"), timeoutMs + 10_000);
    return new Promise((resolve) => {
      child.on("error", () => resolve(unanswered()));
      child.on("close", (code) => {
        clearTimeout(guard);
        resolve({
          exitCode: code,
          stdout: capped(out),
          stderr: capped(err),
          durationMs: Date.now() - started,
          timedOut: code === 124 || code === 137,
        });
      });
    });
  }

  async shell(id: string, opts: { cols: number; rows: number; command?: string }): Promise<TerminalSession> {
    const inner = `stty cols ${opts.cols} rows ${opts.rows} 2>/dev/null; ${opts.command ?? "exec sh -l"}`;
    const child = spawn(
      this.docker,
      [
        "exec",
        "-i",
        "--user=65534:65534",
        "--workdir=/workspace",
        "-e",
        "TERM=xterm-256color",
        this.name(id),
        "script",
        "-qfec",
        inner,
        "/dev/null",
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    child.stdin.on("error", () => {});
    const listeners: ((chunk: Buffer) => void)[] = [];
    child.stdout.on("data", (b: Buffer) => listeners.forEach((l) => l(b)));
    child.stderr.on("data", (b: Buffer) => listeners.forEach((l) => l(b)));
    const done = new Promise<number | null>((resolve) => {
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code));
    });
    return {
      input: (data) => {
        if (child.stdin.writable) child.stdin.write(data);
      },
      onData: (listener) => listeners.push(listener),
      kill: () => child.kill("SIGKILL"),
      done,
    };
  }

  async readFiles(id: string): Promise<Record<string, string>> {
    const root = this.dir(id);
    const files: Record<string, string> = {};
    let count = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (count >= MAX_FILES) return;
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!SKIPPED.has(entry.name)) await walk(path);
          continue;
        }
        if (!entry.isFile()) continue;
        const name = relative(root, path).split(sep).join("/");
        if (!LAB_FILE_NAME.test(name) || (await lstat(path)).size > MAX_FILE_BYTES) continue;
        const bytes = await readFile(path);
        // Text only: a NUL byte means a binary file (a database, an image), which stays in the session.
        if (bytes.includes(0)) continue;
        files[name] = bytes.toString("utf8");
        count++;
      }
    };
    await walk(root);
    return files;
  }

  async writeFiles(id: string, files: Record<string, string>, removed: string[]): Promise<void> {
    const root = this.dir(id);
    for (const [name, text] of Object.entries(files)) {
      if (!LAB_FILE_NAME.test(name)) throw new Error(`unusable file name: ${name}`);
      const path = join(root, name);
      await mkdir(dirname(path), { recursive: true });
      for (let d = dirname(path); d.length > root.length; d = dirname(d)) await chown(d, NOBODY, NOBODY);
      await writeFile(path, text);
      await chown(path, NOBODY, NOBODY);
    }
    for (const name of removed) {
      if (LAB_FILE_NAME.test(name)) await unlink(join(root, name)).catch(() => {});
    }
  }

  async tunnel(id: string, port: number): Promise<Duplex> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`not a port: ${port}`);
    this.dir(id);
    // The relay in the image joins its standard input and output to the port: no network for the container.
    const child = spawn(
      this.docker,
      ["exec", "-i", "--user=65534:65534", this.name(id), "/usr/local/bin/academy-relay", String(port)],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    child.stdin.on("error", () => {});
    const stream = Duplex.from({ readable: child.stdout, writable: child.stdin } as unknown as Parameters<
      typeof Duplex.from
    >[0]);
    stream.on("close", () => child.kill("SIGKILL"));
    child.on("close", () => stream.destroy());
    // docker could not be started (EAGAIN, ENOENT): the tunnel fails with it, the agent goes on.
    child.on("error", (err) => stream.destroy(err));
    return stream;
  }

  relay(id: string): RelayChannel {
    this.dir(id);
    const child = spawn(
      this.docker,
      [
        "exec",
        "-i",
        "--user=65534:65534",
        this.name(id),
        "/usr/local/bin/academy-relay",
        "listen",
        MODEL_BRIDGE.listen,
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const exited = new Promise<unknown>((resolve) => {
      child.on("close", resolve);
      // docker could not be started (EAGAIN, ENOENT): the bridge starts it again later.
      child.on("error", resolve);
    });
    return { stdin: child.stdin, stdout: child.stdout, kill: () => child.kill("SIGKILL"), exited };
  }

  async bridged(): Promise<string[]> {
    return this.listing(["--filter", "label=academy.session=1", "--filter", "label=academy.model-bridge=1"]);
  }

  async saveState(id: string, services: SessionService[]): Promise<Buffer> {
    const root = this.dir(id);
    // The services write their data while they run, consistent (a transaction for MariaDB).
    for (const s of services) {
      if (!s.dump) continue;
      const name = s.name.replace(/[^a-z0-9-]/g, "");
      await this.exec(
        id,
        `mkdir -p /workspace/.data/dumps && (${s.dump}) > /workspace/.data/dumps/${name}.sql.new && mv /workspace/.data/dumps/${name}.sql.new /workspace/.data/dumps/${name}.sql`,
        120_000,
      );
    }
    const entries: Record<string, Buffer> = {};
    let bytes = 0;
    const add = (name: string, data: Buffer) => {
      if (bytes + data.length > STATE_MAX_BYTES) return;
      entries[name] = data;
      bytes += data.length;
    };
    const walk = async (dir: string, dumps: boolean): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, entry.name);
        const name = relative(root, path).split(sep).join("/");
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (dumps || !SKIPPED.has(entry.name)) await walk(path, dumps);
          continue;
        }
        if (!entry.isFile()) continue;
        const data = await readFile(path);
        // Text files the project holds come back with it; binary ones (an SQLite database) only here.
        if (dumps || data.includes(0) || data.length > MAX_FILE_BYTES || !LAB_FILE_NAME.test(name)) add(name, data);
      }
    };
    await walk(join(root, ".data", "dumps"), true);
    // The session's own Git history too (ADR 0195): local commits and branches outlive stopping.
    await walk(join(root, ".git"), true);
    await walk(root, false);
    return gzipSync(packTar(entries));
  }

  /** Unpacks a saved state into the working folder, inside it only. */
  async restoreState(id: string, state: Buffer): Promise<void> {
    const root = this.dir(id);
    for (const [name, data] of unpackTar(gunzipSync(state))) {
      if (!SAFE_PATH.test(name)) continue;
      const path = join(root, name);
      if (!path.startsWith(root + sep)) continue;
      await mkdir(dirname(path), { recursive: true });
      for (let d = dirname(path); d.length > root.length; d = dirname(d)) await chown(d, NOBODY, NOBODY);
      await writeFile(path, data);
      await chown(path, NOBODY, NOBODY);
    }
  }

  async gitIn(id: string, bundle: Buffer | null, who: { name: string; email: string }): Promise<ExecResult> {
    const data = join(this.dir(id), ".data");
    await mkdir(data, { recursive: true });
    await chown(data, NOBODY, NOBODY);
    const file = join(data, "academy-in.bundle");
    await writeFile(file, bundle ?? Buffer.alloc(0));
    await chown(file, NOBODY, NOBODY);
    // Who commits goes in as variables (ADR 0004), never into a command line; a NUL byte can't be passed at all.
    const clean = (v: string) => v.replaceAll("\0", "");
    return this.dockerExec(id, ["sh", "-c", GIT_IN_SCRIPT], 120_000, {
      ACADEMY_GIT_NAME: clean(who.name),
      ACADEMY_GIT_EMAIL: clean(who.email),
    });
  }

  async gitOut(id: string): Promise<Buffer | null> {
    const file = join(this.dir(id), ".data", "academy-out.bundle");
    await rm(file, { force: true });
    const r = await this.exec(
      id,
      'cd /workspace/.data && [ -d origin.git ] && [ -n "$(git -C origin.git for-each-ref --count=1)" ] && git -C origin.git bundle create -q /workspace/.data/academy-out.bundle --all || true',
      120_000,
    );
    if (r.exitCode !== 0) throw new Error(`git bundle failed: ${r.stderr.slice(0, 300)}`);
    const out = await readFile(file).catch(() => null);
    await rm(file, { force: true });
    return out?.length ? out : null;
  }

  async list(): Promise<string[]> {
    return this.listing(["--filter", "label=academy.session=1"]);
  }

  private async listing(filters: string[]): Promise<string[]> {
    try {
      const { stdout } = await run(this.docker, ["ps", ...filters, "--format", "{{.Names}}"], { timeout: 15_000 });
      return stdout
        .split("\n")
        .map((l) => l.trim().replace(/^academy-session-/, ""))
        .filter((l) => SESSION_ID.test(l));
    } catch {
      return [];
    }
  }
}
