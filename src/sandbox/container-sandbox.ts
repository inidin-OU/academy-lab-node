/**
 * The container sandbox of the lab node: every run in a fresh gVisor container (ADR 0102), with its `docker run`
 * arguments, the shell wrappers inside the container, and environment image builds. The language table is in
 * container-languages.ts, the PHP page-request client in php-http.ts.
 */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { labLanguages, labPhpDocroot, type LabHttpRequest, type LabLanguage } from "../protocol/lab.js";
import {
  ENV_IMAGE_NAME,
  OUTPUT_LIMIT,
  checkRunFiles,
  parseReport,
  type BuildRequest,
  type BuildResult,
  type Sandbox,
  type SandboxRequest,
  type SandboxResult,
  type TerminalRequest,
  type TerminalSession,
} from "./sandbox.js";
import { checkShortBases, checkVersionedBases, pruneEnvironmentImages } from "./env-images.js";
import { packTar, unpackTar } from "./tar.js";
import { containerState, removeLeftoverRuns, withoutResults } from "./run-end.js";
import type { LanguageSpec } from "./language-spec.js";
import { CONTAINER_LANGUAGES } from "./container-languages.js";
import { PHP_HTTP_CLIENT, httpCommand, parseHttpReport } from "./php-http.js";

export { CONTAINER_LANGUAGES } from "./container-languages.js";
export { HTTP_BODY_LIMIT, PHP_HTTP_CLIENT, httpCommand, parseHttpReport } from "./php-http.js";

const run = promisify(execFile);

/**
 * Runs inside the container as `nobody`: unpacks the files from standard input, runs the command
 * ($2) under a time limit ($1 seconds) with the test harness's report on fd 3, ends whatever the code
 * left running, and sends exit code, duration and the capped output back as a tar archive.
 */
const WRAPPER = `cd /work || exit 90
tar -xf - || exit 91
s=$(date +%s%N)
timeout -k 1 "$1" sh -c "$2" < .stdin > .out 2> .err 3> .report
echo $? > .exit
e=$(date +%s%N)
kill -9 -1 2>/dev/null
echo $(( (e - s) / 1000000 )) > .ms
head -c ${OUTPUT_LIMIT + 1} .out > .o
head -c ${OUTPUT_LIMIT + 1} .err > .e
exec tar -cf - .exit .ms .o .e .report`;

/**
 * Processes and threads per run. Runtimes size their thread pools by the host's cores, so the
 * languages above are told they have one or two (GOMAXPROCS, ActiveProcessorCount, DOTNET_PROCESSOR_COUNT).
 */
export const PIDS_LIMIT = 256;
/**
 * A terminal run: the files were copied in before the start; the program gets a terminal of its own
 * (script(1) makes one inside the container), sized $2 x $3, for at most $1 seconds.
 */
const TERMINAL_WRAPPER = `cd /work || exit 90
exec timeout -k 1 "$1" script -qfec "stty cols $2 rows $3 2>/dev/null; $4" /dev/null`;

/** An environment image's build may fetch and compile packages; the smoke test then has a minute per check. */
const BUILD_TIMEOUT_MS = 20 * 60_000;
const BUILD_LOG_LIMIT = 16_000;

/** Results larger than this (the capped output plus the harness's report) end the run. */
const RESULT_LIMIT = 12 * 2 ** 20;
/** On top of the time limit: starting the container and packing the results. */
const GRACE_MS = 20_000;

