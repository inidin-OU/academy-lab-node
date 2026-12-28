/** Builds assigned lab images, runs their smoke checks and reports their results. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { z } from "zod";
import type { ImageBuildJob, ImageBuildOutcome, KeepImages } from "../protocol/node-protocol.js";
import { ENV_IMAGE_NAME } from "../sandbox/sandbox.js";
import type { RunDocker } from "./docker-run.js";

interface Logger {
  info(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

type Job = z.infer<typeof ImageBuildJob>;
type Outcome = z.input<typeof ImageBuildOutcome>;
type Keep = z.infer<typeof KeepImages>;

/** The client's calls this builder needs (NodeClient has them). */
export interface ImageBuildClient {
  /** `holds`: this node keeps the older versions environments in use build on (the portal's ADR 0517). */
  claimImageBuild(holds?: boolean): Promise<Job | null>;
  imageBuildResult(versionId: string, outcome: Outcome): Promise<boolean>;
}

/** The end of the output that goes to the console. */
const LOG_TAIL = 60_000;
const BUILD_TIMEOUT_MS = 60 * 60_000;
const SMOKE_TIMEOUT_MS = 2 * 60_000;
/** A name lookup in a container: two name servers, their retries, and docker starting it. */
const OUTSIDE_TIMEOUT_MS = 60_000;
/** The name a container looks up after a failed build: docker's registry, which every node needs anyway. */
const OUTSIDE_NAME = "registry-1.docker.io";
/** A path in a recipe: plain segments only (the API checks the same). */
const RECIPE_PATH = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;
const TAG = /^academy-img\/[a-z0-9-]{1,40}\/[a-z0-9][a-z0-9-]{0,39}:v\d{1,6}-[0-9a-f]{16}$/;
/** The label that marks an image this builder made, with the lab image's id. */
export const IMAGE_LABEL = "academy.image";

/**
 * Builds the lab images assigned to this node (ADR 0493): the version's recipe into a folder here,
 * docker build (through the node's proxy if it has one), its smoke test in the new image under gVisor
 * without network, and the answer. Nothing leaves the node: the image is its own, for its own runs.
 * The platform's images also get the short name the sandbox runs (<prefix>/<key>:latest).
 */
export class ImageBuilder {
  /** The platform's images built here, by key: their short name runs (ownImage), not a digest from the registry. */
  private own = new Set<string>();

  constructor(
    private readonly deps: {
      client: ImageBuildClient;
      /** The sandbox's names for the platform's images (LAB_IMAGE_PREFIX). */
      imagePrefix: string;
      ociRuntime: string;
      labels: boolean;
      run: RunDocker;
      log: Logger;
    },
  ) {}

  /** Whether this node built the platform's image of that key itself and has it under its short name. */
  owns(key: string): boolean {
    return this.own.has(key);
  }

  /** Whether the image under this versioned tag is one built here (label academy.image), for an environment's base. */
  async builtHere(tag: string): Promise<boolean> {
    if (!TAG.test(tag)) return false;
    const inspected = await this.deps.run(
      ["image", "inspect", "--format", `{{index .Config.Labels "${IMAGE_LABEL}"}}`, tag],
      30_000,
    );
    return inspected.code === 0 && inspected.output.trim() !== "";
  }

