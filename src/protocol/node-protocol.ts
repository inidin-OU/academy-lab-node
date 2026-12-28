/** Shared validation and endpoint paths for the portal and its lab agents. */
import { z } from "zod";

/**
 * The protocol between the API and its lab nodes (ADR 0182). A node calls the API with its token
 * (`Authorization: Bearer ln_…`): it reports itself, takes executions of its pool, renews their
 * leases and sends their results. For terminals the API calls the node's dispatch server with a
 * ticket made from the same token's hash.
 *
 * The same file is in both repositories, the portal's (apps/api/src/labs/node-protocol.ts) and the lab
 * node's (src/protocol/node-protocol.ts), byte for byte (the portal's ADR 0497). A change the other side
 * must follow raises NODE_PROTOCOL in both: the portal is rolled out first and runs work on nodes from
 * NODE_PROTOCOL_OLDEST up to its own version; the nodes follow with git pull and ./install.sh.
 */

/**
 * The version of this protocol: every heartbeat carries it. Version 2 (the portal's ADR 0548) brings the
 * model bridge: a session's start may ask for it, and the node calls the API's model paths for the session.
 * Version 3 (the portal's ADR 0558) brings a session's exec with an argument array: no shell in between.
 */
export const NODE_PROTOCOL = 3;
/** The oldest version the API still runs work on; a node of an older or a newer one is told to drain. */
export const NODE_PROTOCOL_OLDEST = 1;
/** Sessions with the model bridge go only to nodes of this version or later. */
export const MODEL_BRIDGE_PROTOCOL = 2;
/** A session's exec with `argv` (ADR 0558) goes only to nodes of this version or later; older ones get none. */
export const EXEC_ARGV_PROTOCOL = 3;

/** Portal endpoints used by a node for heartbeats, leased work, builds and model requests. */
export const nodePaths = {
  heartbeat: "/v1/lab-nodes/heartbeat",
  claim: "/v1/lab-nodes/claim",
  lease: (id: string) => `/v1/lab-nodes/execs/${id}/lease`,
  result: (id: string) => `/v1/lab-nodes/execs/${id}/result`,
  /** Environment images to build (ADR 0183). */
  claimBuild: "/v1/lab-nodes/builds/claim",
  buildResult: (hash: string) => `/v1/lab-nodes/builds/${hash}/result`,
  /** Lab images built on the node (ADR 0493): the next version assigned to it, and its answer. */
  claimImageBuild: "/v1/lab-nodes/image-builds/claim",
  imageBuildResult: (version: string) => `/v1/lab-nodes/image-builds/${version}/result`,
  /** Remote nodes (ADR 0213): joining with a join token (the node installs from its own repository). */
  join: "/v1/lab-nodes/join",
  /**
   * In the private network (the portal's ADR 0617): the lab CAs the door's certificate may be signed by (a bundle while
   * the CA rotates), fetched by the node with its token; and the node's next dispatch certificate, which the API pins.
   */
  trust: "/v1/lab-nodes/trust",
  dispatchCert: "/v1/lab-nodes/dispatch-cert",
  /**
   * The model bridge (the portal's ADR 0548): a session's calls to its model, made by the node for it. The only
   * two paths it reaches; the session is named by the node, never by the container.
   */
  modelChat: (session: string) => `/v1/lab-nodes/sessions/${session}/model/chat/completions`,
  modelModels: (session: string) => `/v1/lab-nodes/sessions/${session}/model/models`,
  /** On the node's dispatch server. */
  terminal: "/v1/terminal",
} as const;

/** Validates the node’s reported compute, memory, execution slots and optional storage metrics. */
export const NodeCapacitySchema = z.object({
  cpus: z.number().int().min(0).max(4096),
  memTotalMb: z.number().min(0),
  memFreeMb: z.number().min(0),
  load1: z.number().min(0),
  running: z.number().int().min(0),
  slots: z.number().int().min(0).max(1024),
  /** Whether it runs sessions (ADR 0184), and how many now. */
  hosts: z.boolean().default(false),
  sessions: z.number().int().min(0).default(0),
  /** The disk that holds sessions' and runs' folders, and how long the machine has been up (ADR 0189). */
  diskTotalMb: z.number().min(0).optional(),
  diskFreeMb: z.number().min(0).optional(),
  uptimeSeconds: z.number().int().min(0).optional(),
});

/**
 * Where docker keeps the node's images and how full that disk is: set at the
 * installation (DATA_DIR, ADR 0447) and only reported here; the console checks it before it assigns.
 */
