import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { dataFrames, encodeFrame, FrameDecoder, FrameType, RELAY_HELLO } from "../src/agent/relay-frames.js";
import type { RelayChannel } from "../src/sandbox/session-host.js";

/**
 * A stand-in for `academy-relay listen` (the portal's infra/lab-images/relay/listen.go, which has its own tests):
 * a TCP port on the loopback whose connections go out as frames on `stdout` and come back from `stdin`, the way
 * the relay in a session does. Real HTTP clients can then talk to the model bridge.
 */
export interface StandInRelay {
  channel: RelayChannel;
  port: number;
  /** The relay ends, as when its `docker exec` dies. */
  die(): void;
  /** Writes straight into what the node reads from the relay. */
  send(bytes: Buffer): void;
  killed: boolean;
}

export async function standInRelay(): Promise<StandInRelay> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const conns = new Map<number, Socket>();
  let next = 0;
  let ended!: () => void;
  const exited = new Promise<void>((resolve) => (ended = resolve));
  const decoder = new FrameDecoder();
  stdin.on("data", (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) {
      const conn = conns.get(frame.stream);
      if (frame.type === FrameType.data) conn?.write(frame.payload);
      if (frame.type === FrameType.end) conn?.end();
      if (frame.type === FrameType.reset) conn?.destroy();
      if (frame.type !== FrameType.data) conns.delete(frame.stream);
    }
  });
  const server: Server = createServer((sock) => {
    const id = ++next;
    conns.set(id, sock);
    stdout.write(encodeFrame(FrameType.open, id));
    sock.on("data", (d: Buffer) => conns.has(id) && dataFrames(id, d).forEach((f) => stdout.write(f)));
    sock.on("end", () => conns.has(id) && stdout.write(encodeFrame(FrameType.end, id)));
    sock.on("error", () => conns.delete(id) && stdout.write(encodeFrame(FrameType.reset, id)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stdout.write(encodeFrame(FrameType.hello, 0, Buffer.from(RELAY_HELLO)));
  const relay: StandInRelay = {
    port: (server.address() as AddressInfo).port,
    killed: false,
    send: (bytes) => stdout.write(bytes),
    die: () => {
      server.close();
      for (const c of conns.values()) c.destroy();
      stdin.destroy();
      ended();
    },
    channel: {
      stdin,
      stdout,
      kill: () => {
        relay.killed = true;
        relay.die();
      },
      exited,
    },
  };
  return relay;
}
