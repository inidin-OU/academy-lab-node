// Node-side calls to the portal for work, leases, heartbeats and build results.
import type { z } from "zod";
import {
  HeartbeatResponse,
  ImageBuildJob,
  type ImageBuildOutcome,
  nodePaths,
  type HeartbeatRequest,
} from "../protocol/node-protocol.js";
import type { BuildRequest, BuildResult, SandboxRequest, SandboxResult } from "../sandbox/sandbox.js";
import { controlResponseLimit, controlResponseText } from "./control-response.js";

/** One HTTP call to the API: the agent uses fetch, tests the app's inject. */
export type Transport = (method: "POST", path: string, body: unknown) => Promise<{ status: number; body: unknown }>;

/** Associates a leased execution and its attempt number with the submitted sandbox request. */
export interface ClaimedExec {
  id: string;
  attempt: number;
  request: SandboxRequest;
}

/** The node's side of the protocol (ADR 0182). */
export class NodeClient {
  constructor(private readonly send: Transport) {}

  async heartbeat(beat: z.input<typeof HeartbeatRequest>): Promise<z.infer<typeof HeartbeatResponse>> {
    const res = await this.send("POST", nodePaths.heartbeat, beat);
    if (res.status !== 200) throw new Error(`heartbeat refused (${res.status})`);
    return HeartbeatResponse.parse(res.body);
  }

  /** The next execution, or null after the server's wait. */
  async claim(waitMs?: number): Promise<ClaimedExec | null> {
    const res = await this.send(
      "POST",
      waitMs === undefined ? nodePaths.claim : `${nodePaths.claim}?wait=${waitMs}`,
      {},
    );
    if (res.status === 204) return null;
    if (res.status !== 200) throw new Error(`claim refused (${res.status})`);
    return (res.body as { exec: ClaimedExec }).exec;
  }

  /** False when the execution is no longer ours (its lease lapsed and another node took it). */
  async lease(id: string): Promise<boolean> {
    return (await this.send("POST", nodePaths.lease(id), {})).status === 204;
  }

  async result(id: string, outcome: { result: SandboxResult } | { error: string }): Promise<boolean> {
    return (await this.send("POST", nodePaths.result(id), outcome)).status === 204;
  }

  /**
   * An environment image waiting to be built (ADR 0183), or null. `holds`: this node keeps held versions and
   * builds on versioned bases (the portal's ADR 0517).
   */
  async claimBuild(holds = false): Promise<BuildRequest | null> {
    const res = await this.send("POST", nodePaths.claimBuild, { holds });
    if (res.status === 204) return null;
    if (res.status !== 200) throw new Error(`build claim refused (${res.status})`);
    return (res.body as { build: BuildRequest }).build;
  }

  async buildResult(hash: string, outcome: BuildResult): Promise<boolean> {
    return (await this.send("POST", nodePaths.buildResult(hash), outcome)).status === 204;
  }

  /** A base lab the console asked to be built (ADR 0488), or null; an older API without it: null. */
  /** The next lab image version assigned to this node (ADR 0493); null when there is none. */
  async claimImageBuild(holds = false): Promise<z.infer<typeof ImageBuildJob> | null> {
    const res = await this.send("POST", nodePaths.claimImageBuild, { holds });
    if (res.status === 204 || res.status === 404) return null;
    if (res.status !== 200) throw new Error(`lab image claim refused (${res.status})`);
    return ImageBuildJob.parse((res.body as { build: unknown }).build);
  }

  async imageBuildResult(versionId: string, outcome: z.input<typeof ImageBuildOutcome>): Promise<boolean> {
    return (await this.send("POST", nodePaths.imageBuildResult(versionId), outcome)).status === 204;
  }
}

/** Calls the API over HTTP with the node's token (through the door: a fetch that trusts only the lab CA). */
export function fetchTransport(apiUrl: string, token: string, fetchImpl: typeof fetch = fetch): Transport {
  return async (method, path, body) => {
    const res = await fetchImpl(`${apiUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await controlResponseText(res, controlResponseLimit(path));
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}
