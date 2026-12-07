/** Encodes and decodes the multiplexed model-relay channel between the node and its container. */
/**
 * The frames of `academy-relay listen` (ADR 0003; the relay is the portal's infra/lab-images/relay/listen.go,
 * its ADR 0548): one channel, the session's `docker exec`, carries every connection made to the model bridge's
 * port in the session.
 *
 *     type (1 byte) | stream (uint32, big endian) | length (uint32, big endian) | payload
 *
 * HELLO (relay → node, stream 0, "academy-relay/1"), OPEN (relay → node: a new connection), DATA (both ways,
 * 1–65536 bytes), END (relay → node: the client sent all; node → relay: the answer is complete, close after
 * it), RESET (both ways: the connection is gone).
 */
export const FrameType = { hello: 0, open: 1, data: 2, end: 3, reset: 4 } as const;
export type FrameType = (typeof FrameType)[keyof typeof FrameType];

/** Number of bytes occupied by the frame type, stream identifier and payload length. */
export const FRAME_HEADER = 9;
/** Maximum payload bytes allowed in a single model-relay frame. */
export const FRAME_MAX_PAYLOAD = 64 * 1024;
/** Handshake value used by the relay to identify its wire protocol version. */
export const RELAY_HELLO = "academy-relay/1";

/** A decoded control or data message carrying its stream identifier and payload. */
export interface Frame {
  type: FrameType;
  stream: number;
  payload: Buffer;
}

/** One frame; a payload past the limit is split by the caller (sendData). */
export function encodeFrame(type: FrameType, stream: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (payload.length > FRAME_MAX_PAYLOAD) throw new Error(`a frame of ${payload.length} bytes is past the limit`);
  const frame = Buffer.alloc(FRAME_HEADER + payload.length);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(stream, 1);
  frame.writeUInt32BE(payload.length, 5);
  payload.copy(frame, FRAME_HEADER);
  return frame;
}

/** DATA frames for bytes of any length. */
export function dataFrames(stream: number, bytes: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += FRAME_MAX_PAYLOAD)
    frames.push(encodeFrame(FrameType.data, stream, bytes.subarray(at, at + FRAME_MAX_PAYLOAD)));
  return frames;
}

/** Reads frames from the relay's output as it comes; a broken frame throws (the channel is restarted). */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Frame[] {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames: Frame[] = [];
    while (this.buffer.length >= FRAME_HEADER) {
      const type = this.buffer.readUInt8(0);
      const length = this.buffer.readUInt32BE(5);
      if (type > FrameType.reset) throw new Error(`unknown frame type ${type}`);
      if (length > FRAME_MAX_PAYLOAD) throw new Error(`a frame of ${length} bytes is past the limit`);
      if (this.buffer.length < FRAME_HEADER + length) break;
      frames.push({
        type: type as FrameType,
        stream: this.buffer.readUInt32BE(1),
        payload: Buffer.from(this.buffer.subarray(FRAME_HEADER, FRAME_HEADER + length)),
      });
      this.buffer = this.buffer.subarray(FRAME_HEADER + length);
    }
    return frames;
  }
}
