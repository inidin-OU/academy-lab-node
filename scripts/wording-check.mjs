#!/usr/bin/env node
// Others' words (portal ADR 0518, 0527 and 0532): a check on the message text of Postgres, Node, OpenSSL
// or the fetch client turns red when one of them rewords a message in a patch or minor release, or a
// server answers in another language. Such checks read the code instead: the SQLSTATE (`code`,
// `constraint_name`), Node's `err.code`, a provider's own code.
//
//   node scripts/wording-check.mjs            check (part of `pnpm lint`, so CI runs it)
//   node scripts/wording-check.mjs --update   write what is fewer now into the baseline
//
// A place is a line, in a test or in the code, that checks a message (toThrow, toMatch, toContain,
// .message, .test(, .includes( on the line or one of the two above) with words that belong to
// another program. A file with more places than wording-baseline.json allows fails; a new file is
// allowed none. A place that is right on purpose says why, on its line or one of the three above:
//   // own words: <why these words cannot change under us>
// --update only lowers numbers and drops files that are clean now; raising one is a person's decision
// in the PR, by hand.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "wording-baseline.json");
const update = process.argv.includes("--update");

/** Words of Postgres, Node, OpenSSL, undici and V8 messages: each has a code to check instead. */
const WORDS =
  /permission denied|does not exist|violates|duplicate key|row-level security|null value in column|syntax error at|deadlock detected|canceling statement|could not serialize|invalid input syntax|value too long|self[- ]signed|altnames|unable to verify|certificate has expired|socket hang up|fetch failed|ECONN(?:REFUSED|RESET)|ENOTFOUND|EADDRINUSE|ETIMEDOUT|is not valid JSON|Unexpected token|Cannot read propert/i;
/** A check on a message's text. */
const CHECK = /toThrow(?:Error)?\(|toMatch\(|toContain\(|\.message\b|\.test\(|\.includes\(/;
const MARK = /\/\/ own words: \S/;
const COMMENT = /^\s*(?:\/\/|\*|\/\*)/;
/** Not a check on words: an error the code makes itself, or a check that already reads the code. */
const NOT_WORDS = /new \w*Error\(|\.code\b|\bcode: /;

const scanned = (f) =>
  /\.(?:[cm]?[jt]sx?)$/.test(f) &&
  !f.startsWith("docs/") &&
  !f.includes("/fixtures/") &&
  f !== "scripts/wording-check.mjs";

/** Places per file: { file: count }. */
function measure() {
  const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .filter(scanned);
  const found = {};
  for (const f of files) {
    const path = join(root, f);
    if (!existsSync(path)) continue;
    const lines = readFileSync(path, "utf8").split("\n");
    let n = 0;
    lines.forEach((line, i) => {
      if (COMMENT.test(line) || NOT_WORDS.test(line) || !WORDS.test(line.replace(/\s\/\/ .*$/, ""))) return;
      if (![0, 1, 2].some((back) => CHECK.test(lines[i - back] ?? ""))) return;
      if ([0, 1, 2, 3].some((back) => MARK.test(lines[i - back] ?? ""))) return;
      n++;
    });
    if (n) found[f] = n;
  }
  return found;
}

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
const found = measure();

if (update) {
  const next = {};
  for (const [f, allowed] of Object.entries(baseline)) {
    const now = found[f] ?? 0;
    if (now > 0) next[f] = Math.min(allowed, now);
  }
  writeFileSync(baselinePath, JSON.stringify(next, null, 2) + "\n");
  console.log(`wording baseline: ${Object.keys(next).length} files`);
  process.exit(0);
}

const over = Object.entries(found).filter(([f, n]) => n > (baseline[f] ?? 0));
if (over.length) {
  console.error("Checks on another program's message text (ADR 0532): check its code instead (SQLSTATE and");
  console.error("constraint_name, err.code, the provider's code); a place that is right on purpose gets");
  console.error("`// own words: <why>`.");
  for (const [f, n] of over) console.error(`  ${f}: ${n} place(s), ${baseline[f] ?? 0} allowed`);
  process.exit(1);
}
const fewer = Object.entries(baseline).filter(([f, n]) => (found[f] ?? 0) < n).length;
console.log(
  `wording check passed${fewer ? `; ${fewer} listed files have fewer places now (main's nightly run lowers the baseline: nothing to do in a branch)` : ""}`,
);
