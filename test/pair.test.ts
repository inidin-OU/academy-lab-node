import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { makeSelfSigned } from "../deploy/lab-cert.mjs";

/**
 * A lab node's pairing (ADR 0492): deploy/lab-pair.mjs waits on the node with its own certificate for
 * the console, takes the one-time secret with the join's values, and runs the installer's join with them
 * in its environment only. Here as the service runs it, against an installer that writes down what it got.
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const script = join(root, "deploy/lab-pair.mjs");
const bash =
  process.platform === "win32" && existsSync("C:/Program Files/Git/bin/bash.exe")
    ? "C:/Program Files/Git/bin/bash.exe"
    : "bash";
const haveTools = spawnSync(bash, ["-c", "true"]).status === 0;

const secret = "0123456789abcdef0123456789abcdef";
const token = `lj_${"a".repeat(43)}`;
const ca = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const pairing = { secret, token, doorUrl: "https://10.20.30.10:4443", ca };

let dir = "";
let cert = "";
let key = "";
beforeAll(() => {
  if (!haveTools) return;
  dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "lab-pair-"));
  cert = join(dir, "cert.pem");
  key = join(dir, "key.pem");
  // The node's own certificate is ML-DSA-65 since ADR 0008, made by the agent's Node.
  const made = makeSelfSigned({ alg: "ml-dsa-65", address: "127.0.0.1", days: 1 });
  writeFileSync(key, made.key, { mode: 0o600 });
  writeFileSync(cert, made.cert);
});

const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => done(port));
    });
  });

const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
});

/** The service with its settings; the installer it runs writes its environment's pairing lines to a file. */
async function service(
  expiresIn = 3600,
  attempt = 0,
): Promise<{ port: number; got: string; exited: Promise<number | null> }> {
  const port = await freePort();
  const got = join(dir, `got-${port}`);
  const installer = join(dir, `installer-${port}.sh`);
  writeFileSync(
    installer,
    `env | grep -E '^(LAB_NODES|LAB_JOIN_TOKEN|LAB_DOOR_URL|LAB_CA_B64|LAB_NODE_ADDR|LAB_PAIRED)=' | sort > '${got.replaceAll("\\", "/")}'\nexit 0\n`,
  );
  const envFile = join(dir, `pair-${port}.env`);
  writeFileSync(
    envFile,
    [
      "LAB_NODE_ADDR=127.0.0.1",
      `LAB_PAIR_PORT=${port}`,
      `LAB_PAIR_CERT=${cert}`,
      `LAB_PAIR_KEY=${key}`,
      `LAB_PAIR_SECRET_SHA256=${createHash("sha256").update(secret).digest("hex")}`,
      `LAB_PAIR_EXPIRES=${Math.floor(Date.now() / 1000) + expiresIn}`,
      `LAB_PAIR_INSTALLER=${installer.replaceAll("\\", "/")}`,
      "",
    ].join("\n"),
  );
  // Git's bash first on Windows (the service runs "bash"; Windows' own would be WSL's). Windows names it Path.
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  if (process.platform === "win32") env[pathKey] = `${join(bash, "..")};${env[pathKey] ?? ""}`;
  const child = spawn(process.execPath, [script, envFile], { stdio: ["ignore", "pipe", "inherit"], env });
  children.push(child);
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  // The port was free a moment ago; another process may have taken it since: then the service says so and
  // ends, and the next free port is tried (ADR 0002).
  const first = await new Promise<string>((ready) => child.stdout!.once("data", (d: Buffer) => ready(String(d))));
  if (!first.startsWith("waiting") && attempt < 3) {
    child.kill();
    return service(expiresIn, attempt + 1);
  }
  return { port, got, exited };
}

const post = (port: number, body: unknown, path = "/v1/pair") =>
  new Promise<{ status: number; message: string }>((done, fail) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        rejectUnauthorized: false,
        headers: { "content-type": "application/json" },
      },
      (res) => {
        let s = "";
        res.setEncoding("utf8").on("data", (d) => (s += d));
        res.on("end", () => done({ status: res.statusCode ?? 0, message: JSON.parse(s).message }));
      },
    );
    req.on("error", fail);
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  });

describe.skipIf(!haveTools)("deploy/lab-pair.mjs: the node waits for the console once", () => {
  it("joins with the console's values once the secret matches, in the installer's environment only", async () => {
    const s = await service();
    expect(await post(s.port, { ...pairing, secret: "f".repeat(32) })).toMatchObject({ status: 403 });
    expect(await post(s.port, { ...pairing, token: "lj_short" })).toMatchObject({ status: 400 });
    expect(await post(s.port, pairing, "/other")).toMatchObject({ status: 404 });
    expect(await post(s.port, pairing)).toEqual({ status: 202, message: "paired: the node joins now" });
    expect(await s.exited).toBe(0);
    // Sorted as JavaScript sorts: the shell's sort follows the locale.
    expect(readFileSync(s.got, "utf8").split("\n").filter(Boolean).sort()).toEqual([
      `LAB_CA_B64=${Buffer.from(ca).toString("base64")}`,
      "LAB_DOOR_URL=https://10.20.30.10:4443",
      `LAB_JOIN_TOKEN=${token}`,
      "LAB_NODES=internal",
      "LAB_NODE_ADDR=127.0.0.1",
      "LAB_PAIRED=1",
    ]);
  }, 30_000);

  it("ends after five wrong secrets, and refuses an expired code", async () => {
    const s = await service();
    for (let i = 0; i < 5; i++) expect((await post(s.port, { ...pairing, secret: "e".repeat(32) })).status).toBe(403);
    expect(await s.exited).toBe(1);
    expect(existsSync(s.got)).toBe(false);
    // An expired code: the service doesn't even wait.
    const old = await service(-1);
    expect(await old.exited).toBe(1);
    expect(existsSync(old.got)).toBe(false);
  }, 30_000);

  // The join runs node.sh from /opt/academy-lab, without the checkout: what it and its scripts read there must be there.
  it("finds every file it needs beside the installer's copy", () => {
    const read = (name: string) => readFileSync(join(root, "deploy", name), "utf8");
    const copied = [...read("node.sh").matchAll(/^ +install -m \d+ "\$here\/([\w.-]+)" "\$home\/\1"/gm)].map(
      (m) => m[1]!,
    );
    expect(copied).toContain("node.sh");
    const needed = copied
      .filter((name) => name.endsWith(".sh"))
      .flatMap((name) =>
        [...read(name).matchAll(/(?:"\$here|BASH_SOURCE\[0\]\}"\)"\))\/([\w.-]+)"/g)].map((m) => m[1]!),
      );
    expect(needed).toContain("ui.sh");
    expect(needed.filter((name) => !copied.includes(name))).toEqual([]);
  });
});
