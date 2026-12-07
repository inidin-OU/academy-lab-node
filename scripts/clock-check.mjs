#!/usr/bin/env node
// Tests on the real calendar (portal ADR 0518): a test that takes the month, the year, the day or the
// hour of the real clock (in Node or with the database's now()) turns red at a month's start, on New
// Year's Eve or over midnight, depending on when it runs. Such places need a fixed time, or the
// expectation worked out from the same clock as the code under test.
//
//   node scripts/clock-check.mjs            check (part of `pnpm lint`, so CI runs it)
//   node scripts/clock-check.mjs --update   write what is fewer now into the baseline
//
// A test file that has more such places than clock-baseline.json allows fails; a new file is allowed
// none. A place that is right on purpose says why, on its line or one of the three above:
//   // fixed clock: <why it cannot turn red>        (in code)
//   -- fixed clock: <why it cannot turn red>        (inside SQL)
// Files that fix the time themselves (vi.useFakeTimers / vi.setSystemTime) are not counted.
//
// The second kind of place, in a test on a fixed clock (atInstant, vi.useFakeTimers, vi.setSystemTime): an
// `insert into <table> (…)` that leaves out a column whose default is now(). The database fills it from the real
// clock while the code under test counts from the fixed one, and the test turns red at the hour the two disagree
// (portal #123). `created_at` and `updated_at` are not counted: bookkeeping the code doesn't compare. The
// defaults are read from the migrations; inserts through sql(object) or a helper are not seen.
// --update only lowers numbers and drops files that are clean now; raising one is a person's decision
// in the PR, by hand.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "clock-baseline.json");
const update = process.argv.includes("--update");

/** Calendar parts of a moment, "today" as text, and the database's calendar of now(). */
const CALENDAR = [
  /\.get(?:UTC)?(?:FullYear|Month|Date|Day|Hours)\(\)/,
  /\.toISOString\(\)\.slice\(0, ?(?:7|10|13)\)/,
  /date_trunc\('(?:year|quarter|month|week|day|hour)', ?now\(\)\)/i,
  /extract\((?:year|quarter|month|week|day|dow|hour) from now\(\)/i,
  /current_date/i,
];
/** `// fixed clock: <why>` in code, `-- fixed clock: <why>` inside SQL; on the line or one of the three above. */
const MARK = /(?:\/\/|--) fixed clock: \S/;
const FIXED_TIME = /vi\.(?:useFakeTimers|setSystemTime)\(/;

/** In a test on a fixed clock the database's now() is another time than the code's. */
const FIXED_CLOCK = /atInstant\(|vi\.(?:useFakeTimers|setSystemTime)\(/;
const BOOKKEEPING = new Set(["created_at", "updated_at"]);

/** Per table, the columns whose default is the database's clock: { table: Set<column> }. */
function nowDefaults() {
  const map = {};
  const add = (table, column) => {
    if (!BOOKKEEPING.has(column)) (map[table.replace(/^public\./, "")] ??= new Set()).add(column);
  };
  const files = execFileSync("git", ["ls-files", "apps/api/migrations"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((f) => f.endsWith(".sql"));
  for (const f of files) {
    const text = readFileSync(join(root, f), "utf8");
    for (const m of text.matchAll(/create table (?:if not exists )?([a-z_.]+) \(([\s\S]*?)\n\);/gi))
      for (const line of m[2].split("\n")) {
        const c = /^\s*([a-z_]+)\s+timestamptz[^,]*default (?:now\(\)|current_timestamp)/i.exec(line);
        if (c) add(m[1], c[1]);
      }
    for (const m of text.matchAll(
      /alter table (?:if exists )?([a-z_.]+) add column (?:if not exists )?([a-z_]+) timestamptz[^;,]*default (?:now\(\)|current_timestamp)/gi,
    ))
      add(m[1], m[2]);
  }
  return map;
}

/** Inserts in a test on a fixed clock that leave a now() column to the database, not marked on purpose. */
function bareInserts(text, lines, defaults) {
  if (!FIXED_CLOCK.test(text)) return 0;
  let n = 0;
  for (const m of text.matchAll(/insert into ([a-z_]+)\s*\(([^)]*)\)/gi)) {
    const columns = defaults[m[1]];
    if (!columns) continue;
    const given = new Set(m[2].split(",").map((c) => c.trim()));
    if (![...columns].some((c) => !given.has(c))) continue;
    const line = text.slice(0, m.index).split("\n").length - 1;
    if ([0, 1, 2, 3].some((back) => MARK.test(lines[line - back] ?? ""))) continue;
    n++;
  }
  return n;
}

const isTest = (f) =>
  /\.test\.tsx?$/.test(f) || /^apps\/api\/test\/.+\.ts$/.test(f) || /^packages\/[^/]+\/test\/.+\.ts$/.test(f);

/** Places on the real calendar per test file: { file: count }. */
function measure() {
  const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .filter(isTest);
  const found = {};
  const defaults = nowDefaults();
  for (const f of files) {
    const path = join(root, f);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n");
    let n = bareInserts(text, lines, defaults);
    if (FIXED_TIME.test(text)) {
      if (n) found[f] = n;
      continue;
    }
    lines.forEach((line, i) => {
      if (!CALENDAR.some((re) => re.test(line))) return;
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
  console.log(`clock baseline: ${Object.keys(next).length} files`);
  process.exit(0);
}

const over = Object.entries(found).filter(([f, n]) => n > (baseline[f] ?? 0));
if (over.length) {
  console.error("Tests on the real calendar (ADR 0518): use a fixed time, or work out the expectation from");
  console.error("the same clock as the code; a place that is right on purpose gets `// fixed clock: <why>`.");
  console.error("In a test on a fixed clock, an insert gives each column whose default is now() a time of that clock.");
  for (const [f, n] of over) console.error(`  ${f}: ${n} place(s), ${baseline[f] ?? 0} allowed`);
  process.exit(1);
}
const fewer = Object.entries(baseline).filter(([f, n]) => (found[f] ?? 0) < n).length;
console.log(
  `clock check passed${fewer ? `; ${fewer} listed files have fewer places now (main's nightly run lowers the baseline: nothing to do in a branch)` : ""}`,
);
