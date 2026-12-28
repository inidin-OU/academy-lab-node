/**
 * The lab agent's log (ADR 0009): one JSON object per line on stdout, which journald keeps (30 days, the portal's
 * ADR 0666). An error keeps its message (`err`, as before), its code and its stack, trimmed to STACK_MAX; a line
 * written while the dispatch server handles a request carries that request's id (`requestId`), which the API sends
 * as X-Request-Id, so the console can put the node's lines beside the API's for the same request.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage } from "node:http";

/** The levels, most important first; a logger writes its own level and those before it. */
export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;

/** One of LOG_LEVELS: how important a line is, and the setting that says which lines a logger writes. */
export type LogLevel = (typeof LOG_LEVELS)[number];

/** The most characters of a stack a line keeps. */
export const STACK_MAX = 4096;

/** The header that carries a request's id from the API (and nginx before it). */
export const REQUEST_ID_HEADER = "x-request-id";

/** What a request id may look like: nginx's hex, a UUID, or a similar short token. Anything else is left out. */
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The logger the agent's parts take: an object of fields first, the message second. */
export interface JsonLogger {
  error(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
}

/** The request a piece of work belongs to, kept across its awaits. */
const current = new AsyncLocalStorage<{ requestId: string }>();

/** A request's id from its X-Request-Id header, or null when it has none or not one of a usable form. */
export function requestIdOf(req: Pick<IncomingMessage, "headers">): string | null {
  const value = req.headers[REQUEST_ID_HEADER];
  const id = Array.isArray(value) ? value[0] : value;
  return id && REQUEST_ID.test(id) ? id : null;
}

/** Runs `work` with the request's id on every line it logs (none: as it is). */
export function withRequestId<T>(requestId: string | null, work: () => T): T {
  return requestId ? current.run({ requestId }, work) : work();
}

/** An error's fields for the line: its message, its code (or its kind, when it has none) and its trimmed stack. */
export function errorFields(err: Error): { err: string; code?: string; stack?: string } {
  const raw = (err as { code?: unknown }).code;
  const code = typeof raw === "string" || typeof raw === "number" ? String(raw) : err.name !== "Error" ? err.name : "";
  const stack = typeof err.stack === "string" ? err.stack.slice(0, STACK_MAX) : "";
  return { err: err.message, ...(code ? { code } : {}), ...(stack ? { stack } : {}) };
}

/**
 * A logger that writes lines at `level` and above with `out` (console.log by default). Each line: level, time, msg,
 * the fields given, the request's id when the line is written for a request (a field `requestId` given wins), and
 * for an `err` that is an Error its message, code and stack.
 */
export function jsonLogger(level: LogLevel, out: (line: string) => void = console.log): JsonLogger {
  const write = (at: LogLevel) => (obj: unknown, msg?: string) => {
    if (LOG_LEVELS.indexOf(at) > LOG_LEVELS.indexOf(level)) return;
    const fields = (obj && typeof obj === "object" ? obj : { value: obj }) as Record<string, unknown>;
    const err = fields.err instanceof Error ? errorFields(fields.err) : {};
    const request = current.getStore();
    out(
      JSON.stringify({
        level: at,
        time: new Date().toISOString(),
        msg,
        ...(request ? { requestId: request.requestId } : {}),
        ...fields,
        ...err,
      }),
    );
  };
  return { error: write("error"), warn: write("warn"), info: write("info") };
}
