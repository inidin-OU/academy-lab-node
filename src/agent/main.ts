/** Starts the configured lab agent, sandbox and dispatch service. */
import { readFileSync } from "node:fs";
import type { Server as HttpsServer } from "node:https";
import { networkInterfaces } from "node:os";
import { ContainerSandbox } from "../sandbox/container-sandbox.js";
import type { Sandbox } from "../sandbox/sandbox.js";
import { DockerSessionHost } from "../sandbox/session-host.js";
import { LabAgent } from "./agent.js";
import { fetchTransport, NodeClient } from "./client.js";
import { loadAgentConfig } from "./config.js";
import { caFetch } from "./api-tls.js";
import { startRotation } from "./cert-rotation.js";
import { dispatchServer } from "./dispatch.js";
import { dockerRunner } from "./docker-run.js";
import { canBuildImages, ImageBuilder } from "./image-build.js";
import { ModelBridges } from "./model-bridge.js";
import { apiModelUpstream } from "./model-upstream.js";
import { SandboxReport } from "./provision.js";
import { dockerCli } from "./docker.js";
import { ownTls } from "./tls-groups.js";

// The lab agent (ADR 0182): runs learners' code on this node for the API, under gVisor.
const config = loadAgentConfig();
const levels = ["error", "warn", "info", "debug"] as const;
const write = (level: (typeof levels)[number]) => (obj: unknown, msg?: string) => {
  if (levels.indexOf(level) > levels.indexOf(config.logLevel)) return;
  const fields = (obj && typeof obj === "object" ? obj : { value: obj }) as Record<string, unknown>;
  const err = fields.err instanceof Error ? { err: fields.err.message } : {};
  console.log(JSON.stringify({ level, time: new Date().toISOString(), msg, ...fields, ...err }));
};
const log = { error: write("error"), warn: write("warn"), info: write("info") };

// In the private network (ADR 0213, private-network addendum): the API only through the door, trusting
// only the lab CA; the dispatch server only with TLS. Plain HTTP is for the loopback and the tunnel. Every https
// call takes the hybrid key exchange of ADR 0006: only it towards the door, it first towards a public name.
// The lab CAs rotate (ADR 0007): the rotation below hands in new ones while the agent runs.
let apiCa = config.apiCaFile ? readFileSync(config.apiCaFile, "utf8") : null;
const apiFetch = config.apiUrl.startsWith("https:") ? caFetch(() => apiCa) : fetch;
if (config.apiUrl.startsWith("https:") && !config.apiCaFile && !/^https:\/\/[a-z]/i.test(config.apiUrl)) {
  throw new Error("LAB_AGENT_API_URL is an address through the door: LAB_AGENT_API_CA (the lab CA) is needed");
}
const tls = config.tls
  ? { cert: readFileSync(config.tls.certFile, "utf8"), key: readFileSync(config.tls.keyFile, "utf8") }
  : null;
const loopback = ["127.0.0.1", "::1", "localhost"].includes(config.listen.host);
const inTunnel = (networkInterfaces()["academy-lab"] ?? []).some((a) => a.address === config.listen.host);
if (!tls && !loopback && !inTunnel) {
  throw new Error(
    `the dispatch server would listen on ${config.listen.host} without TLS: give it LAB_AGENT_TLS_CERT and LAB_AGENT_TLS_KEY, or the loopback or the tunnel's address`,
  );
}

// Lab images built on this node (ADR 0493): its docker has gVisor's runtime. A node runs in containers
// only: an empty node builds its first image and runs it, with no step in between. A language runs only
// in the image the node built itself, under the sandbox's short name (the image builder is made below).
const docker = dockerRunner(config.docker);
const buildsImages = await canBuildImages(docker, config.ociRuntime).catch(() => false);
const ownImage = (language: string) => {
  if (imageBuilder?.owns(language)) return `${config.imagePrefix}/${language}:latest`;
  throw new Error(`no ${language} image built on this node yet: the run is not started`);
};

const sandbox: Sandbox = new ContainerSandbox({
  docker: config.docker,
  runtime: config.ociRuntime,
  imagePrefix: config.imagePrefix,
  labels: config.containerLabels,
  only: config.languages,
  languageImage: ownImage,
  languageOwned: (l: string) => !!imageBuilder?.owns(l),
  builtHere: async (tag: string) => !!imageBuilder && (await imageBuilder.builtHere(tag)),
});
// Sessions: a container that lives while its person works (ADR 0184).
const sessions = new DockerSessionHost({
  root: config.sessionsDir,
  docker: config.docker,
  runtime: config.ociRuntime,
  labels: config.containerLabels,
});
const client = new NodeClient(fetchTransport(config.apiUrl, config.token, apiFetch));
// Sessions' model bridges (ADR 0003): their calls go to the API's model paths, with this node's token.
const bridges = new ModelBridges({
  relay: (id) => sessions.relay(id),
  sessions: () => sessions.list(),
  upstream: apiModelUpstream(config.apiUrl, config.token, () => apiCa),
  log,
});
// The lab images assigned to this node (ADR 0493), built here on a node whose docker has gVisor's runtime,
// whatever runtime its runs use now: an empty node can build its first image.
const imageBuilder = buildsImages
  ? new ImageBuilder({
      client,
      imagePrefix: config.imagePrefix,
      ociRuntime: config.ociRuntime,
      labels: config.containerLabels,
      run: docker,
      log,
    })
  : undefined;
// Its sandbox for the console (ADR 0451): its runtime, its gVisor, where its images are kept.
const report = new SandboxReport({ docker: dockerCli(config.docker), runtime: "container" });
const agent = new LabAgent({
  sessions,
  imageBuilder,
  report,
  client,
  sandbox,
  slots: config.slots,
  version: config.version,
  log,
  diskPath: config.sessionsDir,
});
const server = dispatchServer({
  sandbox,
  sessions,
  token: config.token,
  node: () => agent.nodeName,
  log,
  onBusy: (d) => (agent.busy += d),
  tls,
  bridges,
});
// A port already taken (EADDRINUSE) ends the agent with a line that says so, not a stack trace.
server.on("error", (err) => {
  log.error({ err, listen: config.listen }, "the lab agent cannot listen");
  process.exit(1);
});
server.listen(config.listen.port, config.listen.host, () =>
  log.info({ listen: config.listen, tls: !!tls, version: config.version, slots: config.slots }, "lab agent listening"),
);
// The certificates of the private network rotate (ADR 0007): the lab CAs fetched every hour, the dispatch
// certificate renewed before it runs out; the server takes a new one without dropping its connections.
const stopRotation = startRotation({
  apiUrl: config.apiUrl,
  token: config.token,
  apiFetch,
  caFile: config.apiCaFile,
  onCa: (pem) => (apiCa = pem),
  tls: config.tls,
  address: config.listen.host,
  keyAlg: config.dispatchKeyAlg,
  keyAlgSet: config.dispatchKeyAlgSet,
  onCert: (pem) => (server as unknown as HttpsServer).setSecureContext({ ...pem, ...ownTls() }),
  log,
});
// Runs' containers stay until their state is read: what a stop mid-run left goes now.
const leftovers = (await sandbox.removeLeftovers?.()) ?? [];
if (leftovers.length > 0) log.info({ containers: leftovers.length }, "removed the containers of runs left from before");
await imageBuilder?.refreshOwn();
// Sessions that kept running while the agent was away get their model bridge back.
for (const id of await sessions.bridged()) bridges.open(id);
await agent.start();

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "lab agent stopping");
  stopRotation();
  server.close();
  bridges.closeAll();
  await agent.stop();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
