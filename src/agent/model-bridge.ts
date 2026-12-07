// The session's model bridge owns its relay, request readers and upstream calls.
import { STATUS_CODES } from "node:http";
import { MODEL_BRIDGE, nodePaths } from "../protocol/node-protocol.js";
import type { RelayChannel } from "../sandbox/session-host.js";
import { BridgeProblem, RequestReader, type BridgeRequest } from "./http-request.js";
import { dataFrames, encodeFrame, FrameDecoder, FrameType, RELAY_HELLO, type Frame } from "./relay-frames.js";

/**
 * The model bridge (ADR 0003, the portal's ADR 0548): a session's programs call 127.0.0.1:8088 in the OpenAI
 * dialect; `academy-relay listen` in the session carries those connections over one `docker exec` to the node,
 * and the node forwards two requests, and only them, to the API's model paths for this session, through the
 * door with its own token. The container keeps --network=none, sends no header but content-type and accept,
 * and can't name another session: the node puts the session in the path.
 */

interface Logger {
  info(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/** The relay's `docker exec`: frames in on stdin, out on stdout; `exited` settles when it ended. */
export type RelayProcess = RelayChannel;

/** Carries a model request and cancellation signal from the session relay to the portal. */
export interface UpstreamCall {
  method: "GET" | "POST";
  path: string;
  headers: Record<string, string>;
  body: Buffer | null;
  signal: AbortSignal;
}
/** Exposes the portal’s status, headers and streamed response body to the model bridge. */
export interface UpstreamAnswer {
  status: number;
  headers: Record<string, string>;
  body: AsyncIterable<Uint8Array>;
}
/** The API's model paths; it rejects when the API can't be reached. */
export type ModelUpstream = (call: UpstreamCall) => Promise<UpstreamAnswer>;

/** Per-session admission limits and the deadlines for reading and forwarding a request. */
export interface BridgeLimits {
  concurrent: number;
  requestBytes: number;
  timeoutMs: number;
  /** Absolute time allowed to receive a request, independent of the model's reply timeout. */
  readTimeoutMs: number;
}

const ROUTES: Record<string, { method: "GET" | "POST"; path: (session: string) => string }> = {
  "/v1/chat/completions": { method: "POST", path: nodePaths.modelChat },
  "/v1/models": { method: "GET", path: nodePaths.modelModels },
};
/** What goes from the session to the API, and back. */
const REQUEST_HEADERS = ["content-type", "accept"];
const ANSWER_HEADERS = ["content-type", "retry-after"];
const RESTART_FIRST_MS = 1_000;
const RESTART_MAX_MS = 30_000;
/** A relay that ran this long starts again after the first wait, not the last. */
const RAN_WELL_MS = 60_000;

/** One connection from the session. */
interface Exchange {
  reader: RequestReader;
  readTimer: NodeJS.Timeout;
  /** The request was taken: later bytes are ignored. */
  taken: boolean;
  abort: AbortController | null;
}

const errorType = (status: number) =>
  status === 429 ? "rate_limit_error" : status >= 500 ? "server_error" : "invalid_request_error";

/** The answer the bridge gives itself, in the OpenAI error format. */
export function errorAnswer(status: number, code: string, message: string): Buffer {
  const body = JSON.stringify({ error: { message, type: errorType(status), code } });
  return Buffer.from(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Error"}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
}

const pick = (headers: Record<string, string>, names: string[]) =>
  Object.fromEntries(names.flatMap((n) => (headers[n] ? [[n, headers[n]]] : [])));

/** Serves the model requests of one lab session over its relay process. */
export class ModelBridge {
  private relay: RelayProcess | null = null;
  private readonly exchanges = new Map<number, Exchange>();
  private active = 0;
  private stopped = false;
  private restartMs = RESTART_FIRST_MS;
  private restartTimer: NodeJS.Timeout | null = null;
  private readonly limits: BridgeLimits;

  constructor(
    private readonly deps: {
      session: string;
      open: () => RelayProcess;
      /** Whether the session still runs; a relay that ended in a session that doesn't is not started again. */
      alive: () => Promise<boolean>;
      upstream: ModelUpstream;
      log: Logger;
      limits?: Partial<BridgeLimits>;
      restartMs?: number;
      /** The bridge ended for good (its session is gone). */
      onGone?: () => void;
    },
  ) {
    this.limits = { ...MODEL_BRIDGE, readTimeoutMs: 15_000, ...deps.limits };
    this.restartMs = deps.restartMs ?? RESTART_FIRST_MS;
  }

  /** Requests forwarded now. */
  get busy(): number {
    return this.active;
  }

  start(): void {
    if (this.stopped || this.relay) return;
    let relay: RelayProcess;
    try {
      relay = this.deps.open();
    } catch (err) {
      this.deps.log.error({ err, session: this.deps.session }, "the model bridge could not be started");
      this.restartLater();
      return;
    }
    this.relay = relay;
    const started = Date.now();
    const decoder = new FrameDecoder();
    relay.stdin.on("error", () => {});
    relay.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const frame of decoder.push(chunk)) this.onFrame(frame);
      } catch (err) {
        this.deps.log.error({ err, session: this.deps.session }, "the model bridge's channel broke");
        relay.kill();
      }
    });
    void relay.exited.then(() => this.ended(relay, started));
  }

  stop(): void {
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.dropAll();
    this.relay?.kill();
    this.relay = null;
  }

  private dropAll(): void {
    for (const exchange of this.exchanges.values()) {
      clearTimeout(exchange.readTimer);
      exchange.abort?.abort();
    }
    this.exchanges.clear();
  }

  private async ended(relay: RelayProcess, started: number): Promise<void> {
    if (this.relay !== relay) return;
    this.relay = null;
    this.dropAll();
    if (this.stopped) return;
    if (!(await this.deps.alive().catch(() => true))) {
      this.stopped = true;
      this.deps.onGone?.();
      return;
    }
    if (Date.now() - started >= RAN_WELL_MS) this.restartMs = this.deps.restartMs ?? RESTART_FIRST_MS;
    this.deps.log.info({ session: this.deps.session, inMs: this.restartMs }, "the model bridge ended; starting again");
    this.restartLater();
  }

  private restartLater(): void {
    if (this.stopped) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start();
    }, this.restartMs);
    this.restartMs = Math.min(this.restartMs * 2, RESTART_MAX_MS);
  }

  private onFrame(frame: Frame): void {
    const { stream } = frame;
    if (frame.type === FrameType.hello) {
      if (frame.payload.toString() !== RELAY_HELLO) throw new Error(`unknown relay ${frame.payload.toString()}`);
      return;
    }
    if (frame.type === FrameType.open) return this.openReader(stream);
    const exchange = this.exchanges.get(stream);
    if (!exchange) return;
    if (frame.type === FrameType.reset) {
      clearTimeout(exchange.readTimer);
      exchange.abort?.abort();
      this.exchanges.delete(stream);
      return;
    }
    if (exchange.taken) return;
    try {
      const request = frame.type === FrameType.end ? exchange.reader.end() : exchange.reader.push(frame.payload);
      if (!request) return;
      clearTimeout(exchange.readTimer);
      exchange.taken = true;
      void this.answer(stream, exchange, request).catch((err: unknown) =>
        this.deps.log.error({ err, session: this.deps.session }, "a model request failed on the node"),
      );
    } catch (err) {
      exchange.taken = true;
      const problem = err instanceof BridgeProblem ? err : new BridgeProblem(400, "bad_request", "a broken request");
      this.finish(stream, errorAnswer(problem.status, problem.code, problem.message));
    }
  }

  /** Each session may assemble at most as many requests as it may forward, even before a header arrives. */
  private openReader(stream: number): void {
    if (this.exchanges.has(stream)) return;
    const reading = [...this.exchanges.values()].filter((e) => !e.taken).length;
    if (reading >= this.limits.concurrent) {
      this.finish(stream, errorAnswer(429, "rate_limited", "too many model requests being read in this lab session"));
      return;
    }
    const reader = new RequestReader(this.limits.requestBytes, () =>
      this.write(stream, Buffer.from("HTTP/1.1 100 Continue\r\n\r\n")),
    );
    const readTimer = setTimeout(
      () => this.finish(stream, errorAnswer(408, "timeout", "the request did not arrive in time")),
      this.limits.readTimeoutMs,
    );
    readTimer.unref();
    this.exchanges.set(stream, { reader, taken: false, abort: null, readTimer });
  }

  /** Writes to the relay; false when it is gone. Waits while the relay's input is full. */
  private async write(stream: number, bytes: Buffer, type: FrameType = FrameType.data): Promise<boolean> {
    const relay = this.relay;
    if (!relay || relay.stdin.destroyed) return false;
    const frames = type === FrameType.data ? dataFrames(stream, bytes) : [encodeFrame(type, stream)];
    for (const frame of frames) {
      if (relay.stdin.write(frame)) continue;
      await new Promise<void>((resolve) => {
        const done = () => {
          relay.stdin.off("drain", done);
          relay.stdin.off("close", done);
          resolve();
        };
        relay.stdin.once("drain", done);
        relay.stdin.once("close", done);
      });
      if (relay.stdin.destroyed) return false;
    }
    return true;
  }

  /** Sends a whole answer and closes the connection. */
  private finish(stream: number, answer: Buffer): void {
    const exchange = this.exchanges.get(stream);
    if (exchange) clearTimeout(exchange.readTimer);
    this.exchanges.delete(stream);
    void this.write(stream, answer).then((ok) => ok && this.write(stream, Buffer.alloc(0), FrameType.end));
  }

  private async answer(stream: number, exchange: Exchange, request: BridgeRequest): Promise<void> {
    const route = ROUTES[request.path];
    if (!route)
      return this.finish(
        stream,
        errorAnswer(404, "not_found", "the model bridge has only /v1/chat/completions and /v1/models"),
      );
    if (request.method !== route.method)
      return this.finish(stream, errorAnswer(405, "method_not_allowed", `${request.path} takes ${route.method}`));
    if (this.active >= this.limits.concurrent)
      return this.finish(
        stream,
        errorAnswer(429, "rate_limited", `at most ${this.limits.concurrent} model requests at once in a lab session`),
      );
    this.active++;
    const abort = new AbortController();
    exchange.abort = abort;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, this.limits.timeoutMs);
    try {
      await this.forward(stream, route, request, abort.signal, () => timedOut);
    } finally {
      clearTimeout(timer);
      this.active--;
    }
  }

  private async forward(
    stream: number,
    route: (typeof ROUTES)[string],
    request: BridgeRequest,
    signal: AbortSignal,
    timedOut: () => boolean,
  ): Promise<void> {
    let answer: UpstreamAnswer;
    try {
      answer = await this.deps.upstream({
        method: route.method,
        path: route.path(this.deps.session),
        headers: pick(request.headers, REQUEST_HEADERS),
        body: route.method === "POST" ? request.body : null,
        signal,
      });
    } catch (err) {
      if (!this.exchanges.has(stream)) return;
      if (timedOut())
        return this.finish(
          stream,
          errorAnswer(504, "timeout", `the model did not answer within ${this.limits.timeoutMs / 1000} s`),
        );
      this.deps.log.error({ err, session: this.deps.session }, "the model bridge cannot reach the API");
      return this.finish(
        stream,
        errorAnswer(503, "bridge_down", "the lab's model is not reachable now; try again in a minute"),
      );
    }
    await this.stream(stream, answer);
  }

  /** The API's answer as it comes (SSE included), chunked, then the end; a break mid-way resets the connection. */
  private async stream(stream: number, answer: UpstreamAnswer): Promise<void> {
    const headers = Object.entries(pick(answer.headers, ANSWER_HEADERS)).map(([k, v]) => `${k}: ${v}\r\n`);
    const head = `HTTP/1.1 ${answer.status} ${STATUS_CODES[answer.status] ?? "Answer"}\r\n${headers.join("")}cache-control: no-store\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n`;
    try {
      if (!(await this.write(stream, Buffer.from(head)))) return;
      for await (const chunk of answer.body) {
        if (!this.exchanges.has(stream)) return;
        const bytes = Buffer.from(chunk);
        if (!bytes.length) continue;
        const framed = Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from("\r\n")]);
        if (!(await this.write(stream, framed))) return;
      }
      if (this.exchanges.has(stream)) this.finish(stream, Buffer.from("0\r\n\r\n"));
    } catch {
      // Cut off (time limit, the API went away): the client sees its connection end without the last chunk.
      if (!this.exchanges.delete(stream)) return;
      await this.write(stream, Buffer.alloc(0), FrameType.reset);
    }
  }
}

/** The bridges of a node's sessions: started with a session that asks for one, stopped with it. */
export class ModelBridges {
  private readonly bridges = new Map<string, ModelBridge>();

  constructor(
    private readonly deps: {
      relay: (session: string) => RelayProcess;
      sessions: () => Promise<string[]>;
      upstream: ModelUpstream;
      log: Logger;
      limits?: Partial<BridgeLimits>;
      restartMs?: number;
    },
  ) {}

  open(session: string): void {
    if (this.bridges.has(session)) return;
    const bridge = new ModelBridge({
      session,
      open: () => this.deps.relay(session),
      alive: async () => (await this.deps.sessions()).includes(session),
      upstream: this.deps.upstream,
      log: this.deps.log,
      limits: this.deps.limits,
      restartMs: this.deps.restartMs,
      onGone: () => this.bridges.get(session) === bridge && this.bridges.delete(session),
    });
    this.bridges.set(session, bridge);
    bridge.start();
  }

  close(session: string): void {
    this.bridges.get(session)?.stop();
    this.bridges.delete(session);
  }

  closeAll(): void {
    for (const session of this.bridges.keys()) this.close(session);
  }

  has(session: string): boolean {
    return this.bridges.has(session);
  }
}