/** How a node's container sandbox reaches docker, which images it runs and which languages it offers. */
export interface ContainerSandboxOptions {
  /** The docker command (or a compatible one). */
  docker?: string;
  /** The OCI runtime that isolates each run: gVisor's runsc. */
  runtime?: string;
  /** Images are `<prefix>/<language>:latest`, built by deploy/install-lab-sandbox.sh. */
  imagePrefix?: string;
  /** Only these languages, even when more images exist. */
  only?: LabLanguage[];
  /** false: without docker's SELinux labels, on hosts where they don't work with runsc. */
  labels?: boolean;
  /** A remote node (ADR 0213): the image a run starts, its own build (ADR 0493); throws when it has none. */
  languageImage?: (language: LabLanguage) => string | undefined;
  /** A remote node: only the languages whose image it built itself count as there (ADR 0493). */
  languageOwned?: (language: LabLanguage) => boolean;
  /** A remote node: whether a versioned base (the portal's ADR 0517) is an image it built itself (env-images.ts). */
  builtHere?: (tag: string) => Promise<boolean>;
}

/** The image of a lab language under the node's image prefix. */
export const imageName = (prefix: string, language: LabLanguage) => `${prefix}/${language}:latest`;

/** The `docker run` arguments of one sandbox run. */
export function dockerRunArgs(opts: {
  name: string;
  runtime: string;
  image: string;
  spec: LanguageSpec;
  timeoutMs: number;
  command: string;
  labels?: boolean;
  /** A terminal: created, filled and then started attached, instead of run with the files on stdin. */
  terminal?: { cols: number; rows: number };
  /**
   * Kept once it ended (no --rm): its state (why it ended) can be read before the sandbox removes it itself.
   * A run is kept; a terminal goes with its end.
   */
  keep?: boolean;
}): string[] {
  const { spec } = opts;
  const env = {
    HOME: "/tmp",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    ...spec.env,
    ...(opts.terminal ? { TERM: "xterm-256color" } : {}),
  };
  const script = opts.terminal
    ? [
        "-c",
        TERMINAL_WRAPPER,
        "lab",
        (opts.timeoutMs / 1000).toFixed(1),
        String(opts.terminal.cols),
        String(opts.terminal.rows),
        opts.command,
      ]
    : ["-c", WRAPPER, "lab", (opts.timeoutMs / 1000).toFixed(1), opts.command];
  return [
    opts.terminal ? "create" : "run",
    ...(opts.keep ? [] : ["--rm"]),
    "-i",
    "--pull=never",
    "--name",
    opts.name,
    "--label",
    "academy.lab=1",
    `--runtime=${opts.runtime}`,
    "--network=none",
    "--hostname=lab",
    "--user=65534:65534",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    ...(opts.labels === false ? ["--security-opt=label=disable"] : []),
    `--memory=${spec.memoryMb}m`,
    `--memory-swap=${spec.memoryMb}m`,
    "--cpus=1",
    `--pids-limit=${PIDS_LIMIT}`,
    "--ulimit",
    `fsize=${10 * 2 ** 20}`,
    "--ulimit",
    "nofile=256:256",
    "--log-driver=none",
    "--workdir=/work",
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    "--entrypoint",
    "/bin/sh",
    opts.image,
    ...script,
  ];
}

const text = (files: Map<string, Buffer>, name: string) => files.get(name)?.toString("utf8") ?? "";
const capped = (b: Buffer | undefined) =>
  !b
    ? ""
    : b.length > OUTPUT_LIMIT
      ? b.subarray(0, OUTPUT_LIMIT).toString("utf8") + "\n… output truncated"
      : b.toString("utf8");

/** A run's files (the code, its stdin, and the web client or test harness it needs) and its command line. */
function runFiles(req: SandboxRequest, spec: LanguageSpec): { files: Record<string, string>; command: string } {
  // Unit tests import the learner's code by its usual name; a free run starts the file it was given.
  const entry = req.tests === undefined && req.entry ? req.entry : spec.file;
  const files: Record<string, string> = { ...req.files, [entry]: req.code, ".stdin": req.stdin ?? "" };
  let command = spec.run(entry);
  if (req.http) {
    if (!spec.server) throw new Error(`${req.language} projects have no web server`);
    files[".client.php"] = PHP_HTTP_CLIENT;
    files[".requests.json"] = JSON.stringify(req.http satisfies LabHttpRequest[]);
    command = httpCommand(spec.server(labPhpDocroot(files)));
  } else if (req.tests !== undefined) {
    if (!spec.harness) throw new Error(`${req.language} labs have no unit tests`);
    files[spec.harness.testsFile] = req.tests;
    files[spec.harness.file] = spec.harness.source;
    command = spec.harness.run;
  }
  return { files, command };
}

