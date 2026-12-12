/** Validates the environment and derives the settings used to run a lab node. */
import { z } from "zod";
import { LabLanguage } from "../protocol/lab.js";

/**
 * The lab agent's settings (ADR 0182). It needs no database and none of the platform's secrets:
 * the API's address, its own node token, where its dispatch server listens, and how it runs code.
 */
const Env = z.object({
  /** The API it takes work from: the portal's door (https://<private address>:4443) or the tunnel's hub. */
  LAB_AGENT_API_URL: z.url(),
  /** This node's token, from its join (the pairing hands the join token over, ADR 0492). */
  LAB_AGENT_TOKEN: z.string().regex(/^ln_[\w-]{20,}$/),
  /** host:port of its dispatch server for terminals: on the loopback, the tunnel's address, or (with TLS) its private address. */
  LAB_AGENT_LISTEN: z
    .string()
    .regex(/^[\w.:[\]-]+:\d{1,5}$/)
    .default("127.0.0.1:7071"),
  /**
   * In the private network (ADR 0213, private-network addendum): the lab CA's certificate, the only one
   * it trusts for the API's door, and its dispatch server's certificate and key (made at its join;
   * the API pinned the certificate). Files; the key is root's (0600).
   */
  LAB_AGENT_API_CA: z.string().optional(),
  LAB_AGENT_TLS_CERT: z.string().optional(),
  LAB_AGENT_TLS_KEY: z.string().optional(),
  /**
   * The dispatch certificate's key type (ADR 0007, 0008). Unset: new and renewed certificates are ML-DSA-65, a served
   * one of another type stays until it is due. Set: another one than the served certificate's starts a rotation now.
   */
  LAB_DISPATCH_KEY_ALG: z.enum(["ec-p256", "ml-dsa-65"]).optional(),
  /** Where sessions keep their working folders on this node (ADR 0184). */
  LAB_AGENT_SESSIONS_DIR: z.string().default("/var/lib/academy-lab/sessions"),
  /** Executions at the same time. */
  LAB_AGENT_SLOTS: z.coerce.number().int().min(1).max(64).default(4),
  /** The container sandbox (ADR 0102): docker, gVisor's runtime, the images' prefix and labels. */
  LAB_DOCKER: z.string().default("docker"),
  LAB_OCI_RUNTIME: z
    .string()
    .regex(/^[\w.-]+$/)
    .default("runsc"),
  LAB_IMAGE_PREFIX: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._/-]*$/)
    .default("academy-lab"),
  LAB_CONTAINER_LABELS: z.enum(["on", "off"]).default("on"),
  LAB_LANGUAGES: z.string().optional(),
  LOG_LEVEL: z.enum(["error", "warn", "info", "debug"]).default("info"),
  /** The commit of this repository the agent's release was built from (./install.sh sets it in the service). */
  ACADEMY_VERSION: z.string().max(80).default("unknown"),
});

/** Holds validated connection, sandbox, storage and logging settings for the running node. */
export interface AgentConfig {
  apiUrl: string;
  token: string;
  listen: { host: string; port: number };
  slots: number;
  sessionsDir: string;
  docker: string;
  ociRuntime: string;
  imagePrefix: string;
  containerLabels: boolean;
  languages: LabLanguage[] | undefined;
  logLevel: "error" | "warn" | "info" | "debug";
  version: string;
  /** Paths: the lab CA (for the API), the dispatch server's certificate and key (TLS). */
  apiCaFile: string | null;
  tls: { certFile: string; keyFile: string } | null;
  /** The dispatch certificate's key type (ADR 0007, 0008), and whether it was set (then a change rotates now). */
  dispatchKeyAlg: "ec-p256" | "ml-dsa-65";
  dispatchKeyAlgSet: boolean;
}

/** Validates environment values and normalizes addresses, limits and TLS file paths for startup. */
export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const parsed = Env.parse(env);
  const at = parsed.LAB_AGENT_LISTEN.lastIndexOf(":");
  return {
    apiUrl: parsed.LAB_AGENT_API_URL.replace(/\/$/, ""),
    token: parsed.LAB_AGENT_TOKEN,
    listen: {
      host: parsed.LAB_AGENT_LISTEN.slice(0, at).replace(/^\[|\]$/g, ""),
      port: Number(parsed.LAB_AGENT_LISTEN.slice(at + 1)),
    },
    slots: parsed.LAB_AGENT_SLOTS,
    sessionsDir: parsed.LAB_AGENT_SESSIONS_DIR,
    docker: parsed.LAB_DOCKER,
    ociRuntime: parsed.LAB_OCI_RUNTIME,
    imagePrefix: parsed.LAB_IMAGE_PREFIX,
    containerLabels: parsed.LAB_CONTAINER_LABELS === "on",
    languages: parsed.LAB_LANGUAGES
      ? LabLanguage.array().parse(
          parsed.LAB_LANGUAGES.split(",")
            .map((l) => l.trim())
            .filter(Boolean),
        )
      : undefined,
    logLevel: parsed.LOG_LEVEL,
    version: parsed.ACADEMY_VERSION,
    apiCaFile: parsed.LAB_AGENT_API_CA ?? null,
    tls:
      parsed.LAB_AGENT_TLS_CERT && parsed.LAB_AGENT_TLS_KEY
        ? { certFile: parsed.LAB_AGENT_TLS_CERT, keyFile: parsed.LAB_AGENT_TLS_KEY }
        : null,
    dispatchKeyAlg: parsed.LAB_DISPATCH_KEY_ALG ?? "ml-dsa-65",
    dispatchKeyAlgSet: parsed.LAB_DISPATCH_KEY_ALG !== undefined,
  };
}
