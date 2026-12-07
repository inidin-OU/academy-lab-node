#!/usr/bin/env bash
# Every shell script of this repository parses (bash -n). Run in CI with the runner's bash, which is
# older than Git Bash and catches what that one misses.
set -uo pipefail
cd "$(dirname "$0")/.."
failed=0
for f in install.sh deploy/*.sh deploy/academy-network deploy/host-probe/*.sh scripts/*.sh; do
  [ -f "$f" ] || continue
  bash -n "$f" || { echo "!! $f doesn't parse"; failed=1; }
done
[ "$failed" = 0 ] && echo "shell scripts parse"
exit "$failed"
