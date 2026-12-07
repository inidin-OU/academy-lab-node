import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SandboxReport } from "../src/agent/provision.js";
import { dockerSizeMb, imageStorage } from "../src/agent/storage.js";

/**
 * Where a node keeps its images (the portal's ADR 0487): the agent reports where docker keeps them and how
 * much room is left there, so the console can check the room before it assigns images.
 */

describe("where a node keeps its images", () => {
  it("reads docker's sizes, in decimal units", () => {
    expect(dockerSizeMb("0B")).toBe(0);
    expect(dockerSizeMb("512MB")).toBe(488);
    expect(dockerSizeMb("3.172GB")).toBe(3025);
    expect(dockerSizeMb("1.5TB")).toBe(1430511);
    expect(dockerSizeMb("12 kB")).toBe(0);
    expect(dockerSizeMb("a lot")).toBeNull();
  });

  it("reports docker's folder, its disk's room and what the images take; nothing when docker can't say", async () => {
    const asked: string[] = [];
    const stat = async (path: string) => {
      asked.push(path);
      return { blocks: 1000 * 256, bavail: 600 * 256, bsize: 4096 };
    };
    const docker = async (args: string[]) =>
      args[0] === "info" ? "/data/var/lib/docker\n" : "Images=3.172GB\nContainers=0B\nLocal Volumes=1.2GB\n";
    expect(await imageStorage(docker, stat)).toEqual({
      dir: "/data/var/lib/docker",
      totalMb: 1000,
      freeMb: 600,
      usedMb: 3025,
    });
    expect(asked).toEqual(["/data/var/lib/docker"]);
    // No docker, an odd answer, a disk that can't be read: nothing, so the heartbeat goes on.
    expect(await imageStorage(async () => Promise.reject(new Error("no docker")), stat)).toBeUndefined();
    expect(await imageStorage(async () => "relative/path", stat)).toBeUndefined();
    expect(await imageStorage(docker, async () => Promise.reject(new Error("EACCES")))).toBeUndefined();
    // Without docker's sizes the room alone.
    expect(await imageStorage(async (a) => (a[0] === "info" ? "/var/lib/docker" : ""), stat)).toEqual({
      dir: "/var/lib/docker",
      totalMb: 1000,
      freeMb: 600,
    });
  });

  it("puts the storage into the sandbox report", async () => {
    const report = new SandboxReport({
      runtime: "container",
      gvisorRelease: join(tmpdir(), "no-such-release"),
      statfs: async () => ({ blocks: 100 * 256, bavail: 40 * 256, bsize: 4096 }),
      docker: async (args) => {
        if (args[0] === "info") return "/var/lib/docker";
        if (args[0] === "system") return "Images=2GB";
        throw new Error("no such command");
      },
    });
    expect(await report.get()).toEqual({
      runtime: "container",
      gvisor: null,
      storage: { dir: "/var/lib/docker", totalMb: 100, freeMb: 40, usedMb: 1907 },
    });
    // The gVisor release deploy/install-gvisor.sh records; no docker: no storage, the rest still.
    const release = join(mkdtempSync(join(tmpdir(), "gvisor-")), ".release");
    writeFileSync(release, "20261109.0\n");
    const bare = new SandboxReport({
      runtime: "process",
      gvisorRelease: release,
      docker: async () => Promise.reject(new Error("no docker")),
    });
    expect(await bare.get()).toEqual({ runtime: "process", gvisor: "20261109.0" });
  });
});
