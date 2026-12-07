import { describe, expect, it, vi } from "vitest";
import { BridgeProblem, RequestReader } from "../src/agent/http-request.js";
import { errorAnswer } from "../src/agent/model-bridge.js";
import { dataFrames, encodeFrame, FrameDecoder, FrameType, FRAME_MAX_PAYLOAD } from "../src/agent/relay-frames.js";

/** The model bridge's parts (ADR 0003): the relay's frames and the request reader. */

describe("the relay's frames", () => {
  it("are read back however the bytes are cut", () => {
    const bytes = Buffer.concat([
      encodeFrame(FrameType.hello, 0, Buffer.from("academy-relay/1")),
      encodeFrame(FrameType.open, 7),
      ...dataFrames(7, Buffer.alloc(FRAME_MAX_PAYLOAD + 10, 1)),
      encodeFrame(FrameType.end, 7),
    ]);
    const decoder = new FrameDecoder();
    const frames = [];
    for (let at = 0; at < bytes.length; at += 1000) frames.push(...decoder.push(bytes.subarray(at, at + 1000)));
    expect(frames.map((f) => [f.type, f.stream, f.payload.length])).toEqual([
      [FrameType.hello, 0, 15],
      [FrameType.open, 7, 0],
      [FrameType.data, 7, FRAME_MAX_PAYLOAD],
      [FrameType.data, 7, 10],
      [FrameType.end, 7, 0],
    ]);
  });

  it("refuse a frame past the limit or of an unknown type", () => {
    const long = encodeFrame(FrameType.data, 1, Buffer.alloc(1));
    long.writeUInt32BE(FRAME_MAX_PAYLOAD + 1, 5);
    expect(() => new FrameDecoder().push(long)).toThrow(/past the limit/);
    expect(() => new FrameDecoder().push(Buffer.from([9, 0, 0, 0, 1, 0, 0, 0, 0]))).toThrow(/unknown frame type/);
    expect(() => encodeFrame(FrameType.data, 1, Buffer.alloc(FRAME_MAX_PAYLOAD + 1))).toThrow(/past the limit/);
  });
});

describe("a request to the bridge", () => {
  const head = "POST /v1/chat/completions?x=1 HTTP/1.1\r\nHost: lab\r\nContent-Type: application/json\r\n";

  it("is complete once its body by Content-Length came, in any pieces", () => {
    const reader = new RequestReader(100);
    expect(reader.push(Buffer.from(`${head}Content-Length: 4\r\n\r\n{}`))).toBeNull();
    expect(reader.push(Buffer.from("[]"))).toEqual({
      method: "POST",
      path: "/v1/chat/completions",
      headers: { host: "lab", "content-type": "application/json", "content-length": "4" },
      body: Buffer.from("{}[]"),
    });
  });

  it("reads a chunked body with extensions and trailers", () => {
    const reader = new RequestReader(100);
    const request = reader.push(
      Buffer.from(`${head}Transfer-Encoding: chunked\r\n\r\n3;x=y\r\nabc\r\n2\r\nde\r\n0\r\nX-Trailer: 1\r\n\r\n`),
    );
    expect(request?.body.toString()).toBe("abcde");
  });

  it("keeps its place across individual bytes of the header, chunks and closing trailers", () => {
    const reader = new RequestReader(100);
    const input = Buffer.from(
      `${head}Transfer-Encoding: chunked\r\n\r\n2\r\nHi\r\n3;note=a\r\nBye\r\n0\r\nNote: ok\r\n\r\n`,
    );
    for (const byte of input.subarray(0, -1)) expect(reader.push(Buffer.from([byte]))).toBeNull();
    expect(reader.push(input.subarray(-1))?.body.toString()).toBe("HiBye");
    expect(reader.end().body.toString()).toBe("HiBye");
  });

  it("asks a waiting client for its body", () => {
    const go = vi.fn();
    new RequestReader(100, go).push(Buffer.from(`${head}Expect: 100-continue\r\nContent-Length: 2\r\n\r\n`));
    expect(go).toHaveBeenCalledOnce();
  });

  it("is a GET without a body once its head came", () => {
    expect(new RequestReader(100).push(Buffer.from("GET /v1/models HTTP/1.1\r\n\r\n"))?.body.length).toBe(0);
  });

  it("counts the complete header including its terminator, independently of body size and fragment boundaries", () => {
    const header = Buffer.from("POST /lesson HTTP/1.1\r\nContent-Length: 2\r\n\r\n");
    const input = Buffer.concat([header, Buffer.from("OK")]);
    const exact = new RequestReader(8, undefined, header.length);
    expect(exact.push(input)?.body.toString()).toBe("OK");
    for (const cut of [0, header.length - 1]) {
      const short = new RequestReader(8, undefined, header.length - 1);
      expect(short.push(input.subarray(0, cut))).toBeNull();
      expect(() => short.push(input.subarray(cut))).toThrow(expect.objectContaining({ status: 431 }));
    }
  });

  const problem = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return err instanceof BridgeProblem ? [err.status, err.code] : err;
    }
    return null;
  };

  it("is refused when broken, cut short or too large", () => {
    expect(problem(() => new RequestReader(100).push(Buffer.from("hello\r\n\r\n")))).toEqual([400, "bad_request"]);
    expect(problem(() => new RequestReader(100).push(Buffer.from(`${head}Content-Length: x\r\n\r\n`)))).toEqual([
      400,
      "bad_request",
    ]);
    expect(problem(() => new RequestReader(100).push(Buffer.from(`${head}Content-Length: 101\r\n\r\n`)))).toEqual([
      413,
      "request_too_large",
    ]);
    expect(problem(() => new RequestReader(100).push(Buffer.alloc(17 * 1024, 65)))).toEqual([431, "bad_request"]);
    const cut = new RequestReader(100);
    cut.push(Buffer.from(`${head}Content-Length: 4\r\n\r\n{}`));
    expect(problem(() => cut.end())).toEqual([400, "bad_request"]);
    expect(problem(() => new RequestReader(100).push(Buffer.from(`${head}Content-Length: 1\r\n\r\nab`)))).toEqual([
      400,
      "bad_request",
    ]);
  });

  it("gets the bridge's own answers in the OpenAI error format", () => {
    const answer = errorAnswer(413, "request_too_large", "too large").toString();
    expect(answer).toMatch(/^HTTP\/1\.1 413 \S/);
    expect(answer).toContain("connection: close\r\n");
    expect(JSON.parse(answer.split("\r\n\r\n")[1]!)).toEqual({
      error: { message: "too large", type: "invalid_request_error", code: "request_too_large" },
    });
  });
});
