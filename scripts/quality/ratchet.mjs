// The ratchet behind the code-quality checks (portal ADR 0567), shared by scripts/comment-check.mjs
// and scripts/cycle-check.mjs. It runs oxlint with a check's configuration, sorts what oxlint finds
// into findings per file and rule, and compares them with the check's baseline:
//
//   - a finding the baseline does not hold is new and fails;
//   - a finding the baseline holds fails too when the branch changed its lines: changed code
//     complies right away (the lines come from `git diff` against where the branch left main);
//   - a baseline only gets lower: `--update` drops what is gone and never adds anything.
//
// A baseline maps a file to its rules. A "keyed" rule lists the findings by name (an export's name, an
// import's path), so a new one in an old file fails at once; any other rule holds a count.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * Runs oxlint with a configuration and returns its diagnostics as { file, rule, message, note, line,
 * offset, length, severity }. oxlint comes from `root`'s packages; it lints `cwd` (the tests lint a
 * folder of examples that way).
 */
export function runOxlint(root, config, cwd = root) {
  const require = createRequire(join(root, "package.json"));
  const bin = join(dirname(require.resolve("oxlint/package.json")), "bin", "oxlint");
  let out;
  try {
    out = execFileSync(process.execPath, [bin, "-c", config, "-f", "json"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (err) {
    // oxlint exits with 1 when it reports something; its report is still on stdout.
    if (typeof err.stdout !== "string" || !err.stdout.trim()) throw err;
    out = err.stdout;
  }
  return JSON.parse(out).diagnostics.map((d) => {
    const span = d.labels?.[0]?.span ?? { line: 1, offset: 0, length: 0 };
    // oxlint writes a rule as `plugin(rule)`. A JS plugin's rule that crashed shows up without one:
    // that is the check's own fault, and it stops here rather than pass.
    const code = /^([\w-]+)\(([\w/-]+)\)$/.exec(d.code ?? "");
    if (!code) throw new Error(`oxlint could not run a rule: ${d.message}`);
    return {
      file: d.filename.replaceAll("\\", "/"),
      rule: `${code[1]}/${code[2]}`,
      message: d.message,
      note: d.note ?? "",
      severity: d.severity,
      line: span.line,
      offset: span.offset,
      length: span.length,
    };
  });
}

/** Where the branch left main: the merge base with the first of the known bases that exists, or null. */
export function branchBase(root, env = process.env) {
  const refs = [
    env.QUALITY_BASE,
    env.CI_BASE_REF && `origin/${env.CI_BASE_REF}`,
    env.PRE_PUSH_BASE,
    "gitea/main",
    "origin/main",
  ];
  for (const ref of refs.filter(Boolean)) {
    try {
      return execFileSync("git", ["merge-base", "HEAD", ref], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // A pull request's base must be there: without it, changed code would pass unchecked.
      if (env.CI_BASE_REF && ref === `origin/${env.CI_BASE_REF}`)
        throw new Error(
          `the pull request's base origin/${env.CI_BASE_REF} is not in this checkout, or has no common history with it: fetch it (with history) before the lint`,
        );
      // That base is not in this checkout; try the next one.
    }
  }
  return null;
}

/** The lines a `git diff -U0` adds or changes, per file: { "path": [[first, last], …] }. */
export function parseDiff(diff) {
  const changed = {};
  let file = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) file = line === "+++ /dev/null" ? null : line.slice(6);
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (file && hunk) {
      const first = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count > 0) (changed[file] ??= []).push([first, first + count - 1]);
    }
  }
  return changed;
}

/**
 * The lines this branch changed since `base` (the working tree included), or {} without a base. A diff
 * that fails stops the check: passing without it would let changed code through unchecked.
 */
export function changedLines(root, base) {
  if (!base) return {};
  const args = ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", base, "--", "."];
  try {
    return parseDiff(execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
  } catch (err) {
    throw new Error(
      `could not compare the branch with ${base} (git ${args.join(" ")}): ${err.stderr || err.message}. ` +
        "A checkout without old file contents (blob:none) needs them fetched first, as CI's step before the lint does.",
      { cause: err },
    );
  }
}

/** The last line of a finding, worked out from its offset and length in the file's text. */
function endLine(root, finding, texts) {
  const text = (texts[finding.file] ??= readFileSync(join(root, finding.file), "utf8"));
  let line = finding.line;
  for (let i = finding.offset; i < finding.offset + finding.length && i < text.length; i++)
    if (text[i] === "\n") line++;
  return line;
}

/** Whether the branch changed any line of a finding. */
export function touched(root, finding, changed, texts = {}) {
  const ranges = changed[finding.file];
  if (!ranges) return false;
  const last = endLine(root, finding, texts);
  return ranges.some(([a, b]) => a <= last && b >= finding.line);
}

/** The findings as a baseline holds them: { file: { rule: [keys] | count } }, keys sorted. */
export function tally(findings) {
  const out = {};
  for (const f of findings) {
    const rules = (out[f.file] ??= {});
    if (f.key === null) rules[f.rule] = (rules[f.rule] ?? 0) + 1;
    else rules[f.rule] = [...new Set([...(rules[f.rule] ?? []), f.key])].sort();
  }
  return out;
}

/**
 * Compares findings with a baseline. Returns the findings that fail, each with why ("new", "more",
 * "changed"), and how many listed places got smaller since.
 */
export function compare(findings, baseline, isTouched) {
  const failing = [];
  const now = tally(findings);
  for (const f of findings) {
    const allowed = baseline[f.file]?.[f.rule];
    if (f.key !== null && !(allowed ?? []).includes(f.key)) failing.push({ ...f, why: "new" });
    else if (f.key === null && now[f.file][f.rule] > (allowed ?? 0))
      failing.push({ ...f, why: allowed ? "more" : "new" });
    else if (isTouched(f)) failing.push({ ...f, why: "changed" });
  }
  let lower = 0;
  for (const [file, rules] of Object.entries(baseline))
    for (const [rule, allowed] of Object.entries(rules)) {
      const have = now[file]?.[rule];
      if (Array.isArray(allowed) ? allowed.some((k) => !(have ?? []).includes(k)) : (have ?? 0) < allowed) lower++;
    }
  return { failing, lower };
}

/** The baseline lowered to what is still there; it never gains a file, a rule, a key or a higher count. */
export function lowered(findings, baseline) {
  const now = tally(findings);
  const next = {};
  for (const [file, rules] of Object.entries(baseline))
    for (const [rule, allowed] of Object.entries(rules)) {
      const have = now[file]?.[rule];
      const kept = Array.isArray(allowed)
        ? allowed.filter((k) => (have ?? []).includes(k))
        : Math.min(allowed, have ?? 0);
      if (Array.isArray(kept) ? kept.length : kept) (next[file] ??= {})[rule] = kept;
    }
  return next;
}

/** Reads a baseline file, or {} when there is none yet. */
export const readBaseline = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});

