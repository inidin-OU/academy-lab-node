/**
 * The node's side of the certificate rotation in the private network (ADR 0007 here; the portal's ADR 0617,
 * post-quantum stage 2). Every hour, over the one channel authenticated both ways (the door with the lab CA it
 * trusts now, and the node's own token):
 *
 *   - the lab CAs: the node fetches the CAs the door's certificate may be signed by and keeps them in its CA file, so
 *     a new lab CA reaches it before the door switches to it;
 *   - its dispatch certificate (90 days): with 30 days left, or when LAB_DISPATCH_KEY_ALG is set and names another key
 *     type, the node makes a new key and certificate beside the old ones (<file>.next), hands the certificate to the
 *     API, which pins it, and only then switches its dispatch server over. A failed hand-in keeps the old one; the next
 *     round hands in the same new one again. New ones are ML-DSA-65 (ADR 0008, post-quantum stage 3), made with the
 *     agent's own Node (deploy/lab-cert.mjs), never the system's openssl, which can't make ML-DSA everywhere.
 *
 * The private key never leaves this server. A portal from before (404) is left alone: the node keeps what it has.
 */
import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { writeSelfSigned } from "../../deploy/lab-cert.mjs";
import { nodePaths, TrustResponse } from "../protocol/node-protocol.js";

const DAY = 86_400_000;
/** A dispatch certificate's lifetime, in days (at most 90, post-quantum plan section 3.1). */
export const DISPATCH_DAYS = 90;
/** With this many days left the node makes and hands in the next dispatch certificate. */
export const RENEW_DAYS = 30;
/** How often the node looks. */
export const ROTATION_EVERY_MS = 3600_000;

/** The key types a dispatch certificate may have, by LAB_DISPATCH_KEY_ALG. */
export type KeyAlg = "ec-p256" | "ml-dsa-65";

/** What the rotation needs: the API, the node's files, and what to do with a new CA or certificate. */
export interface RotationDeps {
  apiUrl: string;
  token: string;
  apiFetch: typeof fetch;
  /** The lab CA file (LAB_AGENT_API_CA); null: no door (a tunnel node), nothing to fetch. */
  caFile: string | null;
  onCa: (pem: string) => void;
  /** The dispatch server's files; null: no TLS (loopback, tunnel), nothing to renew. */
  tls: { certFile: string; keyFile: string } | null;
  /** The node's private address: the certificate's only name. */
  address: string;
  keyAlg: KeyAlg;
  /** Whether LAB_DISPATCH_KEY_ALG was set: only then does another key type make the served certificate due. */
  keyAlgSet?: boolean;
  onCert: (pem: { cert: string; key: string }) => void;
  log: { info(o: object, m: string): void; warn(o: object, m: string): void };
  /** Makes a key and a self-signed certificate (nodeCert); tests give their own. */
  makeCert?: (alg: KeyAlg, address: string, keyFile: string, certFile: string) => Promise<void>;
  now?: () => Date;
}

/** The CA certificates in a PEM text: one to four, each a CA, no key. Null when it is anything else. */
export function caBundle(text: string): string | null {
  const pem = text.replace(/\r\n/g, "\n");
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (/PRIVATE KEY/.test(pem) || !blocks.length || blocks.length > 4) return null;
  try {
    if (blocks.some((b) => !new X509Certificate(b).ca)) return null;
  } catch {
    return null;
  }
  return `${blocks.join("\n")}\n`;
}