/** 125–127: docker itself failed (no image, no runtime, no daemon): not the learner's doing; 90, 91: the wrapper's. */
const dockerFailed = (code: number | null) => code === null || [125, 126, 127, 90, 91].includes(code);

/** A run's result from the files the wrapper packed: exit code, time, capped output, tests or page answers. */
function runResult(
  req: SandboxRequest,
  results: Map<string, Buffer>,
  durationMs: number,
  timeoutMs: number,
): SandboxResult {
  const code = Number.parseInt(text(results, ".exit").trim(), 10);
  const ms = Number.parseInt(text(results, ".ms").trim(), 10);
  const ran = Number.isFinite(ms) ? ms : durationMs;
  // timeout(1) answers 124 when the time limit ended the run, 137 when it also had to kill it. A 137 before the
  // time limit came from inside the sandbox (the code's own kill): the code's result (noResultsReason).
  const timedOut = code === 124 || (code === 137 && ran >= timeoutMs);
  return {
    stdout: capped(results.get(".o")),
    stderr: capped(results.get(".e")),
    exitCode: Number.isFinite(code) ? code : null,
    timedOut,
    durationMs: ran,
    tests:
      req.tests !== undefined ? parseReport(results.get(".report") ?? Buffer.alloc(0), timedOut, req.timeoutMs) : [],
    ...(req.http ? { http: parseHttpReport(results.get(".report")) } : {}),
  };
}

/**
 * Runs each lab run in a fresh container under gVisor (ADR 0102): a kernel of its own between the
 * code and the server's, no network, an unprivileged user without capabilities, memory, CPU, process
 * and file limits, and nothing of the server mounted. Files go in and results come out as tar
 * archives over the container's standard input and output.
 */
export class ContainerSandbox implements Sandbox {
  private readonly docker: string;
  private readonly runtime: string;
  private readonly prefix: string;
  /** Its runs' container names start so: the node's own (its image prefix), for removing what a stop left. */
  private readonly runPrefix: string;
  private cache: { at: number; languages: LabLanguage[] } | null = null;

  constructor(private readonly opts: ContainerSandboxOptions = {}) {
    this.docker = opts.docker ?? "docker";
    this.runtime = opts.runtime ?? "runsc";
    this.prefix = opts.imagePrefix ?? "academy-lab";
    this.runPrefix = `${this.prefix.replace(/[^A-Za-z0-9_.-]+/g, "-")}-`;
  }

  /** Languages with an image, while the runtime is registered with docker; checked once a minute. */
  async languages(): Promise<LabLanguage[]> {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache.languages;
    let languages: LabLanguage[] = [];
    try {
      const { stdout } = await run(this.docker, ["info", "--format", "{{json .Runtimes}}"], { timeout: 15_000 });
      if (this.runtime in (JSON.parse(stdout) as Record<string, unknown>)) {
        const owned = this.opts.languageOwned ?? (() => true);
        const wanted = labLanguages.filter((l) => (!this.opts.only || this.opts.only.includes(l)) && owned(l));
        const found = await Promise.all(
          wanted.map((l) =>
            run(this.docker, ["image", "inspect", "--format", "{{.Id}}", imageName(this.prefix, l)], {
              timeout: 15_000,
            }).then(
              () => true,
              () => false,
            ),
          ),
        );
        languages = wanted.filter((_, i) => found[i]);
      }
    } catch {
      // No docker (or no daemon): nothing runs.
    }
    this.cache = { at: Date.now(), languages };
    return languages;
  }

