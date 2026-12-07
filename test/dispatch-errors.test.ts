import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { dispatchServer } from "../src/agent/dispatch.js";
import { nodePaths } from "../src/protocol/node-protocol.js";
import type { Sandbox } from "../src/sandbox/sandbox.js";

/**
 * ADR 0002: a bad frame (here one past the 1 MiB limit) makes ws emit an error on the server's socket.
 * Unheard, that error ended the whole agent, before any ticket was read; now it ends that socket only.
 */
let base: string;
const server = dispatchServer({
  sandbox: {} as Sandbox,
  token: "node-token",
  node: () => "node-a",
  log: { error: () => {} },
});

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

const closedBy = (ws: WebSocket) => new Promise<number>((done) => ws.on("close", (code) => done(code)));
const opened = (ws: WebSocket) => new Promise<void>((done, fail) => (ws.once("open", done), ws.once("error", fail)));

describe("the dispatch server's sockets", () => {
  it("end a socket that sends a frame past the limit, and go on serving the next", async () => {
    const bad = new WebSocket(`${base}${nodePaths.terminal}`);
    await opened(bad);
    const gone = closedBy(bad);
    bad.send(Buffer.alloc(1024 * 1024 + 1));
    // 1009: too big, as ws ends it; the agent is still there.
    expect(await gone).toBeGreaterThanOrEqual(1000);

    const next = new WebSocket(`${base}${nodePaths.terminal}`);
    await opened(next);
    const refused = closedBy(next);
    next.send(JSON.stringify({ ticket: "not a ticket", request: {} }));
    expect(await refused).toBe(4401);
  });
});
