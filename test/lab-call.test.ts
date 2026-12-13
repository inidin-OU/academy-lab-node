import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error -- a plain .mjs of the installer, without types
import { CALL_TLS, call, parseArgs } from "../deploy/lab-call.mjs";
import { makeSelfSigned } from "../deploy/lab-cert.mjs";

/**
 * The installer's calls to the API (ADR 0006): deploy/lab-call.mjs speaks TLS 1.3 with the hybrid key exchange only,
 * so the join's answer (the node's token, the tunnel's preshared key) never travels over X25519 alone.
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const haveOpenssl = spawnSync("openssl", ["version"]).status === 0;
let dir = "";
let cert = "";
let key = "";
beforeAll(() => {
  if (!haveOpenssl) return;
  dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "lab-call-"));
  const made = spawnSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-keyout",
    join(dir, "key.pem"),
    "-out",
    join(dir, "cert.pem"),
  ]);
  if (made.status !== 0) throw new Error(`openssl: ${made.stderr}`);
  cert = readFileSync(join(dir, "cert.pem"), "utf8");
  key = readFileSync(join(dir, "key.pem"), "utf8");
});

/** Runs Node with the arguments: its exit code and what it wrote. */
function run(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (status) => done({ status, stdout, stderr }));
  });
}

/** A door with the given groups that answers with the bearer token and the body it got. */
async function door(ecdhCurve: string, own = { cert, key }) {
  const server = createServer({ ...own, minVersion: "TLSv1.3", ecdhCurve }, (req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => res.end(JSON.stringify({ auth: req.headers.authorization ?? null, body })));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `https://127.0.0.1:${(server.address() as { port: number }).port}/v1/lab-nodes/join`, server };
}

describe("deploy/lab-call.mjs", () => {
  it("pins TLS 1.3 with the hybrid group first, X25519 for a portal without it", () => {
    expect(CALL_TLS).toEqual({ minVersion: "TLSv1.3", ecdhCurve: "X25519MLKEM768:X25519" });
  });

  it("reads its arguments strictly", () => {
    expect(parseArgs(["https://10.0.0.1:4443/x", "--data", "{}", "--ca", "/etc/ca.crt"])).toEqual({
      url: "https://10.0.0.1:4443/x",
      ca: "/etc/ca.crt",
      data: "{}",
      maxTime: 60,
    });
    expect(() => parseArgs(["10.0.0.1"])).toThrow(/URL/);
    expect(() => parseArgs(["https://x/", "--token", "t"])).toThrow(/unknown option/);
  });

  it.skipIf(!haveOpenssl)("posts with the token from the environment to a door with the hybrid group", async () => {
    const { url, server } = await door("X25519MLKEM768");
    try {
      const caFile = join(dir, "ca.pem");
      writeFileSync(caFile, cert);
      // As node.sh runs it: the token in the environment only. The door runs in this process, so not spawnSync.
      const r = await run([join(root, "deploy/lab-call.mjs"), url, "--data", '{"a":1}', "--ca", caFile], {
        ...process.env,
        LAB_CALL_TOKEN: "lj_secret",
      });
      expect(r.status, r.stderr).toBe(0);
      const [body, status] = [r.stdout.slice(0, r.stdout.lastIndexOf("\n")), r.stdout.split("\n").at(-1)];
      expect(status).toBe("200");
      expect(JSON.parse(body)).toEqual({ auth: "Bearer lj_secret", body: '{"a":1}' });
    } finally {
      server.close();
    }
  });

  it.skipIf(!haveOpenssl)("reaches a portal that has only X25519 (OpenSSL older than 3.5), and says so", async () => {
    const { url, server } = await door("X25519");
    try {
      const caFile = join(dir, "ca-x25519.pem");
      writeFileSync(caFile, cert);
      const r = await run([join(root, "deploy/lab-call.mjs"), url, "--data", "{}", "--ca", caFile], process.env);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.split("\n").at(-1)).toBe("200");
      expect(r.stderr).toContain("no post-quantum key exchange");
    } finally {
      server.close();
    }
  });

  it.skipIf(!haveOpenssl)(
    "names JSON only with a body: the API refuses empty JSON before it reads the token",
    async () => {
      const server = createServer({ cert, key, minVersion: "TLSv1.3", ecdhCurve: "X25519MLKEM768" }, (req, res) => {
        // As the API does (Fastify).
        res.writeHead(req.headers["content-type"] && req.headers["content-length"] === "0" ? 400 : 401).end("{}");
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      try {
        const url = `https://127.0.0.1:${(server.address() as { port: number }).port}/v1/lab-nodes/heartbeat`;
        const caFile = join(dir, "ca-401.pem");
        writeFileSync(caFile, cert);
        // node.sh waits for this 401 to know that the portal answers.
        expect((await call({ url, ca: caFile, data: null, maxTime: 5 })).status).toBe(401);
        expect((await call({ url, ca: caFile, data: "{}", maxTime: 5 })).status).toBe(401);
      } finally {
        server.close();
      }
    },
  );

  it.skipIf(!haveOpenssl)(
    "reaches an ML-DSA-65 door through the agent's Node while the node trusts the old and the new CA (ADR 0008)",
    async () => {
      // Debian 12 and Ubuntu 24.04 have OpenSSL 3.0, whose curl can't verify ML-DSA: the installer never uses it for
      // the door (guard below), only this Node. The bundle is the rotation's: the P-256 CA and the ML-DSA one.
      const mlDsa = makeSelfSigned({ alg: "ml-dsa-65", address: "127.0.0.1", days: 1 });
      const { url, server } = await door("X25519MLKEM768", mlDsa);
      try {
        const both = join(dir, "both.pem");
        writeFileSync(both, cert + mlDsa.cert);
        const r = await run([join(root, "deploy/lab-call.mjs"), url, "--data", "{}", "--ca", both], process.env);
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout.split("\n").at(-1)).toBe("200");
        // Only the P-256 CA: the ML-DSA door isn't trusted.
        const old = join(dir, "old.pem");
        writeFileSync(old, cert);
        expect((await run([join(root, "deploy/lab-call.mjs"), url, "--ca", old], process.env)).status).toBe(1);
      } finally {
        server.close();
      }
    },
  );
});

describe("the node's way to the door (ADR 0006, 0008)", () => {
  it("never goes through the system's curl, wget or openssl, which can't verify ML-DSA on OpenSSL 3.0", () => {
    for (const file of ["install.sh", "deploy/node.sh"]) {
      const text = readFileSync(join(root, file), "utf8");
      const lines = text.split("\n").filter((l) => /\b(curl|wget)\b|openssl s_client/.test(l) && !/^\s*#/.test(l));
      // Only downloads from public names (Node, docker's key, gVisor) and a public API's health check stay.
      expect(
        lines.filter((l) => /LAB_DOOR_URL|ca_file|lab-ca|--cacert|\$door|4443/.test(l)),
        file,
      ).toEqual([]);
    }
  });
});
