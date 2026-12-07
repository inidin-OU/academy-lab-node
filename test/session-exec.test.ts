import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dispatchServer } from "../src/agent/dispatch.js";
import { hashNodeToken, makeTicket } from "../src/protocol/dispatch-ticket.js";
import { EXEC_ARG_BYTES, EXEC_ARGV_ITEMS, SessionExecBody, TICKET_HEADER } from "../src/protocol/node-protocol.js";
import type { Sandbox } from "../src/sandbox/sandbox.js";
import { DockerSessionHost, type SessionHost } from "../src/sandbox/session-host.js";

/**
 * A session's exec with an argument array (ADR 0004, the portal's ADR 0558): the dispatch server hands it to the
 * host as it came, and the host runs it with no shell in between, so hostile arguments arrive literally.
 */

const ID = "00000000-0000-4000-8000-00000000e001";
const TOKEN = "node-token";
const ok = { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false };
const calls: unknown[][] = [];
const host = {
  exec: async (...args: unknown[]) => (calls.push(["exec", ...args]), ok),
  execArgv: async (...args: unknown[]) => (calls.push(["argv", ...args]), ok),
} as unknown as SessionHost;

let server: ReturnType<typeof dispatchServer>;
let base: string;
beforeAll(async () => {
  server = dispatchServer({
    sandbox: {} as Sandbox,
    sessions: host,
    token: TOKEN,
    node: () => "node-a",
    log: { error: () => {} },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((done) => server.close(done)));

const post = (body: unknown) =>
  fetch(`${base}/v1/sessions/${ID}/exec`, {
    method: "POST",
    headers: { [TICKET_HEADER]: makeTicket(hashNodeToken(TOKEN), "node-a"), "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const HOSTILE = [
  "$(touch CANARY)",
  "`touch CANARY`",
  "'; touch CANARY; echo '",
  '"; touch CANARY; echo "',
  "a b  c",
  "*",
  "$HOME",
  "--help",
  "line\nbreak",
  "ä 字 🙂",
];

describe("the exec body", () => {
  const timeoutMs = 60_000;
  it("takes a command line or an argument array, never both or neither", () => {
    expect(SessionExecBody.safeParse({ command: "ls", timeoutMs }).success).toBe(true);
    expect(SessionExecBody.safeParse({ argv: ["workplace", "events", "--json"], timeoutMs }).success).toBe(true);
    expect(SessionExecBody.safeParse({ command: "ls", argv: ["ls"], timeoutMs }).success).toBe(false);
    expect(SessionExecBody.safeParse({ timeoutMs }).success).toBe(false);
  });

  it("bounds the array: items, bytes, no NUL, a program first", () => {
    const fits = (argv: string[]) => SessionExecBody.safeParse({ argv, timeoutMs }).success;
    expect(fits(["printf", ...HOSTILE])).toBe(true);
    expect(fits(Array.from({ length: EXEC_ARGV_ITEMS }, () => "x"))).toBe(true);
    expect(fits(Array.from({ length: EXEC_ARGV_ITEMS + 1 }, () => "x"))).toBe(false);
    expect(fits(["echo", "x".repeat(EXEC_ARG_BYTES)])).toBe(true);
    // Bytes, not characters: ä takes two.
    expect(fits(["echo", "ä".repeat(EXEC_ARG_BYTES / 2 + 1)])).toBe(false);
    expect(fits(["echo", "a\0b"])).toBe(false);
    expect(fits([])).toBe(false);
    expect(fits(["-rf"])).toBe(false);
    expect(fits([""])).toBe(false);
  });
});

describe("the dispatch server's exec", () => {
  it("hands an argument array to the host as it came, and a command line to sh as before", async () => {
    calls.length = 0;
    expect((await post({ argv: ["printf", ...HOSTILE], timeoutMs: 5000 })).status).toBe(200);
    expect((await post({ command: "echo hi", timeoutMs: 5000 })).status).toBe(200);
    expect(calls).toEqual([
      ["argv", ID, ["printf", ...HOSTILE], 5000],
      ["exec", ID, "echo hi", 5000],
    ]);
  });

  it("refuses a body it can't run with 400, and runs nothing", async () => {
    calls.length = 0;
    for (const body of [
      { command: "ls", argv: ["ls"], timeoutMs: 5000 },
      { argv: ["echo", "a\0b"], timeoutMs: 5000 },
      { argv: ["-x"], timeoutMs: 5000 },
      { timeoutMs: 5000 },
    ])
      expect((await post(body)).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

/**
 * A stand-in for docker (a shell script, so Linux only: CI runs it): it notes its arguments, takes docker's options
 * (`-e` into its environment) and the container's name off, and runs the rest here, `timeout` first, as docker
 * would in the container.
 */
function fakeDocker() {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-exec-"));
  const bin = join(dir, "docker");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `for a in "$@"; do printf '%s\\n' "$a"; done > '${dir}/args'`,
      '[ "$1" = exec ] || exit 0',
      "shift",
      'while [ $# -gt 0 ]; do case "$1" in -e) export "$2"; shift 2 ;; -*) shift ;; *) break ;; esac; done',
      "shift",
      'exec "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return { bin, dir, args: () => readFileSync(join(dir, "args"), "utf8") };
}

describe.skipIf(process.platform === "win32")("docker for a session's exec", () => {
  it("runs an argument array with no shell in between: hostile arguments arrive literally", async () => {
    const docker = fakeDocker();
    const canary = join(docker.dir, "CANARY");
    const hostile = HOSTILE.map((a) => a.replaceAll("CANARY", canary));
    const r = await new DockerSessionHost({ root: tmpdir(), docker: docker.bin }).execArgv(
      ID,
      ["printf", "%s\\n", ...hostile],
      5000,
    );
    expect(r).toMatchObject({ exitCode: 0, timedOut: false, stderr: "" });
    expect(r.stdout).toBe(hostile.map((a) => `${a}\n`).join(""));
    expect(existsSync(canary)).toBe(false);
    expect(
      docker.args().startsWith(`exec\n-i\n--user=65534:65534\n--workdir=/workspace\nacademy-session-${ID}\n`),
    ).toBe(true);
    expect(docker.args()).toContain(`timeout\n-k\n2\n5\nprintf\n`);
  });

  it("keeps the command line for sh, and the time limit for both", async () => {
    const docker = fakeDocker();
    const sessions = new DockerSessionHost({ root: tmpdir(), docker: docker.bin });
    expect((await sessions.exec(ID, "echo $((1 + 2))", 5000)).stdout).toBe("3\n");
    expect(await sessions.execArgv(ID, ["sleep", "5"], 1000)).toMatchObject({ timedOut: true });
  });

  // gitIn hands the working folder to nobody: only as root.
  it.skipIf(process.getuid?.() !== 0)("gives Git who commits as variables, never in a command line", async () => {
    const docker = fakeDocker();
    const root = mkdtempSync(join(tmpdir(), "sessions-"));
    const canary = join(docker.dir, "CANARY");
    await new DockerSessionHost({ root, docker: docker.bin }).gitIn(ID, null, {
      name: `O'Brien $(touch ${canary})`,
      email: "a\0b@example.test",
    });
    expect(docker.args()).toContain(
      `-e\nACADEMY_GIT_NAME=O'Brien $(touch ${canary})\n-e\nACADEMY_GIT_EMAIL=ab@example.test\n`,
    );
    expect(existsSync(canary)).toBe(false);
  });
});
