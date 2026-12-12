// A lab node's own certificates, made with the agent's Node (26, OpenSSL 3.5) and not the system's openssl (ADR 0008):
// the openssl of Debian 12 or Ubuntu 24 (3.0) can't make or read an ML-DSA key. Node can make the key and sign, but
// has no way to write a certificate, so this file writes the few DER structures of one (RFC 5280; ML-DSA: RFC 9881).
//
//   node lab-cert.mjs make <ml-dsa-65|ec-p256> <address> <days> <key file> <certificate file>
//   node lab-cert.mjs fingerprint <certificate file>      the SHA-256 of the certificate, lower-case hex
//   node lab-cert.mjs check-ca <file>                     exit 0 when the file is one to four CA certificates
//
// deploy/node.sh runs it for the dispatch server's certificate, the pairing's fingerprint and the lab CA the pairing
// brought; the agent's rotation (src/agent/cert-rotation.ts) imports makeSelfSigned. Nothing here reaches a network.
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The key types a node's certificate may have; ML-DSA-65 is the default since post-quantum stage 3 (ADR 0008). */
export const KEY_ALGS = ["ml-dsa-65", "ec-p256"];

/** One DER element: its tag, its length and its content. */
function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const n = body.length;
  let len;
  if (n < 0x80) len = Buffer.from([n]);
  else {
    const bytes = [];
    for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
    len = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), len, body]);
}

const seq = (...parts) => der(0x30, ...parts);
const set = (...parts) => der(0x31, ...parts);
const octets = (buf) => der(0x04, buf);
const TRUE = Buffer.from([0x01, 0x01, 0xff]);

/** An object identifier from its dotted form. */
function oid(dotted) {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const out = [40 * a + b];
  for (const v of rest) {
    const groups = [v & 0x7f];
    for (let x = Math.floor(v / 128); x > 0; x = Math.floor(x / 128)) groups.unshift((x & 0x7f) | 0x80);
    out.push(...groups);
  }
  return der(0x06, Buffer.from(out));
}

/** A time as UTCTime (until 2049) or GeneralizedTime, to the second (RFC 5280 4.1.2.5). */
function time(date) {
  const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return date.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(`${iso.slice(2)}Z`)) : der(0x18, Buffer.from(`${iso}Z`));
}

/** A name with only its common name. */
const name = (cn) => seq(set(seq(oid("2.5.4.3"), der(0x0c, Buffer.from(cn, "utf8")))));

/** An extension: its OID, whether it is critical, its value. */
const extension = (id, critical, value) => seq(oid(id), ...(critical ? [TRUE] : []), octets(value));

/** The four bytes of an IPv4 address, or null. */
function ipv4(address) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!m) return null;
  const bytes = m.slice(1).map(Number);
  return bytes.every((b) => b <= 255) ? Buffer.from(bytes) : null;
}

/** The new key and how it signs: ML-DSA-65 pure (no hash, empty context) or ECDSA P-256 with SHA-256. */
function keyOf(alg) {
  if (alg === "ml-dsa-65") {
    const { publicKey, privateKey } = generateKeyPairSync("ml-dsa-65");
    return {
      publicKey,
      privateKey,
      sigAlg: seq(oid("2.16.840.1.101.3.4.3.18")),
      sign: (tbs) => sign(null, tbs, privateKey),
    };
  }
  if (alg === "ec-p256") {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    return {
      publicKey,
      privateKey,
      sigAlg: seq(oid("1.2.840.10045.4.3.2")),
      sign: (tbs) => sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" }),
    };
  }
  throw new Error(`the key type is ${KEY_ALGS.join(" or ")}, not ${alg}`);
}

/**
 * A new key and a self-signed certificate for one IPv4 address only (its common name and its only subject alternative
 * name), not a CA, for TLS servers and clients, valid from a minute ago for `days` days. Returns both as PEM.
 */
export function makeSelfSigned({ alg, address, days, now = new Date() }) {
  const ip = ipv4(address);
  if (!ip) throw new Error(`not an IPv4 address: ${address}`);
  if (!Number.isInteger(days) || days < 1 || days > 398) throw new Error(`days must be 1 to 398, not ${days}`);
  const key = keyOf(alg);
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive and 16 bytes long
  const from = new Date(now.getTime() - 60_000);
  const until = new Date(now.getTime() + days * 86_400_000);
  const extensions = seq(
    extension("2.5.29.17", false, seq(der(0x87, ip))),
    extension("2.5.29.19", true, seq()),
    extension("2.5.29.15", true, der(0x03, Buffer.from([0x07, 0x80]))),
    extension("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"), oid("1.3.6.1.5.5.7.3.2"))),
    extension(
      "2.5.29.14",
      false,
      octets(
        createHash("sha1")
          .update(key.publicKey.export({ type: "spki", format: "der" }))
          .digest(),
      ),
    ),
  );
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([0x02]))),
    der(0x02, serial),
    key.sigAlg,
    name(address),
    seq(time(from), time(until)),
    name(address),
    key.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, extensions),
  );
  const signature = key.sign(tbs);
  const cert = seq(tbs, key.sigAlg, der(0x03, Buffer.from([0]), signature));
  const lines = cert
    .toString("base64")
    .match(/.{1,64}/g)
    .join("\n");
  const pem = `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`;
  const made = new X509Certificate(pem);
  if (!made.verify(key.publicKey) || made.checkIP(address) !== address)
    throw new Error("the made certificate doesn't check");
  return { key: key.privateKey.export({ type: "pkcs8", format: "pem" }), cert: pem };
}

/** Writes a new key and certificate beside their files, then moves them in (the key readable by root only). */
export function writeSelfSigned(alg, address, days, keyFile, certFile) {
  const { key, cert } = makeSelfSigned({ alg, address, days });
  try {
    writeFileSync(`${keyFile}.tmp`, key, { mode: 0o600 });
    writeFileSync(`${certFile}.tmp`, cert, { mode: 0o644 });
    renameSync(`${keyFile}.tmp`, keyFile);
    renameSync(`${certFile}.tmp`, certFile);
  } finally {
    rmSync(`${keyFile}.tmp`, { force: true });
    rmSync(`${certFile}.tmp`, { force: true });
  }
}

/** Whether a PEM text is one to four CA certificates and nothing else (no key). */
export function isCaBundle(text) {
  const pem = text.replace(/\r\n/g, "\n");
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (/PRIVATE KEY/.test(pem) || !blocks.length || blocks.length > 4) return false;
  try {
    return blocks.every((b) => new X509Certificate(b).ca);
  } catch {
    return false;
  }
}

/** The command line: make, fingerprint or check-ca; a failure exits 1 with the reason. */
function cli(args) {
  const [what, ...rest] = args;
  if (what === "make" && rest.length === 5) {
    const [alg, address, days, keyFile, certFile] = rest;
    writeSelfSigned(alg, address, Number(days), keyFile, certFile);
    return;
  }
  if (what === "fingerprint" && rest.length === 1) {
    process.stdout.write(
      `${new X509Certificate(readFileSync(rest[0])).fingerprint256.replace(/:/g, "").toLowerCase()}\n`,
    );
    return;
  }
  if (what === "check-ca" && rest.length === 1) {
    if (!isCaBundle(readFileSync(rest[0], "utf8"))) throw new Error("not one to four CA certificates (alone)");
    return;
  }
  throw new Error(
    "usage: lab-cert.mjs make <alg> <address> <days> <key> <cert> | fingerprint <cert> | check-ca <file>",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    cli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`lab-cert: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
