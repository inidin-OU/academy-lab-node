// Incremental HTTP decoding for the model bridge's framed relay channel.
/**
 * A request to the model bridge, read from the bytes a client in the session sent (ADR 0003): HTTP/1.1 with a
 * body by Content-Length or chunked. One request per connection; the bridge answers with `connection: close`.
 */
export interface BridgeRequest {
  method: string;
  /** The path without its query. */
  path: string;
  /** Lower-case names; a repeated header keeps its last value. */
  headers: Record<string, string>;
  body: Buffer;
}

/** A request the bridge answers itself, in the OpenAI error format. */
export class BridgeProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const CHUNK_OVERHEAD = 64 * 1024;
const HEAD_LIMIT = 16 * 1024;
const HEAD_END = Buffer.from("\r\n\r\n");
const REQUEST_LINE = /^([A-Z]{1,16}) (\S{1,2048}) HTTP\/1\.[01]$/;

interface Head {
  method: string;
  path: string;
  headers: Record<string, string>;
  /** Where the body starts in the bytes read so far. */
  bodyAt: number;
  length: number | null;
  chunked: boolean;
}

/** Incrementally reads one HTTP request. Storage grows geometrically and delimiter searches resume at the last fragment. */
export class RequestReader {
  private storage: Buffer = Buffer.alloc(0);
  private used = 0;
  private searchFrom = 0;
  private head: Head | null = null;
  private chunks: ChunkedBody | null = null;
  private complete: BridgeRequest | null = null;

  /** The continue callback tells a client waiting for 100 Continue that it may now send its body. */
  constructor(
    private readonly limit: number,
    private readonly onContinue?: () => void,
    private readonly headLimit = HEAD_LIMIT,
  ) {}

  /** Takes the next bytes and returns the request as soon as its final byte is available. */
  push(chunk: Buffer): BridgeRequest | null {
    if (this.complete) {
      if (chunk.length) throw new BridgeProblem(400, "bad_request", "one request per connection");
      return this.complete;
    }
    const bytes = this.append(chunk);
    if (!this.head) {
      const end = bytes.indexOf(HEAD_END, this.searchFrom);
      const headBytes = end < 0 ? bytes.length : end + HEAD_END.length;
      if (headBytes > this.headLimit) throw new BridgeProblem(431, "bad_request", "the request's head is too large");
      if (end < 0) {
        this.searchFrom = Math.max(0, bytes.length - HEAD_END.length + 1);
        return null;
      }
      this.head = parseHead(bytes.toString("latin1", 0, end), headBytes, this.limit);
      if (this.head.chunked) this.chunks = new ChunkedBody(this.limit);
      if (this.head.headers.expect?.toLowerCase() === "100-continue") this.onContinue?.();
    }
    const body = bytes.subarray(this.head.bodyAt);
    if (body.length > this.limit + (this.chunks ? CHUNK_OVERHEAD : 0)) throw tooLarge(this.limit);
    const complete = this.chunks ? this.chunks.read(body) : fixed(body, this.head.length ?? 0);
    if (complete)
      this.complete = { method: this.head.method, path: this.head.path, headers: this.head.headers, body: complete };
    return this.complete;
  }

  private append(chunk: Buffer): Buffer {
    const needed = this.used + chunk.length;
    const maximum = this.limit + CHUNK_OVERHEAD + this.headLimit;
    if (needed > maximum) throw tooLarge(this.limit);
    if (needed > this.storage.length) {
      const capacity = Math.min(maximum, Math.max(needed, this.storage.length * 2, 256));
      const next = Buffer.allocUnsafe(capacity);
      this.storage.copy(next, 0, 0, this.used);
      this.storage = next;
    }
    chunk.copy(this.storage, this.used);
    this.used = needed;
    return this.storage.subarray(0, this.used);
  }

  /** Ends the request or reports an incomplete final fragment. */
  end(): BridgeRequest {
    if (!this.complete) throw new BridgeProblem(400, "bad_request", "the request ended before it was complete");
    return this.complete;
  }
}

function fixed(body: Buffer, length: number): Buffer | null {
  if (body.length < length) return null;
  if (body.length > length) throw new BridgeProblem(400, "bad_request", "one request per connection");
  return body;
}

const tooLarge = (limit: number) =>
  new BridgeProblem(413, "request_too_large", `a request to the model may have at most ${limit} bytes`);

function parseHead(text: string, bodyAt: number, limit: number): Head {
  const [line, ...rest] = text.split("\r\n");
  const [, method, target] = REQUEST_LINE.exec(line ?? "") ?? [];
  if (!method || !target) throw new BridgeProblem(400, "bad_request", "not an HTTP/1.1 request");
  const headers: Record<string, string> = {};
  for (const field of rest) {
    const colon = field.indexOf(":");
    if (colon <= 0) throw new BridgeProblem(400, "bad_request", "a header line without a name");
    headers[field.slice(0, colon).trim().toLowerCase()] = field.slice(colon + 1).trim();
  }
  const chunked = /(^|,)\s*chunked\s*$/i.test(headers["transfer-encoding"] ?? "");
  const declared = headers["content-length"];
  if (declared !== undefined && !/^\d{1,10}$/.test(declared))
    throw new BridgeProblem(400, "bad_request", "Content-Length is not a number");
  const length = declared === undefined || chunked ? null : Number(declared);
  if (length !== null && length > limit) throw tooLarge(limit);
  return { method, path: target.replace(/\?.*$/, ""), headers, bodyAt, length, chunked };
}

/** Reads chunk lengths and trailers once, compacting complete payloads into the already consumed bytes. */
class ChunkedBody {
  private cursor = 0;
  private searchFrom = 0;
  private decoded = 0;
  private remaining: number | null = null;
  private trailers = false;

  constructor(private readonly limit: number) {}

  read(bytes: Buffer): Buffer | null {
    while (!this.trailers) {
      if (this.remaining === null) {
        const end = bytes.indexOf("\r\n", this.searchFrom);
        if (end < 0) {
          this.searchFrom = Math.max(this.cursor, bytes.length - 1);
          return null;
        }
        const hex = bytes.toString("latin1", this.cursor, end).replace(/;.*$/, "").trim();
        if (!/^[0-9a-fA-F]{1,8}$/.test(hex)) throw new BridgeProblem(400, "bad_request", "a broken chunk");
        this.remaining = parseInt(hex, 16);
        if (this.remaining > this.limit - this.decoded) throw tooLarge(this.limit);
        this.cursor = end + 2;
        if (this.remaining === 0) {
          this.trailers = true;
          this.searchFrom = end;
          break;
        }
      }
      const end = this.cursor + this.remaining;
      if (bytes.length < end + 2) return null;
      if (bytes[end] !== 13 || bytes[end + 1] !== 10) throw new BridgeProblem(400, "bad_request", "a broken chunk");
      bytes.copy(bytes, this.decoded, this.cursor, end);
      this.decoded += this.remaining;
      this.cursor = end + 2;
      this.searchFrom = this.cursor;
      this.remaining = null;
    }
    if (bytes.indexOf(HEAD_END, this.searchFrom) >= 0) return bytes.subarray(0, this.decoded);
    this.searchFrom = Math.max(this.cursor - 2, bytes.length - HEAD_END.length + 1);
    return null;
  }
}
