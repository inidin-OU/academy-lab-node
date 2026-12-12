import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { connect, type TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { caFetch } from "../src/agent/api-tls.js";
import { ownTls, publicTls, recordHandshake, takeHandshakes } from "../src/agent/tls-groups.js";

/**
 * The agent's TLS (ADR 0006): TLS 1.3 with the hybrid X25519MLKEM768 key exchange. A handshake shows the group
 * that is agreed; a scan keeps every TLS setting of the agent in src/agent/tls-groups.ts.
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const haveOpenssl = spawnSync("openssl", ["version"]).status === 0;

let cert = "";
let key = "";
beforeAll(() => {
  if (!haveOpenssl) return;
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "tls-groups-"));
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

/** An https server with the agent's own options (as the dispatch server), on a free loopback port. */
async function ownServer(): Promise<{ port: number; close: () => void }> {
  const server = createServer({ cert, key, ...ownTls() }, (_req, res) => res.end("ok"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { port: (server.address() as { port: number }).port, close: () => server.close() };
}

/** A TLS client with the given groups: the group agreed, or the error's code. */
function handshake(port: number, ecdhCurve: string): Promise<string> {
  return new Promise((resolve) => {
    const socket: TLSSocket = connect({ host: "127.0.0.1", port, ca: cert, minVersion: "TLSv1.3", ecdhCurve }, () => {
      const info = socket.getEphemeralKeyInfo() as { name?: string };
      socket.end();
      resolve(`${socket.getProtocol()} ${info.name}`);
    });
    socket.on("error", (err: NodeJS.ErrnoException) => resolve(`error ${err.code}`));
  });
}

describe.skipIf(!haveOpenssl)("the hybrid key exchange", () => {
  it("is what the agent's own server and a public-name client agree on", async () => {
    const server = await ownServer();
    try {
      expect(await handshake(server.port, publicTls().ecdhCurve)).toBe("TLSv1.3 X25519MLKEM768");
      expect(await handshake(server.port, ownTls().ecdhCurve)).toBe("TLSv1.3 X25519MLKEM768");
    } finally {
      server.close();
    }
  });

  it("is the only group the agent's own server takes: X25519 alone is turned away", async () => {
    const server = await ownServer();
    try {
      expect(await handshake(server.port, "X25519")).toMatch(/^error /);
    } finally {
      server.close();
    }
  });

  it("is offered by the door's fetch (the server takes nothing else), and the handshake is recorded", async () => {
    const server = await ownServer();
    takeHandshakes();
    try {
      const res = await caFetch(cert)(`https://127.0.0.1:${server.port}/`);
      expect(await res.text()).toBe("ok");
      expect(takeHandshakes()).toEqual([
        expect.objectContaining({ host: "127.0.0.1", group: "X25519MLKEM768", count: 1 }),
      ]);
    } finally {
      server.close();
    }
  });
});

/** Every source file of the agent and the deploy scripts in JavaScript. */
function sources(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  for (const dir of ["src/agent", "src/protocol", "src/sandbox"])
    for (const name of readdirSync(join(root, dir)).filter((n) => n.endsWith(".ts")))
      out.push({ file: `${dir}/${name}`, text: readFileSync(join(root, dir, name), "utf8") });
  return out;
}

describe("the TLS settings guard", () => {
  it("keeps TLS versions and groups in tls-groups.ts only", () => {
    const stray = sources()
      .filter((s) => s.file !== "src/agent/tls-groups.ts")
      .filter((s) => /minVersion|maxVersion|ecdhCurve|TLSv1|secureProtocol/.test(s.text))
      .map((s) => s.file);
    expect(stray).toEqual([]);
  });

  it("has every file that opens TLS take its options from tls-groups.ts", () => {
    const missing = sources()
      .filter((s) => /from "node:(https|tls)"/.test(s.text))
      .filter((s) => !s.text.includes('from "./tls-groups.js"'))
      .map((s) => s.file);
    expect(missing).toEqual([]);
  });

  it("has the pairing service (plain Node, no build) on TLS 1.3 with the hybrid group only", () => {
    const text = readFileSync(join(root, "deploy/lab-pair.mjs"), "utf8");
    expect(text).toMatch(/minVersion: "TLSv1\.3",\s+ecdhCurve: "X25519MLKEM768"/);
    expect(text).not.toMatch(/TLSv1\.2/);
  });
});

// Microsoft (sign-in, Graph, SharePoint, Azure AI, Teams), OVHcloud's KMS (C2PA signing) and Europe PMC offer only
// the NIST curves: without them the handshake fails or the connection is reset (outage of 11.12.2026).
describe("the third parties' groups", () => {
  it("keep P-256 and P-384 after the hybrid, for hosts that offer only the NIST curves", () => {
    const groups = publicTls().ecdhCurve.split(":");
    expect(groups[0]).toBe("X25519MLKEM768");
    expect(groups).toEqual(expect.arrayContaining(["P-256", "P-384"]));
  });
});

// The post-quantum overview: every handshake counted per host and group, taken by the heartbeat.
describe("the handshake record", () => {
  it("counts per host and group, keeps first and last seen, and forgets what it hands out", () => {
    takeHandshakes();
    const first = new Date("2026-12-11T08:00:00Z");
    const last = new Date("2026-12-11T09:00:00Z");
    recordHandshake("graph.microsoft.com", "P-384", first);
    recordHandshake("api.example.org", "X25519MLKEM768", first);
    recordHandshake("graph.microsoft.com", "P-384", last);
    expect(takeHandshakes()).toEqual([
      { host: "graph.microsoft.com", group: "P-384", count: 2, firstSeen: first, lastSeen: last },
      { host: "api.example.org", group: "X25519MLKEM768", count: 1, firstSeen: first, lastSeen: first },
    ]);
    expect(takeHandshakes()).toEqual([]);
  });

  it("hands out at most the limit, the most recent first, and keeps the rest for next time", () => {
    takeHandshakes();
    for (let i = 0; i < 3; i++) recordHandshake(`h${i}.example.org`, "X25519MLKEM768");
    expect(takeHandshakes(2).map((h) => h.host)).toEqual(["h2.example.org", "h1.example.org"]);
    expect(takeHandshakes().map((h) => h.host)).toEqual(["h0.example.org"]);
  });

  it("keeps 500 hosts and groups at most, dropping the one seen longest ago", () => {
    takeHandshakes();
    for (let i = 0; i < 501; i++) recordHandshake(`h${i}.example.org`, "X25519");
    const kept = takeHandshakes();
    expect(kept).toHaveLength(500);
    expect(kept.map((h) => h.host)).not.toContain("h0.example.org");
  });
});
