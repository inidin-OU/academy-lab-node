/**
 * The lab node's dispatch server: session requests over HTTP(S), and terminals, shells and preview tunnels over
 * WebSockets, each behind a ticket made from the node's token.
 */
import { AsyncResource } from "node:async_hooks";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { pipeline, type Duplex } from "node:stream";
import { createWebSocketStream, WebSocketServer, type WebSocket } from "ws";
import type { LabLanguage } from "../protocol/lab.js";
import { checkTicket, hashNodeToken } from "../protocol/dispatch-ticket.js";
import {
  nodePaths,
  SessionExecBody,
  SessionFilesBody,
  SessionShellFrame,
  SessionStartBody,
  SessionStateBody,
  TerminalNodeFrame,
  TerminalOpenFrame,
  TICKET_HEADER,
  GIT_BUNDLE_LIMIT,
  GIT_EMAIL_HEADER,
  GIT_NAME_HEADER,
} from "../protocol/node-protocol.js";
import type { Sandbox, TerminalSession } from "../sandbox/sandbox.js";
import type { SessionHost } from "../sandbox/session-host.js";
import type { ModelBridges } from "./model-bridge.js";
import { ownTls } from "./tls-groups.js";
import { requestIdOf, withRequestId } from "./log.js";

interface Logger {
  error(obj: unknown, msg?: string): void;
}

const OPEN_TIMEOUT_MS = 5_000;
const BODY_LIMIT = 16 * 1024 * 1024;
const SESSION_PATH = /^\/v1\/sessions\/([0-9a-f-]{36})(\/files|\/exec|\/shell|\/tunnel|\/state|\/git-in|\/git-out)?$/;

/**
 * An upgraded socket that hears its errors first thing (ADR 0002): ws reports a bad frame (past the limit,
 * not UTF-8, a bad close code) as an error, which unheard ended the agent, before any ticket was read.
 */
function upgrade(
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  then: (ws: WebSocket) => void,
): void {
  // Bound to the request's context, so its lines keep its id (ADR 0009) wherever ws calls back from.
  wss.handleUpgrade(
    req,
    socket,
    head,
    AsyncResource.bind((ws: WebSocket) => {
      ws.on("error", () => ws.terminate());
      then(ws);
    }),
  );
}

/** A terminal for a socket; ended at once if its person left while it started (ADR 0002). */
async function openFor(socket: WebSocket, open: () => Promise<TerminalSession>): Promise<TerminalSession> {
  const session = await open();
  if (socket.readyState !== socket.OPEN) session.kill();
  return session;
}

/** What the dispatch server is made from: the sandbox, the sessions, the node's token and name, the log. */
interface DispatchDeps {
  sandbox: Sandbox;
  sessions?: SessionHost;
  token: string;
  /** The node's name as the API knows it (from its heartbeat). */
  node: () => string | null;
  log: Logger;
  onBusy?: (delta: 1 | -1) => void;
  /** The dispatch server's certificate and key (PEM): HTTPS instead of HTTP. */
  tls?: { cert: string; key: string } | null;
  /** Sessions' model bridges (ADR 0003). */
  bridges?: SessionBridges;
}

/** What the server's requests and sockets share: its deps and the ticket check keyed once from the token. */
interface DispatchContext {
  deps: DispatchDeps;
  valid: (ticket: string | undefined) => boolean;
}

/**
 * The node's dispatch server (ADR 0182, 0184): the API opens terminals and runs sessions here, with
 * tickets only it can make from the node's token. It listens on the loopback or the tunnel's
 * address, never in public; in the private network (ADR 0213, private-network addendum) on the node's
 * address with TLS 1.3, the hybrid key exchange (ADR 0006) and the certificate the API pinned when the node joined.
 */
export function dispatchServer(deps: DispatchDeps): Server {
  const key = hashNodeToken(deps.token);
  const valid = (ticket: string | undefined) => {
    const node = deps.node();
    return !!ticket && !!node && checkTicket(ticket, key, node);
  };
  const ctx: DispatchContext = { deps, valid };

  // Every line written for a request carries the id the API sent with it (X-Request-Id, ADR 0009).
  const handler = (req: IncomingMessage, res: ServerResponse) =>
    withRequestId(requestIdOf(req), () => {
      void handle(ctx, req, res).catch((err: unknown) => {
        deps.log.error({ err }, "session request failed on the node");
        if (!res.headersSent) send(res, 500, { error: err instanceof Error ? err.message : "failed" });
      });
    });
  // An https server takes requests and upgrades as an http one does.
  const server: Server = deps.tls
    ? (createHttpsServer({ cert: deps.tls.cert, key: deps.tls.key, ...ownTls() }, handler) as unknown as Server)
    : createServer(handler);

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on("upgrade", (req, socket, head) =>
    withRequestId(requestIdOf(req), () => onUpgrade(ctx, wss, req, socket, head)),
  );

  return server;
}

