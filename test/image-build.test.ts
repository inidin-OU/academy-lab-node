import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { baseImage, ImageBuilder, LIST_PACKAGES, parsePackages } from "../src/agent/image-build.js";
import type { RunDocker } from "../src/agent/docker-run.js";

/** The lab images a node builds itself (the portal's ADR 0493): build, smoke test under gVisor, keep or drop. */

const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("the node's builder", () => {
  const job = {
    imageId: randomUUID(),
    versionId: randomUUID(),
    key: "python",
    hash: "a".repeat(16),
    files: { Dockerfile: b64("FROM scratch\n") },
    smoke: "python3 -c 'print(1)'",
    tag: `academy-img/platform/python:v1-${"a".repeat(16)}`,
    alias: true,
    proxy: "http://proxy.internal:3128",
  };
  const builder = (answers: (args: string[]) => { code: number | null; output: string }) => {
    const calls: string[][] = [];
    const run: RunDocker = async (args) => {
      calls.push(args);
      return answers(args);
    };
    const b = new ImageBuilder({
      client: { claimImageBuild: async () => null, imageBuildResult: async () => true },
      imagePrefix: "academy-lab",
      ociRuntime: "runsc",
      labels: true,
      run,
      log: { info: () => {}, error: () => {} },
    });
    return { b, calls };
  };

  it("builds with the proxy, tests under gVisor without network, then gives the platform's short name", async () => {
    const { b, calls } = builder((args) =>
      args[0] === "image" ? { code: 0, output: String(200 * 2 ** 20) } : { code: 0, output: "ok" },
    );
    expect(await b.build(job)).toMatchObject({ ok: true, sizeMb: 200 });
    expect(calls.map((c) => c[0])).toEqual(["build", "run", "tag", "image", "run"]);
    expect(calls[0]).toEqual(
      expect.arrayContaining(["--build-arg", "HTTPS_PROXY=http://proxy.internal:3128", "-t", job.tag]),
    );
    expect(calls[0]).toContain(`academy.image=${job.imageId}`);
    expect(calls[1]).toEqual(expect.arrayContaining(["--runtime=runsc", "--network=none", job.tag, job.smoke]));
    expect(calls[2]).toEqual(["tag", job.tag, "academy-lab/python:latest"]);
  });

  it("builds without docker's cache only when the order says so (a security build)", async () => {
    const answer = (args: string[]) => ({ code: 0, output: args[0] === "image" ? "1" : "ok" });
    const cached = builder(answer);
    await cached.b.build(job);
    expect(cached.calls[0]).not.toContain("--no-cache");
    const fresh = builder(answer);
    await fresh.b.build({ ...job, noCache: true });
    expect(fresh.calls[0]).toEqual(expect.arrayContaining(["build", "--pull", "--no-cache", "-t", job.tag]));
  });

  it("lists the built image's packages as a learner's run, and builds on when the list fails", async () => {
    const list = "Debian\topenssl\t3.5.1-1\nPyPI\trequests\t2.32.5\nDebian\topenssl\t3.5.1-1\n";
    const { b, calls } = builder((args) =>
      args.includes(LIST_PACKAGES) ? { code: 0, output: list } : { code: 0, output: args[0] === "image" ? "1" : "ok" },
    );
    expect((await b.build(job)).packages).toEqual([
      { ecosystem: "Debian", name: "openssl", version: "3.5.1-1" },
      { ecosystem: "PyPI", name: "requests", version: "2.32.5" },
    ]);
    expect(calls[4]).toEqual(
      expect.arrayContaining(["--runtime=runsc", "--network=none", "--user=65534:65534", job.tag]),
    );
    const failing = builder((args) =>
      args.includes(LIST_PACKAGES) ? { code: 1, output: "" } : { code: 0, output: "ok" },
    );
    const outcome = await failing.b.build(job);
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.packages).toBeUndefined();
    expect(outcome.log).toContain("the image's packages could not be listed");
  });

  it("keeps only well-formed package lines", () => {
    expect(
      parsePackages(
        ["Debian\tzlib\t1:1.3", "Other\tx\t1", "npm\tleft-pad", "Go\tstdlib\t1.27.0\textra", ""].join("\n"),
      ),
    ).toEqual([{ ecosystem: "Debian", name: "zlib", version: "1:1.3" }]);
  });

  it("leaves the running version's name alone when the smoke test fails, and refuses a tag not its own", async () => {
    const { b, calls } = builder((args) =>
      args[0] === "run" ? { code: 1, output: "no python" } : { code: 0, output: "" },
    );
    expect(await b.build(job)).toMatchObject({ ok: false });
    expect(calls.map((c) => c[0])).toEqual(["build", "run"]);
    expect(await builder(() => ({ code: 0, output: "" })).b.build({ ...job, tag: "evil/other:latest" })).toMatchObject({
      ok: false,
    });
  });

  it("knows which of the sandbox's short names it built itself, so runs start those", async () => {
    const { b } = builder((args) =>
      args[0] === "image" && args[1] === "ls"
        ? {
            code: 0,
            output: [
              "academy-img/platform/python:v1-aaaaaaaaaaaaaaaa",
              "academy-lab/python:latest",
              "academy-lab/go:v2",
            ].join("\n"),
          }
        : { code: 0, output: "" },
    );
    expect(b.owns("python")).toBe(false);
    await b.refreshOwn();
    expect(b.owns("python")).toBe(true);
    expect(b.owns("go")).toBe(false);
  });

  it("drops images no longer assigned with their short name, and older versions of kept ones", async () => {
    const kept = randomUUID();
    const gone = randomUUID();
    const labels: Record<string, string> = { k1: kept, k2: kept, g1: gone };
    const { b, calls } = builder((args) => {
      if (args[0] === "image" && args[1] === "ls")
        return {
          code: 0,
          output: [
            "academy-img/platform/python:v2-dddddddddddddddd k1",
            "academy-lab/python:latest k1",
            "academy-img/platform/python:v1-aaaaaaaaaaaaaaaa k2",
            "academy-img/platform/go:v1-eeeeeeeeeeeeeeee g1",
            "academy-lab/go:latest g1",
          ].join("\n"),
        };
      if (args[0] === "image" && args[1] === "inspect") return { code: 0, output: labels[args.at(-1)!] ?? "" };
      return { code: 0, output: "" };
    });
    await b.prune([{ id: kept, tags: ["academy-img/platform/python:v2-dddddddddddddddd"] }]);
    expect(calls.filter((c) => c[1] === "rm").map((c) => c[2])).toEqual([
      "academy-img/platform/python:v1-aaaaaaaaaaaaaaaa",
      "academy-img/platform/go:v1-eeeeeeeeeeeeeeee",
      "academy-lab/go:latest",
    ]);
  });

  it("leaves environment images alone: they inherit a lab image's label but are not its versions", async () => {
    const kept = randomUUID();
    const { b, calls } = builder((args) => {
      if (args[0] === "image" && args[1] === "ls")
        return {
          code: 0,
          output: [
            "academy-img/platform/workplace:v1-dddddddddddddddd k1",
            "academy-lab/workplace:latest k1",
            // Built FROM the workplace image: docker hands its academy.image label on.
            "academy-env/a290e37544a177c7:latest e1",
          ].join("\n"),
        };
      if (args[0] === "image" && args[1] === "inspect") return { code: 0, output: kept };
      return { code: 0, output: "" };
    });
    await b.prune([{ id: kept, tags: ["academy-img/platform/workplace:v1-dddddddddddddddd"] }]);
    expect(calls.filter((c) => c[1] === "rm")).toEqual([]);
    // Not even looked at: the sandbox's pruneEnvironments keeps or drops it by the portal's list.
    expect(calls.some((c) => c[1] === "inspect" && c.at(-1) === "e1")).toBe(false);
  });

  it("keeps an older version that running courses hold (the portal's ADR 0517)", async () => {
    const kept = randomUUID();
    const { b, calls } = builder((args) => {
      if (args[0] === "image" && args[1] === "ls")
        return {
          code: 0,
          output: [
            "academy-img/platform/python:v2-dddddddddddddddd k1",
            "academy-img/platform/python:v1-aaaaaaaaaaaaaaaa k1",
            "academy-img/platform/python:v0-ffffffffffffffff k1",
          ].join("\n"),
        };
      if (args[0] === "image" && args[1] === "inspect") return { code: 0, output: kept };
      return { code: 0, output: "" };
    });
    await b.prune([
      {
        id: kept,
        tags: ["academy-img/platform/python:v2-dddddddddddddddd"],
        held: ["academy-img/platform/python:v1-aaaaaaaaaaaaaaaa"],
      },
    ]);
    expect(calls.filter((c) => c[1] === "rm").map((c) => c[2])).toEqual([
      "academy-img/platform/python:v0-ffffffffffffffff",
    ]);
  });

  it("knows a versioned tag as its own only when it built that image", async () => {
    const own = "academy-img/platform/python:v1-aaaaaaaaaaaaaaaa";
    const { b } = builder((args) =>
      args[1] === "inspect"
        ? args.at(-1) === own
          ? { code: 0, output: randomUUID() }
          : { code: 0, output: "" }
        : { code: 1, output: "" },
    );
    expect(await b.builtHere(own)).toBe(true);
    // Carrying the tag isn't enough: without the builder's label it isn't its own.
    expect(await b.builtHere("academy-img/platform/python:v2-dddddddddddddddd")).toBe(false);
    expect(await b.builtHere("python:3.12")).toBe(false);
  });
});

