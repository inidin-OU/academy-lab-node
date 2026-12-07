#!/usr/bin/env node
// The comment check (portal ADR 0567): every file says what it holds, every export has a doc comment,
// no code is left commented out, no comment only repeats the next line, and comments are in English.
// The rules are an oxlint plugin (scripts/quality/academy-plugin.mjs, .oxlintrc.comment.json); the gaps
// that were there when the check came are in comment-baseline.json and may only shrink.
//
//   node scripts/comment-check.mjs            check (part of `pnpm lint`, so CI runs it)
//   node scripts/comment-check.mjs --update   lower the baseline (main's nightly run does, ADR 0539)
//
// New code complies at once, and so does code a branch changes: a listed gap in lines the branch
// touched fails too. A file over 500 lines including comments only gets a warning.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCheck } from "./quality/ratchet.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** How to fix each rule, printed under the places that fail. */
const HINTS = {
  "academy/file-header":
    "start the file with a comment that says what it holds and why it exists, e.g. `// The invoice routes: an organisation lists, pays and cancels its invoices.`",
  "academy/export-doc":
    "put a `/** … */` right above the export: what it does or holds, in a full English sentence that says more than its name.",
  "academy/no-commented-code": "delete the code in the comment; Git keeps the old version.",
  "academy/no-filler-comment": "say why the line is there, or drop the comment.",
  "academy/english-comment": "write the comment in English.",
};

/** The export's name is the key of an export-doc finding; the other rules count per file. */
const keyOf = (d) => (d.rule === "academy/export-doc" ? (/"([^"]+)"/.exec(d.message)?.[1] ?? null) : null);

/** Warns about files over 500 lines with comments: each one the branch changed, and how many there are in all. */
function warnLong(diagnostics, changed) {
  const long = diagnostics.filter((d) => d.rule === "academy/file-length");
  const mine = long.filter((d) => changed[d.file]);
  for (const d of mine) console.warn(`warning: ${d.file}: ${d.message} Split it where it falls into parts.`);
  if (long.length)
    console.warn(`warning: ${long.length} files have over 500 lines with comments (a warning, not an error)`);
}

process.exit(
  runCheck({
    name: "comment check",
    root,
    config: ".oxlintrc.comment.json",
    baseline: "comment-baseline.json",
    keyOf,
    hints: HINTS,
    extra: warnLong,
  }),
);