/** A request to the server: the ticket first, then the session list, a new session, or one session's part. */
async function handle(ctx: DispatchContext, req: IncomingMessage, res: ServerResponse) {
  const { deps, valid } = ctx;
  if (!valid(req.headers[TICKET_HEADER] as string | undefined)) return send(res, 401, { error: "invalid ticket" });
  const host = deps.sessions;
  if (!host) return send(res, 404, { error: "this node runs no sessions" });
  const url = new URL(req.url ?? "/", "http://node");
  if (url.pathname === "/v1/sessions" && req.method === "GET") return send(res, 200, { sessions: await host.list() });
  if (url.pathname === "/v1/sessions" && req.method === "POST")
    return send(res, 201, { id: await startSession(host, deps.bridges, await body(req)) });
  const match = SESSION_PATH.exec(url.pathname);
  if (!match) return send(res, 404, { error: "not found" });
  return handleSession(ctx, host, req, res, match);
}

/** A request for one session (its id and part from the path): stop, files, state, Git or exec. */
async function handleSession(
  ctx: DispatchContext,
  host: SessionHost,
  req: IncomingMessage,
  res: ServerResponse,
  match: RegExpExecArray,
) {
  const [, id, part] = match;
  if (!part && req.method === "DELETE") {
    await stopSession(host, ctx.deps.bridges, id!);
    return send(res, 204);
  }
  if (part === "/files" && req.method === "GET") return send(res, 200, { files: await host.readFiles(id!) });
  if (part === "/files" && req.method === "PUT") {
    const { files, removed } = SessionFilesBody.parse(await body(req));
    await host.writeFiles(id!, files, removed);
    return send(res, 204);
  }
  if (part === "/state" && req.method === "POST") {
    const { services } = SessionStateBody.parse(await body(req));
    const state = await host.saveState(id!, services);
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": state.length });
    return res.end(state);
  }
  if (part === "/git-in" && req.method === "POST") return gitIn(host, req, res, id!);
  if (part === "/git-out" && req.method === "POST") return gitOut(host, res, id!);
  if (part === "/exec" && req.method === "POST") {
    const [status, answer] = await sessionExec(host, id!, await body(req));
    return send(res, status, answer);
  }
  return send(res, 404, { error: "not found" });
}

/** Git in the session (ADR 0195): the bundle comes as the body, who commits in the headers. */
async function gitIn(host: SessionHost, req: IncomingMessage, res: ServerResponse, id: string) {
  if (!host.gitIn) return send(res, 404, { error: "this node has no Git in sessions" });
  const bundle = await raw(req, GIT_BUNDLE_LIMIT);
  const header = (name: string) =>
    Buffer.from(String(req.headers[name] ?? ""), "base64url")
      .toString("utf8")
      .slice(0, 200);
  return send(res, 200, {
    result: await host.gitIn(id, bundle.length ? bundle : null, {
      name: header(GIT_NAME_HEADER) || "Learner",
      email: header(GIT_EMAIL_HEADER) || "learner@users.academy",
    }),
  });
}

/** The session's Git as a bundle, or 204 when there is nothing to send. */
async function gitOut(host: SessionHost, res: ServerResponse, id: string) {
  if (!host.gitOut) return send(res, 404, { error: "this node has no Git in sessions" });
  const bundle = await host.gitOut(id);
  if (!bundle) return send(res, 204);
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": bundle.length });
  return res.end(bundle);
}

/** An upgrade: a preview's tunnel (ticket with the upgrade), a terminal or a session's shell (ticket in frame one). */
function onUpgrade(ctx: DispatchContext, wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer) {
  const { deps, valid } = ctx;
  const path = new URL(req.url ?? "/", "http://node").pathname;
  const match = SESSION_PATH.exec(path);
  if (match && match[2] === "/tunnel") {
    // A preview's connection: the ticket comes with the upgrade, and the bytes go through as they are.
    const port = Number(new URL(req.url ?? "/", "http://node").searchParams.get("port"));
    if (!valid(req.headers[TICKET_HEADER] as string | undefined) || !deps.sessions) return socket.destroy();
    const host = deps.sessions;
    return upgrade(wss, req, socket, head, (ws) => {
      host.tunnel(match[1]!, port).then(
        (inner) => {
          const outer = createWebSocketStream(ws);
          pipeline(outer, inner, outer, () => ws.terminate());
        },
        () => ws.close(4404, "no such session or port"),
      );
    });
  }
  if (path !== nodePaths.terminal && !(match && match[2] === "/shell")) return socket.destroy();
  upgrade(wss, req, socket, head, (ws) =>
    path === nodePaths.terminal ? terminal(ctx, ws) : shell(ctx, ws, match![1]!),
  );
}

