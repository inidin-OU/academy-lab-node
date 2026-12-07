#!/usr/bin/env node
// The copy guard (portal ADR 0568): files the academy's repositories keep byte for byte the same as the portal's.
// This script is itself such a file: the portal holds the original, the console, the site, the fleet and the lab node
// each an exact copy, so the guard works the same everywhere.
//
// The portal holds every original. copied-to.json lists them: the file, the SHA-256 of its text when its copies were
// last taken, and the copies ("<repository>:<path>"). A repository that copies has copies.json: its own name and,
// per copy, the file here, the portal file it is taken from and the SHA-256 recorded when it was taken.
//
//   node scripts/copy-check.mjs                    check (part of `pnpm lint`, so CI runs it)
//   node scripts/copy-check.mjs --from <portal>    a copying repository: take every copy anew from the portal
//                                                  checkout's gitea/main (else origin/main), add the copies the
//                                                  portal lists for this repository, record the hashes
//   node scripts/copy-check.mjs --update           the portal: record its originals' hashes after a change
//   node scripts/copy-check.mjs --repos <folder>   the portal, on a machine with all checkouts in <folder>: which
//                                                  copies lag behind, which are listed on one side only
//
// The check needs no other repository. A copy changed in its own repository alone fails there. An original changed
// in the portal fails the portal's check until --update records it; the message names every repository that then
// needs a --from. Hashes are taken over the text with LF line ends, so a Windows checkout compares the same.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The list of copies in a repository that copies from the portal. */
export const COPIES = "copies.json";
/** The list of originals in the portal, with the copies other repositories keep of them. */
export const ORIGINALS = "copied-to.json";

/** The SHA-256 of a file's text with LF line ends; a file that is not there hashes to "missing". */
export function sha256(bytes) {
  if (bytes === null || bytes === undefined) return "missing";
  return createHash("sha256").update(Buffer.from(bytes).toString("utf8").replace(/\r\n/g, "\n")).digest("hex");
}

/** Reads a file of this checkout, or null when it is not there. */
export function readHere(file, base = root) {
  const path = join(base, file);
  return existsSync(path) ? readFileSync(path) : null;
}

/** The copies whose text differs from the hash recorded for them: [{ file, from, sha256 }]. */
export function stale(copies, read = (file) => readHere(file)) {
  return copies.filter((c) => sha256(read(c.file)) !== c.sha256);
}

/** The originals whose text differs from the hash recorded when their copies were last taken. */
export function moved(originals, read = (file) => readHere(file)) {
  return originals.filter((o) => sha256(read(o.file)) !== o.sha256);
}

/** Splits a copy named "<repository>:<path>" into its parts. */
export function splitCopy(name) {
  const at = name.indexOf(":");
  return { repo: name.slice(0, at), file: name.slice(at + 1) };
}

/** The repositories that hold copies of the given originals, each once, in the order first named. */
export function repositoriesOf(originals) {
  return [...new Set(originals.flatMap((o) => o.copies.map((c) => splitCopy(c).repo)))];
}

/** The originals with their current hashes, and the ones whose hash changed (the portal's --update). */
export function record(originals, read = (file) => readHere(file)) {
  const changed = [];
  const next = originals.map((o) => {
    const hash = sha256(read(o.file));
    if (hash === o.sha256) return o;
    changed.push(o);
    return { ...o, sha256: hash };
  });
  return { originals: next, changed };
}

/** What the portal lists for one repository, as entries of its copies.json: [{ file, from }]. */
export function listedFor(repo, originals) {
  return originals.flatMap((o) =>
    o.copies.map(splitCopy).flatMap((c) => (c.repo === repo ? [{ file: c.file, from: o.file }] : [])),
  );
}

/**
 * Takes the copies over (a copying repository's --from): every copy the portal lists for this repository, with
 * the portal's text. Returns the new list, the copies whose text changes, and the copies listed here only.
 */
export function takeOver(list, portalOriginals, readPortal, readLocal = (file) => readHere(file)) {
  const wanted = listedFor(list.repository, portalOriginals);
  const key = (c) => `${c.file}\u0000${c.from}`;
  const listed = new Set(wanted.map(key));
  const writes = [];
  const copies = wanted.map((c) => {
    const bytes = readPortal(c.from);
    const hash = sha256(bytes);
    if (hash !== sha256(readLocal(c.file))) writes.push({ ...c, bytes });
    return { file: c.file, from: c.from, sha256: hash };
  });
  const dropped = list.copies.filter((c) => !listed.has(key(c)));
  return { list: { ...list, copies }, writes, dropped };
}

/**
 * Compares the portal's list with the copying repositories' lists (the portal's --repos): the copies whose recorded
 * hash is not the original's ("behind"), the copies the portal lists but the repository does not ("missing"), and
 * the copies a repository lists that the portal does not know ("unknown").
 */
export function compare(originals, listsByRepo) {
  const behind = [];
  const missing = [];
  const unknown = [];
  for (const [repo, list] of Object.entries(listsByRepo)) {
    const theirs = new Map((list?.copies ?? []).map((c) => [`${c.file}\u0000${c.from}`, c]));
    for (const want of listedFor(repo, originals)) {
      const k = `${want.file}\u0000${want.from}`;
      const have = theirs.get(k);
      theirs.delete(k);
      if (!have) missing.push({ repo, ...want });
      else if (have.sha256 !== originals.find((o) => o.file === want.from).sha256) behind.push({ repo, ...want });
    }
    for (const c of theirs.values()) unknown.push({ repo, file: c.file, from: c.from });
  }
  return { behind, missing, unknown };
}

