#!/usr/bin/env node
// Finds a key written twice in the same mapping of a workflow file (portal ADR 0531; every repository of the
// platform keeps an exact copy of this file, the copy guard of portal ADR 0568). YAML parsers differ there:
// one refuses the file, another keeps the last key and drops the first one's content without a word (in
// ci.yml a second `inputs:` under workflow_dispatch hid the versions bench's `candidate`, 01.12.2026).
//
//   node scripts/workflow-keys.mjs [file …]     (default: every file in .gitea/workflows)
//
// No YAML library (no new dependency): workflows are block YAML, so the mappings follow the indentation.
// Block scalars (`run: |`), comments and flow collections ({…}, […]) are skipped.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const KEY = /^(\s*)(?:(-)\s+)?("(?:[^"\\]|\\.)*"|'[^']*'|[^\s#'"{[\]}:,-][^#:]*?)\s*:(?:\s+(.*))?$/;

/** The keys written twice in one mapping: [{ line, key, first }] with 1-based line numbers. */
export function duplicateKeys(text) {
  const found = [];
  // Open mappings, innermost last: their indentation and the keys seen in them.
  const stack = [];
  let scalarAbove = -1; // inside a block scalar: lines indented deeper than this belong to it
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (scalarAbove >= 0) {
      if (indent > scalarAbove) continue;
      scalarAbove = -1;
    }
    const m = KEY.exec(raw);
    if (!m) {
      // A list item without a key ("- foo") or a plain value line: no mapping key here.
      while (stack.length && stack.at(-1).indent > indent) stack.pop();
      continue;
    }
    const [, lead, dash, rawKey, value = ""] = m;
    const keyIndent = dash ? lead.length + 2 : lead.length;
    while (stack.length && stack.at(-1).indent > keyIndent) stack.pop();
    // A list item starts a new mapping at its own indentation.
    if (dash) {
      while (stack.length && stack.at(-1).indent >= keyIndent) stack.pop();
      stack.push({ indent: keyIndent, keys: new Map() });
    }
    if (!stack.length || stack.at(-1).indent < keyIndent) stack.push({ indent: keyIndent, keys: new Map() });
    const key = rawKey.replace(/^["']|["']$/g, "");
    const seen = stack.at(-1).keys;
    if (seen.has(key)) found.push({ line: i + 1, key, first: seen.get(key) });
    else seen.set(key, i + 1);
    if (/^[|>][-+0-9]*\s*(#.*)?$/.test(value.trim())) scalarAbove = keyIndent;
  }
  return found;
}

function main(files) {
  const dir = join(root, ".gitea", "workflows");
  const list = files.length
    ? files.map((f) => resolve(f))
    : readdirSync(dir)
        .filter((f) => /\.ya?ml$/.test(f))
        .map((f) => join(dir, f));
  let bad = 0;
  for (const file of list) {
    for (const d of duplicateKeys(readFileSync(file, "utf8"))) {
      bad++;
      const name = relative(root, file).split("\\").join("/");
      console.error(`${name}:${d.line}: "${d.key}" again in the same mapping (first on line ${d.first})`);
    }
  }
  if (bad) process.exit(1);
  console.log(`workflow keys: ${list.length} files, no key twice`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main(process.argv.slice(2));
