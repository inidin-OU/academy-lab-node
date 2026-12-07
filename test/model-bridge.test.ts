import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ModelBridges, type BridgeLimits } from "../src/agent/model-bridge.js";
import { apiModelUpstream } from "../src/agent/model-upstream.js";
import { encodeFrame, FrameDecoder, FrameType } from "../src/agent/relay-frames.js";
import { standInRelay, type StandInRelay } from "./relay-stand-in.js";

/**
 * The model bridge (ADR 0003): a client in the session calls 127.0.0.1:8088 (here a stand-in relay's port), the
 * node forwards only the two model requests to the API (here a stand-in) for its session, with its own token,
 * and answers past its limits itself in the OpenAI error format.
 */

const SESSION = "00000000-0000-4000-8000-00000000b001";
const TOKEN = `ln_${"t".repeat(32)}`;
const CHAT = `/v1/lab-nodes/sessions/${SESSION}/model/chat/completions`;

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}
let api: Server;
let apiUrl: string;
let seen: Seen[] = [];
let answer: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => res.end();

beforeAll(async () => {
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
      answer(req, res);
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});
afterAll(async () => {
  api.closeAllConnections();
  await new Promise((resolve) => api.close(resolve));
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  seen = [];
});

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
};

async function setup(opts: { limits?: Partial<BridgeLimits>; relays?: number; apiUrl?: string } = {}) {
  const relays = await Promise.all(Array.from({ length: opts.relays ?? 1 }, () => standInRelay()));
  const opened: StandInRelay[] = [];
  let alive = true;
  const bridges = new ModelBridges({
    relay: () => {
      const relay = relays[opened.length];
      if (!relay) throw new Error("no relay left");
      opened.push(relay);
      return relay.channel;
    },
    sessions: async () => (alive ? [SESSION] : []),
    upstream: apiModelUpstream(opts.apiUrl ?? apiUrl, TOKEN, null),
    log: { info: () => {}, error: () => {} },
    limits: opts.limits,
    restartMs: 10,
  });
  bridges.open(SESSION);
  cleanups.push(() => {
    bridges.closeAll();
    relays.forEach((r) => r.die());
  });
  return { bridges, relays, opened, base: `http://127.0.0.1:${relays[0]!.port}`, gone: () => (alive = false) };
}

/** Bytes straight onto the bridge's port, and everything that comes back until it closes. */
function raw(port: number, ...parts: (string | ((got: string) => boolean))[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1");
    let got = "";
    const steps = [...parts];
    const go = () => {
      while (steps.length && typeof steps[0] === "string") sock.write(steps.shift() as string);
    };
    sock.on("connect", go);
    sock.on("data", (d: Buffer) => {
      got += d.toString();
      if (typeof steps[0] === "function" && steps[0](got)) {
        steps.shift();
        go();
      }
    });
    sock.on("close", () => resolve(got));
    sock.on("error", reject);
  });
}

const chatBody = JSON.stringify({ model: "standard", messages: [{ role: "user", content: "Hallo" }], stream: true });