export const NodeStorage = z.object({
  dir: z.string().max(200),
  totalMb: z.number().min(0),
  freeMb: z.number().min(0),
  /** What docker's images take there in all (shared layers once). */
  usedMb: z.number().min(0).optional(),
});

/**
 * The TLS handshakes a node's agent made since its last heartbeat, per host and agreed group (the post-quantum
 * overview): the console shows which connections use the hybrid X25519MLKEM768 and which still a classic group.
 */
export const TlsHandshake = z.object({
  host: z.string().max(255),
  group: z.string().max(40),
  count: z.number().int().min(1),
  firstSeen: z.iso.datetime(),
  lastSeen: z.iso.datetime(),
});

/** Validates the identity, supported capabilities and capacity a node reports on its heartbeat. */
export const HeartbeatRequest = z.object({
  /** The agent's release: the lab node repository's commit it was installed from. */
  version: z.string().max(80),
  /** NODE_PROTOCOL of the agent; none from agents of before the lab node repository (they spoke version 1). */
  protocol: z.number().int().min(1).max(1000).default(1),
  languages: z.array(z.string().max(40)).max(64),
  capacity: NodeCapacitySchema,
  /** The environment images the node has (ADR 0183). */
  images: z.array(z.string().max(120)).max(1000).default([]),
  /**
   * Its sandbox as it is now (ADR 0451): the runtime its agent runs, its gVisor release, and where
   * its images are kept with how full that disk is; the console shows it with the node. Older agents
   * send more (the images they fetched by digest, ADR 0488): it isn't read.
   */
  sandbox: z
    .object({
      runtime: z.enum(["process", "container"]),
      gvisor: z.string().max(40).nullable(),
      storage: NodeStorage.optional(),
    })
    .optional(),
  /** Whether its agent builds the lab images assigned to it (ADR 0493): docker with gVisor's runtime. */
  imageBuilds: z.boolean().default(false),
  /**
   * Whether its agent keeps held versions and environment images by the portal's lists (the portal's ADR 0517):
   * it builds environment images on versioned bases and drops those not in `environments`.
   */
  holds: z.boolean().default(false),
  /** Its TLS handshakes since the last heartbeat, at most 100 (older agents send none). */
  tls: z.array(TlsHandshake).max(100).optional(),
});

/**
 * The lab images a node is to keep (ADR 0493): per image the tags of the version it runs and of one
 * it is building, and to a node that holds versions (ADR 0517) the older ones environments in use build on.
 * Every other image the node built (label academy.image) goes once no container uses it.
 */
export const KeepImages = z
  .array(
    z.object({
      id: z.uuid(),
      tags: z.array(z.string().max(200)).max(4),
      held: z.array(z.string().max(200)).max(32).optional(),
    }),
  )
  .max(500);

/** Returns the node’s operating state and the image references it should retain. */
export const HeartbeatResponse = z.object({
  /** draining: finish what runs, take nothing new. */
  status: z.enum(["active", "draining"]),
  node: z.string(),
  /** To a node that builds its images (ADR 0493): which of them it keeps; it drops the others once unused. */
  keep: KeepImages.optional(),
  /** To a node that holds (ADR 0517): the hashes of the environment images in use; it drops its others once unused. */
  environments: z
    .array(z.string().regex(/^[0-9a-f]{64}$/))
    .max(20_000)
    .optional(),
});

/** What a node says when it asks for a build: whether it holds versions (ADR 0517; older agents send nothing). */
export const BuildClaim = z.object({ holds: z.boolean().default(false) });

/**
 * A server joins (ADR 0213): through the tunnel with its WireGuard public key (a self-hoster's
 * switch), or in the platform's private network (ADR 0213 addendum) with its private address
 * and the certificate of its dispatch server, which the API pins.
 */
export const JoinRequest = z.union([
  z.object({ wgPublicKey: z.string().max(60) }).strict(),
  z.object({ address: z.string().max(15), dispatchCert: z.string().max(8192) }).strict(),
]);
/** Returns the assigned node identity, its access token and the tunnel or private door settings. */
export const JoinResponse = z.object({
  node: z.string(),
  token: z.string(),
  tunnel: z
    .object({
      address: z.string(),
      hubKey: z.string(),
      /** The node's WireGuard preshared key (ADR 0609): 32 random bytes in base64, handed over only here. */
      presharedKey: z.string(),
      endpoint: z.string(),
      hubAddress: z.string(),
      apiUrl: z.string(),
      listen: z.string(),
    })
    .optional(),
  /** In the private network: the door (the API's node paths, TLS) and the lab CA that signed its certificate. */
  door: z.object({ apiUrl: z.string(), ca: z.string(), listen: z.string() }).optional(),
});

