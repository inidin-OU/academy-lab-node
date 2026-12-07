#!/usr/bin/env node
// The line limit for the files Oxlint does not read (portal ADR 0570): shell, Python, SQL and CSS stay under 500
// counted lines, like the code under scripts/size-check.mjs. Counted are the lines that are neither blank nor
// comment: `#` in .sh, .bash and .py, `--` and /* … */ in .sql, /* … */ in .css. There is no baseline: every
// file is under the limit, and a file that grows past it fails. This script is the same, byte for byte, in every
// repository of the academy (the copy guard, ADR 0568); the portal holds the original.
//
//   node scripts/lines-check.mjs     check (part of `pnpm lint`, so CI runs it)
//
// Left out, as they are not code a person writes and reads as a whole: migrations (each a dated record, never
// edited afterwards), test fixtures, the generated schema snapshot db/core-schema.sql, the report working copies
// under reports/, and installed or built files. A file past the limit is split by topic, the way the shell
// installers source their parts; a person may not let one through here.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The most counted lines a file may have. */
export const LIMIT = 500;

/** Which comment syntax a file uses, by its extension; null for the files this check does not read. */
export function kindOf(file) {
  const ext = /\.([^./]+)$/.exec(file)?.[1]?.toLowerCase();
  if (ext === "sh" || ext === "bash" || ext === "py") return "hash";
  if (ext === "sql") return "sql";
  if (ext === "css") return "css";
  return null;
}

/** The paths that are not checked, each with the reason it is left out. */
export const EXCLUDED = [
  [/(^|\/)node_modules\//, "installed packages"],
  [/(^|\/)(dist|build|\.next|out|coverage)\//, "built files"],
  [/^reports\//, "report working copies"],
  [/(^|\/)migrations\//, "migrations: dated records, never edited afterwards"],
  [/(^|\/)fixtures?\//, "test fixtures"],
  [/(^|\/)db\/core-schema\.sql$/, "the generated schema snapshot"],
];

/** Whether a path (relative, with /) is left out of the check. */
export const excluded = (file) => EXCLUDED.some(([pattern]) => pattern.test(file));

/** Takes the /* … *\/ comments out of one line; `open` says whether the line starts inside one. */
function withoutBlocks(line, open) {
  let code = "";
  let inside = open;
  let i = 0;
  while (i < line.length) {
    if (inside) {
      const end = line.indexOf("*/", i);
      if (end < 0) return { code, open: true };
      inside = false;
      i = end + 2;
    } else if (line.startsWith("/*", i)) {
      inside = true;
      i += 2;
    } else {
      code += line[i];
      i += 1;
    }
  }
  return { code, open: inside };
}

/** The counted lines of a text: neither blank nor only comment, for the comment syntax `kind`. */
export function countLines(text, kind) {
  let count = 0;
  let open = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (kind === "hash") {
      if (line && !line.startsWith("#")) count += 1;
      continue;
    }
    const part = withoutBlocks(line, open);
    open = part.open;
    const code = kind === "sql" ? part.code.replace(/--.*$/, "") : part.code;
    if (code.trim()) count += 1;
  }
  return count;
}

/** The files the check reads: tracked or new and not ignored, of a kind it knows, not left out. */
export function filesToCheck(root) {
  const listing = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  return [...new Set(listing.split("\0").filter(Boolean))].filter((f) => kindOf(f) && !excluded(f)).sort();
}

/** The files past the limit: [{ file, lines }]; a listed file that is not there (deleted, not committed) is skipped. */
export function pastLimit(root, files = filesToCheck(root)) {
  const found = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      continue;
    }
    const lines = countLines(text, kindOf(file));
    if (lines > LIMIT) found.push({ file, lines });
  }
  return found;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = filesToCheck(root);
  const found = pastLimit(root, files);
  if (found.length) {
    console.error(`lines check: ${found.length} file(s) over ${LIMIT} lines without blank lines and comments:`);
    for (const { file, lines } of found) console.error(`  ${file}: ${lines}`);
    console.error("Split each by topic into parts it loads (portal ADR 0570); there is no baseline to raise.");
    process.exit(1);
  }
  console.log(`lines check passed: ${files.length} shell, Python, SQL and CSS files, each at most ${LIMIT} lines`);
}