describe("the model bridge", () => {
  it("forwards GET /v1/models to the session's model path with the node's token", async () => {
    const { base } = await setup();
    answer = (_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"standard"}]}');
    const res = await fetch(`${base}/v1/models?x=1`, { headers: { authorization: "Bearer lab" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({ data: [{ id: "standard" }] });
    expect(seen).toMatchObject([{ method: "GET", url: `/v1/lab-nodes/sessions/${SESSION}/model/models` }]);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("passes the chat's body unchanged, only content-type and accept, and streams the events as they come", async () => {
    const { base } = await setup();
    let next!: () => void;
    const second = new Promise<void>((resolve) => (next = resolve));
    answer = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "x-provider": "secret", "set-cookie": "a=b" });
      res.write('data: {"choices":[{"delta":{"content":"Hal"}}]}\n\n');
      void second.then(() => res.end('data: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n'));
    };
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: "Bearer lab",
        "x-academy-session": "00000000-0000-4000-8000-0000000000ff",
        cookie: "c=d",
      },
      body: chatBody,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("x-provider")).toBeNull();
    expect(res.headers.get("set-cookie")).toBeNull();
    const reader = res.body!.getReader();
    // The first event is there before the API sends the second.
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('"Hal"');
    next();
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
    expect(rest).toContain("[DONE]");

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: CHAT, body: chatBody });
    const headers = seen[0]!.headers;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.accept).toBe("text/event-stream");
    expect(headers["x-academy-session"]).toBeUndefined();
    expect(headers.cookie).toBeUndefined();
  });

  it("gives the API's own errors back as they are", async () => {
    const { base } = await setup();
    const error =
      '{"error":{"message":"the session budget is used up","type":"insufficient_quota","code":"budget_session"}}';
    answer = (_req, res) => res.writeHead(402, { "content-type": "application/json" }).end(error);
    const res = await fetch(`${base}/v1/chat/completions`, { method: "POST", body: chatBody });
    expect(res.status).toBe(402);
    expect(await res.text()).toBe(error);
  });

  it("reaches only its two paths", async () => {
    const { base } = await setup();
    const other = await fetch(`${base}/v1/lab-nodes/sessions/${SESSION}/model/models`);
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({
      error: { message: expect.any(String), type: "invalid_request_error", code: "not_found" },
    });
    expect((await fetch(`${base}/v1/embeddings`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(`${base}/v1/chat/completions`)).status).toBe(405);
    expect((await fetch(`${base}/v1/models`, { method: "POST", body: "{}" })).status).toBe(405);
    expect(seen).toEqual([]);
  });

  it("answers 413 for a request past the limit, by length or chunked", async () => {
    const { relays } = await setup({ limits: { requestBytes: 1000 } });
    const port = relays[0]!.port;
    const big = "x".repeat(1500);
    const byLength = await raw(
      port,
      `POST /v1/chat/completions HTTP/1.1\r\nhost: lab\r\ncontent-length: ${big.length}\r\n\r\n${big}`,
    );
    expect(byLength).toMatch(/^HTTP\/1\.1 413 /);
    expect(byLength).toContain('"code":"request_too_large"');
    const chunked = await raw(
      port,
      `POST /v1/chat/completions HTTP/1.1\r\nhost: lab\r\ntransfer-encoding: chunked\r\n\r\n`,
      `2ee\r\n${"y".repeat(750)}\r\n`,
      `2ee\r\n${"y".repeat(750)}\r\n0\r\n\r\n`,
    );
    expect(chunked).toMatch(/^HTTP\/1\.1 413 /);
    expect(seen).toEqual([]);
  });

  it("reads a chunked body and answers a client that waits for 100 Continue", async () => {
    const { relays } = await setup();
    answer = (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end("{}");
    const port = relays[0]!.port;
    const chunked = await raw(
      port,
      "POST /v1/chat/completions HTTP/1.1\r\nhost: lab\r\ntransfer-encoding: chunked\r\n\r\n5\r\nHallo\r\n0\r\n\r\n",
    );
    expect(chunked).toMatch(/^HTTP\/1\.1 200 /);
    expect(seen[0]!.body).toBe("Hallo");
    const waiting = await raw(
      port,
      "POST /v1/chat/completions HTTP/1.1\r\nhost: lab\r\nexpect: 100-continue\r\ncontent-length: 2\r\n\r\n",
      (got) => got.startsWith("HTTP/1.1 100 Continue\r\n\r\n"),
      "{}",
    );
    expect(waiting).toMatch(/^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 /);
    expect(seen[1]!.body).toBe("{}");
  });

  it("answers 429 past the requests at once, and takes the next one when one ended", async () => {
    const { base } = await setup({ limits: { concurrent: 2 } });
    const held: ServerResponse[] = [];
    answer = (_req, res) => held.push(res);
    const first = fetch(`${base}/v1/models`);
    const second = fetch(`${base}/v1/models`);
    await until(() => held.length === 2);
    const third = await fetch(`${base}/v1/models`);
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ error: { type: "rate_limit_error", code: "rate_limited" } });
    held.forEach((res) => res.end("{}"));
    expect((await first).status).toBe(200);
    await (await second).text();
    answer = (_req, res) => res.end("{}");
    expect((await fetch(`${base}/v1/models`)).status).toBe(200);
  });

  it("holds a receiving slot until its deadline or cancellation and then admits the next client", async () => {
    const { relays } = await setup({ limits: { concurrent: 1, readTimeoutMs: 100 } });
    const relay = relays[0]!;
    const decoder = new FrameDecoder();
    // The stand-in's streams may deliver their first buffered frames on the next Node tick.
    const waiting = new Map<number, (reply: string) => void>();
    const nextReply = (stream: number) => new Promise<string>((resolve) => waiting.set(stream, resolve));
    relay.channel.stdin.on("data", (bytes: Buffer) => {
      for (const f of decoder.push(bytes)) {
        if (f.type !== FrameType.data) continue;
        const reply = waiting.get(f.stream);
        waiting.delete(f.stream);
        reply?.(f.payload.toString());
      }
    });
    const start = (stream: number) => {
      const reply = nextReply(stream);
      relay.send(encodeFrame(FrameType.open, stream));
      relay.send(
        encodeFrame(
          FrameType.data,
          stream,
          Buffer.from("POST /v1/chat/completions HTTP/1.1\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\n"),
        ),
      );
      return reply;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await start(1)).toMatch(/^HTTP\/1\.1 100 /);
      expect(await start(2)).toMatch(/^HTTP\/1\.1 429 /);
      const deadline = nextReply(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(await deadline).toMatch(/^HTTP\/1\.1 408 /);
      expect(await start(3)).toMatch(/^HTTP\/1\.1 100 /);
      relay.send(encodeFrame(FrameType.reset, 3));
      expect(await start(4)).toMatch(/^HTTP\/1\.1 100 /);
      expect(seen).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers 504 when the model takes past the time limit", async () => {
    const { base } = await setup({ limits: { timeoutMs: 300 } });
    answer = () => {};
    const res = await fetch(`${base}/v1/chat/completions`, { method: "POST", body: chatBody });
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ error: { type: "server_error", code: "timeout" } });
  });

  it("answers 503 bridge_down when the API can't be reached", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const { base } = await setup({ apiUrl: `http://127.0.0.1:${port}` });
    const res = await fetch(`${base}/v1/models`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { type: "server_error", code: "bridge_down" } });
  });

  it("starts the relay again when it dies while its session runs", async () => {
    const { opened, relays } = await setup({ relays: 2 });
    opened[0]!.die();
    await until(() => opened.length === 2);
    answer = (_req, res) => res.end('{"data":[]}');
    expect((await fetch(`http://127.0.0.1:${relays[1]!.port}/v1/models`)).status).toBe(200);
  });

  it("starts the relay again after a broken frame", async () => {
    const { opened } = await setup({ relays: 2 });
    opened[0]!.send(encodeFrame(2, 1, Buffer.alloc(1)).fill(9, 0, 1));
    await until(() => opened.length === 2);
    expect(opened[0]!.killed).toBe(true);
  });

  it("ends for good when its session is gone, and stops with its session", async () => {
    const gone = await setup({ relays: 2 });
    gone.gone();
    gone.opened[0]!.die();
    await until(() => !gone.bridges.has(SESSION));
    await new Promise((r) => setTimeout(r, 50));
    expect(gone.opened).toHaveLength(1);

    const stopped = await setup();
    stopped.bridges.close(SESSION);
    expect(stopped.opened[0]!.killed).toBe(true);
    expect(stopped.bridges.has(SESSION)).toBe(false);
  });
});
