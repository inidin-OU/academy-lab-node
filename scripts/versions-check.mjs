#!/usr/bin/env node
// The versions bench (the portal's ADR on agreed versions, 01.12.2026): versions.json is the one list of what
// this repository builds and tests with. Nothing floats: Node exactly (.nvmrc), pnpm exactly (packageManager),
// every container image by its digest, every pinned tool as the list says. A change of any of them is a pull
// request of its own, after the owner approved it; a candidate run tries new versions first (--candidate).
// The same file in every repository of the platform; only versions.json differs.
//
//   node scripts/versions-check.mjs                      checks the checkout against versions.json (CI, locally)
//   node scripts/versions-check.mjs --list               prints the list
//   node scripts/versions-check.mjs --image <key>        prints the image a CI step runs (versions.json "ci"), so
//                                                        that a candidate run's working copy decides it
//   node scripts/versions-check.mjs --candidate <json>   puts candidate versions into the working copy (a candidate
//                                                        run only, never committed): {"node", "pnpm", "images": [ref],
//                                                        "pins": {"<name>": "<value>"}}
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const root = process.cwd();
const listFile = join(root, "versions.json");
const list = JSON.parse(readFileSync(listFile, "utf8"));
const DIGEST = /@sha256:[0-9a-f]{64}$/;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".next", "coverage", "reports", "snapshots", ".local"]);
/** Base images also caught in workflows and shell scripts by name, besides those on the list. */
const BASES = ["node", "debian", "alpine", "ubuntu", "postgres", "redis", "caddy", "nginx", "python", "golang"];

const posix = (p) => p.split(sep).join("/");
/** docker.io/library/node:26 → node:26; a name keeps its registry otherwise. */
const normal = (ref) => ref.replace(/^docker\.io\//, "").replace(/^library\//, "");
const nameOf = (ref) =>
  normal(ref)
    .replace(/@sha256:.*$/, "")
    .replace(/:[^/:]*$/, "");
const own = (ref) =>
  (list.own ?? []).some((o) => (o.endsWith("/*") ? nameOf(ref).startsWith(o.slice(0, -1)) : nameOf(ref) === o));

/** The files that name versions: Dockerfiles, compose files, workflows, image lists and shell scripts. */
function files(dir = root, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !(e.name.startsWith(".") && ![".gitea", ".github"].includes(e.name)))
        files(join(dir, e.name), out);
      continue;
    }
    const rel = posix(relative(root, join(dir, e.name)));
    const workflow = /^\.(gitea|github)\/workflows\/[^/]+\.ya?ml$/.test(rel);
    if (
      workflow ||
      /(^|[./])Dockerfile([.-][^/]*)?$/.test(e.name) ||
      /^(docker-)?compose[^/]*\.ya?ml$/.test(e.name) ||
      /(^|\.)images\.env$/.test(e.name) ||
      (e.name.endsWith(".sh") && !/(^|\/)test\/(?!stack\/)/.test(rel))
    )
      out.push({ rel, workflow });
  }
  return out;
}

const allowed = (rel, line) => (list.allow ?? []).some((a) => a.file === rel && line.includes(a.match));
const problems = [];
const seen = new Set();
const flag = (rel, n, line, why) => {
  if (!allowed(rel, line)) problems.push(`${rel}:${n}: ${why}\n    ${line.trim().slice(0, 160)}`);
};

/** One image reference: by its digest, and that digest the list's. */
function image(rel, n, line, ref) {
  if (!ref || own(ref)) return;
  if (ref.includes("${")) return flag(rel, n, line, `a version from a variable (${ref}): name the image by its digest`);
  if (!DIGEST.test(ref)) return flag(rel, n, line, `${ref} has no digest: an image is named by its digest`);
  if (/:latest@/.test(ref)) return flag(rel, n, line, `${ref}: no :latest, the tag of the version`);
  const listed = (list.images ?? []).map(normal);
  seen.add(normal(ref));
  if (!listed.includes(normal(ref)))
    flag(rel, n, line, `${normal(ref)} is not on versions.json's list (another version needs the owner's approval)`);
}

/** A Dockerfile's FROM: its image, unless a stage, scratch or an ARG checked elsewhere. */
function fromLine(f, n, line, ref) {
  const whole = /^\$\{?([A-Z0-9_]+)\}?$/.exec(ref);
  if (ref === "scratch" || f.stages.has(ref.toLowerCase())) return;
  if (whole && f.args.has(whole[1])) return;
  image(f.rel, n, line, ref);
}

