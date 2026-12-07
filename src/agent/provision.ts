/** Reports the sandbox runtime, gVisor release and available Docker storage details for node heartbeats. */
import { readFile } from "node:fs/promises";
import type { Docker } from "./docker.js";
import { imageStorage, type ImageStorage } from "./storage.js";

/** What a node reports of its sandbox (ADR 0451), as the API keeps it in lab_nodes.sandbox. */
export interface SandboxState {
  runtime: "process" | "container";
  gvisor: string | null;
  /** Where docker keeps the images, and how full that disk is. */
  storage?: ImageStorage;
}

/** The gVisor release deploy/install-lab-sandbox.sh records next to runsc. */
const GVISOR_RELEASE = "/usr/local/bin/gvisor/.release";
/** How long a report stands before docker is asked again. */
const REPORT_MS = 60_000;

/**
 * The node's sandbox as it is (ADR 0451): the runtime its agent runs, its gVisor release, and where
 * docker keeps its images with how full that disk is. The console shows it with the node. The images
 * a node built for itself are in the console's tables (ADR 0493), not here.
 */
export class SandboxReport {
  private cached: { at: number; value: SandboxState } | null = null;

  constructor(
    private readonly deps: {
      docker: Docker;
      runtime: "process" | "container";
      gvisorRelease?: string;
      now?: () => number;
      /** Tests swap the disk's figures. */
      statfs?: (path: string) => Promise<{ blocks: number; bavail: number; bsize: number }>;
    },
  ) {}

  async get(): Promise<SandboxState> {
    const now = (this.deps.now ?? Date.now)();
    if (this.cached && now - this.cached.at < REPORT_MS) return this.cached.value;
    const gvisor =
      (await readFile(this.deps.gvisorRelease ?? GVISOR_RELEASE, "utf8").catch(() => "")).trim().slice(0, 40) || null;
    const storage = await imageStorage(this.deps.docker, this.deps.statfs);
    const value = { runtime: this.deps.runtime, gvisor, ...(storage ? { storage } : {}) };
    this.cached = { at: now, value };
    return value;
  }
}