/** Bridges a terminal: typed input to it, its output back as binary frames, its exit code at the end. */
async function bridge(ctx: DispatchContext, socket: WebSocket, open: () => Promise<TerminalSession>) {
  const { deps } = ctx;
  const fail = (message: string) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ op: "error", message }));
    socket.close(4400, "refused");
  };
  try {
    const session = await openFor(socket, open);
    deps.onBusy?.(1);
    session.onData((chunk) => socket.readyState === socket.OPEN && socket.send(chunk, { binary: true }));
    socket.on("message", (msg: Buffer, isBinary: boolean) => {
      const input = isBinary ? undefined : TerminalNodeFrame.safeParse(safeJson(msg.toString())).data;
      if (input?.op === "input") session.input(input.data);
      else if (input?.op === "kill") session.kill();
    });
    socket.on("close", () => session.kill());
    socket.send(JSON.stringify({ op: "ready" }));
    const code = await session.done;
    deps.onBusy?.(-1);
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify({ op: "exit", code }));
      socket.close(1000, "done");
    }
  } catch (err) {
    deps.log.error({ err }, "terminal failed on the node");
    fail("the terminal could not be started");
  }
}

function firstFrame(socket: WebSocket, then: (data: unknown) => void) {
  const timer = setTimeout(() => socket.close(4401, "no ticket"), OPEN_TIMEOUT_MS);
  socket.once(
    "message",
    AsyncResource.bind((data: Buffer, binary: boolean) => {
      clearTimeout(timer);
      then(binary ? undefined : safeJson(data.toString()));
    }),
  );
}

function terminal(ctx: DispatchContext, socket: WebSocket) {
  const { deps, valid } = ctx;
  firstFrame(socket, (data) => {
    const frame = TerminalOpenFrame.safeParse(data).data;
    if (!frame || !valid(frame.ticket)) return socket.close(4401, "invalid ticket");
    const sandbox = deps.sandbox;
    if (!sandbox.terminal) {
      socket.send(JSON.stringify({ op: "error", message: "this node has no terminals" }));
      return socket.close(4400, "refused");
    }
    void bridge(ctx, socket, () =>
      sandbox.terminal!({ ...frame.request, language: frame.request.language as LabLanguage }),
    );
  });
}

function shell(ctx: DispatchContext, socket: WebSocket, id: string) {
  const { deps, valid } = ctx;
  firstFrame(socket, (data) => {
    const frame = SessionShellFrame.safeParse(data).data;
    if (!frame || !valid(frame.ticket)) return socket.close(4401, "invalid ticket");
    const host = deps.sessions;
    if (!host) return socket.close(4400, "no sessions");
    void bridge(ctx, socket, () => host.shell(id, { cols: frame.cols, rows: frame.rows, command: frame.command }));
  });
}

type SessionBridges = Pick<ModelBridges, "open" | "close">;

/** Starts a session; one with the model bridge gets its bridge (ADR 0003), on a node that has bridges. */
async function startSession(host: SessionHost, bridges: SessionBridges | undefined, raw: unknown): Promise<string> {
  const { state, ...spec } = SessionStartBody.parse(raw);
  if (spec.modelBridge && !bridges) throw new Error("this node has no model bridge");
  await host.start({ ...spec, ...(state ? { state: Buffer.from(state, "base64") } : {}) });
  if (spec.modelBridge) bridges?.open(spec.id);
  return spec.id;
}

/** Stops a session, its model bridge first. */
async function stopSession(host: SessionHost, bridges: SessionBridges | undefined, id: string): Promise<void> {
  bridges?.close(id);
  await host.stop(id);
}

function send(res: ServerResponse, status: number, payload?: unknown) {
  res.writeHead(status, payload === undefined ? {} : { "content-type": "application/json" });
  res.end(payload === undefined ? undefined : JSON.stringify(payload));
}

/** A session's exec: a command line goes to sh, an argument array (ADR 0004) to the program itself, no shell between. */
async function sessionExec(host: SessionHost, id: string, raw: unknown): Promise<[number, unknown]> {
  const parsed = SessionExecBody.safeParse(raw);
  if (!parsed.success) return [400, { error: "not an exec this node runs" }];
  const exec = parsed.data;
  const result =
    "argv" in exec
      ? await host.execArgv(id, exec.argv, exec.timeoutMs)
      : await host.exec(id, exec.command, exec.timeoutMs);
  return [200, { result }];
}

/** A request's body as bytes, up to a limit. */
async function raw(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("the request is too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new Error("the request is too large");
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
