import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ContainerSandbox, CONTAINER_LANGUAGES, dockerRunArgs } from "../src/sandbox/container-sandbox.js";
import { leftoverRuns, noResultsReason, parseContainerState } from "../src/sandbox/run-end.js";

/**
 * Why a run's container ended without its results: the code's limits, or something outside the run (docker
 * kill, the host, a daemon restart), which is no fault of the code. Runs' containers are kept until their state
 * is read, and what a stop mid-run left is removed at the start: only this node's own.
 */

const ID = "0f1e2d3c-4b5a-4968-8776-655443322110";
const ID2 = "11111111-2222-4333-8444-555555555555";

describe("a run's container that ended without its results", () => {
  it("reads docker's state of it", () => {
    expect(parseContainerState('{"Status":"exited","OOMKilled":true,"ExitCode":137}')).toEqual({
      oomKilled: true,
      exitCode: 137,
    });
    expect(parseContainerState('{"OOMKilled":false,"ExitCode":0}')).toEqual({ oomKilled: false, exitCode: 0 });
    expect(parseContainerState("")).toBeNull();
    expect(parseContainerState("null")).toBeNull();
    expect(parseContainerState('{"ExitCode":1}')).toBeNull();
  });

  it("tells the code's limits from a stop outside the run", () => {
    const base = { killed: false, overflow: false, exitCode: 137, state: { oomKilled: false, exitCode: 137 } };
    // Our own stops first, whatever docker says.
    expect(noResultsReason({ ...base, killed: true })).toBe("timeout");
    expect(noResultsReason({ ...base, overflow: true })).toBe("output");
    // The run's memory limit: the code's.
    expect(noResultsReason({ ...base, state: { oomKilled: true, exitCode: 137 } })).toBe("memory");
    // SIGKILL that neither we nor the memory limit sent, or the container gone already: from outside.
    expect(noResultsReason(base)).toBe("outside");
    expect(noResultsReason({ ...base, state: null })).toBe("outside");
    // Anything else ended without results: the code's limits (processes, files).
    expect(noResultsReason({ ...base, exitCode: 1, state: { oomKilled: false, exitCode: 1 } })).toBe("limits");
    expect(noResultsReason({ ...base, exitCode: 0, state: null })).toBe("limits");
  });

  it("keeps a run's container until its state is read, and a terminal's not", () => {
    const opts = {
      name: "academy-lab-x",
      runtime: "runsc",
      image: "academy-lab/python:latest",
      spec: CONTAINER_LANGUAGES.python,
      timeoutMs: 5000,
      command: "true",
    };
    expect(dockerRunArgs({ ...opts, keep: true })).not.toContain("--rm");
    expect(dockerRunArgs(opts)).toContain("--rm");
    expect(dockerRunArgs({ ...opts, terminal: { cols: 80, rows: 24 } })).toContain("--rm");
  });

  it("takes only this node's runs from a listing of ended containers", () => {
    const listing = [
      `academy-lab-${ID}`,
      `academy-lab-term-${ID2}`,
      `academy-session-${ID}`,
      `other-${ID}`,
      `academy-lab-${ID}-x`,
      `nodeb-${ID2}`,
      "",
      `academy-lab-${ID2}\r`,
    ].join("\n");
    expect(leftoverRuns(listing, "academy-lab-")).toEqual([`academy-lab-${ID}`, `academy-lab-${ID2}`]);
    expect(leftoverRuns(listing, "nodeb-")).toEqual([`nodeb-${ID2}`]);
  });
});

/**
 * A stand-in for docker (a shell script, so Linux only: CI runs it): `run` reads the files and ends as told
 * without results, `inspect` answers the state it was given, `ps` lists containers, and every call is noted.
 */
function fakeDocker(runExit: number, state: string | null, ps = "") {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-"));
  writeFileSync(join(dir, "state"), state ?? "");
  writeFileSync(join(dir, "ps"), ps);
  const bin = join(dir, "docker");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `d='${dir}'`,
      'printf "%s\\n" "$*" >> "$d/calls"',
      'case "$1" in',
      `  run) cat > /dev/null; exit ${runExit} ;;`,
      '  inspect) [ -s "$d/state" ] || { echo "No such object" >&2; exit 1; }; cat "$d/state" ;;',
      '  ps) cat "$d/ps" ;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  const calls = () => {
    try {
      return readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  return { bin, calls };
}

const request = { language: "python" as const, code: "print(1)", timeoutMs: 5000 };

describe.skipIf(process.platform === "win32")("a run's end with a stand-in for docker", () => {
  it("gives a SIGKILL from outside the run back as the node's failure, and removes the container", async () => {
    const docker = fakeDocker(137, '{"OOMKilled":false,"ExitCode":137}');
    const sandbox = new ContainerSandbox({ docker: docker.bin });
    await expect(sandbox.execute(request)).rejects.toThrow(/stopped from outside/);
    const calls = docker.calls();
    const name = calls[0]!.match(/--name (academy-lab-[0-9a-f-]{36})/)?.[1];
    expect(name).toBeDefined();
    expect(calls[0]).not.toContain("--rm");
    expect(calls).toContain(`inspect --format {{json .State}} ${name}`);
    await vi.waitFor(() => expect(docker.calls()).toContain(`rm -f ${name}`));
  });

  it("gives the run's memory limit back as the code's result", async () => {
    const docker = fakeDocker(137, '{"OOMKilled":true,"ExitCode":137}');
    const result = await new ContainerSandbox({ docker: docker.bin }).execute({ ...request, tests: "" });
    expect(result).toMatchObject({ exitCode: null, timedOut: false, stdout: "" });
    expect(result.stderr).toContain(`${CONTAINER_LANGUAGES.python.memoryMb} MB`);
    expect(result.tests).toEqual([expect.objectContaining({ passed: false })]);
    await vi.waitFor(() => expect(docker.calls().some((c) => c.startsWith("rm -f academy-lab-"))).toBe(true));
  });

  it("counts a container gone before its state was read as stopped from outside", async () => {
    const docker = fakeDocker(137, null);
    await expect(new ContainerSandbox({ docker: docker.bin }).execute(request)).rejects.toThrow(/stopped from outside/);
  });

  it("removes at the start only the ended runs of this node, with the lab's label", async () => {
    const listing = [`academy-lab-${ID}`, `academy-lab-term-${ID2}`, `other-${ID2}`, `academy-lab-${ID2}`, ""].join(
      "\n",
    );
    const docker = fakeDocker(0, null, listing);
    const removed = await new ContainerSandbox({ docker: docker.bin }).removeLeftovers();
    expect(removed).toEqual([`academy-lab-${ID}`, `academy-lab-${ID2}`]);
    const calls = docker.calls();
    expect(calls[0]).toBe(
      "ps -a --filter label=academy.lab=1 --filter status=exited --filter status=dead --format {{.Names}}",
    );
    expect(calls[1]).toBe(`rm -f academy-lab-${ID} academy-lab-${ID2}`);
    // A node whose prefix is another's touches none of these.
    const other = fakeDocker(0, null, listing);
    expect(await new ContainerSandbox({ docker: other.bin, imagePrefix: "nodeb" }).removeLeftovers()).toEqual([]);
    expect(other.calls().some((c) => c.startsWith("rm"))).toBe(false);
  });
});