/** The lab CAs the node trusts for the door (ADR 0617): one or more CA certificates (PEM), never a key. */
export const TrustResponse = z.object({ ca: z.string().max(32768) });
/** A node's next dispatch certificate (ADR 0617): one certificate for its address, without its key. */
export const DispatchCertRequest = z.object({ cert: z.string().max(8192) }).strict();

const TestResult = z.object({ name: z.string(), passed: z.boolean(), message: z.string() });
const HttpResponse = z.object({
  method: z.string(),
  path: z.string(),
  status: z.number(),
  contentType: z.string(),
  location: z.string(),
  body: z.string(),
});

/** Carries process output, exit and timeout information, test results and optional HTTP responses. */
export const ExecResult = z.object({
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().min(0),
  tests: z.array(TestResult),
  http: z.array(HttpResponse).optional(),
});

/** Reports the build status and its bounded diagnostic log. */
export const BuildOutcome = z.object({ ok: z.boolean(), log: z.string().max(64_000) });

/**
 * A lab image's version to build on the node (ADR 0493): its recipe's files (base64) and smoke test,
 * the tag it gets, and for the platform's images the short name the sandbox runs (<prefix>/<key>:latest).
 * The proxy for the build, if the node has one (plan E3); without it the node builds directly. An older agent
 * ignores noCache, an older portal never sends it.
 */
export const ImageBuildJob = z.object({
  imageId: z.uuid(),
  versionId: z.uuid(),
  key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  hash: z.string().regex(/^[0-9a-f]{16}$/),
  files: z.record(z.string().max(200), z.string().max(2_000_000)),
  smoke: z.string().max(2000).nullable(),
  tag: z.string().max(200),
  alias: z.boolean(),
  proxy: z.string().max(300).nullable(),
  /** Built without docker's cache, so the recipe's steps fetch today's packages (a security build, portal ADR 0602). */
  noCache: z.boolean().optional(),
});
/** One package in a built image: Debian (by source package), PyPI, npm or Go (the console's ADR 0012). */
export const ImagePackage = z.object({
  ecosystem: z.enum(["Debian", "PyPI", "npm", "Go"]),
  name: z.string().min(1).max(300),
  version: z.string().min(1).max(120),
});
/**
 * The node's answer: how the build and its smoke test ended, the end of the log, the image's size, and on
 * success the packages in the image (left out by a node that couldn't list them; an older portal ignores them).
 */
export const ImageBuildOutcome = z.object({
  ok: z.boolean(),
  log: z.string().max(64_000),
  sizeMb: z.number().min(0).max(10_000_000).optional(),
  packages: z.array(ImagePackage).max(10_000).optional(),
});

/** Distinguishes a completed execution from an agent error while running the request. */
export const ExecOutcome = z.union([z.object({ result: ExecResult }), z.object({ error: z.string().max(4000) })]);

/** The first frame a terminal's WebSocket gets on the node. */
export const TerminalOpenFrame = z.object({
  ticket: z.string().max(2000),
  request: z.object({
    language: z.string(),
    code: z.string(),
    entry: z.string(),
    files: z.record(z.string(), z.string()),
    cols: z.number().int().min(10).max(500),
    rows: z.number().int().min(4).max(300),
    maxMs: z.number().int().min(1000).max(3_600_000),
    image: z.string().max(120).optional(),
  }),
});

/** Accepts input or a termination request after the terminal WebSocket has opened. */
export const TerminalNodeFrame = z.discriminatedUnion("op", [
  z.object({ op: z.literal("input"), data: z.string().max(65_536) }),
  z.object({ op: z.literal("kill") }),
]);

/** Sessions on the node's dispatch server (ADR 0184), called by the API with a ticket in this header. */
export const TICKET_HEADER = "x-academy-ticket";
/** Builds dispatch endpoints for the lifecycle, files, shell and repository of a hosted session. */
export const sessionPaths = {
  list: "/v1/sessions",
  one: (id: string) => `/v1/sessions/${id}`,
  files: (id: string) => `/v1/sessions/${id}/files`,
  exec: (id: string) => `/v1/sessions/${id}/exec`,
  shell: (id: string) => `/v1/sessions/${id}/shell`,
  /** A raw connection to a port in the session (ADR 0186), `?port=`. */
  tunnel: (id: string) => `/v1/sessions/${id}/tunnel`,
  /** The session's saved state, as gzip of a tar archive (ADR 0187). */
  state: (id: string) => `/v1/sessions/${id}/state`,
  /** Git in the session (ADR 0195): a repository's bundle in as origin, origin's bundle out. */
  gitIn: (id: string) => `/v1/sessions/${id}/git-in`,
  gitOut: (id: string) => `/v1/sessions/${id}/git-out`,
} as const;