describe("a failed build says when the node's containers can't get out (the console's ADR 0007)", () => {
  const job = {
    imageId: randomUUID(),
    versionId: randomUUID(),
    key: "python",
    hash: "b".repeat(16),
    files: { Dockerfile: b64("FROM python:3.12-slim-trixie@sha256:abc\nRUN pip install numpy\n") },
    smoke: "",
    tag: `academy-img/platform/python:v2-${"b".repeat(16)}`,
    alias: true,
    proxy: null as string | null,
  };
  const builder = (lookup: number | null) => {
    const calls: string[][] = [];
    const run: RunDocker = async (args) => {
      calls.push(args);
      if (args[0] === "build") return { code: 1, output: "Temporary failure in name resolution" };
      return { code: lookup, output: "" };
    };
    const b = new ImageBuilder({
      client: { claimImageBuild: async () => null, imageBuildResult: async () => true },
      imagePrefix: "academy-lab",
      ociRuntime: "runsc",
      labels: true,
      run,
      log: { info: () => {}, error: () => {} },
    });
    return { b, calls };
  };

  it("looks a name up in the base image on docker's bridge, unprivileged, and says what to do", async () => {
    const { b, calls } = builder(2);
    const out = await b.build(job);
    expect(out.ok).toBe(false);
    expect(out.log).toContain("Containers on this node get no name looked up");
    expect(out.log).toContain("sudo academy-network status");
    expect(calls[1]).toEqual(
      expect.arrayContaining(["run", "--network=bridge", "--user=65534:65534", "--cap-drop=ALL", "getent"]),
    );
    expect(calls[1]).toContain("python:3.12-slim-trixie@sha256:abc");
    // No answer in time counts the same.
    expect((await builder(null).b.build(job)).log).toContain("no answer");
  });

  it("says nothing more when the lookup works, can't tell, or the node builds through a proxy", async () => {
    expect((await builder(0).b.build(job)).log).not.toContain("!!");
    expect((await builder(127).b.build(job)).log).not.toContain("!!");
    const proxied = builder(2);
    expect((await proxied.b.build({ ...job, proxy: "http://proxy.internal:3128" })).log).not.toContain("!!");
    expect(proxied.calls.map((c) => c[0])).toEqual(["build"]);
  });

  it("takes the first stage's plain base image only", () => {
    expect(baseImage("FROM debian:trixie-slim AS base\nFROM scratch\n")).toBe("debian:trixie-slim");
    expect(baseImage("# x\nfrom --platform=linux/amd64 node:26\n")).toBe("node:26");
    expect(baseImage("FROM scratch\n")).toBeNull();
    expect(baseImage("ARG V=3\nFROM python:$V\n")).toBeNull();
    expect(baseImage("RUN true\n")).toBeNull();
  });
});