  /** Which of the sandbox's short names are images built here (label academy.image); at the start and after changes. */
  async refreshOwn(): Promise<void> {
    const listed = await this.deps.run(
      ["image", "ls", "--filter", `label=${IMAGE_LABEL}`, "--format", "{{.Repository}}:{{.Tag}}"],
      30_000,
    );
    if (listed.code !== 0) return;
    const prefix = `${this.deps.imagePrefix}/`;
    this.own = new Set(
      listed.output
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith(prefix) && l.endsWith(":latest"))
        .map((l) => l.slice(prefix.length, -":latest".length)),
    );
  }

  /** Takes one build and answers it; false when there was none. */
  async next(): Promise<boolean> {
    const job = await this.deps.client.claimImageBuild(true);
    if (!job) return false;
    this.deps.log.info({ key: job.key, version: job.versionId }, "building a lab image");
    const outcome = await this.build(job).catch((err: unknown): Outcome => ({
      ok: false,
      log: err instanceof Error ? err.message : String(err),
    }));
    this.deps.log[outcome.ok ? "info" : "error"]({ key: job.key, version: job.versionId }, "lab image build finished");
    await this.deps.client.imageBuildResult(job.versionId, { ...outcome, log: outcome.log.slice(-LOG_TAIL) });
    if (outcome.ok) await this.refreshOwn();
    return true;
  }

  async build(job: Job): Promise<Outcome> {
    const { run } = this.deps;
    const fail = (log: string): Outcome => ({ ok: false, log });
    if (!TAG.test(job.tag)) return fail(`not a lab image's tag: ${job.tag}`);
    const bad = Object.keys(job.files).find((p) => !RECIPE_PATH.test(p));
    if (bad) return fail(`the recipe's file ${bad} has no plain name`);
    if (!job.files.Dockerfile) return fail("the recipe has no Dockerfile");
    const dir = await mkdtemp(join(tmpdir(), "academy-lab-image-"));
    let log = "";
    try {
      for (const [path, content] of Object.entries(job.files)) {
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), Buffer.from(content, "base64"));
      }
      // The proxy reaches the build's own steps (docker's predefined build arguments).
      const proxy = job.proxy
        ? ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].flatMap((k) => [
            "--build-arg",
            `${k}=${job.proxy}`,
          ])
        : [];
      const built = await run(
        [
          "build",
          "--pull",
          // A security build (the portal's ADR 0602): no cached step, so apt-get and pip fetch today's packages.
          ...(job.noCache ? ["--no-cache"] : []),
          ...proxy,
          "--label",
          `${IMAGE_LABEL}=${job.imageId}`,
          "--label",
          `academy.image.version=${job.versionId}`,
          "--label",
          `academy.lab.hash=${job.hash}`,
          "-t",
          job.tag,
          dir,
        ],
        BUILD_TIMEOUT_MS,
      );
      log += built.output;
      if (built.code !== 0) {
        // Without a proxy the build's steps go out through docker's bridge: say so when that is shut.
        const outside = job.proxy ? "" : await this.outside(job.files.Dockerfile);
        return fail(`${log}\nthe build ended with ${built.code ?? "no exit code"}${outside}`);
      }
      if (job.smoke) {
        const smoke = await run(this.smokeArgs(job.tag, job.smoke), SMOKE_TIMEOUT_MS);
        log += `\n$ ${job.smoke}\n${smoke.output}`;
        if (smoke.code !== 0) return fail(`${log}\nthe smoke test failed (${smoke.code ?? "no exit code"})`);
      }
      // Only now the platform's short name: a failed build leaves the version that runs as it is.
      if (job.alias) {
        const alias = `${this.deps.imagePrefix}/${job.key}:latest`;
        const tagged = await run(["tag", job.tag, alias], 30_000);
        if (tagged.code !== 0) return fail(`${log}\n${tagged.output}\nthe image couldn't be named ${alias}`);
      }
      const size = Number((await run(["image", "inspect", "--format", "{{.Size}}", job.tag], 30_000)).output.trim());
      // What is in the image, for the platform's inventory (the console's ADR 0012): listed in the image itself,
      // as a learner's run. A list that fails is only noted: the build stands.
      const listed = await run(this.smokeArgs(job.tag, LIST_PACKAGES), SMOKE_TIMEOUT_MS);
      const packages = listed.code === 0 ? parsePackages(listed.output) : [];
      if (listed.code !== 0) log += `\n(the image's packages could not be listed: ${listed.code ?? "no exit code"})`;
      return {
        ok: true,
        log,
        ...(size > 0 ? { sizeMb: Math.round(size / 2 ** 20) } : {}),
        ...(packages.length ? { packages } : {}),
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Drops what the node isn't to keep: images of lab images no longer assigned (with their short
   * name), and older versions of those it keeps unless held for running courses (the portal's ADR 0517).
   * docker refuses an image a container still uses; that one goes at a later beat. Environment images
   * (academy-env/…) are not its own: built FROM a lab image they inherit its label, and only the sandbox's
   * pruneEnvironments drops them, by the portal's list of those in use.
   */
  async prune(keep: Keep): Promise<void> {
    const { run } = this.deps;
    const listed = await run(
      ["image", "ls", "--filter", `label=${IMAGE_LABEL}`, "--format", `{{.Repository}}:{{.Tag}} {{.ID}}`],
      30_000,
    );
    if (listed.code !== 0) return;
    const kept = new Map(keep.map((k) => [k.id, new Set([...k.tags, ...(k.held ?? [])])]));
    const drop: string[] = [];
    for (const line of listed.output.split("\n")) {
      const [ref, id] = line.trim().split(" ");
      if (!ref || !id || ref.endsWith(":<none>") || ENV_IMAGE_NAME.test(ref)) continue;
      const label = (
        await run(["image", "inspect", "--format", `{{index .Config.Labels "${IMAGE_LABEL}"}}`, id], 30_000)
      ).output.trim();
      const tags = kept.get(label);
      const isAlias = ref.startsWith(`${this.deps.imagePrefix}/`);
      // A kept image: only its versions that aren't kept go; its short name stays with the one it names.
      if (tags ? !isAlias && !tags.has(ref) : true) drop.push(ref);
    }
    for (const ref of drop) {
      const gone = await run(["image", "rm", ref], 60_000);
      if (gone.code === 0) this.deps.log.info({ image: ref }, "lab image dropped");
    }
    if (drop.length) await this.refreshOwn();
  }

  /**
   * After a failed build: whether a container on this node gets a name looked up at all, in the recipe's base
   * image on docker's bridge, as the build's steps are. Steps that download (pip, apt, curl) need that; a
   * second firewall that drops forwarded packets takes it (academy-network status, the console's ADR 0007).
   * Empty when the lookup works, or when it can't tell (no plain base image, no getent in it).
   */
  private async outside(dockerfile: string): Promise<string> {
    const base = baseImage(Buffer.from(dockerfile, "base64").toString("utf8"));
    if (!base) return "";
    const looked = await this.deps.run(
      [
        "run",
        "--rm",
        "--pull=never",
        "--network=bridge",
        "--user=65534:65534",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=256m",
        "--pids-limit=64",
        "--entrypoint",
        "getent",
        base,
        "hosts",
        OUTSIDE_NAME,
      ],
      OUTSIDE_TIMEOUT_MS,
    );
    // getent: 0 found, 2 not found; no answer in time is null. Anything else (no getent there, docker's own
    // error) says nothing about the network.
    if (looked.code !== 2 && looked.code !== null) return "";
    return (
      `\n!! Containers on this node get no name looked up (getent hosts ${OUTSIDE_NAME} in ${base}: ` +
      `${looked.code === null ? "no answer" : "not found"}), so the build's steps download nothing (pip, apt, curl). ` +
      "Most often a second firewall drops forwarded packets: on the node, sudo academy-network status says what to do."
    );
  }

  /** As a learner's run: gVisor, no network, nobody, no capabilities, little memory. */
  private smokeArgs(ref: string, smoke: string): string[] {
    return [
      "run",
      "--rm",
      "--pull=never",
      `--runtime=${this.deps.ociRuntime}`,
      "--network=none",
      "--user=65534:65534",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      ...(this.deps.labels ? [] : ["--security-opt=label=disable"]),
      "--memory=1g",
      "--memory-swap=1g",
      "--cpus=1",
      "--pids-limit=256",
      "--log-driver=none",
      "--entrypoint",
      "/bin/sh",
      ref,
      "-c",
      smoke,
    ];
  }
}

