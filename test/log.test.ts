import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dispatchServer } from "../src/agent/dispatch.js";
import { errorFields, jsonLogger, requestIdOf, STACK_MAX, withRequestId } from "../src/agent/log.js";
import { hashNodeToken, makeTicket } from "../src/protocol/dispatch-ticket.js";
import { TICKET_HEADER } from "../src/protocol/node-protocol.js";
import type { Sandbox } from "../src/sandbox/sandbox.js";
import type { SessionHost } from "../src/sandbox/session-host.js";

/**
 * ADR 0009: the agent's log lines are JSON on stdout; an error keeps its message, its code and its stack (trimmed), and
 * a line written for a dispatch request carries the X-Request-Id the API sent with it.
 */

/** A logger whose lines are kept, parsed. */
function kept(level: "error" | "warn" | "info" | "debug" = "info") {
  const lines: Record<string, unknown>[] = [];
  return { log: jsonLogger(level, (line) => lines.push(JSON.parse(line) as Record<string, unknown>)), lines };
}

describe("the agent's log lines", () => {
  it("keep an error's message, code and stack, the stack trimmed", () => {
    const { log, lines } = kept();
    const err = Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
    log.error({ err, listen: { port: 7071 } }, "the lab agent cannot listen");
    expect(lines[0]).toMatchObject({
      level: "error",
      msg: "the lab agent cannot listen",
      err: "connect refused",
      code: "ECONNREFUSED",
      listen: { port: 7071 },
    });
    expect(lines[0]?.stack).toMatch(/^Error: connect refused\n\s+at /);
    const long = new Error("deep");
    long.stack = `Error: deep\n${"    at somewhere (file.js:1:1)\n".repeat(500)}`;
    expect(errorFields(long).stack).toHaveLength(STACK_MAX);
    // No code: the error's kind stands in, a plain Error has none.
    expect(errorFields(new TypeError("x")).code).toBe("TypeError");
    expect(errorFields(new Error("x")).code).toBeUndefined();
  });

  it("leave out the levels below the one set, and take any value as fields", () => {
    const { log, lines } = kept("warn");
    log.info({ a: 1 }, "not written");
    log.warn("plain", "a value");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", msg: "a value", value: "plain" });
  });

  it("carry the request's id where one was given, and only a usable one", async () => {
    const { log, lines } = kept();
    await withRequestId("3f2a9c", async () => {
      await new Promise((done) => setTimeout(done, 1));
      log.error({ err: new Error("late") }, "after an await");
    });
    log.info({}, "outside");
    log.info({ requestId: "given" }, "given wins");
    await withRequestId("abc", () => log.info({ requestId: "given" }, "given wins inside"));
    expect(lines.map((l) => l.requestId)).toEqual(["3f2a9c", undefined, "given", "given"]);
    expect(requestIdOf({ headers: { "x-request-id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d" } })).toBe(
      "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    );
    for (const bad of ["", "a b", "x".repeat(129), "line\nbreak", '{"json":1}'])
      expect(requestIdOf({ headers: { "x-request-id": bad } }), bad).toBeNull();
    expect(requestIdOf({ headers: {} })).toBeNull();
  });
});

describe("the dispatch server's error lines", () => {
  const { log, lines } = kept();
  const server = dispatchServer({
    sandbox: {} as Sandbox,
    sessions: {
      list: () => Promise.reject(Object.assign(new Error("docker went away"), { code: "EPIPE" })),
    } as never as SessionHost,
    token: "node-token",
    node: () => "node-a",
    log,
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  it("carry the X-Request-Id of the request that failed, with the error's code and stack", async () => {
    const headers = { [TICKET_HEADER]: makeTicket(hashNodeToken("node-token"), "node-a") };
    const r = await fetch(`${base}/v1/sessions`, { headers: { ...headers, "x-request-id": "req-0042" } });
    expect(r.status).toBe(500);
    await fetch(`${base}/v1/sessions`, { headers });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      level: "error",
      msg: "session request failed on the node",
      requestId: "req-0042",
      err: "docker went away",
      code: "EPIPE",
    });
    expect(typeof lines[0]?.stack).toBe("string");
    expect(lines[1]?.requestId).toBeUndefined();
  });
});
