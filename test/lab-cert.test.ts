/**
 * The node's own certificates by the agent's Node (deploy/lab-cert.mjs, ADR 0008): ML-DSA-65 by default, the fields
 * the portal's checkDispatchCert asks for, a TLS 1.3 handshake with X25519MLKEM768 on it, the command line node.sh
 * uses, and the guards: no script or agent file makes an EC or RSA key again, and no lab path allows TLS 1.2.
 */
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer, type TLSSocket } from "node:tls";
import { describe, expect, it } from "vitest";
import { isCaBundle, makeSelfSigned } from "../deploy/lab-cert.mjs";

const root = join(import.meta.dirname, "..");
const script = join(root, "deploy", "lab-cert.mjs");
const dir = () => mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "lab-cert-"));
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

describe("a node's own certificate", () => {
  it("is ML-DSA-65 for the address only, not a CA, for server and client, and checks with its own key", () => {
    const now = new Date("2026-12-11T12:00:00Z");
    const { key, cert } = makeSelfSigned({ alg: "ml-dsa-65", address: "10.1.2.3", days: 90, now });
    const x = new X509Certificate(cert);
    expect(x.publicKey.asymmetricKeyType).toBe("ml-dsa-65");
    expect(x.subjectAltName).toBe("IP Address:10.1.2.3");
    expect(x.subject).toBe("CN=10.1.2.3");
    expect(x.ca).toBe(false);
    expect(x.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1", "1.3.6.1.5.5.7.3.2"]);
    expect(x.verify(x.publicKey)).toBe(true);
    expect(new Date(x.validTo).getTime() - now.getTime()).toBe(90 * 86_400_000);
    expect(key).toMatch(/^-----BEGIN PRIVATE KEY-----/);
  });

  it("can still be P-256 when LAB_DISPATCH_KEY_ALG says so, and refuses anything else", () => {
    const { cert } = makeSelfSigned({ alg: "ec-p256", address: "10.1.2.3", days: 1 });
    expect(new X509Certificate(cert).publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    expect(() => makeSelfSigned({ alg: "rsa" as "ec-p256", address: "10.1.2.3", days: 1 })).toThrow(/key type/);
    expect(() => makeSelfSigned({ alg: "ml-dsa-65", address: "node.example", days: 1 })).toThrow(/IPv4/);
    expect(() => makeSelfSigned({ alg: "ml-dsa-65", address: "10.1.2.3", days: 400 })).toThrow(/days/);
  });

  it("serves TLS 1.3 with X25519MLKEM768, and a client that pins it agrees", async () => {
    const { key, cert } = makeSelfSigned({ alg: "ml-dsa-65", address: "127.0.0.1", days: 1 });
    const tls = { minVersion: "TLSv1.3", ecdhCurve: "X25519MLKEM768" } as const;
    const server = createServer({ key, cert, ...tls }, (s) => s.end("ok"));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    try {
      const seen = await new Promise<{ authorized: boolean; group: string | undefined; peer: string }>((done, fail) => {
        const socket: TLSSocket = connect({ host: "127.0.0.1", port, ca: cert, ...tls }, () => {
          done({
            authorized: socket.authorized,
            group: (socket.getEphemeralKeyInfo() as { name?: string } | null)?.name,
            peer: socket.getPeerX509Certificate()?.publicKey.asymmetricKeyType ?? "",
          });
          socket.end();
        });
        socket.on("error", fail);
      });
      expect(seen).toEqual({ authorized: true, group: "X25519MLKEM768", peer: "ml-dsa-65" });
    } finally {
      server.close();
    }
  });

  it("works from the command line the way node.sh calls it", () => {
    const d = dir();
    const [k, c] = [join(d, "k.pem"), join(d, "c.pem")];
    expect(run("make", "ml-dsa-65", "10.1.2.3", "90", k, c).status).toBe(0);
    const fp = run("fingerprint", c);
    expect(fp.stdout.trim()).toBe(new X509Certificate(readFileSync(c)).fingerprint256.replace(/:/g, "").toLowerCase());
    expect(fp.stdout.trim()).toMatch(/^[0-9a-f]{64}$/);
    // A server's certificate isn't a lab CA.
    expect(run("check-ca", c).status).toBe(1);
    expect(run("make", "ml-dsa-65", "nowhere", "90", k, c).stderr).toContain("lab-cert: not an IPv4 address");
  });
});

describe("the lab CA check", () => {
  it("takes CA certificates only, without a key", () => {
    const d = dir();
    const made = spawnSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "ed25519",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=lab CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      join(d, "ca.key"),
      "-out",
      join(d, "ca.crt"),
    ]);
    if (made.status !== 0) return; // no openssl here: the CI has one
    const ca = readFileSync(join(d, "ca.crt"), "utf8");
    expect(isCaBundle(ca)).toBe(true);
    expect(isCaBundle(ca + readFileSync(join(d, "ca.key"), "utf8"))).toBe(false);
    writeFileSync(join(d, "bundle.crt"), ca + ca);
    expect(run("check-ca", join(d, "bundle.crt")).status).toBe(0);
  });
});

/** The installer's scripts and the agent's sources: where a key or a TLS minimum could come back. */
function labFiles(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  const add = (dir: string, test: (n: string) => boolean) => {
    for (const name of readdirSync(join(root, dir)).filter(test))
      out.push({ file: `${dir}/${name}`, text: readFileSync(join(root, dir, name), "utf8") });
  };
  add("deploy", (n) => /\.(sh|mjs)$/.test(n));
  add("src/agent", (n) => n.endsWith(".ts"));
  add(".", (n) => n === "install.sh");
  return out;
}

describe("the post-quantum guards of the lab paths (ADR 0008)", () => {
  it("never make an EC or RSA key in the node's scripts or the agent, except as the named fallback", () => {
    // deploy/host-probe/ is the portal's copy of the host probe: it waits for a node_exporter that reads ML-DSA.
    const keys = /-newkey (ec|rsa)|ecparam|genrsa|ec_paramgen_curve|genpkey[^\n]*-algorithm (EC|RSA)/i;
    const stray = labFiles()
      .filter((f) => f.file !== "deploy/lab-cert.mjs")
      .filter((f) => keys.test(f.text))
      .map((f) => f.file);
    expect(stray).toEqual([]);
    expect(readFileSync(script, "utf8")).toContain('export const KEY_ALGS = ["ml-dsa-65", "ec-p256"];');
    expect(readFileSync(join(root, "src/agent/config.ts"), "utf8")).toContain(
      'dispatchKeyAlg: parsed.LAB_DISPATCH_KEY_ALG ?? "ml-dsa-65"',
    );
  });

  it("never allow TLS 1.2 on a lab path", () => {
    const old = /TLSv1(\.[012])?["']|TLSv1_2|tls1_2|minVersion: ["']TLSv1\.[0-2]/;
    expect(
      labFiles()
        .filter((f) => old.test(f.text))
        .map((f) => f.file),
    ).toEqual([]);
  });
});