/** The lab CAs from the API, kept in the CA file when they changed (written beside, then moved). */
export async function refreshTrust(deps: RotationDeps): Promise<"kept" | "changed" | "none"> {
  if (!deps.caFile) return "none";
  const res = await deps.apiFetch(`${deps.apiUrl}${nodePaths.trust}`, {
    headers: { authorization: `Bearer ${deps.token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return "none";
  if (res.status !== 200) throw new Error(`the lab CAs could not be fetched (${res.status})`);
  const ca = caBundle(TrustResponse.parse(await res.json()).ca);
  if (!ca) throw new Error("the API's lab CAs aren't CA certificates alone: kept the ones before");
  const before = existsSync(deps.caFile) ? readFileSync(deps.caFile, "utf8").replace(/\r\n/g, "\n") : "";
  if (before === ca) return "kept";
  writeFileSync(`${deps.caFile}.new`, ca, { mode: 0o644 });
  renameSync(`${deps.caFile}.new`, deps.caFile);
  deps.onCa(ca);
  deps.log.info({ cas: (ca.match(/BEGIN CERTIFICATE/g) ?? []).length }, "lab CAs from the portal kept (rotation)");
  return "changed";
}

/** The key type of a certificate, in LAB_DISPATCH_KEY_ALG's words. */
function keyAlgOf(cert: X509Certificate): string {
  const key = cert.publicKey;
  return key.asymmetricKeyType === "ec" ? "ec-p256" : String(key.asymmetricKeyType);
}

/** Whether the served certificate is due: 30 days left or less, or (`keyAlgSet`) another key type than wanted. */
export function due(pem: string, alg: KeyAlg, now: Date, keyAlgSet = false): boolean {
  const cert = new X509Certificate(pem);
  return new Date(cert.validTo).getTime() - now.getTime() < RENEW_DAYS * DAY || (keyAlgSet && keyAlgOf(cert) !== alg);
}

/** A key of the type and a self-signed certificate for the address only, by the agent's Node (deploy/lab-cert.mjs). */
export async function nodeCert(alg: KeyAlg, address: string, keyFile: string, certFile: string): Promise<void> {
  writeSelfSigned(alg, address, DISPATCH_DAYS, keyFile, certFile);
}

/**
 * The dispatch certificate's round: the one made before and not yet handed in first, else a new one when due; the
 * API pins it, then the files move and the server switches. Returns what happened.
 */
export async function renewDispatchCert(deps: RotationDeps): Promise<"none" | "kept" | "renewed" | "refused"> {
  if (!deps.tls) return "none";
  const { certFile, keyFile } = deps.tls;
  const next = { cert: `${certFile}.next`, key: `${keyFile}.next` };
  if (!existsSync(next.cert) || !existsSync(next.key)) {
    if (!due(readFileSync(certFile, "utf8"), deps.keyAlg, deps.now?.() ?? new Date(), deps.keyAlgSet)) return "kept";
    rmSync(next.cert, { force: true });
    await (deps.makeCert ?? nodeCert)(deps.keyAlg, deps.address, next.key, next.cert);
  }
  const cert = readFileSync(next.cert, "utf8");
  const res = await deps.apiFetch(`${deps.apiUrl}${nodePaths.dispatchCert}`, {
    method: "POST",
    headers: { authorization: `Bearer ${deps.token}`, "content-type": "application/json" },
    body: JSON.stringify({ cert }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) {
    // A portal from before: no rotation there; the new files go, the old certificate stays.
    rmSync(next.cert, { force: true });
    rmSync(next.key, { force: true });
    return "none";
  }
  if (res.status !== 204) {
    deps.log.warn(
      { status: res.status, answer: (await res.text()).slice(0, 300) },
      "the portal refused the next dispatch certificate",
    );
    return "refused";
  }
  renameSync(next.key, keyFile);
  renameSync(next.cert, certFile);
  deps.onCert({ cert, key: readFileSync(keyFile, "utf8") });
  deps.log.info({ until: new X509Certificate(cert).validTo }, "dispatch certificate renewed and pinned by the portal");
  return "renewed";
}

/** Both rounds now and every hour; a failing one is logged and tried again in the next round. */
export function startRotation(deps: RotationDeps): () => void {
  const round = async () => {
    await refreshTrust(deps).catch((err: unknown) => deps.log.warn({ err }, "lab CAs: not fetched this round"));
    await renewDispatchCert(deps).catch((err: unknown) =>
      deps.log.warn({ err }, "dispatch certificate: not renewed this round"),
    );
  };
  void round();
  const timer = setInterval(() => void round(), ROTATION_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
