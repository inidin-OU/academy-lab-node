import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dispatchServer } from "../src/agent/dispatch.js";
import { hashNodeToken, makeTicket } from "../src/protocol/dispatch-ticket.js";
import { TICKET_HEADER } from "../src/protocol/node-protocol.js";
import type { Sandbox } from "../src/sandbox/sandbox.js";
import { DockerSessionHost, type SessionHost, type SessionSpec } from "../src/sandbox/session-host.js";

/** A session with the model bridge (ADR 0003): the dispatch server opens its bridge, and docker gets what it needs. */

const ID = "00000000-0000-4000-8000-00000000c001";
const TOKEN = "node-token";
const started: SessionSpec[] = [];
const stopped: string[] = [];
const bridge: string[] = [];
const host = {
  start: async (spec: SessionSpec) => void started.push(spec),
  stop: async (id: string) => void stopped.push(id),
  list: async () => [],
} as unknown as SessionHost;

const serve = async (bridges: boolean) => {
  const server = dispatchServer({
    sandbox: {} as Sandbox,
    sessions: host,
    token: TOKEN,
    node: () => "node-a",
    log: { error: () => {} },
    ...(bridges
      ? {
          bridges: {
            open: (id: string) => void bridge.push(`open ${id}`),
            close: (id: string) => void bridge.push(`close ${id}`),
          },
        }
      : {}),
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};
const call = (base: string, method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { [TICKET_HEADER]: makeTicket(hashNodeToken(TOKEN), "node-a"), "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const spec = { id: ID, image: "academy-env/abc:latest", cpus: 1, memoryMb: 512, diskMb: 512, services: [], files: {} };

let withBridges: Awaited<ReturnType<typeof serve>>;
let without: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  withBridges = await serve(true);
  without = await serve(false);
});
afterAll(async () => {
  for (const s of [withBridges, without]) await new Promise((done) => s.server.close(done));
});

describe("the dispatch server and the model bridge", () => {
  it("opens a session's bridge when its start asks for one, and closes it before the session stops", async () => {
    expect((await call(withBridges.base, "POST", "/v1/sessions", { ...spec, modelBridge: true })).status).toBe(201);
    expect(started.at(-1)).toMatchObject({ id: ID, modelBridge: true });
    expect((await call(withBridges.base, "DELETE", `/v1/sessions/${ID}`)).status).toBe(204);
    expect(bridge).toEqual([`open ${ID}`, `close ${ID}`]);
    expect(stopped).toEqual([ID]);
  });

  it("opens none for a session without it", async () => {
    bridge.length = 0;
    expect((await call(withBridges.base, "POST", "/v1/sessions", spec)).status).toBe(201);
    expect(bridge).toEqual([]);
  });

  it("refuses a session with the bridge on a node without bridges, before it starts", async () => {
    const before = started.length;
    expect((await call(without.base, "POST", "/v1/sessions", { ...spec, modelBridge: true })).status).toBe(500);
    expect(started).toHaveLength(before);
  });
});

/** A stand-in for docker (a shell script, so Linux only: CI runs it) that notes its calls and lists one session. */
function fakeDocker() {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-bridge-"));
  const bin = join(dir, "docker");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `printf "%s\\n" "$*" >> '${dir}/calls'`,
      `[ "$1" = ps ] && echo academy-session-${ID}`,
      `[ "$1" = exec ] && cat`,
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return { bin, calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
}

describe.skipIf(process.platform === "win32")("docker for a session's model bridge", () => {
  it("runs the relay in the session as nobody, on the bridge's address", async () => {
    const docker = fakeDocker();
    const sessions = new DockerSessionHost({ root: tmpdir(), docker: docker.bin });
    const relay = sessions.relay(ID);
    relay.stdin.end("echo");
    let out = "";
    relay.stdout.on("data", (d: Buffer) => (out += d.toString()));
    await relay.exited;
    expect(out).toBe("echo");
    expect(docker.calls()).toEqual([
      `exec -i --user=65534:65534 academy-session-${ID} /usr/local/bin/academy-relay listen 127.0.0.1:8088`,
    ]);
    expect(() => sessions.relay("not-an-id")).toThrow(/not a session id/);
  });

  it("finds the sessions that have the bridge by their label", async () => {
    const docker = fakeDocker();
    expect(await new DockerSessionHost({ root: tmpdir(), docker: docker.bin }).bridged()).toEqual([ID]);
    expect(docker.calls()).toEqual([
      "ps --filter label=academy.session=1 --filter label=academy.model-bridge=1 --format {{.Names}}",
    ]);
  });

  // start() hands the working folder to nobody: only as root.
  it.skipIf(process.getuid?.() !== 0)("starts the container with the label and the model's address", async () => {
    const docker = fakeDocker();
    const root = mkdtempSync(join(tmpdir(), "sessions-"));
    await new DockerSessionHost({ root, docker: docker.bin }).start({ ...spec, modelBridge: true });
    const run = docker.calls()[0]!;
    expect(run).toContain("--network=none");
    expect(run).toContain("--label academy.model-bridge=1");
    expect(run).toContain("-e OPENAI_BASE_URL=http://127.0.0.1:8088/v1 -e OPENAI_API_KEY=lab");
  });
});
