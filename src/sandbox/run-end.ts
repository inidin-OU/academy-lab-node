/** Explains how a container run ended from its exit record and Docker state. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SandboxRequest, SandboxResult } from "./sandbox.js";

/*
 * How a run's container ended when it gave no results back, and the containers runs left behind. Runs are kept
 * after they end (dockerRunArgs keep: true) so that docker's state of them can be read before they are removed:
 * the code's limits are the code's result, a stop from outside the run is the node's failure.
 */

const run = promisify(execFile);

/** What docker says of an ended container (`docker inspect --format '{{json .State}}'`), as far as a run needs it. */
export interface ContainerState {
  /** Its memory limit's OOM killer ended it (under gVisor: the whole sandbox). */
  oomKilled: boolean;
  exitCode: number | null;
}

/** A container's state from docker's JSON; null when it isn't one. */
export function parseContainerState(json: string): ContainerState | null {
  try {
    const s = JSON.parse(json) as { OOMKilled?: unknown; ExitCode?: unknown };
    if (typeof s !== "object" || s === null || typeof s.OOMKilled !== "boolean") return null;
    return { oomKilled: s.OOMKilled, exitCode: typeof s.ExitCode === "number" ? s.ExitCode : null };
  } catch {
    return null;
  }
}

/** Why a run's container ended without its results (no `.exit` from its wrapper). */
export type NoResults = "timeout" | "output" | "memory" | "limits" | "outside";

/**
 * Why a run's container ended without its results. Under gVisor the wrapper that writes `.exit` runs in the
 * same sandbox as the code: whatever kills the sandbox from outside (`docker kill`, the host's OOM killer, a
 * daemon restart) ends both, so no `.exit` comes; a SIGKILL inside it (the code's own, or timeout(1)'s) leaves
 * `.exit` with 137, which stays the code's result.
 * - Our own stop: the time limit (`killed`) or too much output (`overflow`).
 * - `memory`: docker noted OOMKilled: the run's memory limit ended it. (cgroup v2 counts the host's own OOM
 *   killer there too; the two can't be told apart, so that stays "memory".)
 * - `outside`: SIGKILL (137) that neither we nor the memory limit sent, or the container gone before its state
 *   was read: not the code's doing. The run is given back as the node's failure, not as the code's result.
 * - `limits`: anything else (its processes, its files).
 */
export function noResultsReason(o: {
  killed: boolean;
  overflow: boolean;
  exitCode: number | null;
  state: ContainerState | null;
}): NoResults {
  if (o.killed) return "timeout";
  if (o.overflow) return "output";
  if (o.state?.oomKilled) return "memory";
  if (o.exitCode === 137) return "outside";
  return "limits";
}

/** A run's container name: the node's own prefix (its image prefix), then a fresh id. */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The containers of this node's runs in a listing of ended ones (`docker ps -a --format {{.Names}}`): only
 * names of this prefix followed by a run's id, never a terminal's, a session's or another program's.
 */
export function leftoverRuns(listing: string, prefix: string): string[] {
  return listing
    .split("\n")
    .map((l) => l.trim())
    .filter((n) => n.startsWith(prefix) && RUN_ID.test(n.slice(prefix.length)));
}

/** A run's container's state; null when docker has none (gone already) or can't say. */
export async function containerState(docker: string, name: string): Promise<ContainerState | null> {
  try {
    const { stdout } = await run(docker, ["inspect", "--format", "{{json .State}}", name], { timeout: 15_000 });
    return parseContainerState(stdout.trim());
  } catch {
    return null;
  }
}

/**
 * Removes the containers of runs an earlier agent left when it stopped mid-run: ended ones with the lab's label
 * whose names are this node's runs (leftoverRuns). The names removed; none when docker can't be asked.
 */
export async function removeLeftoverRuns(docker: string, prefix: string): Promise<string[]> {
  try {
    const { stdout } = await run(
      docker,
      [
        "ps",
        "-a",
        "--filter",
        "label=academy.lab=1",
        "--filter",
        "status=exited",
        "--filter",
        "status=dead",
        "--format",
        "{{.Names}}",
      ],
      { timeout: 15_000 },
    );
    const names = leftoverRuns(stdout, prefix);
    if (names.length > 0) await run(docker, ["rm", "-f", ...names], { timeout: 60_000 });
    return names;
  } catch {
    return [];
  }
}

/**
 * A run whose container gave no results back (noResultsReason): the time limit, the output, its memory or its
 * other limits are the code's result; a stop from outside the run throws, so the run counts as the node's
 * failure and not the code's. `state` reads the container's state, only when we didn't stop it ourselves.
 */
export async function withoutResults(
  req: SandboxRequest,
  o: { killed: boolean; overflow: boolean; exitCode: number | null; durationMs: number; memoryMb: number },
  state: () => Promise<ContainerState | null>,
): Promise<SandboxResult> {
  const why = noResultsReason({ ...o, state: o.killed || o.overflow ? null : await state() });
  if (why === "outside")
    throw new Error(`the run's container was stopped from outside (${o.exitCode}), not by the code: run it again`);
  const message =
    why === "timeout"
      ? `timed out after ${req.timeoutMs} ms`
      : why === "memory"
        ? `the run used up its memory (${o.memoryMb} MB)`
        : "the run was stopped (memory, process or output limit)";
  return {
    stdout: "",
    stderr: message,
    exitCode: null,
    timedOut: o.killed,
    durationMs: o.durationMs,
    tests: req.tests !== undefined ? [{ name: "run tests", passed: false, message }] : [],
    ...(req.http ? { http: [] } : {}),
  };
}