/** A file of another checkout as its gitea/main (else origin/main) has it, or null when neither has it. */
function fromMain(checkout, path) {
  for (const ref of ["gitea/main", "origin/main"]) {
    try {
      return execFileSync("git", ["-C", checkout, "show", `${ref}:${path}`], {
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // the next ref
    }
  }
  return null;
}

/**
 * JSON as Prettier writes it at 120 columns, so a written list passes `pnpm format:check`: objects with a key per
 * line, and a list of strings on one line where that line fits.
 */
export function toJson(value) {
  const text = JSON.stringify(value, null, 2);
  const joined = text.replace(/^( *)("[^"\n]+": )\[\n([\s\S]*?)\n\1\]/gm, (all, indent, key, body, at) => {
    const items = body.split("\n").map((line) => line.trim());
    if (items.some((item) => !item.startsWith('"'))) return all;
    const line = `${indent}${key}[${items.join(" ")}]`;
    const comma = text[at + all.length] === "," ? 1 : 0;
    return line.length + comma <= 120 ? line : all;
  });
  return joined + "\n";
}

const readJson = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));
const writeJson = (file, value) => writeFileSync(join(root, file), toJson(value));

/** The check in a copying repository: every copy is still the text it was taken as. */
function checkCopies(list) {
  const bad = stale(list.copies);
  if (!bad.length) {
    console.log(`copy check passed: ${list.copies.length} file(s) are the portal's as taken`);
    return 0;
  }
  console.error(`Copies of the portal's files that were changed here alone (${COPIES}):`);
  for (const c of bad) console.error(`  ${c.file}: no longer the portal's ${c.from}`);
  console.error("Change the portal's file, then take it over: node scripts/copy-check.mjs --from <portal checkout>");
  return 1;
}

/** The check in the portal: no original changed since its copies were last taken, unless --update recorded it. */
function checkOriginals(originals) {
  const changed = moved(originals);
  if (!changed.length) {
    console.log(`copy check passed: ${originals.length} original(s) are as their copies were taken`);
    return 0;
  }
  console.error(`Files other repositories keep exact copies of were changed (${ORIGINALS}):`);
  for (const o of changed) console.error(`  ${o.file} → ${o.copies.join(", ")}`);
  console.error("Record the change: node scripts/copy-check.mjs --update");
  console.error(`After the merge take it over in ${repositoriesOf(changed).join(", ")}:`);
  console.error("  node scripts/copy-check.mjs --from <portal checkout>");
  return 1;
}

/** --update in the portal: write the originals' current hashes and say which repositories must take them over. */
function update() {
  const { originals, changed } = record(readJson(ORIGINALS));
  writeJson(ORIGINALS, originals);
  for (const o of changed) console.log(`recorded ${o.file}; its copies: ${o.copies.join(", ")}`);
  if (changed.length)
    console.log(
      `take it over in ${repositoriesOf(changed).join(", ")} with: node scripts/copy-check.mjs --from <portal>`,
    );
  else console.log("nothing changed");
  return 0;
}

/** --from in a copying repository: take every copy the portal lists for it from the portal checkout's main. */
function from(checkout) {
  const portal = fromMain(checkout, ORIGINALS);
  if (!portal) throw new Error(`${checkout} has no ${ORIGINALS} on gitea/main or origin/main: is it the portal?`);
  const result = takeOver(readJson(COPIES), JSON.parse(portal.toString("utf8")), (path) => {
    const bytes = fromMain(checkout, path);
    if (!bytes) throw new Error(`${path} is in neither gitea/main nor origin/main of ${checkout}`);
    return bytes;
  });
  for (const w of result.writes) {
    const target = join(root, w.file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, w.bytes);
    console.log(`copied ${w.from} (portal) to ${w.file}`);
  }
  for (const d of result.dropped) console.log(`${d.file}: the portal no longer lists it as a copy; it stays as it is`);
  writeJson(COPIES, result.list);
  return 0;
}

/** --repos in the portal: compare with the lists on the main branches of the checkouts in a folder. */
function repos(folder) {
  const originals = readJson(ORIGINALS);
  const lists = {};
  for (const repo of repositoriesOf(originals)) {
    const bytes = fromMain(join(folder, repo), COPIES);
    lists[repo] = bytes ? JSON.parse(bytes.toString("utf8")) : null;
  }
  const { behind, missing, unknown } = compare(originals, lists);
  for (const c of behind) console.log(`behind:  ${c.repo}:${c.file} is not the portal's ${c.from} yet`);
  for (const c of missing) console.log(`missing: ${c.repo} does not list ${c.file} (the portal's ${c.from})`);
  for (const c of unknown) console.log(`unknown: ${c.repo} lists ${c.file} (from ${c.from}); the portal does not`);
  const n = behind.length + missing.length + unknown.length;
  console.log(n ? `${n} difference(s): run --from in the repositories named` : "every copy is the portal's");
  return n ? 1 : 0;
}

function main(argv) {
  const arg = (flag) => (argv.includes(flag) ? resolve(argv[argv.indexOf(flag) + 1] ?? "") : null);
  if (argv.includes("--from")) return from(arg("--from"));
  if (argv.includes("--repos")) return repos(arg("--repos"));
  if (argv.includes("--update")) return update();
  let status = 0;
  if (existsSync(join(root, COPIES))) status |= checkCopies(readJson(COPIES));
  if (existsSync(join(root, ORIGINALS))) status |= checkOriginals(readJson(ORIGINALS));
  return status;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]))
  process.exit(main(process.argv.slice(2)));
