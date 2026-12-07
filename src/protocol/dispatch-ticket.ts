import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Tickets the API hands a node's dispatch server when it opens a terminal there (ADR 0182). They are
 * keyed with the hash of the node's token: the API keeps only that hash, the node computes it from
 * its token, and nobody else in the tunnel can make one.
 */

const TICKET_SECONDS = 60;

/** The stored form of a node's token, and the key of its tickets. */
export const hashNodeToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** A new node token: shown once when the node is registered. */
export const newNodeToken = () => `ln_${randomBytes(32).toString("base64url")}`;

const sign = (key: string, body: string) => createHmac("sha256", key).update(body).digest("base64url");

export function makeTicket(tokenHash: string, node: string, now = Date.now()): string {
  const body = Buffer.from(
    JSON.stringify({ node, exp: Math.floor(now / 1000) + TICKET_SECONDS, nonce: randomBytes(9).toString("base64url") }),
  ).toString("base64url");
  return `${body}.${sign(tokenHash, body)}`;
}

/** True when the ticket was made for this node with its key and hasn't expired. */
export function checkTicket(ticket: string, tokenHash: string, node: string, now = Date.now()): boolean {
  const [body, mac] = ticket.split(".");
  if (!body || !mac) return false;
  const expected = Buffer.from(sign(tokenHash, body));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { node?: unknown; exp?: unknown };
    return claims.node === node && typeof claims.exp === "number" && claims.exp * 1000 > now;
  } catch {
    return false;
  }
}
