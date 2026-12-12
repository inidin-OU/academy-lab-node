/**
 * The agent's TLS settings in one place (ADR 0006, post-quantum): TLS 1.3 only, and the key exchange pinned to
 * the hybrid X25519MLKEM768, so a connection recorded today can't be opened later with a quantum computer. Every
 * TLS client and server of the agent takes its options from here; test/tls-groups.test.ts rejects any other.
 */
import type { ClientRequest } from "node:http";

/** The hybrid group alone: for the dispatch server, whose callers run the same Node. */
export const OWN_GROUPS = "X25519MLKEM768";
/** The portal's door: the hybrid first, X25519 for a portal whose nginx has an OpenSSL older than 3.5. */
export const DOOR_GROUPS = "X25519MLKEM768:X25519";
/** The hybrid group first, X25519, P-256 and P-384 as the fallback (Microsoft (sign-in, Graph, SharePoint, Azure AI), OVHcloud's KMS and others offer only the NIST curves): for hosts with a public certificate we don't run. */
export const PUBLIC_GROUPS = "X25519MLKEM768:X25519:P-256:P-384";

/** The options a TLS connection or server of the agent takes. */
export interface TlsGroupOptions {
  minVersion: "TLSv1.3";
  ecdhCurve: string;
}

/** TLS 1.3 towards the portal's door (trusted through the lab CA): the hybrid wherever the portal has it. */
export function doorTls(): TlsGroupOptions {
  return { minVersion: "TLSv1.3", ecdhCurve: DOOR_GROUPS };
}

/** TLS 1.3 with the hybrid group only: the agent's dispatch server and its callers. */
export function ownTls(): TlsGroupOptions {
  return { minVersion: "TLSv1.3", ecdhCurve: OWN_GROUPS };
}

/** TLS 1.3 with the hybrid group first: towards a host trusted through the system's CAs (the tunnel's hub name). */
export function publicTls(): TlsGroupOptions {
  return { minVersion: "TLSv1.3", ecdhCurve: PUBLIC_GROUPS };
}

/**
 * The handshakes the agent made (the post-quantum overview): per host and agreed group, how many and when. Kept
 * in memory only; every heartbeat takes them to the portal, which shows them in the console.
 */
export interface HandshakeRecord {
  host: string;
  group: string;
  count: number;
  firstSeen: Date;
  lastSeen: Date;
}

/** Hosts and groups kept between two heartbeats at most; past that the one seen longest ago goes. */
const MAX_HANDSHAKES = 500;
const handshakes = new Map<string, HandshakeRecord>();

/** Counts one finished handshake with `host` on `group`. */
export function recordHandshake(host: string, group: string, at = new Date()): void {
  const key = `${host}\n${group}`;
  const seen = handshakes.get(key);
  if (seen) {
    seen.count += 1;
    seen.lastSeen = at;
    // Map order is insertion order: moving the key to the end keeps the oldest first.
    handshakes.delete(key);
    handshakes.set(key, seen);
    return;
  }
  handshakes.set(key, { host, group, count: 1, firstSeen: at, lastSeen: at });
  const oldest = handshakes.keys().next().value;
  if (handshakes.size > MAX_HANDSHAKES && oldest !== undefined) handshakes.delete(oldest);
}

/** Returns the recorded handshakes, the most recent first, and forgets them; past `limit` the rest stay for next time. */
export function takeHandshakes(limit = Infinity): HandshakeRecord[] {
  const taken = [...handshakes.entries()].reverse().slice(0, limit);
  for (const [key] of taken) handshakes.delete(key);
  return taken.map(([, record]) => record);
}

/** The part of a TLS socket read here (no import of node:tls: this file only holds options). */
interface KeyInfoSocket {
  connecting: boolean;
  getEphemeralKeyInfo?: () => { name?: string } | object | null;
  once(event: "secureConnect", listener: () => void): unknown;
}

/** OpenSSL's names of the NIST curves as TLS names them (the portal stores "P-256"). */
const CURVE_NAMES: Record<string, string> = { prime256v1: "P-256", secp384r1: "P-384", secp521r1: "P-521" };

const groupOf = (socket: KeyInfoSocket): string | undefined => {
  const name = (socket.getEphemeralKeyInfo?.() as { name?: string } | null)?.name;
  return name ? (CURVE_NAMES[name] ?? name) : undefined;
};

/**
 * Records the group of the handshake a request's socket makes with `host`. A kept-alive socket, whose
 * handshake is long done, is not counted again.
 */
export function watchHandshake(req: ClientRequest, host: string): void {
  req.once("socket", (raw) => {
    const socket = raw as unknown as KeyInfoSocket;
    // Asking a socket for its key before the handshake crashes the process: a socket that isn't connecting
    // any more is a kept-alive one whose handshake was counted.
    if (typeof socket.getEphemeralKeyInfo !== "function" || !socket.connecting) return;
    socket.once("secureConnect", () => {
      const group = groupOf(socket);
      if (group) recordHandshake(host, group);
    });
  });
}