/** In a docker or podman command: a base's name with a tag, and any name/name:tag (a path has no tag). */
function dockerLine(f, n, line) {
  const refs = new Set([...line.matchAll(f.byName)].map((m) => m[1]));
  for (const m of line.matchAll(
    /(?<![\w./:@-])([a-z0-9][a-z0-9.-]*(?:\/[a-z0-9._-]+)+:[A-Za-z0-9${][A-Za-z0-9_.${}-]*(?:@sha256:[0-9a-f]{64})?)(?![\w/:])/g,
  ))
    refs.add(m[1]);
  for (const ref of refs) image(f.rel, n, line, ref);
}

/** Outside a docker command an image pinned by its digest is one too (a script's list of systems). */
function pinnedLine(f, n, line) {
  if (/^\s*(FROM|ARG|image:)/i.test(line)) return;
  for (const m of line.matchAll(/(?<![\w./:@-])([a-z0-9][a-z0-9./_-]*:[A-Za-z0-9_.-]+@sha256:[0-9a-f]{64})/g))
    image(f.rel, n, line, m[1]);
}

/** Node in a workflow and in a build: exactly, from .nvmrc. */
function nodeLine(f, n, line) {
  if (f.workflow && /^\s*node-version:/.test(line)) flag(f.rel, n, line, "setup-node takes node-version-file: .nvmrc");
  const nvf = /^\s*node-version-file:\s*(\S+)/.exec(line);
  if (f.workflow && nvf && nvf[1] !== ".nvmrc") flag(f.rel, n, line, "setup-node takes node-version-file: .nvmrc");
  if (/cut -d\. -f1 \.nvmrc|NODE_MAJOR/.test(line)) flag(f.rel, n, line, "Node's major only: take the exact version");
}

/** One line: the first rule that names an image takes it; the Node rules apply to every line. */
function checkLine(f, n, line, docker) {
  nodeLine(f, n, line);
  const from = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/i.exec(line);
  if (from && !f.rel.endsWith(".sh")) return fromLine(f, n, line, from[1]);
  const arg = /^\s*(?:ARG\s+|export\s+)?([A-Z0-9_]*IMAGE)=["']?([^\s"']+)/.exec(line);
  // A value worked out at run time ($(…), $VAR) comes from versions.json (--image) or is checked where it is set.
  if (arg) return arg[2].startsWith("$") ? undefined : image(f.rel, n, line, arg[2]);
  const compose = /^\s*image:\s*["']?([^\s"']+)/.exec(line);
  if (compose && !compose[1].includes("${")) return image(f.rel, n, line, compose[1]);
  return docker ? dockerLine(f, n, line) : pinnedLine(f, n, line);
}

/** A base's name with a tag (and its digest, if any), for docker commands. */
function byNameOf() {
  const names = [...new Set([...BASES, ...(list.images ?? []).map(nameOf)])].map((s) =>
    s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"),
  );
  return new RegExp(
    `(?<![\\w./:@-])((?:docker\\.io/|ghcr\\.io/|quay\\.io/)?(?:library/)?(?:${names.join("|")}):[A-Za-z0-9\${][A-Za-z0-9_.\${}-]*(?:@sha256:[0-9a-f]{64})?)(?![\\w/:])`,
    "g",
  );
}

function checkFile({ rel, workflow }) {
  const text = readFileSync(join(root, rel), "utf8");
  const lines = text.split(/\r?\n/);
  const f = {
    rel,
    workflow,
    stages: new Set([...text.matchAll(/^\s*FROM\s+\S+\s+AS\s+(\S+)/gim)].map((m) => m[1].toLowerCase())),
    // An ARG with a default is checked on its own line; one without gets its value where the build is called.
    args: new Set([...text.matchAll(/^\s*ARG\s+([A-Z0-9_]+)(?:=|\s|$)/gm)].map((m) => m[1])),
    byName: byNameOf(),
  };
  // A docker or podman command, with its continuation lines.
  let docker = false;
  lines.forEach((line, i) => {
    docker = /\b(docker|podman)\b/.test(line) || (docker && /\\\s*$/.test(lines[i - 1] ?? ""));
    if (!/^\s*#/.test(line)) checkLine(f, i + 1, line, docker);
  });
}

/** Node and pnpm exactly as the list says. */
function checkTools() {
  const nvmrc = existsSync(join(root, ".nvmrc")) ? readFileSync(join(root, ".nvmrc"), "utf8").trim() : null;
  if (list.node && nvmrc !== list.node) problems.push(`.nvmrc: "${nvmrc}", the list says ${list.node} (exactly)`);
  const pkg = existsSync(join(root, "package.json"))
    ? JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    : {};
  if (list.pnpm && pkg.packageManager !== `pnpm@${list.pnpm}`)
    problems.push(`package.json packageManager: "${pkg.packageManager}", the list says pnpm@${list.pnpm}`);
}

/** The list itself: CI's images are on it, and every image on it is used. */
function checkList() {
  for (const [key, ref] of Object.entries(list.ci ?? {})) {
    if (!(list.images ?? []).map(normal).includes(normal(ref)))
      problems.push(`versions.json ci.${key}: ${ref} isn't on the list`);
    seen.add(normal(ref));
  }
  for (const ref of (list.images ?? []).map(normal))
    if (!seen.has(ref)) problems.push(`versions.json lists ${ref}, which nothing here uses: take it off the list`);
}

/** Other fixed versions in files, as the list says. */
function checkPins() {
  for (const [name, pin] of Object.entries(list.pins ?? {})) {
    const file = join(root, pin.file);
    const m = existsSync(file) ? new RegExp(pin.pattern, "m").exec(readFileSync(file, "utf8")) : null;
    if (!m) problems.push(`${pin.file}: ${name} not found (${pin.pattern})`);
    else if (m[1] !== pin.value) problems.push(`${pin.file}: ${name} is ${m[1]}, the list says ${pin.value}`);
  }
}

function check() {
  checkTools();
  for (const f of files()) checkFile(f);
  checkList();
  checkPins();
  if (problems.length) {
    console.error(
      `Versions differ from versions.json (${problems.length}):\n${problems.map((p) => `  ${p}`).join("\n")}`,
    );
    console.error(
      "A version is changed only with the owner's approval, in a pull request of its own (a candidate run first).",
    );
    process.exit(1);
  }
  console.log(
    `Versions are the agreed ones: Node ${list.node}, pnpm ${list.pnpm}, ${(list.images ?? []).length} images, ${Object.keys(list.pins ?? {}).length} pins.`,
  );
}

/** A candidate run: the working copy takes the candidate's versions (never committed). */
function candidate(json) {
  const c = JSON.parse(json);
  const changed = [];
  const edit = (rel, fn) => {
    const p = join(root, rel);
    const before = readFileSync(p, "utf8");
    const after = fn(before);
    if (after === before) return;
    writeFileSync(p, after);
    changed.push(rel);
  };
  if (c.node) {
    writeFileSync(join(root, ".nvmrc"), `${c.node}\n`);
    list.node = c.node;
    changed.push(".nvmrc");
  }
  if (c.pnpm) {
    edit("package.json", (s) => s.replace(/"packageManager":\s*"pnpm@[^"]+"/, `"packageManager": "pnpm@${c.pnpm}"`));
    list.pnpm = c.pnpm;
  }
  for (const ref of c.images ?? []) {
    const ciKey = Object.keys(list.ci ?? {}).find((k) => nameOf(list.ci[k]) === nameOf(ref));
    const old =
      (list.images ?? []).find(
        (r) =>
          nameOf(r) === nameOf(ref) &&
          normal(r).split("@")[0].split(":").slice(-1)[0].split("-")[1] ===
            normal(ref).split("@")[0].split(":").slice(-1)[0].split("-")[1],
      ) ?? (list.images ?? []).find((r) => nameOf(r) === nameOf(ref));
    if (!old) throw new Error(`${ref}: no image of that name on the list`);
    for (const f of files()) edit(f.rel, (s) => s.split(old).join(ref).split(normal(old)).join(normal(ref)));
    list.images = list.images.map((r) => (r === old ? ref : r));
    if (ciKey && list.ci[ciKey] === old) list.ci[ciKey] = ref;
  }
  for (const [name, value] of Object.entries(c.pins ?? {})) {
    const pin = list.pins?.[name];
    if (!pin) throw new Error(`${name}: no such pin on the list`);
    edit(pin.file, (s) => s.replace(new RegExp(pin.pattern, "m"), (whole, v) => whole.replace(v, value)));
    pin.value = value;
  }
  writeFileSync(listFile, `${JSON.stringify(list, null, 2)}\n`);
  console.log(
    `Candidate in the working copy (not committed): ${JSON.stringify(c)}\nChanged: ${[...new Set(changed)].join(", ") || "nothing"}`,
  );
}

const [mode, arg] = process.argv.slice(2);
if (mode === "--list")
  console.log(JSON.stringify({ node: list.node, pnpm: list.pnpm, images: list.images, pins: list.pins }, null, 2));
else if (mode === "--candidate") candidate(arg ?? "{}");
else if (mode === "--image") {
  const ref = list.ci?.[arg ?? ""];
  if (!ref) {
    console.error(`versions.json has no ci.${arg}`);
    process.exit(2);
  }
  console.log(ref);
} else check();