/** Writes a baseline with its files sorted, one rule per line where it fits, so diffs stay small. */
export function writeBaseline(path, baseline) {
  const files = Object.keys(baseline).sort();
  writeFileSync(path, `${JSON.stringify(Object.fromEntries(files.map((f) => [f, baseline[f]])), null, 2)}\n`);
}

/**
 * Runs a check end to end: measure, compare with the baseline, write it with --update (lower) or
 * --init (create; only when a person introduces the check), report and set the exit code.
 * `check` = { name, root, config, baseline, keyOf(diagnostic) → key | null, hints: { rule: text }, extra(findings, touched) }.
 */
export function runCheck(check, argv = process.argv) {
  const { root, name } = check;
  const diagnostics = runOxlint(root, check.config);
  const errors = diagnostics.filter((d) => d.severity === "error");
  const findings = errors.map((d) => ({ ...d, key: check.keyOf(d) }));
  const baselinePath = join(root, check.baseline);
  if (argv.includes("--init")) {
    writeBaseline(baselinePath, tally(findings));
    console.log(`${check.baseline} written: ${Object.keys(tally(findings)).length} files with gaps`);
    return 0;
  }
  const baseline = readBaseline(baselinePath);
  const changed = changedLines(root, branchBase(root));
  const texts = {};
  const isTouched = (f) => touched(root, f, changed, texts);
  const { failing, lower } = compare(findings, baseline, isTouched);
  check.extra?.(diagnostics, changed);
  if (argv.includes("--update")) {
    writeBaseline(baselinePath, lowered(findings, baseline));
    console.log(`${check.baseline} lowered (${lower} places got smaller)`);
  }
  if (failing.length) {
    report(check, failing);
    return 1;
  }
  if (!argv.includes("--update"))
    console.log(
      lower
        ? `${name} passed; ${lower} listed places are better now (main's nightly run lowers ${check.baseline}: nothing to do in a branch)`
        : `${name} passed`,
    );
  return 0;
}

/** Explains what fails: each place with its reason, then per rule how to fix it. */
function report(check, failing) {
  const because = { new: "new", more: "more than the baseline allows", changed: "in lines this branch changed" };
  console.error(
    `${check.name}: ${failing.length === 1 ? "1 place" : `${failing.length} places`} to fix (see CONTRIBUTING/README "Format and lint", portal ADR 0567):`,
  );
  for (const f of failing) {
    console.error(`  ${f.file}:${f.line}: ${f.message} (${because[f.why]})`);
    if (f.note) console.error(`    ${f.note.split("\n").join("\n    ")}`);
  }
  console.error("How to fix it:");
  for (const rule of new Set(failing.map((f) => f.rule))) console.error(`  ${rule}: ${check.hints[rule] ?? ""}`);
  console.error(
    `Code you add or change follows the rules at once. Only a person may let a place through, by editing ${check.baseline} in the PR and saying why.`,
  );
}
