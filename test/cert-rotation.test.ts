/**
 * The node's side of the certificate rotation (ADR 0007; the portal's ADR 0617): the lab CAs it fetches with its token
 * and keeps when they changed, and its dispatch certificate, renewed with 30 days left (or for another key type),
 * handed in before the server switches over. The API is a stand-in fetch; the fixtures are made by the real openssl,
 * the node's own certificates by the agent's Node (deploy/lab-cert.mjs, ADR 0008).
 */
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  caBundle,
  due,
  nodeCert,
  refreshTrust,
  renewDispatchCert,
  type RotationDeps,
} from "../src/agent/cert-rotation.js";

const haveOpenssl = spawnSync("openssl", ["version"]).status === 0;
const dir = () => mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rotation-"));

/** A self-signed certificate by openssl: a CA, or a node's for 10.1.2.3 with the given days. */
function cert(where: string, name: string, days: number, ca = false): string {
  const ext = ca
    ? ["-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"]
    : ["-addext", "subjectAltName=IP:10.1.2.3", "-addext", "basicConstraints=critical,CA:FALSE"];
  const made = spawnSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-days",
    String(days),
    "-subj",
    `/CN=${name}`,
    ...ext,
    "-keyout",
    join(where, `${name}.key`),
    "-out",
    join(where, `${name}.crt`),
  ]);
  if (made.status !== 0) throw new Error(`openssl: ${made.stderr}`);
  return readFileSync(join(where, `${name}.crt`), "utf8");
}

/** A stand-in API: answers by path, records what it was sent. */
function api(answers: Record<string, { status: number; body?: unknown }>) {
  const sent: { path: string; body: unknown }[] = [];
  const apiFetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    sent.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null });
    const a = answers[path] ?? { status: 404 };
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status });
  }) as typeof fetch;
  return { apiFetch, sent };
}

/** The rotation's settings for a folder: the CA file and the dispatch files there. */
function deps(where: string, apiFetch: typeof fetch, seen: { ca?: string; cert?: string }): RotationDeps {
  return {
    apiUrl: "https://10.0.0.1:4443",
    token: "ln_test",
    apiFetch,
    caFile: join(where, "lab-ca.crt"),
    onCa: (pem) => (seen.ca = pem),
    tls: { certFile: join(where, "dispatch.crt"), keyFile: join(where, "dispatch.key") },
    address: "10.1.2.3",
    keyAlg: "ec-p256",
    onCert: (pem) => (seen.cert = pem.cert),
    log: { info: () => undefined, warn: () => undefined },
  };
}

