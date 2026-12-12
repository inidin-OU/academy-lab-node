import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LabAgent } from "../src/agent/agent.js";
import type { ImageBuilder } from "../src/agent/image-build.js";
import { caFetch } from "../src/agent/api-tls.js";
import { controlResponseText } from "../src/agent/control-response.js";
import { NodeClient, type Transport } from "../src/agent/client.js";
import { loadAgentConfig } from "../src/agent/config.js";
import { recordHandshake, takeHandshakes } from "../src/agent/tls-groups.js";
import { HeartbeatRequest, NODE_PROTOCOL, nodePaths } from "../src/protocol/node-protocol.js";
import type { Sandbox, SandboxRequest } from "../src/sandbox/sandbox.js";

/**
 * The agent against a stand-in for the portal's API: what it reports, how it takes work and gives
 * results, and its calls through the door. The API's side of the same protocol is tested in the portal.
 */

const quiet = { info: () => {}, error: () => {} };

/** The API's node paths in memory: what the node sent, and executions to hand out. */
function fakeApi(queue: { id: string; attempt: number; request: SandboxRequest }[] = []) {
  const beats: unknown[] = [];
  const results = new Map<string, unknown>();
  let status: "active" | "draining" = "active";
  const transport: Transport = async (_method, path, body) => {
    if (path === nodePaths.heartbeat) {
      beats.push(HeartbeatRequest.parse(body));
      return { status: 200, body: { status, node: "lab-1" } };
    }
    if (path.startsWith(nodePaths.claim)) {
      const exec = status === "active" ? queue.shift() : undefined;
      return exec ? { status: 200, body: { exec } } : { status: 204, body: null };
    }
    const result = /^\/v1\/lab-nodes\/execs\/([^/]+)\/result$/.exec(path);
    if (result) {
      results.set(result[1]!, body);
      return { status: 204, body: null };
    }
    // Leases (and anything else) are fine.
    return { status: 204, body: null };
  };
  return { transport, beats, results, drain: () => (status = "draining") };
}

const echo: Sandbox = {
  languages: async () => ["python"],
  execute: async (req) => ({
    stdout: req.code.toUpperCase(),
    stderr: "",
    exitCode: 0,
    timedOut: false,
    durationMs: 1,
    tests: [],
  }),
};