/** Who commits in the session: name and address in these headers, base64url (a name has any characters). */
export const GIT_NAME_HEADER = "x-academy-git-name";
/** Names the request header carrying the session commit author’s encoded email address. */
export const GIT_EMAIL_HEADER = "x-academy-git-email";
/** A repository's bundle is at most its limit (ADR 0188). */
export const GIT_BUNDLE_LIMIT = 210 * 1024 * 1024;

const SessionFiles = z.record(z.string().max(99), z.string().max(1024 * 1024));

/** Validates the requested image, resource limits, services and initial files for a hosted session. */
export const SessionStartBody = z.object({
  id: z.uuid(),
  image: z.string().max(120),
  cpus: z.number().min(0.25).max(16),
  memoryMb: z.number().int().min(128).max(65_536),
  diskMb: z.number().int().min(128).max(1_048_576),
  services: z
    .array(
      z.object({
        name: z.string().max(40),
        init: z.string().max(1000),
        start: z.string().max(1000),
        ready: z.string().max(1000).optional(),
        dump: z.string().max(1000).optional(),
        restore: z.string().max(1000).optional(),
      }),
    )
    .max(10),
  files: SessionFiles,
  /** A saved state to bring back (base64 of the gzip). */
  state: z.string().max(12_000_000).optional(),
  /** The model bridge (ADR 0548): the node keeps a relay on MODEL_BRIDGE.listen in the session for its model. */
  modelBridge: z.boolean().optional(),
});

/**
 * The model bridge in a session (the portal's ADR 0548): the address the session's programs call in the OpenAI
 * dialect (set as OPENAI_BASE_URL, with OPENAI_API_KEY a placeholder nobody checks), and the node's limits per
 * session. Past a limit the node answers itself, in the OpenAI error format.
 */
export const MODEL_BRIDGE = {
  listen: "127.0.0.1:8088",
  baseUrl: "http://127.0.0.1:8088/v1",
  apiKey: "lab",
  /** Requests at the same time (more: 429), a request's size (more: 413), and its time (more: 504). */
  concurrent: 4,
  requestBytes: 1024 * 1024,
  timeoutMs: 120_000,
} as const;

/** Lists the services whose data accompanies a saved session state. */
export const SessionStateBody = z.object({ services: SessionStartBody.shape.services });

/** Carries updated file contents and paths to remove from the active workspace. */
export const SessionFilesBody = z.object({
  files: SessionFiles,
  removed: z.array(z.string().max(99)).max(1000).default([]),
});
/** An exec's argument array (ADR 0558): at most this many items, each at most this many bytes. */
export const EXEC_ARGV_ITEMS = 64;
/** Maximum UTF-8 bytes accepted for one argument of a direct session command. */
export const EXEC_ARG_BYTES = 4096;
const ExecArg = z
  .string()
  .refine((s) => !s.includes("\0"), "an argument holds no NUL")
  .refine((s) => Buffer.byteLength(s, "utf8") <= EXEC_ARG_BYTES, `an argument is at most ${EXEC_ARG_BYTES} bytes`);
/**
 * A command in the session: either a command line for sh (`command`: an environment's actions and test commands,
 * shell by design) or an argument array (`argv`, ADR 0558), run as it is, with no shell in between, so data in it
 * stays data. Exactly one of the two. The first item names the program and never starts with "-".
 */
export const SessionExecBody = z.union([
  z
    .object({
      command: z.string().min(1).max(2000),
      timeoutMs: z.number().int().min(1000).max(600_000),
    })
    .strict(),
  z
    .object({
      argv: z
        .array(ExecArg)
        .min(1)
        .max(EXEC_ARGV_ITEMS)
        .refine((a) => /^[^-\s]/.test(a[0] ?? ""), "the first item names the program"),
      timeoutMs: z.number().int().min(1000).max(600_000),
    })
    .strict(),
]);
/** Validates the dispatch ticket, terminal geometry and optional command when opening a shell. */
export const SessionShellFrame = z.object({
  ticket: z.string().max(2000),
  cols: z.number().int().min(10).max(500),
  rows: z.number().int().min(4).max(300),
  command: z.string().max(2000).optional(),
});