/**
 * Lists an image's packages, one `<ecosystem>\t<name>\t<version>` line each: Debian by source package (what
 * Debian's advisories name), the Python distributions, the npm packages beside the image's Node, and Go's
 * standard library. Runs as nobody without network: each part only where its tool is there.
 */
export const LIST_PACKAGES = `export HOME=/tmp GOTOOLCHAIN=local
if command -v dpkg-query >/dev/null 2>&1; then
  dpkg-query -W -f='Debian\\t\${source:Package}\\t\${source:Version}\\n' 2>/dev/null | sort -u
fi
for py in python3 python; do
  if command -v "$py" >/dev/null 2>&1; then
    "$py" -c '
import importlib.metadata as m
for d in m.distributions():
    n = d.metadata["Name"]
    if n:
        print("PyPI\\t" + n.lower() + "\\t" + d.version)
' 2>/dev/null | sort -u
    break
  fi
done
if command -v node >/dev/null 2>&1; then
  node -e '
const fs = require("fs"), path = require("path");
const seen = new Set();
const walk = (dir, depth) => {
  if (depth > 8) return;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (n.startsWith(".")) continue;
    if (n.startsWith("@")) { walk(path.join(dir, n), depth); continue; }
    const p = path.join(dir, n);
    try {
      const j = JSON.parse(fs.readFileSync(path.join(p, "package.json"), "utf8"));
      if (j.name && j.version) seen.add("npm\\t" + j.name + "\\t" + j.version);
    } catch {}
    walk(path.join(p, "node_modules"), depth + 1);
  }
};
walk(path.join(path.dirname(process.execPath), "..", "lib", "node_modules"), 0);
for (const l of [...seen].sort()) console.log(l);
' 2>/dev/null
fi
if command -v go >/dev/null 2>&1; then
  v=$(go env GOVERSION 2>/dev/null)
  [ -n "$v" ] && printf 'Go\\tstdlib\\t%s\\n' "\${v#go}"
fi
true`;