describe("the agent and the portal's API", () => {
  it("reports its release and the protocol it speaks with every heartbeat", async () => {
    const api = fakeApi();
    const agent = new LabAgent({
      client: new NodeClient(api.transport),
      sandbox: echo,
      slots: 2,
      version: "0123abcd",
      log: quiet,
    });
    await agent.heartbeat();
    expect(api.beats[0]).toMatchObject({
      version: "0123abcd",
      protocol: NODE_PROTOCOL,
      languages: ["python"],
      capacity: { slots: 2, running: 0 },
    });
    // Nothing of the self-update of before goes along.
    expect(api.beats[0]).not.toHaveProperty("agent");
    expect(agent.nodeName).toBe("lab-1");
  });

  it("sends the TLS handshakes made since the last heartbeat once, with ISO times", async () => {
    const api = fakeApi();
    const agent = new LabAgent({
      client: new NodeClient(api.transport),
      sandbox: echo,
      slots: 1,
      version: "v",
      log: quiet,
    });
    takeHandshakes();
    const at = new Date("2026-12-11T08:00:00Z");
    recordHandshake("lab-door.internal", "X25519MLKEM768", at);
    await agent.heartbeat();
    await agent.heartbeat();
    expect(api.beats[0]).toMatchObject({
      tls: [
        {
          host: "lab-door.internal",
          group: "X25519MLKEM768",
          count: 1,
          firstSeen: "2026-12-11T08:00:00.000Z",
          lastSeen: "2026-12-11T08:00:00.000Z",
        },
      ],
    });
    expect(api.beats[1]).not.toHaveProperty("tls");
  });

  it("with images of its own it holds: says so, asks for builds with it, and drops environment images no course uses", async () => {
    const beats: unknown[] = [];
    const claims: unknown[] = [];
    const transport: Transport = async (_method, path, body) => {
      if (path === nodePaths.heartbeat) {
        beats.push(HeartbeatRequest.parse(body));
        return { status: 200, body: { status: "active", node: "lab-1", keep: [], environments: ["a".repeat(64)] } };
      }
      if (path === nodePaths.claimBuild) claims.push(body);
      return { status: 204, body: null };
    };
    const kept: string[][] = [];
    const sandbox: Sandbox = {
      ...echo,
      build: async () => ({ ok: true, log: "" }),
      pruneEnvironments: async (keep) => void kept.push(keep),
    };
    const imageBuilder = { prune: async () => {}, next: async () => false } as unknown as ImageBuilder;
    const agent = new LabAgent({
      client: new NodeClient(transport),
      sandbox,
      slots: 1,
      version: "x",
      log: quiet,
      imageBuilder,
    });
    await agent.heartbeat();
    expect(beats[0]).toMatchObject({ imageBuilds: true, holds: true });
    expect(kept).toEqual([["a".repeat(64)]]);
    expect(await agent.buildNext()).toBe(false);
    expect(claims).toEqual([{ holds: true }]);
  });

  it("runs what it claims in its sandbox and gives the result back, then nothing while draining", async () => {
    const api = fakeApi([
      { id: "e1", attempt: 1, request: { language: "python", code: "print(1)", timeoutMs: 1000 } },
      { id: "e2", attempt: 1, request: { language: "python", code: "x", timeoutMs: 1000 } },
    ]);
    const agent = new LabAgent({
      client: new NodeClient(api.transport),
      sandbox: echo,
      slots: 1,
      version: "v",
      log: quiet,
    });
    expect(await agent.runNext()).toBe(true);
    expect(api.results.get("e1")).toMatchObject({ result: { stdout: "PRINT(1)", exitCode: 0 } });
    api.drain();
    expect(await agent.runNext()).toBe(false);
    expect(api.results.has("e2")).toBe(false);
  });

  it("reports a sandbox's failure as the execution's error, not as a result", async () => {
    const api = fakeApi([{ id: "e3", attempt: 1, request: { language: "go", code: "", timeoutMs: 1000 } }]);
    const broken: Sandbox = {
      ...echo,
      execute: async () => Promise.reject(new Error("no go image built on this node yet")),
    };
    const agent = new LabAgent({
      client: new NodeClient(api.transport),
      sandbox: broken,
      slots: 1,
      version: "v",
      log: quiet,
    });
    await agent.runNext();
    expect(api.results.get("e3")).toEqual({ error: "no go image built on this node yet" });
  });
});

describe("the agent's settings", () => {
  const base = { LAB_AGENT_API_URL: "https://10.20.30.10:4443/", LAB_AGENT_TOKEN: `ln_${"a".repeat(43)}` };

  it("takes its release from ACADEMY_VERSION and ignores the settings of before", () => {
    const config = loadAgentConfig({
      ...base,
      ACADEMY_VERSION: "0123abcd",
      LAB_AGENT_SELF_UPDATE: "on",
      LAB_RUNTIME: "process",
    });
    expect(config).toMatchObject({ apiUrl: "https://10.20.30.10:4443", version: "0123abcd", ociRuntime: "runsc" });
    expect(config).not.toHaveProperty("selfUpdate");
    expect(config).not.toHaveProperty("runtime");
    expect(loadAgentConfig(base).version).toBe("unknown");
  });

  it("refuses a token that isn't a node token", () => {
    expect(() => loadAgentConfig({ ...base, LAB_AGENT_TOKEN: "lj_join" })).toThrow();
  });
});

const bash =
  process.platform === "win32" && existsSync("C:/Program Files/Git/bin/bash.exe")
    ? "C:/Program Files/Git/bin/bash.exe"
    : "bash";