  async execute(req: SandboxRequest): Promise<SandboxResult> {
    const spec = CONTAINER_LANGUAGES[req.language];
    checkRunFiles(req);
    const { files, command } = runFiles(req, spec);
    const timeoutMs = req.timeoutMs + spec.startupMs;
    const name = `${this.runPrefix}${randomUUID()}`;
    const args = dockerRunArgs({
      name,
      runtime: this.runtime,
      image: this.imageOf(req),
      spec,
      timeoutMs,
      command,
      labels: this.opts.labels,
      keep: true,
    });

    const started = Date.now();
    const child = spawn(this.docker, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let overflow = false;
    const remove = () => run(this.docker, ["rm", "-f", name], { timeout: 30_000 }).catch(() => {});
    child.stdout.on("data", (b: Buffer) => {
      outBytes += b.length;
      if (outBytes > RESULT_LIMIT) {
        overflow = true;
        void remove();
      } else out.push(b);
    });
    child.stderr.on("data", (b: Buffer) => err.length < 64 && err.push(b));
    child.stdin.on("error", () => {}); // The container may end before reading everything.
    child.stdin.end(packTar(files));

    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      void remove();
    }, timeoutMs + GRACE_MS);
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code));
    });
    clearTimeout(timer);
    const durationMs = Date.now() - started;
    if (dockerFailed(exitCode)) {
      void remove();
      throw new Error(`the container did not run (${exitCode}): ${Buffer.concat(err).toString("utf8").slice(0, 500)}`);
    }
    let results: Map<string, Buffer> | null = null;
    try {
      results = overflow ? null : unpackTar(Buffer.concat(out));
    } catch {
      results = null;
    }
    // Kept until here (keep: true). Without its results its state says why, read before it goes (run-end.ts).
    const state = () => containerState(this.docker, name);
    const o = { killed, overflow, exitCode, durationMs, memoryMb: spec.memoryMb };
    if (!results?.has(".exit")) return withoutResults(req, o, state).finally(() => void remove());
    void remove();
    return runResult(req, results, durationMs, timeoutMs);
  }

  /** Removes what runs left when an earlier agent stopped mid-run: this node's own only (run-end.ts). At the start. */
  removeLeftovers(): Promise<string[]> {
    return removeLeftoverRuns(this.docker, this.runPrefix);
  }

  /** The language's image, or an environment's (ADR 0183), which is only ever one of the platform's names. */
  private imageOf(req: { language: LabLanguage; image?: string }): string {
    if (req.image === undefined) return this.opts.languageImage?.(req.language) ?? imageName(this.prefix, req.language);
    if (!ENV_IMAGE_NAME.test(req.image)) throw new Error(`not an environment image: ${req.image}`);
    return req.image;
  }

  /** Drops the environment images no course uses any more (the portal's ADR 0517; env-images.ts). */
  pruneEnvironments(keep: string[]): Promise<void> {
    return pruneEnvironmentImages(this.docker, keep);
  }

  /** The environment images this node has (ADR 0183). */
  async images(): Promise<string[]> {
    try {
      const { stdout } = await run(
        this.docker,
        ["image", "ls", "--filter", "label=academy.env.hash", "--format", "{{.Repository}}:{{.Tag}}"],
        { timeout: 15_000 },
      );
      return stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => ENV_IMAGE_NAME.test(l));
    } catch {
      return [];
    }
  }

  /**
   * Builds an environment's image from its recipe (the platform's catalogue: it may fetch packages)
   * and runs its smoke test under gVisor, without network, as nobody. An image that fails is removed.
   */
  async build(req: BuildRequest): Promise<BuildResult> {
    if (!ENV_IMAGE_NAME.test(req.image)) return { ok: false, log: `not an environment image: ${req.image}` };
    let dockerfile: string;
    try {
      dockerfile = checkShortBases(req.dockerfile, this.prefix, this.opts.languageImage);
      await checkVersionedBases(dockerfile, this.opts.builtHere);
    } catch (err) {
      return { ok: false, log: (err as Error).message };
    }
    const log: string[] = [];
    const tail = () => log.join("").slice(-BUILD_LOG_LIMIT);
    const built = await new Promise<number | null>((resolve) => {
      const child = spawn(this.docker, ["build", "--label", `academy.env.hash=${req.hash}`, "-t", req.image, "-"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const keep = (b: Buffer) => {
        log.push(b.toString("utf8"));
        if (log.length > 400) log.splice(0, log.length - 400);
      };
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      const timer = setTimeout(() => child.kill("SIGKILL"), BUILD_TIMEOUT_MS);
      child.on("error", () => resolve(null));
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.stdin.on("error", () => {});
      child.stdin.end(dockerfile);
    });
    if (built !== 0) return { ok: false, log: `${tail()}\nthe build ended with ${built ?? "no exit code"}` };
    for (const check of req.smoke) {
      const args = [
        "run",
        "--rm",
        "--pull=never",
        `--runtime=${this.runtime}`,
        "--network=none",
        "--user=65534:65534",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        ...(this.opts.labels === false ? ["--security-opt=label=disable"] : []),
        "--memory=1g",
        "--memory-swap=1g",
        "--cpus=1",
        `--pids-limit=${PIDS_LIMIT}`,
        "--log-driver=none",
        "--entrypoint",
        "/bin/sh",
        req.image,
        "-c",
        check,
      ];
      try {
        const { stdout, stderr } = await run(this.docker, args, { timeout: 60_000 });
        log.push(`\n$ ${check}\n${stdout}${stderr}`);
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message: string };
        log.push(`\n$ ${check}\n${e.stdout ?? ""}${e.stderr ?? e.message}`);
        await run(this.docker, ["rmi", "-f", req.image], { timeout: 60_000 }).catch(() => {});
        return { ok: false, log: `${tail()}\nthe smoke test failed: ${check}` };
      }
    }
    return { ok: true, log: tail() };
  }

  /**
   * A program in a terminal (ADR 0107): the container is made, the files are copied in, and it is
   * started attached, so what is typed reaches the program and its terminal's output comes back.
   */
  async terminal(req: TerminalRequest): Promise<TerminalSession> {
    const spec = CONTAINER_LANGUAGES[req.language];
    checkRunFiles({ ...req, timeoutMs: req.maxMs });
    const name = `${this.runPrefix}term-${randomUUID()}`;
    const command = (spec.terminal ?? spec.run)(req.entry);
    const args = dockerRunArgs({
      name,
      runtime: this.runtime,
      image: this.imageOf(req),
      spec,
      timeoutMs: req.maxMs,
      command,
      labels: this.opts.labels,
      terminal: { cols: req.cols, rows: req.rows },
    });
    await run(this.docker, args, { timeout: 30_000 });
    const remove = () => run(this.docker, ["rm", "-f", name], { timeout: 30_000 }).catch(() => {});
    try {
      await new Promise<void>((resolve, reject) => {
        const cp = spawn(this.docker, ["cp", "-", `${name}:/work`], { stdio: ["pipe", "ignore", "pipe"] });
        let err = "";
        cp.stderr.on("data", (b: Buffer) => (err += b.toString()));
        cp.on("error", reject);
        cp.on("close", (code) =>
          code === 0 ? resolve() : reject(new Error(`docker cp failed (${code}): ${err.slice(0, 300)}`)),
        );
        cp.stdin.on("error", () => {});
        cp.stdin.end(packTar({ ...req.files, [req.entry]: req.code }));
      });
    } catch (err) {
      await remove();
      throw err;
    }
    const child = spawn(this.docker, ["start", "-ai", name], { stdio: ["pipe", "pipe", "pipe"] });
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
      kill: () => {
        void remove();
        child.kill("SIGKILL");
      },
      done,
    };
  }
}