type Ecosystem = "Debian" | "PyPI" | "npm" | "Go";
const ECOSYSTEMS = new Set<string>(["Debian", "PyPI", "npm", "Go"]);
/** The lines of LIST_PACKAGES as packages: well-formed ones only, each once, at most 10000. */
export function parsePackages(output: string): { ecosystem: Ecosystem; name: string; version: string }[] {
  const seen = new Map<string, { ecosystem: Ecosystem; name: string; version: string }>();
  for (const line of output.split(/\r?\n/)) {
    const [ecosystem, name, version, more] = line.split("\t");
    if (more !== undefined || !ecosystem || !ECOSYSTEMS.has(ecosystem)) continue;
    if (!name || !version || name.length > 300 || version.length > 120) continue;
    const key = `${ecosystem}\t${name}\t${version}`;
    if (!seen.has(key)) seen.set(key, { ecosystem: ecosystem as Ecosystem, name, version });
    if (seen.size >= 10_000) break;
  }
  return [...seen.values()];
}

/** The first stage's base image of a recipe: a plain reference only (not scratch, no build argument in it). */
export function baseImage(dockerfile: string): string | null {
  const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)/im.exec(dockerfile)?.[1];
  if (!from || from.includes("$") || from.toLowerCase() === "scratch") return null;
  return from;
}

/** Whether docker on this node has gVisor's runtime: then it builds its images (ADR 0493). */
export async function canBuildImages(run: RunDocker, ociRuntime: string): Promise<boolean> {
  const info = await run(["info", "--format", "{{json .Runtimes}}"], 30_000);
  return info.code === 0 && info.output.includes(`"${ociRuntime}"`);
}