describe.skipIf(!haveOpenssl)("the node's certificate rotation", () => {
  it("takes CA certificates alone, one to four, never a key or a server's certificate", () => {
    const d = dir();
    const a = cert(d, "ca-a", 30, true);
    const b = cert(d, "ca-b", 30, true);
    expect(caBundle(`${a}${b}`)?.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
    expect(caBundle(cert(d, "leaf", 30))).toBeNull();
    expect(caBundle(`${a}${readFileSync(join(d, "ca-a.key"), "utf8")}`)).toBeNull();
    expect(caBundle(`${a}${a}${a}${a}${a}`)).toBeNull();
    expect(caBundle("")).toBeNull();
  });

  it("keeps the API's lab CAs when they changed, and nothing else", async () => {
    const d = dir();
    const a = cert(d, "ca-a", 30, true);
    const b = cert(d, "ca-b", 30, true);
    writeFileSync(join(d, "lab-ca.crt"), a);
    const seen: { ca?: string } = {};
    let stand = api({ "/v1/lab-nodes/trust": { status: 200, body: { ca: `${a}${b}` } } });
    expect(await refreshTrust(deps(d, stand.apiFetch, seen))).toBe("changed");
    expect(readFileSync(join(d, "lab-ca.crt"), "utf8").match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
    expect(seen.ca).toBe(readFileSync(join(d, "lab-ca.crt"), "utf8"));
    expect(await refreshTrust(deps(d, stand.apiFetch, seen))).toBe("kept");
    // A server's certificate in the answer: refused, the file stays.
    stand = api({ "/v1/lab-nodes/trust": { status: 200, body: { ca: cert(d, "leaf", 30) } } });
    await expect(refreshTrust(deps(d, stand.apiFetch, seen))).rejects.toThrow(/aren't CA certificates/);
    expect(readFileSync(join(d, "lab-ca.crt"), "utf8").match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
    // A portal from before (404): nothing.
    expect(await refreshTrust(deps(d, api({}).apiFetch, seen))).toBe("none");
  });

  it("knows when the dispatch certificate is due: 30 days left, or another key type when one was set", () => {
    const d = dir();
    const now = new Date();
    expect(due(cert(d, "long", 90), "ec-p256", now)).toBe(false);
    expect(due(cert(d, "short", 20), "ec-p256", now)).toBe(true);
    expect(due(cert(d, "long2", 90), "ml-dsa-65", now, true)).toBe(true);
    // Unset (the default): an existing P-256 certificate keeps working until it is due; then the new one is ML-DSA.
    expect(due(cert(d, "long3", 90), "ml-dsa-65", now)).toBe(false);
  });

  it("hands in a new certificate first, and switches only once the API pinned it", async () => {
    const d = dir();
    writeFileSync(join(d, "dispatch.crt"), cert(d, "old", 20));
    writeFileSync(join(d, "dispatch.key"), readFileSync(join(d, "old.key")));
    const seen: { cert?: string } = {};
    // Refused: the old one stays served, the new one waits beside it.
    let stand = api({ "/v1/lab-nodes/dispatch-cert": { status: 400, body: { error: "no" } } });
    expect(await renewDispatchCert(deps(d, stand.apiFetch, seen))).toBe("refused");
    expect(seen.cert).toBeUndefined();
    const next = readFileSync(join(d, "dispatch.crt.next"), "utf8");
    expect(next).not.toBe(readFileSync(join(d, "dispatch.crt"), "utf8"));
    // The next round hands in the same one; pinned, the files move and the server switches.
    stand = api({ "/v1/lab-nodes/dispatch-cert": { status: 204 } });
    expect(await renewDispatchCert(deps(d, stand.apiFetch, seen))).toBe("renewed");
    expect(stand.sent[0]!.body).toEqual({ cert: next });
    expect(readFileSync(join(d, "dispatch.crt"), "utf8")).toBe(next);
    expect(seen.cert).toBe(next);
    expect(existsSync(join(d, "dispatch.crt.next"))).toBe(false);
    expect(existsSync(join(d, "dispatch.key.next"))).toBe(false);
    // The key never went to the API.
    expect(JSON.stringify(stand.sent)).not.toContain("PRIVATE KEY");
    // Now not due: nothing.
    expect(await renewDispatchCert(deps(d, stand.apiFetch, seen))).toBe("kept");
  });

  it("leaves a portal from before alone: the old certificate stays", async () => {
    const d = dir();
    writeFileSync(join(d, "dispatch.crt"), cert(d, "old", 20));
    writeFileSync(join(d, "dispatch.key"), readFileSync(join(d, "old.key")));
    expect(await renewDispatchCert(deps(d, api({}).apiFetch, {}))).toBe("none");
    expect(existsSync(join(d, "dispatch.crt.next"))).toBe(false);
  });

  it("makes an ML-DSA-65 certificate of 90 days for the address only, with the agent's Node", async () => {
    const d = dir();
    await nodeCert("ml-dsa-65", "10.1.2.3", join(d, "k.pem"), join(d, "c.pem"));
    const made = new X509Certificate(readFileSync(join(d, "c.pem")));
    expect(made.publicKey.asymmetricKeyType).toBe("ml-dsa-65");
    expect(made.subjectAltName).toBe("IP Address:10.1.2.3");
    expect(made.ca).toBe(false);
    expect(readFileSync(join(d, "k.pem"), "utf8")).toContain("BEGIN PRIVATE KEY");
    expect(due(readFileSync(join(d, "c.pem"), "utf8"), "ml-dsa-65", new Date(Date.now() + 59 * 86_400_000))).toBe(
      false,
    );
    expect(due(readFileSync(join(d, "c.pem"), "utf8"), "ml-dsa-65", new Date(Date.now() + 61 * 86_400_000))).toBe(true);
  });
});