const haveOpenssl = spawnSync(bash, ["-c", "openssl version"]).status === 0;
// A space in the folder's name on purpose: the paths go through bash, so they are quoted (q); a TMP with a
// space broke them ("req: Extra option").
const dir = mkdtempSync(join(tmpdir(), "lab door-")).replace(/\\/g, "/");
/** A path for bash, in single quotes. */
const q = (path: string) => `'${path.replace(/'/g, `'\\''`)}'`;
let n = 0;
// Git Bash would make -subj "/CN=…" a Windows path; drive-letter paths need no conversion.
function openssl(args: string): void {
  const r = spawnSync(bash, ["-c", `openssl ${args}`], {
    encoding: "utf8",
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
  });
  if (r.status !== 0) throw new Error(`openssl ${args}: ${r.stderr}`);
}
/** The lab CA and a door certificate it signed for an IP, as the portal's deploy/update.sh lab_ca makes them. */
function labCa(ip: string): { ca: string; cert: string; key: string } {
  const f = `${dir}/ca-${++n}`;
  openssl(
    `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 -subj "/CN=Academy lab CA (test)" -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -keyout ${q(`${f}-ca.key`)} -out ${q(`${f}-ca.crt`)}`,
  );
  openssl(
    `req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=${ip}" -keyout ${q(`${f}-door.key`)} -out ${q(`${f}-door.csr`)}`,
  );
  writeFileSync(
    `${f}-door.ext`,
    `subjectAltName=IP:${ip}\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature\nbasicConstraints=critical,CA:FALSE\n`,
  );
  openssl(
    `x509 -req -in ${q(`${f}-door.csr`)} -CA ${q(`${f}-ca.crt`)} -CAkey ${q(`${f}-ca.key`)} -set_serial 0x${randomBytes(8).toString("hex")} -days 30 -extfile ${q(`${f}-door.ext`)} -out ${q(`${f}-door.crt`)}`,
  );
  return {
    ca: readFileSync(`${f}-ca.crt`, "utf8"),
    cert: readFileSync(`${f}-door.crt`, "utf8"),
    key: readFileSync(`${f}-door.key`, "utf8"),
  };
}

describe.skipIf(!haveOpenssl)("the agent's calls through the door: the lab CA only", () => {
  it("exposes a TLS reply before the final bytes arrive and enforces the same response budget", async () => {
    const lab = labCa("127.0.0.1");
    let finish!: () => void;
    const door = createServer({ cert: lab.cert, key: lab.key, minVersion: "TLSv1.3" }, (_req, reply) => {
      reply.write("seed");
      finish = () => reply.end("bed");
    });
    await new Promise<void>((resolve) => door.listen(0, "127.0.0.1", resolve));
    try {
      const url = `https://127.0.0.1:${(door.address() as AddressInfo).port}/`;
      const response = await caFetch(lab.ca)(url, { signal: AbortSignal.timeout(5000) });
      const read = controlResponseText(response, 6);
      finish();
      await expect(read).rejects.toThrow(/exceeds/);
    } finally {
      door.closeAllConnections();
      door.close();
    }
  });

  it("reaches the door whose certificate the lab CA signed for its address, and no other", async () => {
    const lab = labCa("127.0.0.1");
    const stranger = labCa("127.0.0.1");
    const server = await new Promise<{ port: number; close: () => void }>((resolve) => {
      const s = createServer(
        { cert: lab.cert, key: lab.key, minVersion: "TLSv1.3" },
        (_req, res) => (res.writeHead(401), res.end()),
      );
      s.listen(0, "127.0.0.1", () => resolve({ port: (s.address() as AddressInfo).port, close: () => s.close() }));
    });
    try {
      const url = `https://127.0.0.1:${server.port}/v1/lab-nodes/heartbeat`;
      expect((await caFetch(lab.ca)(url, { method: "POST" })).status).toBe(401);
      await expect(caFetch(stranger.ca)(url, { method: "POST" })).rejects.toThrow();
      // The system's CAs don't make a door certificate trusted, and plain http isn't the door.
      await expect(fetch(url, { method: "POST" })).rejects.toThrow();
      await expect(caFetch(lab.ca)(`http://127.0.0.1:${server.port}/`, {})).rejects.toThrow(/https only/);
    } finally {
      server.close();
    }
  });
});
