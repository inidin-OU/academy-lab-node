/** Coordinates node heartbeats, leased executions, image builds and session maintenance. */
import { statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, tmpdir, totalmem, uptime } from "node:os";
import { NODE_PROTOCOL } from "../protocol/node-protocol.js";
import type { Sandbox } from "../sandbox/sandbox.js";
import type { SessionHost } from "../sandbox/session-host.js";
import type { NodeClient } from "./client.js";
import type { ImageBuilder } from "./image-build.js";
import type { SandboxReport } from "./provision.js";
import { takeHandshakes } from "./tls-groups.js";

interface Logger {
  info(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

const HEARTBEAT_MS = 10_000;
const LEASE_RENEW_MS = 20_000;
/** After an error from the API, wait this long before asking again. */
const BACKOFF_MS = 5_000;
/** How often a node that can build asks for an image to build. */
const BUILD_POLL_MS = 15_000;

/**
 * A lab node's worker (ADR 0182): reports itself every ten seconds and runs executions of its pool
 * in its own sandbox, a few at a time. It holds nothing between executions.
 */
export class LabAgent {
  private running = false;
  private loops: Promise<void>[] = [];
  private beat: NodeJS.Timeout | null = null;
  private status: "active" | "draining" = "active";
  /** Executions and terminals running now. */
  busy = 0;
  /** An image build running now (images it isn't to keep aren't dropped meanwhile). */
  private building = false;
  /** The node's name as the API knows it, from the last heartbeat. */
  nodeName: string | null = null;

  constructor(
    private readonly deps: {
      client: NodeClient;
      sandbox: Sandbox;
      sessions?: SessionHost;
      slots: number;
      version: string;
      log: Logger;
      claimWaitMs?: number;
      buildPollMs?: number;
      diskPath?: string;
      /** Builds the lab images assigned to this node (ADR 0493), on a node with gVisor's runtime. */
      imageBuilder?: ImageBuilder;
      report?: SandboxReport;
    },
  ) {}

  /** The disk sessions and runs write to (ADR 0189); none when it can't be read. */
  private async disk(): Promise<{ diskTotalMb: number; diskFreeMb: number } | Record<string, never>> {
    try {
      const fs = await statfs(this.deps.diskPath ?? tmpdir());
      return {
        diskTotalMb: Math.round((fs.blocks * fs.bsize) / 2 ** 20),
        diskFreeMb: Math.round((fs.bavail * fs.bsize) / 2 ** 20),
      };
    } catch {
      return {};
    }
  }

  async heartbeat(): Promise<void> {
    // The handshakes since the last beat (post-quantum overview); past 100 the rest go with the next one.
    const tls = takeHandshakes(100).map((h) => ({
      ...h,
      firstSeen: h.firstSeen.toISOString(),
      lastSeen: h.lastSeen.toISOString(),
    }));
    const res = await this.deps.client.heartbeat({
      version: this.deps.version,
      protocol: NODE_PROTOCOL,
      languages: await this.deps.sandbox.languages(),
      images: (await this.deps.sandbox.images?.()) ?? [],
      capacity: {
        cpus: cpus().length,
        memTotalMb: Math.round(totalmem() / 2 ** 20),
        memFreeMb: Math.round(freemem() / 2 ** 20),
        load1: loadavg()[0] ?? 0,
        running: this.busy,
        slots: this.deps.slots,
        hosts: !!this.deps.sessions,
        sessions: this.deps.sessions ? (await this.deps.sessions.list()).length : 0,
        ...(await this.disk()),
        uptimeSeconds: Math.round(uptime()),
      },
      // Its sandbox: its runtime, its gVisor, where its images are kept (ADR 0451).
      ...(this.deps.report ? { sandbox: await this.deps.report.get() } : {}),
      imageBuilds: !!this.deps.imageBuilder,
      // A node that builds its images keeps held versions and drops unused environment images (the portal's ADR 0517).
      holds: this.holds,
      ...(tls.length ? { tls } : {}),
    });
    if (res.status !== this.status) this.deps.log.info({ status: res.status }, "lab node status");
    this.status = res.status;
    this.nodeName = res.node;
    if (res.keep) await this.dropImages(res.keep);
    if (res.environments) await this.dropEnvironments(res.environments);
  }

  /** Whether this node holds versions and builds on versioned bases: one that builds its images (ADR 0493). */
  private get holds(): boolean {
    return !!this.deps.imageBuilder && !!this.deps.sandbox.pruneEnvironments;
  }

  /** The environment images no course uses any more go, but not while one is built (the portal's ADR 0517). */
  private async dropEnvironments(keep: string[]): Promise<void> {
    if (!this.holds || this.building) return;
    await this.deps.sandbox
      .pruneEnvironments?.(keep)
      .catch((err: unknown) => this.deps.log.error({ err }, "environment images could not be dropped"));
  }

  async start(): Promise<void> {
    this.running = true;
    await this.heartbeat().catch((err: unknown) => this.deps.log.error({ err }, "first heartbeat failed"));
    this.beat = setInterval(
      () => void this.heartbeat().catch((err: unknown) => this.deps.log.error({ err }, "heartbeat failed")),
      HEARTBEAT_MS,
    );
    for (let i = 0; i < this.deps.slots; i++) this.loops.push(this.loop());
    // One build at a time beside the runs, on nodes whose sandbox can build (ADR 0183).
    if (this.deps.sandbox.build || this.deps.imageBuilder) this.loops.push(this.buildLoop());
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.beat) clearInterval(this.beat);
    await Promise.all(this.loops);
    this.loops = [];
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        if (!(await this.runNext())) continue;
      } catch (err) {
        this.deps.log.error({ err }, "lab node worker error");
        await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS));
      }
    }
  }

  private async buildLoop(): Promise<void> {
    while (this.running) {
      let built = false;
      try {
        built = await this.buildNext();
      } catch (err) {
        this.deps.log.error({ err }, "lab node build error");
      }
      if (!built && this.running)
        await new Promise((resolve) => setTimeout(resolve, this.deps.buildPollMs ?? BUILD_POLL_MS));
    }
  }

  /** Builds one environment image, or else one lab image assigned to this node (ADR 0493), and reports it. */
  async buildNext(): Promise<boolean> {
    return (await this.buildEnvironment()) || (await this.buildImage());
  }

  /** The lab images it isn't to keep go, but not while one is built (ADR 0493). */
  private async dropImages(keep: Parameters<ImageBuilder["prune"]>[0]): Promise<void> {
    if (!this.deps.imageBuilder || this.building) return;
    await this.deps.imageBuilder
      .prune(keep)
      .catch((err: unknown) => this.deps.log.error({ err }, "lab images could not be dropped"));
  }

  /** One lab image version assigned to this node (ADR 0493). */
  private async buildImage(): Promise<boolean> {
    if (!this.deps.imageBuilder) return false;
    this.building = true;
    try {
      return await this.deps.imageBuilder.next();
    } finally {
      this.building = false;
    }
  }

  /** Builds one environment image and reports it; the new image goes into the next heartbeat. */
  private async buildEnvironment(): Promise<boolean> {
    const { client, sandbox } = this.deps;
    if (!sandbox.build) return false;
    const build = await client.claimBuild(this.holds);
    if (!build) return false;
    this.deps.log.info({ image: build.image }, "building an environment image");
    this.building = true;
    try {
      // Every node builds the environment images it runs itself (ADR 0493); none goes anywhere else.
      const outcome = await sandbox
        .build(build)
        .catch((err: unknown) => ({ ok: false, log: err instanceof Error ? err.message : String(err) }));
      await client.buildResult(build.hash, outcome);
    } finally {
      this.building = false;
    }
    await this.heartbeat().catch(() => {});
    return true;
  }

  /** Takes one execution, runs it and reports it. False when there was none. */
  async runNext(): Promise<boolean> {
    const { client, sandbox } = this.deps;
    const exec = await client.claim(this.deps.claimWaitMs);
    if (!exec) return false;
    this.busy++;
    let ours = true;
    const renew = setInterval(() => {
      void client.lease(exec.id).then(
        (still) => (ours &&= still),
        () => {},
      );
    }, LEASE_RENEW_MS);
    try {
      const result = await sandbox.execute(exec.request);
      if (ours) await client.result(exec.id, { result });
    } catch (err) {
      if (ours) await client.result(exec.id, { error: err instanceof Error ? err.message : String(err) });
    } finally {
      clearInterval(renew);
      this.busy--;
    }
    return true;
  }
}
