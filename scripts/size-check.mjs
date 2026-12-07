#!/usr/bin/env node
// The size ratchet (portal ADR 0461): files, functions, complexity, nesting and parameters may not
// grow past the limits in .oxlintrc.size.json. The places that were past them when the ratchet came
// are in size-baseline.json and may only shrink.
//
//   node scripts/size-check.mjs            check (part of `pnpm lint`, so CI runs it)
//   node scripts/size-check.mjs --update   write what is smaller now into the baseline (main's nightly run does,
//                                          not a branch: the portal's ADR 0539)
//
// A new file or function past a limit fails, and so does a listed one that grew. --update only
// lowers numbers and drops places that are within the limits now; it never adds or raises one.
// To let one through anyway, a person decides and edits size-baseline.json by hand in the PR.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "size-baseline.json");
const update = process.argv.includes("--update");
const init = process.argv.includes("--init");

const SIZE_RULES = new Set(["max-lines", "max-lines-per-function", "complexity", "max-depth", "max-params"]);

/** What oxlint finds past the limits: { file: { rule: [values, largest first] } }. */
function measure() {
  const require = createRequire(join(root, "package.json"));
  const bin = join(dirname(require.resolve("oxlint/package.json")), "bin", "oxlint");
  let out;
  try {
    out = execFileSync(process.execPath, [bin, "-c", ".oxlintrc.size.json", "-f", "json"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (err) {
    // oxlint exits with 1 when it reports something; its report is still on stdout.
    if (typeof err.stdout !== "string" || !err.stdout.trim()) throw err;
    out = err.stdout;
  }
  const found = {};
  for (const d of JSON.parse(out).diagnostics) {
    const rule = /\(([\w-]+)\)/.exec(d.code)?.[1] ?? d.code;
    if (!SIZE_RULES.has(rule)) continue;
    const value = Number(/complexity of (\d+)/.exec(d.message)?.[1] ?? /\((\d+)\)/.exec(d.message)?.[1]);
    if (!Number.isFinite(value)) throw new Error(`size-check: no number in "${d.message}"`);
    const file = d.filename.replaceAll("\\", "/");
    ((found[file] ??= {})[rule] ??= []).push(value);
  }
  for (const rules of Object.values(found)) for (const v of Object.values(rules)) v.sort((a, b) => b - a);
  return found;
}

const sortKeys = (o) =>
  Object.fromEntries(
    Object.keys(o)
      .sort()
      .map((k) => [k, o[k]]),
  );
const write = (b) => writeFileSync(baselinePath, `${JSON.stringify(sortKeys(b), null, 2)}\n`);

const now = measure();
if (init) {
  write(now);
  console.log(`size-baseline.json written: ${Object.keys(now).length} files past a limit`);
  process.exit(0);
}
const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};

const grown = [];
let lower = 0;
for (const [file, rules] of Object.entries(now)) {
  for (const [rule, values] of Object.entries(rules)) {
    const allowed = baseline[file]?.[rule] ?? [];
    values.forEach((v, i) => {
      if (i >= allowed.length) grown.push(`${file}: ${rule} ${v} is new past the limit`);
      else if (v > allowed[i]) grown.push(`${file}: ${rule} grew to ${v} (allowed ${allowed[i]})`);
    });
  }
}
for (const [file, rules] of Object.entries(baseline)) {
  for (const [rule, allowed] of Object.entries(rules)) {
    const values = now[file]?.[rule] ?? [];
    if (values.length < allowed.length || values.some((v, i) => v < allowed[i])) lower++;
  }
}

if (update) {
  const next = {};
  for (const [file, rules] of Object.entries(baseline)) {
    for (const [rule, allowed] of Object.entries(rules)) {
      const values = (now[file]?.[rule] ?? []).slice(0, allowed.length).map((v, i) => Math.min(v, allowed[i]));
      if (values.length) (next[file] ??= {})[rule] = values;
    }
  }
  write(next);
  console.log(`size-baseline.json lowered (${lower} places got smaller)`);
}
if (grown.length) {
  console.error('Past the size limits (.oxlintrc.size.json; see CONTRIBUTING/README "Format and lint"):');
  for (const g of grown) console.error(`  ${g}`);
  console.error(
    "Split the file or function. Only a person decides to let one through, by editing size-baseline.json in the PR.",
  );
  process.exit(1);
}
if (!update && lower)
  console.log(
    `size check passed; ${lower} listed places are smaller now (main's nightly run lowers the baseline: nothing to do in a branch)`,
  );
else if (!update) console.log("size check passed");
