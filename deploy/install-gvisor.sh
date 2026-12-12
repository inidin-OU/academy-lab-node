#!/usr/bin/env bash
# gVisor's runsc as a docker runtime (the portal's ADR 0102): every lab run and session on this node runs in
# a container with its own kernel, without network. deploy/node.sh runs it on every install and update; it
# needs docker, and node on the PATH (for docker's settings). The images come later: the node builds the
# ones the console assigns to it itself (the portal's ADR 0493). The portal keeps a copy of this script
# (its deploy/install-gvisor.sh) for its Git area's container.
#
#   sudo deploy/install-gvisor.sh

# Status lines and the run's verdict (log, say, ok, warn, err, fail): deploy/ui.sh, ADR 0626.
# shellcheck source=deploy/ui.sh
declare -F ui_end >/dev/null || . "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/ui.sh"

set -uo pipefail

# gVisor's release: runsc with its helpers in gvisor-bin/, which must stay next to it.
gvisor=/usr/local/bin/gvisor
runsc=$gvisor/runsc

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
command -v docker >/dev/null || fail "no docker on this server: no gVisor" 2>&1

# gVisor: a fixed release with the SHA-512 of its archives pinned here, not "latest" with
# a checksum from the same place. A new release is a commit (the portal's scripts/check-pins.mjs says when, for both copies). The
# previous release stays in gvisor.previous and comes back if the new one fails its test run.
gvisor_release=20261109.0
gvisor_sha512_x86_64_zstd=0a0041fd862f4ea3042a9db8d41c742f48a01f909699adc2a0256e46d85e53f97b82b9fd154b3dce636f62b8d557677639f91c77d13f3f875ff9fa535275393c
gvisor_sha512_x86_64_bz2=1a6b8f74c37b4931ef473f67ec1f601690855bedc52ac709f2fac965c69677aa0426ef44598d8eee1aed72cfdb9df87a2a5f352cb3348880fc61a7732bc10f2a
gvisor_sha512_aarch64_zstd=a0b5d911512ef5fe70e833821e653a90c4d06c7027246ee49423f1d2fe2b2a509389a637797248958b90e49a069bb079ecde860efe1871b1d980ec0fe17e18ac
gvisor_sha512_aarch64_bz2=411f2d6f7f98a93643725ce9933ff67a7f96f884c2317be3e2b579b976ceb54065bd1d4292a9d61de38da1940ef21b7e41070127874086b7992fb7b5e7a85897
arch=$(uname -m)
case "$arch" in x86_64 | aarch64) ;; *) fail "gVisor has no build for $arch" 2>&1 ;; esac
if [ ! -x "$runsc" ] || [ "$(cat "$gvisor/.release" 2>/dev/null)" != "$gvisor_release" ]; then
  tmp=$(mktemp -d)
  url="https://storage.googleapis.com/gvisor/releases/release/$gvisor_release/$arch"
  if command -v zstd >/dev/null; then
    pack=gvisor.tar.zstd unpack=--zstd kind=zstd
  else
    command -v bzip2 >/dev/null || dnf install -y -q bzip2 >/dev/null 2>&1 || apt-get install -y -qq bzip2 >/dev/null 2>&1 || true
    pack=gvisor.tar.bz2 unpack=-j kind=bz2
  fi
  sum_name=gvisor_sha512_${arch}_$kind
  if curl -fsSL -o "$tmp/$pack" "$url/$pack" &&
    (cd "$tmp" && printf '%s  %s\n' "${!sum_name}" "$pack" | sha512sum -c --quiet -) && mkdir "$tmp/gvisor" &&
    tar "$unpack" -xf "$tmp/$pack" -C "$tmp/gvisor" && [ -x "$tmp/gvisor/runsc" ]; then
    rm -rf "$gvisor.previous"
    [ -d "$gvisor" ] && mv "$gvisor" "$gvisor.previous"
    mkdir -p "$gvisor" && cp -a "$tmp/gvisor/." "$gvisor/" && chmod 755 "$gvisor"
    printf '%s\n' "$gvisor_release" > "$gvisor/.release"
    # Files copied in carry their own SELinux label; docker may only run what is labelled a program.
    command -v restorecon >/dev/null && restorecon -R "$gvisor" 2>/dev/null
    echo "gVisor: $("$runsc" --version 2>/dev/null | head -1)"
  else
    warn "gVisor $gvisor_release could not be downloaded, unpacked, or doesn't match the SHA-512 pinned here ($pack)" 2>&1
  fi
  rm -rf "$tmp"
fi
[ -x "$runsc" ] || fail "no gVisor: the node runs nothing until it has it" 2>&1

# The runtime in docker's settings. The writable layer of a run lives in its memory (and counts
# against its memory limit), so code can't fill the server's disk. Docker reads runtimes on reload,
# so running containers (the database) keep running.
daemon=/etc/docker/daemon.json
before=$(cat "$daemon" 2>/dev/null || true)
node -e '
  const fs = require("fs");
  const [file, path] = process.argv.slice(1);
  let conf = {};
  try { conf = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  conf.runtimes = { ...(conf.runtimes || {}), runsc: { path, runtimeArgs: ["--platform=systrap", "--overlay2=root:memory"] } };
  fs.mkdirSync(require("path").dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(conf, null, 2) + "\n");
' "$daemon" "$runsc" || fail "$daemon could not be written" 2>&1
if [ "$before" != "$(cat "$daemon")" ]; then
  [ -n "$before" ] && printf '%s\n' "$before" > "$daemon.before-lab"
  systemctl reload docker || kill -HUP "$(pidof dockerd)" || true
  sleep 2
fi
docker info --format '{{json .Runtimes}}' | grep -q '"runsc"' || fail "docker doesn't list the runsc runtime (look at $daemon)" 2>&1
echo "gVisor: docker has the runsc runtime"
