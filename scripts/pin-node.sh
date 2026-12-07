#!/usr/bin/env bash
# Pins the Node.js that install.sh lays out on a new server (portal ADR 0565): fetches SHASUMS256.txt and its
# signature for <version> from nodejs.org, checks the signature against the release keys from
# github.com/nodejs/release-keys (a second source), and writes the archives' SHA-256 into
# deploy/node-release.env. Only with the owner's go, together with versions.json and .nvmrc in one pull
# request; the portal's scripts/check-pins.mjs says when a newer release is out. Every repository with an
# installer keeps an exact copy of this script (the copy guard, portal ADR 0568).
#   bash scripts/pin-node.sh 26.14.0
set -euo pipefail
version=${1:?usage: scripts/pin-node.sh <version, e.g. 26.13.1>}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a version: $version" >&2; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
keys=https://raw.githubusercontent.com/nodejs/release-keys/main
curl -fsSL -o "$tmp/keys.list" "$keys/keys.list"
for k in $(cat "$tmp/keys.list"); do
  [[ $k =~ ^[0-9A-F]{40}$ ]] || { echo "unexpected key id in keys.list: $k" >&2; exit 1; }
  curl -fsSL "$keys/keys/$k.asc" | gpg -q --homedir "$tmp" --no-default-keyring --keyring "$tmp/ring.gpg" --import 2>/dev/null
done
curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v$version/SHASUMS256.txt"
curl -fsSL -o "$tmp/SHASUMS256.txt.sig" "https://nodejs.org/dist/v$version/SHASUMS256.txt.sig"
gpg --homedir "$tmp" --no-default-keyring --keyring "$tmp/ring.gpg" --status-fd 1 --verify "$tmp/SHASUMS256.txt.sig" "$tmp/SHASUMS256.txt" 2>/dev/null |
  grep -q '^\[GNUPG:\] VALIDSIG' || { echo "SHASUMS256.txt for $version isn't signed by a Node.js release key" >&2; exit 1; }
sum() { awk -v f="node-v$version-linux-$1.tar.xz" '$2 == f {print $1}' "$tmp/SHASUMS256.txt"; }
x64=$(sum x64) arm64=$(sum arm64)
[[ $x64 =~ ^[0-9a-f]{64}$ && $arm64 =~ ^[0-9a-f]{64}$ ]] || { echo "no linux archives for $version" >&2; exit 1; }
sed -i -E "s/^NODE_VERSION=.*/NODE_VERSION=$version/; s/^NODE_SHA256_X64=.*/NODE_SHA256_X64=$x64/; s/^NODE_SHA256_ARM64=.*/NODE_SHA256_ARM64=$arm64/" "$root/deploy/node-release.env"
echo "Node $version pinned (signature checked): x64 $x64, arm64 $arm64"
