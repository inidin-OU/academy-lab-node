#!/usr/bin/env bash
# The check before a push (the versions bench, the portal's ADR on agreed versions), with the agreed Node and pnpm.
# The same file in every repository of the platform; what runs for which change is in scripts/pre-push.conf. It
# prints the report the pushes are agreed with (a–e):
#   a) the branch has the newest main;  b) the kinds of change;  c) format, lint, typecheck, versions, migrations;
#   d) dependencies;  e) the tests of the change.
# One test run per change (owner, 02.12.2026; the portal's ADR 0539): by default the checks and only the tests
# that test the change itself (changed or new test files, those next to a changed file, those that import or name
# it); the pull request's CI runs what else the change reaches, a nightly run everything. --full runs CI's steps.
#
#   bash scripts/pre-push-check.sh            the check of the change (minutes), then the report
#   bash scripts/pre-push-check.sh --full     CI's steps for this branch: other packages, builds, the map's choice
#   bash scripts/pre-push-check.sh --dry      only which steps would run (with --full: those of --full)
set -uo pipefail
root=$(git rev-parse --show-toplevel) || exit 2
cd "$root" || exit 2
started=$(date +%s)
dry="" full=""
for arg in "$@"; do
  case $arg in
    --dry) dry=--dry ;;
    --full) full=1 ;;
    *) echo "usage: pre-push-check.sh [--full] [--dry]" >&2; exit 2 ;;
  esac
done
export PRE_PUSH_FULL=$full
remote=${PRE_PUSH_REMOTE:-$(git remote | grep -m1 -x gitea || git remote | head -1)}

# Node exactly as .nvmrc: a local copy of that version first (LOCAL_NODE_DIR, or the tools folder of the
# owner's machine), else the one on PATH, which must be it.
want=$(tr -d '\r\n' < .nvmrc)
for d in "${LOCAL_NODE_DIR:-}" "/d/dev/tools/node-v$want-win-x64" "$HOME/.local/node-v$want/bin"; do
  if [ -n "$d" ] && { [ -x "$d/node" ] || [ -x "$d/node.exe" ]; }; then PATH="$d:$PATH"; break; fi
done
have=$(node -v 2>/dev/null || echo none)
if [ "$have" != "v$want" ]; then
  echo "Node is $have here; the agreed one is v$want (.nvmrc). Put it first on PATH or set LOCAL_NODE_DIR." >&2
  exit 2
fi

# A temporary folder without spaces: tests that hand temp paths to shell scripts and openssl break on a space
# ("/path with spaces/project/…"), as no CI runner has one. The user's own Temp, else /tmp; the report names it. Chosen
# before the shims below, so that they don't lie in a folder with a space either (03.12.2026).
tmp_moved=""
case "${TMP:-}${TEMP:-}${TMPDIR:-}" in
  *" "*)
    for t in "$(cygpath -m "${LOCALAPPDATA:-}" 2>/dev/null)/Temp" /tmp; do
      if [ -d "$t" ] && [[ $t != *" "* ]]; then
        export TMP="$t" TEMP="$t" TMPDIR="$t"
        tmp_moved=$t
        break
      fi
    done
    ;;
esac

# pnpm exactly as packageManager, from corepack's cache (Node 26 brings no corepack): a shim on PATH, so that
# package scripts calling pnpm get the same one.
pv=$(node -p "require('./package.json').packageManager.split('@')[1]")
cache=${COREPACK_HOME:-${LOCALAPPDATA:+$LOCALAPPDATA/node/corepack}}
cache=${cache:-$HOME/.cache/node/corepack}
cjs="$cache/v1/pnpm/$pv/bin/pnpm.cjs"
if [ ! -f "$cjs" ]; then
  echo "pnpm $pv isn't in corepack's cache ($cjs): fetch it once with 'corepack prepare pnpm@$pv'." >&2
  exit 2
