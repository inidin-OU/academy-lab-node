// Control-channel replies with small synthetic budgets and ordinary JSON text.
import { describe, expect, it, vi } from "vitest";
import { fetchTransport } from "../src/agent/client.js";
import { controlResponseLimit, controlResponseText } from "../src/agent/control-response.js";
import { nodePaths } from "../src/protocol/node-protocol.js";

describe("bounded lab control replies", () => {
  it("keeps a native fetch reply at the exact UTF-8 byte budget", async () => {
    const text = JSON.stringify({ month: "März" });
    const url = `data:application/json,${encodeURIComponent(text)}`;
    expect(await controlResponseText(await fetch(url), Buffer.byteLength(text))).toBe(text);
    await expect(controlResponseText(await fetch(url), Buffer.byteLength(text) - 1)).rejects.toThrow(/exceeds/);
  });

  it("cancels a streamed response at its actual byte count regardless of a missing or smaller length header", async () => {
    for (const headers of [new Headers(), new Headers({ "content-length": "2" })]) {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from("ab"));
          controller.enqueue(Buffer.from("cd"));
        },
        cancel,
      });
      await expect(controlResponseText(new Response(body, { headers }), 3)).rejects.toThrow(/exceeds/);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    }
  });

  it("checks a declared size before parsing and chooses the budget for the requested operation", async () => {
    const path = nodePaths.lease("fixture");
    const limit = controlResponseLimit(path);
    const cancel = vi.fn();
    const send = fetchTransport(
      "https://node.example",
      "fixture",
      async () => new Response(new ReadableStream({ cancel }), { headers: { "content-length": String(limit + 1) } }),
    );
    await expect(send("POST", path, {})).rejects.toThrow(/exceeds/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(controlResponseLimit(`${nodePaths.claim}?wait=100`)).toBe(controlResponseLimit(nodePaths.claim));
    expect(controlResponseLimit(nodePaths.claimImageBuild)).toBeGreaterThan(1.4 * 1024 * 1024);
    expect(controlResponseLimit(nodePaths.heartbeat)).toBeGreaterThan(controlResponseLimit(nodePaths.claimImageBuild));
  });
});