fi
# In the POSIX form (/c/Users/…): the temporary folder chosen above is C:/Users/…/Temp, and its colon split the
# PATH entry, so pnpm and npx were not found (03.12.2026, the day the shims moved there).
shims=$(mktemp -d)
shims=$(cygpath -u "$shims" 2>/dev/null || echo "$shims")
trap 'rm -rf "$shims"' EXIT
printf '#!/bin/sh\nexec node "%s" "$@"\n' "$cjs" > "$shims/pnpm"
printf '@node "%s" %%*\r\n' "$(cygpath -w "$cjs" 2>/dev/null || echo "$cjs")" > "$shims/pnpm.cmd"
# npx (the local test scripts' `npx vitest`) as pnpm exec: npm 11's npx starts a package's sh shim under Git
# Bash with the wrong base folder, and pnpm resolves the same binary as CI's pnpm exec.
printf '#!/bin/sh\nexec node "%s" exec "$@"\n' "$cjs" > "$shims/npx"
chmod +x "$shims/pnpm" "$shims/npx"
PATH="$shims:$PATH"
export PATH

# The typecheck without the packages' .bin shims (typecheck_direct below): a package's "typecheck" script of the
# form `tsc …` runs as `node <its typescript>/bin/tsc …`; a script that hands on (`pnpm -r typecheck`, `pnpm
# --filter <p> typecheck`) runs this for those packages; any other script as before. On Windows pnpm starts a
# script through cmd and a .cmd shim: a shim being rewritten (an install in a worktree that lends its
# node_modules) or missing gave 'Der Befehl "--noEmit" ist entweder falsch geschrieben', while
# node_modules/typescript/bin/tsc itself was fine (03.12.2026). CI runs pnpm typecheck as it is.
cat > "$shims/typecheck.cjs" << 'EOF'
const { existsSync, readFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { spawnSync } = require("node:child_process");
const script = ((JSON.parse(readFileSync("package.json", "utf8")).scripts ?? {}).typecheck ?? "").trim();
const run = (cmd, args, shell = false) => spawnSync(cmd, args, { stdio: "inherit", shell }).status ?? 1;
let status = 0;
const tsc = /^tsc((?:\s+[^\s&|;<>]+)*)\s*$/.exec(script);
const on = /^pnpm\s+(-r|--recursive|--filter\s+\S+)\s+(?:run\s+)?typecheck$/.exec(script);
// Within a handed-on run, a package that hands on again is the workspace's root (pnpm may include it): skipped.
const nested = process.env.PRE_PUSH_TYPECHECK_NESTED === "1";
if (!script || (on && nested)) status = 0;
else if (tsc) {
  // The package's own typescript, as node would find it (its "exports" hide bin/tsc from require.resolve).
  // None installed: the script as before, whose error then says what is missing.
  let dir = process.cwd();
  while (!existsSync(join(dir, "node_modules/typescript/package.json")) && dirname(dir) !== dir) dir = dirname(dir);
  const ts = join(dir, "node_modules/typescript");
  if (!existsSync(join(ts, "package.json"))) status = run("pnpm", ["run", "-s", "typecheck"], true);
  else {
    const bin = join(ts, JSON.parse(readFileSync(join(ts, "package.json"), "utf8")).bin.tsc);
    status = run(process.execPath, [bin, ...tsc[1].trim().split(/\s+/).filter(Boolean)]);
  }
} else if (on) {
  process.env.PRE_PUSH_TYPECHECK_NESTED = "1";
  status = run("pnpm", [...on[1].split(/\s+/), "exec", "node", `"${__filename}"`], true);
} else status = run("pnpm", ["run", "-s", "typecheck"], true);
process.exit(status);
EOF

# a) The newest main in the branch.
git fetch -q "$remote" main 2>/dev/null || echo "!! could not fetch $remote main: the report says what was there before" >&2
behind=$(git rev-list --count "HEAD..$remote/main" 2>/dev/null || echo "?")
base=$(git merge-base HEAD "$remote/main" 2>/dev/null)
# pre-push.conf's steps see where the branch left main (a repository's own CI choice compares against it).
export PRE_PUSH_BASE=$base
mapfile -t changed < <(git diff --name-only "$base" 2>/dev/null; git ls-files --others --exclude-standard)
PRE_PUSH_CHANGED=$(printf '%s\n' "${changed[@]}")
export PRE_PUSH_CHANGED

# The test files of the change in a package folder (<dir>, "." for the repository's root), relative to it: the
# changed or new test files, the tests next to a changed file (x.ts → x.test.ts), those that import it (by its
# name: "./x", "../src/a/x.js"), and those that name a changed file by its path (a workflow, a script, a
# migration). Never the whole suite: that is CI's (owner, 05.11.). A change that reaches so many (test/helpers.ts:
# nearly all) that their names would not fit on a command line (cmd stops at 8,191 characters: "Die Befehlszeile ist
# zu lang", 03.12.2026) gives none here, and a note that CI runs them; PRE_PUSH_TESTS_MAX_CHARS sets the bound.
affected_tests() {
  local list n
  list=$(affected_test_list "$1")
  if [ "${#list}" -gt "${PRE_PUSH_TESTS_MAX_CHARS:-6000}" ]; then
    n=$(wc -w <<< "$list")
    echo "the change reaches $n test files in $1, too many to name here: the whole suite runs in CI" >&2
    return 0
  fi
  printf '%s' "$list"
}
export -f affected_tests

# The changed files, each part of a split script (deploy/<name>/<part>.sh, sourced by deploy/<name>.sh or by <name>.sh
# in the root: deploy/update/main.sh, deploy/install/checks.sh) followed by that entry. The tests name the entry and
# read it with its parts, so a change to a part runs them too.
changed_with_entries() {
  local f name
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    echo "$f"
    [[ $f =~ ^deploy/([a-z0-9-]+)/[^/]+\.sh$ ]] || continue
    name=${BASH_REMATCH[1]}
    if [ -f "deploy/$name.sh" ]; then
      echo "deploy/$name.sh"
    elif [ -f "$name.sh" ]; then
      echo "$name.sh"
    fi
  done <<< "$PRE_PUSH_CHANGED"
}
export -f changed_with_entries

affected_test_list() {
  local dir=$1 prefix="" f rel name tests
  [ "$dir" = . ] || prefix="$dir/"
  tests=$(git ls-files -co --exclude-standard -- "${prefix:-.}" | grep -E '\.test\.(ts|tsx|mts|mjs|js)$' | grep -v node_modules)
  [ -n "$tests" ] || return 0
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if [ -n "$prefix" ] && [[ $f != "$prefix"* ]]; then
      # Outside the package: the tests that name it by its path from the repository's root.
      # shellcheck disable=SC2086 # the list of test files is split on purpose
      grep -lF -e "\"$f\"" -e "'$f'" -e "\`$f\`" $tests 2>/dev/null
      continue
    fi
    rel=${f#"$prefix"}
    if [[ $f =~ \.test\.(ts|tsx|mts|mjs|js)$ ]]; then
      [ -f "$f" ] && echo "$f"
    elif [[ $f =~ \.(ts|tsx|mts|mjs|js)$ ]]; then
      name=$(basename "${f%.*}" | sed 's/[][\.*^$+?(){}|]/\\&/g')
      ls "${f%.*}".test.* 2>/dev/null
      # shellcheck disable=SC2086 # the list of test files is split on purpose
      grep -lE "/$name(\.(js|ts|tsx|mjs))?[\"']" $tests 2>/dev/null
    else
      # A file read at run time (a migration, a template, a script): the tests that name it within the package.
      # shellcheck disable=SC2086 # the list of test files is split on purpose
      grep -lF -e "$rel" $tests 2>/dev/null
    fi
  done < <(changed_with_entries) | sed "s|^$prefix||" | sort -u | tr '\n' ' '
}
export -f affected_test_list

# The package (a folder with a package.json) a changed file lies in: the deepest one, "." for the root.
package_of() {
  local d
  d=$(dirname "$1")
  while [ "$d" != . ] && [ ! -f "$d/package.json" ]; do d=$(dirname "$d"); done
  echo "$d"
}
export -f package_of

# In every package that holds a change (but those named, which pre-push.conf tests in its own way), its own test
# script on the test files of the change. Packages without a test script are left out.
package_change_tests() {
  local skip=" $* " p files ran=0
  for p in $(while IFS= read -r f; do [ -n "$f" ] && package_of "$f"; done <<< "$PRE_PUSH_CHANGED" | sort -u); do
    [[ $skip == *" $p "* ]] && continue
    grep -q '"test":' "$p/package.json" 2>/dev/null || continue
    files=$(affected_tests "$p")
    [ -n "${files// /}" ] || continue
    echo "$p: $files"
    ran=1
    # shellcheck disable=SC2086 # the list of test files is split on purpose
    (cd "$p" && pnpm run -s test $files) || return 1
  done
  [ "$ran" = 1 ] || echo "no test file of the change in the other packages"
}
export -f package_change_tests

# Prettier on the changed files that are still there (its own ignore file still applies).
format_changed() {
  local files=() f
  while IFS= read -r f; do [ -n "$f" ] && [ -f "$f" ] && files+=("$f"); done <<< "$PRE_PUSH_CHANGED"
  [ ${#files[@]} -gt 0 ] || { echo "no changed file to check the format of"; return 0; }
  pnpm exec prettier --check --ignore-unknown "${files[@]}"
}
export -f format_changed

# The worktree whose install this one borrows, when it borrows one: node_modules, or node_modules/.pnpm, is a
# link or junction into another worktree, or merge-check.mjs left its .merge-check-links (path printed, possibly
# empty); exit 1 when the install is the worktree's own.
borrowed_from() {
  node -e '
    const fs = require("node:fs"), path = require("node:path");
    const link = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
    const at = ["node_modules", path.join("node_modules", ".pnpm")].find(link);
    if (!at && !fs.existsSync(".merge-check-links")) process.exit(1);
    const real = at ? fs.realpathSync(at) : "";
    const i = real.lastIndexOf(path.sep + "node_modules");
    console.log((i >= 0 ? real.slice(0, i) : real).split(path.sep).join("/"));'
}
export -f borrowed_from

# pnpm install, but not in a worktree that borrows another's install: there it rewrote the lender's .bin shims and
# node_modules/.pnpm/lock.yaml while other sessions ran them (03.12.2026). Then only a note, and the check that
# the lockfile is the lender's: a different one needs an install of its own.
install_own() {
  local from
  if from=$(borrowed_from); then
    echo "install borrowed from ${from:-another worktree (.merge-check-links)}: no pnpm install here" >&2
    if [ -n "$from" ] && [ -f "$from/pnpm-lock.yaml" ] && ! cmp -s pnpm-lock.yaml "$from/pnpm-lock.yaml"; then
      echo "pnpm-lock.yaml differs from the one of the borrowed install ($from): install in a worktree of its own" >&2
      return 1
    fi
    return 0
  fi
  pnpm install --frozen-lockfile --prefer-offline
}
export -f install_own

# The typecheck through $shims/typecheck.cjs (above): without the .bin shims, the same packages as pnpm typecheck.
typecheck_direct() {
  node "$PRE_PUSH_SHIMS/typecheck.cjs"
}
export -f typecheck_direct
export PRE_PUSH_SHIMS=$shims

# Why a lint step failed when oxlint stopped on its warning cap: oxlint then exits 1 without saying so (P8 searched
# for minutes, 02.12.2026). ": oxlint: <n> warnings > maxWarnings <cap>" for the report, else nothing.
lint_why() {
  local cap n
  [[ $1 == *lint* ]] && [ -f .oxlintrc.json ] || return 0
  cap=$(grep -o '"maxWarnings": *[0-9]*' .oxlintrc.json | grep -o '[0-9]*$')
  [ -n "$cap" ] || return 0
  n=$(pnpm exec oxlint 2>/dev/null | grep -c ': warning ')
  if [ "$n" -gt "$cap" ]; then
    echo "oxlint: $n warnings > maxWarnings $cap (.oxlintrc.json): remove $((n - cap)) of the new ones" >&2
    printf '%s' "; oxlint: $n warnings > maxWarnings $cap"
  fi
}

# b) The kinds of change, by pre-push.conf's classes: "<class> <regex>" per line.
heavy=${HEAVY:-}
[ -z "$heavy" ] && [ -f /d/dev/.academy-queue/heavy.sh ] && heavy="bash /d/dev/.academy-queue/heavy.sh"
declare -A hit=()
CLASSES=() STEPS=() LINUX_ONLY=()
# shellcheck source=/dev/null
. scripts/pre-push.conf
# Test files that need Linux (symlinks, root, prlimit, a shell's file modes): on Windows they don't run here, the steps
# get them as vitest's --exclude in $PRE_PUSH_NOT_HERE, and the report names them; CI runs them on Linux.
PRE_PUSH_NOT_HERE=""
linux_only=""
if [ "$(uname -o 2>/dev/null)" = Msys ] && [ ${#LINUX_ONLY[@]} -gt 0 ]; then
  PRE_PUSH_NOT_HERE=$(printf -- '--exclude %s ' "${LINUX_ONLY[@]}")
  linux_only="${LINUX_ONLY[*]}"
fi
export PRE_PUSH_NOT_HERE
for line in "${CLASSES[@]}"; do
  cls=${line%% *} re=${line#* }
  for f in "${changed[@]}"; do [[ $f =~ $re ]] && { hit[$cls]=1; break; }; done
done
kinds=$(printf '%s ' "${!hit[@]}")

# c)–e) The steps: "<letter>|<name>|<class or always>|<command>" from pre-push.conf.
results=()
failed=()
for step in "${STEPS[@]}"; do
  if [[ $step == *$'\n'* ]]; then
    echo "scripts/pre-push.conf: a step spans lines (only its first would run): ${step%%$'\n'*}" >&2
    exit 2
  fi
  IFS='|' read -r letter name when cmd <<< "$step"
  # "full": only with --full (CI's further steps); "fast": only without it (the tests of the change).
  if [ "$when" = full ] && [ -z "$full" ]; then
    results+=("$letter|$name|CI (--full runs it here)")
    continue
  fi
  [ "$when" = fast ] && [ -n "$full" ] && continue
  if [ "$when" != always ] && [ "$when" != full ] && [ "$when" != fast ] && [ -z "${hit[$when]:-}" ]; then
    results+=("$letter|$name|not needed ($when unchanged)")
    continue
  fi
  # Prettier over the whole repository took most of the check (94 s of the portal's); main is formatted, so the
  # check of the change formats only the changed files. --full checks every file, as CI.
  [ -z "$full" ] && cmd=${cmd//pnpm format:check/format_changed}
  # No install over a borrowed one, and the typecheck without the .bin shims (install_own, typecheck_direct).
  cmd=${cmd//pnpm install --frozen-lockfile --prefer-offline/install_own}
  cmd=${cmd//pnpm typecheck/bash -c typecheck_direct}
  if [ "$dry" = --dry ]; then results+=("$letter|$name|would run: $cmd"); continue; fi
  echo "== $name: $cmd"
  # A step that exits with 3 can't run on this machine (docker as root, a browser): CI runs it, the report says so.
  # Each result says how long its step took (waiting for the machine's queue included).
  t0=$(date +%s)
  bash -c "$cmd"
  rc=$?
  took="$(($(date +%s) - t0)) s"
  if [ "$rc" = 0 ]; then
    results+=("$letter|$name|ok ($took)")
  elif [ "$rc" = 3 ]; then
    results+=("$letter|$name|CI only (not on this machine)")
  else
    results+=("$letter|$name|FAILED ($took)$(lint_why "$cmd")")
    failed+=("$name")
  fi
done

echo
repo=$(basename -s .git "$(git remote get-url "$remote" 2>/dev/null || echo "$root")")
echo "PRE-PUSH REPORT $repo $(git rev-parse --abbrev-ref HEAD) @ $(git rev-parse --short HEAD)"
echo "a) newest main merged in: $([ "$behind" = 0 ] && echo "yes (0 behind $remote/main)" || echo "NO ($behind behind $remote/main)")"
echo "b) kinds of change: ${kinds:-none} (${#changed[@]} files); mode: $([ -n "$full" ] && echo "--full (CI's steps)" || echo "the change (the rest runs in CI)")"
for letter in c d e; do
  line=""
  for r in "${results[@]}"; do [ "${r%%|*}" = "$letter" ] && { rest=${r#*|}; line+="${rest%%|*}: ${rest#*|}; "; }; done
  echo "$letter) ${line:-not needed}"
done
[ -n "$linux_only" ] && echo "   Linux only, CI runs them (not on this Windows machine): $linux_only"
[ -n "$tmp_moved" ] && echo "   Temporary folder: $tmp_moved (the one set had a space)"
echo "Node $(node -v), pnpm $(pnpm -v); the check took $(($(date +%s) - started)) s"
if [ "$behind" != 0 ] || [ ${#failed[@]} -gt 0 ]; then
  echo "RESULT: NOT READY${failed:+ (failed: ${failed[*]})}$([ "$behind" != 0 ] && echo " (merge main in first)")"
  exit 1
fi
echo "RESULT: READY$([ "$dry" = --dry ] && echo " (dry run: nothing ran)")"
