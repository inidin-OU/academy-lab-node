#!/usr/bin/env bash
# The lab node's own part of the installation (the portal's ADR 0213, 0492, 0493; this repository's ADR 0001):
# the agent's release, gVisor, the way to the portal and the agent's service. ./install.sh runs it after the
# packages, docker and Node, with the agent built in the checkout (LAB_AGENT_BUILD, ACADEMY_VERSION); never
# run it by hand. Two ways to the portal:
#
#   internal (the default; the nodes sit in the installation's private network): through the
#     portal's door with TLS. The node trusts only the lab CA for the API, and
#     its dispatch server answers the API with TLS too, with a certificate made here whose public half
#     the API pins when the node joins. Its key never leaves this server.
#     Pairing (ADR 0492, the way in): without a join token this script makes the dispatch certificate and
#     shows a pairing code; paste it in Admin console → Lab nodes → Add a node. The console checks this
#     server's certificate against the code and hands it the join token, the door and the lab CA
#     (lab-pair.mjs takes them and runs this script's copy in /opt/academy-lab with them), and the node
#     joins by itself.
#
#   wireguard (a self-hoster's switch, nodes over the internet): a WireGuard tunnel to the main
#     server, with a join token from Admin console → Lab nodes → Add a node (good once, for a day):
#     sudo ./install.sh --tunnel lj_… (it asks for the portal API's address). The node opens no port.
#
# Run again (./install.sh after git pull), it updates and repairs the node: the new agent's release, gVisor,
# the agent's service, and what the image registry of before left; the node keeps its token and its
# certificates. A failed start of the new agent switches back to the release before. The node builds the
# lab images the console chooses for it (ADR 0493). Its dispatch certificate lives 90 days; the agent renews it
# before it runs out and fetches the lab CAs every hour (ADR 0007), so neither needs a new pairing.
set -euo pipefail

# A tunnel's portal API (https://api.<host>; ./install.sh asks for it). The private network needs none: the
# console hands the door over.
api=${LAB_API_URL:-}
here=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
# The join token: on the command line, or (from the pairing) in the environment only.
token=${1:-${LAB_JOIN_TOKEN:-}}
home=/opt/academy-lab
etc=/etc/academy
agent_env=$etc/lab-agent.env
wg_name=academy-lab
ca_file=$etc/lab-ca.crt
tls_cert=$etc/lab-dispatch.crt
tls_key=$etc/lab-dispatch.key
# Status lines and the run's verdict (log, say, ok, warn, err, fail): deploy/ui.sh, ADR 0626.
# shellcheck source=deploy/ui.sh
declare -F ui_end >/dev/null || . "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/ui.sh"

[ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
[ -z "$token" ] || [[ $token == lj_* ]] || die "the join token starts with lj_ (Admin console → Lab nodes → Add a node)"
# Which way: asked for, or on a repair the one it joined by.
mode=${LAB_NODES:-}
if [ -z "$mode" ]; then
  if [ -z "$token" ] && [ -f "/etc/wireguard/$wg_name.conf" ] && ! grep -q '^LAB_AGENT_API_CA=' "$agent_env" 2>/dev/null; then mode=wireguard; else mode=internal; fi
fi
case $mode in internal | wireguard) ;; *) die "LAB_NODES is internal (the private network, the default) or wireguard (a tunnel), not \"$mode\"" ;; esac
private_ipv4() { [[ $1 =~ ^(10\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}|192\.168\.[0-9]{1,3})\.[0-9]{1,3}$ ]]; }
# Paired again (LAB_PAIR_AGAIN=1, install.sh --pair-again): after the node was removed in the console,
# or for another console. Its agent stops and its settings go aside; the node pairs as a new one.
if [ -n "${LAB_PAIR_AGAIN:-}" ] && [ -z "$token" ] && [ -f "$agent_env" ]; then
  [ "$mode" = internal ] || die "only a node in the private network pairs; a tunnel node joins again with a token"
  systemctl stop academy-lab-agent 2>/dev/null || true
  mv -f "$agent_env" "$agent_env.before-pairing"
  say "the node's settings of before: $agent_env.before-pairing; it pairs anew"
fi
# Not joined and no token: in the private network the node pairs (ADR 0492); a tunnel needs the token.
pairing=""
if [ -z "$token" ] && [ ! -f "$agent_env" ]; then
  [ "$mode" = internal ] || die "this server hasn't joined yet: run with the join token (Admin console → Lab nodes → Add a node)"
  private_ipv4 "${LAB_NODE_ADDR:-}" || die "LAB_NODE_ADDR (this server's private address, where the console reaches it) is missing or not a private IPv4 address"
  [ -s "$here/lab-pair.mjs" ] || die "the pairing service (deploy/lab-pair.mjs) wasn't found: run sudo ./install.sh from the lab node's checkout"
  pairing=1
fi
if [ "$mode" = internal ] && [ -n "$token" ]; then
  # In the private network a node joins only through its pairing (ADR 0492): the console hands it the
  # token, the door and the lab CA. A token by hand isn't taken any more.
  [ -n "${LAB_PAIRED:-}" ] || die "a lab node in the private network pairs with the console: run sudo ./install.sh without a token and paste the code it shows in Admin console → Lab nodes → Add a node"
  [[ ${LAB_DOOR_URL:-} =~ ^https://[0-9]{1,3}(\.[0-9]{1,3}){3}:[0-9]{1,5}$ ]] || die "the pairing brought no door (LAB_DOOR_URL)"
  [ -n "${LAB_CA_B64:-}" ] || die "the pairing brought no lab CA (LAB_CA_B64)"
  private_ipv4 "${LAB_NODE_ADDR:-}" || die "LAB_NODE_ADDR (this server's private address, where the portal reaches it) is missing or not a private IPv4 address"
fi
# Packages, docker and Node come from ./install.sh; only the agent uses this Node.
node="$home/node/bin/node"
[ -x "$node" ] || die "no Node in $home/node: run sudo ./install.sh from the lab node's checkout"
export PATH="$home/node/bin:$PATH"
json() { "$node" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=process.argv[1].split(".").reduce((o,k)=>o?.[k],JSON.parse(s));if(v===undefined)process.exit(1);console.log(v)})' "$1"; }

install -d -m 755 "$etc" "$home" "$home/releases"

# The agent's release (the updates come from the checkout, never from the portal): the file built in the
# checkout goes to releases/<commit> now, and current points to it only once what can fail on the way has
# passed (switch_release: the lab CA, the API, the node's token), so a failed update leaves the release
# before running. The pairing's join (from the copy in $home) brings no build: the release in place stays.
previous=$(readlink "$home/current" 2>/dev/null || true)
release=""
if [ -n "${LAB_AGENT_BUILD:-}" ]; then
  [[ ${ACADEMY_VERSION:-} =~ ^[0-9a-f]{7,40}$ ]] || die "ACADEMY_VERSION (the checkout's commit) is missing"
  [ -s "$LAB_AGENT_BUILD" ] || die "the agent's build $LAB_AGENT_BUILD is missing"
  release=$home/releases/$ACADEMY_VERSION
  install -d -m 755 "$release"
  install -m 644 "$LAB_AGENT_BUILD" "$release/lab-agent.mjs.new" && mv -f "$release/lab-agent.mjs.new" "$release/lab-agent.mjs"
  printf '# The agent'"'"'s release (deploy/node.sh): the lab node repository'"'"'s commit.\nACADEMY_VERSION=%s\n' "$ACADEMY_VERSION" > "$release/release.env"
fi
[ -s "${release:-$home/current}/lab-agent.mjs" ] || die "no agent's release in $home/current: run sudo ./install.sh from the lab node's checkout"

# current to this run's release (if it brought one), the older ones pruned.
switch_release() {
  [ -n "$release" ] || return 0
  ln -sfn "$release" "$home/current.new" && mv -Tf "$home/current.new" "$home/current"
  # The last three releases stay: the one in use, the one before it (to switch back to) and one more.
  ls -1dt "$home"/releases/*/ 2>/dev/null | tail -n +4 | while read -r old; do
    [ "${old%/}" = "$(readlink -f "$home/current")" ] || [ "${old%/}" = "${previous%/}" ] || rm -rf "${old:?}"
  done
}

# This script and what it runs later, kept beside the release: the pairing's join runs them from here,
# without the checkout.
if [ "$here" != "$home" ]; then
  install -m 700 "$here/node.sh" "$home/node.sh"
  install -m 700 "$here/install-gvisor.sh" "$home/install-gvisor.sh"
  # Both read their status lines from it.
  install -m 644 "$here/ui.sh" "$home/ui.sh"
  install -m 644 "$here/lab-pair.mjs" "$home/lab-pair.mjs"
  install -m 644 "$here/lab-call.mjs" "$home/lab-call.mjs"
  install -m 644 "$here/lab-cert.mjs" "$home/lab-cert.mjs"
fi

# gVisor and docker's runsc runtime; the images come from the console's choice for this node.
say "== gVisor"
bash "$home/install-gvisor.sh" || warn "gVisor isn't ready yet; the node runs nothing until it is (run sudo ./install.sh again)" 2>&1

# The dispatch server's own key and certificate for this server's private address (<file>.new); the key
# stays here. It serves the dispatch server (and the pairing before it). 90 days (ADR 0007): the agent renews it
# before it runs out and hands the new one to the portal with its token. ML-DSA-65 (ADR 0008), made by the agent's
# Node (deploy/lab-cert.mjs): the openssl of Debian 12 or Ubuntu 24 (3.0) can't make that key.
lab_cert() { "$node" "$here/lab-cert.mjs" "$@"; }
dispatch_cert() {
  lab_cert make "${LAB_DISPATCH_KEY_ALG:-ml-dsa-65}" "$LAB_NODE_ADDR" 90 "$tls_key.new" "$tls_cert.new" ||
    die "the dispatch server's certificate could not be made (deploy/lab-cert.mjs)"
}

# Pairing (ADR 0492): the certificate now, a one-time secret, and the service that waits for the console
# on the dispatch port (the firewall lets the portal servers in there). The code names this server's
# address, the certificate's SHA-256 and the secret; it is good for an hour. Run again: a new code.
if [ -n "$pairing" ]; then
  say "== Pairing"
  # No agent runs before its pairing: the new release is the one the pairing's join starts.
  switch_release
  dispatch_cert
  pair_port=7071
  secret=$(openssl rand -hex 16)
  expires=$(( $(date +%s) + 3600 ))
  fingerprint=$(lab_cert fingerprint "$tls_cert.new")
  [[ $fingerprint =~ ^[0-9a-f]{64}$ ]] || die "the certificate's SHA-256 could not be read (deploy/lab-cert.mjs)"
  (umask 077 && cat > "$etc/lab-pair.env" <<EOF
LAB_NODE_ADDR=$LAB_NODE_ADDR
LAB_PAIR_PORT=$pair_port
LAB_PAIR_CERT=$tls_cert.new
LAB_PAIR_KEY=$tls_key.new
LAB_PAIR_SECRET_SHA256=$(printf '%s' "$secret" | sha256sum | cut -c1-64)
LAB_PAIR_EXPIRES=$expires
LAB_PAIR_INSTALLER=$home/node.sh
EOF
  )
  cat > /etc/systemd/system/academy-lab-pair.service <<EOF
[Unit]
Description=Academy lab node pairing (waits for the admin console once, ADR 0492)
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=$node $home/lab-pair.mjs $etc/lab-pair.env
User=root
EOF
  systemctl daemon-reload
  # Not enabled: it waits only now, not after a reboot (then: a new code).
  systemctl restart academy-lab-pair
  code="lp1_$(printf '%s:%s:%s:%s:%s' "$LAB_NODE_ADDR" "$pair_port" "$fingerprint" "$secret" "$expires" | base64 -w0 | tr '+/' '-_' | tr -d '=')"
  say ""
  say "The pairing code of this lab node (good for an hour, once):"
  say ""
  say "    $code"
  say ""
  say "Paste it in Admin console → Lab nodes → Add a node. The node joins by itself then;"
  say "it shows under Lab nodes within a few minutes (journalctl -u academy-lab-pair)."
  exit 0
fi

# The way to the API (deploy/lab-call.mjs, ADR 0006: TLS 1.3 and the hybrid key exchange only): through the door
# only with the lab CA (not the system's), else as it is.
call_ca=()
api_call() { "$node" "$here/lab-call.mjs" "$@" "${call_ca[@]}"; }
if [ "$mode" = internal ]; then
  if [ -n "$token" ]; then
    # The lab CAs (ML-DSA-65 since ADR 0008) are read by Node, not by the system's openssl (3.0 can't).
    printf '%s' "$LAB_CA_B64" | base64 -d > "$ca_file.new" 2>/dev/null && lab_cert check-ca "$ca_file.new" 2>/dev/null ||
      { rm -f "$ca_file.new"; die "LAB_CA_B64 isn't the lab CA's certificate"; }
    chmod 644 "$ca_file.new" && mv -f "$ca_file.new" "$ca_file"
  fi
  [ -s "$ca_file" ] || die "no lab CA in $ca_file: remove the node in the console and pair it again"
  call_ca=(--ca "$ca_file")
fi

if [ -n "$token" ] && [ "$mode" = internal ]; then
  say "== Joining (private network, through $LAB_DOOR_URL)"
  # After the pairing the certificate the console checked; else a new one.
  if [ -z "${LAB_PAIRED:-}" ] || [ ! -s "$tls_cert.new" ] || [ ! -s "$tls_key.new" ]; then dispatch_cert; fi
  body=$(LAB_NODE_ADDR=$LAB_NODE_ADDR "$node" -e 'const c=require("fs").readFileSync(process.argv[1],"utf8");process.stdout.write(JSON.stringify({address:process.env.LAB_NODE_ADDR,dispatchCert:c}))' "$tls_cert.new")
  answer=$(LAB_CALL_TOKEN=$token api_call "$LAB_DOOR_URL/v1/lab-nodes/join" --data "$body") || die "the portal's door at $LAB_DOOR_URL can't be reached (or its certificate isn't the lab CA's for that address)"
  code=${answer##*$'\n'}
  answer=${answer%$'\n'*}
  [ "$code" = 200 ] || { rm -f "$tls_key.new" "$tls_cert.new"; die "joining was refused ($code): $(printf '%s' "$answer" | json message 2>/dev/null || printf '%s' "$answer" | head -c 300)"; }
  mv -f "$tls_key.new" "$tls_key" && mv -f "$tls_cert.new" "$tls_cert"
  name=$(printf '%s' "$answer" | json node)
  get() { printf '%s' "$answer" | json "door.$1"; }
  # The API's CA in its answer is the one the door just showed us: the same file stays.
  (umask 077 && cat > "$agent_env" <<EOF
LAB_AGENT_TOKEN=$(printf '%s' "$answer" | json token)
LAB_AGENT_API_URL=$(get apiUrl)
LAB_AGENT_API_CA=$ca_file
LAB_AGENT_LISTEN=$(get listen)
LAB_AGENT_TLS_CERT=$tls_cert
LAB_AGENT_TLS_KEY=$tls_key
LAB_AGENT_SESSIONS_DIR=/var/lib/academy-lab/sessions
EOF
  )
  answer=""
  say "joined as lab node $name at $LAB_NODE_ADDR (its dispatch certificate is pinned by the portal)"
  # The pairing is used up: its settings go (its service ends with this installer).
  rm -f "$etc/lab-pair.env"
elif [ -n "$token" ]; then
  say "== Joining (tunnel)"
  # The host in lower case; a port as the console's command names it (its URL's host).
  api=${api,,}
  [[ $api =~ ^https://[a-z0-9.-]+(:[0-9]{1,5})?$ ]] || die "the portal API's address (LAB_API_URL, https://api.<host> or https://api.<host>:<port>) is missing or isn't one"
  install -d -m 700 /etc/wireguard
  [ -s "/etc/wireguard/$wg_name.key" ] || (umask 077 && wg genkey > "/etc/wireguard/$wg_name.key")
  public=$(wg pubkey < "/etc/wireguard/$wg_name.key")
  answer=$(LAB_CALL_TOKEN=$token api_call "$api/v1/lab-nodes/join" --data "{\"wgPublicKey\":\"$public\"}") ||
    die "the academy at $api can't be reached (or doesn't offer TLS 1.3 with X25519MLKEM768 or X25519)"
  code=${answer##*$'\n'}
  answer=${answer%$'\n'*}
  [ "$code" = 200 ] || die "joining was refused ($code): $(printf '%s' "$answer" | json message 2>/dev/null || printf '%s' "$answer")"
  name=$(printf '%s' "$answer" | json node)
  get() { printf '%s' "$answer" | json "tunnel.$1"; }
  # The tunnel's preshared key (ADR 0006): a random 256-bit key the portal hands over only in this answer over
  # TLS, never through the tunnel. It goes into the root-only configuration (umask 077), nowhere else. A must since
  # ADR 0007 (the portal's ADR 0617): the portal takes no tunnel peer without one, so no answer without it is taken.
  psk=$(get presharedKey 2>/dev/null || true)
  [[ $psk =~ ^[A-Za-z0-9+/]{43}=$ ]] || die "the portal's answer has no valid preshared key for the tunnel: update the portal first (its ADR 0609), then join again"
  psk_line="PresharedKey = $psk"
  (umask 077 && cat > "/etc/wireguard/$wg_name.conf" <<EOF
# The tunnel to the academy's main server (ADR 0213), written by deploy/node.sh.
[Interface]
Address = $(get address)
PrivateKey = $(cat "/etc/wireguard/$wg_name.key")

[Peer]
PublicKey = $(get hubKey)
$psk_line
Endpoint = $(get endpoint)
AllowedIPs = $(get hubAddress)/32
PersistentKeepalive = 25
EOF
  )
  (umask 077 && cat > "$agent_env" <<EOF
LAB_AGENT_TOKEN=$(printf '%s' "$answer" | json token)
LAB_AGENT_API_URL=$(get apiUrl)
LAB_AGENT_LISTEN=$(get listen)
LAB_AGENT_SESSIONS_DIR=/var/lib/academy-lab/sessions
EOF
  )
  say "joined as lab node $name at $(get address)"
  answer="" psk="" psk_line=""
fi
# Agents of before replaced their own file with the portal's (LAB_AGENT_SELF_UPDATE): their releases come
# from the checkout now.
sed -i '/^LAB_AGENT_SELF_UPDATE=/d' "$agent_env"
set -a
. "$agent_env"
set +a

if [ "$mode" = wireguard ]; then
  say "== Tunnel"
  systemctl enable --quiet "wg-quick@$wg_name"
  systemctl restart "wg-quick@$wg_name"
fi
for i in $(seq 1 30); do
  # The API answers the node's paths; 401 without a token is the answer we want.
  [ "$(api_call "$LAB_AGENT_API_URL/v1/lab-nodes/heartbeat" --max-time 5 2>/dev/null | tail -n 1)" = 401 ] && break
  if [ "$i" -ge 30 ]; then
    if [ "$mode" = wireguard ]; then die "the API doesn't answer through the tunnel ($LAB_AGENT_API_URL): is UDP open to $(wg show "$wg_name" endpoints | awk '{print $2}')?"; fi
    die "the API doesn't answer at the door ($LAB_AGENT_API_URL): is its port open to this server, and is its certificate the lab CA's?"
  fi
  sleep 2
done
say "API reached: $LAB_AGENT_API_URL"
# The node's own token: refused once the node was removed in the console. Then nothing it does can work.
if [ "$(LAB_CALL_TOKEN=$LAB_AGENT_TOKEN api_call "$LAB_AGENT_API_URL/v1/lab-nodes/heartbeat" --data '{}' --max-time 10 2>/dev/null | tail -n 1)" = 401 ]; then
  if [ "$mode" = internal ]; then die "the portal refuses this node's token: it was removed in the console. Pair it again: sudo ./install.sh --pair-again"; fi
  die "the portal refuses this node's token: it was removed in the console. Join it again with a new token (Admin console → Lab nodes → Add a node)"
fi
switch_release

say "== Sandbox"
# What the image registry of before left on a node (ADR 0488): docker's certificates for it, the
# tunnel's registry without TLS, the agent's settings for it, and the images fetched by digest. A node
# builds the images the console assigns to it itself now (ADR 0493).
door=${LAB_AGENT_API_URL#*://}
door=${door%%/*}
[ ! -d "/etc/docker/certs.d/$door" ] || { rm -rf "/etc/docker/certs.d/$door"; say "the old registry's certificates for docker: removed"; }
if [ "$mode" = wireguard ] && [ -f /etc/docker/daemon.json ] && grep -q insecure-registries /etc/docker/daemon.json; then
  "$node" -e '
    const fs = require("fs");
    const file = process.argv[1];
    const conf = JSON.parse(fs.readFileSync(file, "utf8"));
    conf["insecure-registries"] = (conf["insecure-registries"] || []).filter((r) => !/:5000$/.test(r));
    if (!conf["insecure-registries"].length) delete conf["insecure-registries"];
    fs.writeFileSync(file, JSON.stringify(conf, null, 2) + "\n");
  ' /etc/docker/daemon.json && systemctl restart docker
fi
sed -i -E '/^LAB_REGISTRY(_PUSH)?=/d' "$agent_env"
for ref in $(docker image ls --digests --format '{{.Repository}}@{{.Digest}}' 2>/dev/null | grep -E '/academy-lab/[a-z0-9-]+@sha256:' || true); do
  docker rmi "$ref" >/dev/null 2>&1 || true
done
# The short names the sandbox runs belong to images this node built itself (label academy.image).
for ref in $(docker image ls --format '{{.Repository}}:{{.Tag}}' 'academy-lab/*' 2>/dev/null || true); do
  [ -n "$(docker image inspect --format '{{index .Config.Labels "academy.image"}}' "$ref" 2>/dev/null)" ] || docker rmi "$ref" >/dev/null 2>&1 || true
done
# The files of before, when the portal handed out the agent and the sandbox's installer.
rm -f "$home/lab-agent.mjs" "$home/lab-agent.mjs.new" "$home/install-lab-sandbox.sh" "$home/install-lab-node.sh"
say "the node builds the lab images chosen for it under Admin console → Lab → Images"

say "== Agent"
install -d -m 755 /var/lib/academy-lab/sessions
after="docker.service" needs=""
[ "$mode" = internal ] || { after="$after wg-quick@$wg_name.service" needs="Requires=wg-quick@$wg_name.service"; }
cat > /etc/systemd/system/academy-lab-agent.service <<EOF
[Unit]
Description=Academy lab agent (runs learners' code on this lab node, the portal's ADR 0182, 0213)
After=network-online.target $after
Wants=network-online.target
$needs

[Service]
EnvironmentFile=$agent_env
EnvironmentFile=-$home/current/release.env
ExecStart=$node $home/current/lab-agent.mjs
Restart=always
RestartSec=5
User=root

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --quiet academy-lab-agent
systemctl restart academy-lab-agent

# The new release must keep running: when it ends within 20 seconds, current goes back to the release before.
agent_runs() {
  local i restarts
  restarts=$(systemctl show -p NRestarts --value academy-lab-agent 2>/dev/null || echo 0)
  for i in $(seq 1 10); do
    sleep 2
    systemctl is-active --quiet academy-lab-agent || return 1
    [ "$(systemctl show -p NRestarts --value academy-lab-agent 2>/dev/null || echo 0)" = "$restarts" ] || return 1
  done
}
if ! agent_runs; then
  now=$(readlink "$home/current")
  if [ -n "$previous" ] && [ "$previous" != "$now" ] && [ -s "$previous/lab-agent.mjs" ]; then
    ln -sfn "$previous" "$home/current.new" && mv -Tf "$home/current.new" "$home/current"
    systemctl restart academy-lab-agent
    die "the new agent ($(basename "$now")) did not keep running (journalctl -u academy-lab-agent): back on $(basename "$previous")"
  fi
  die "the agent did not keep running (journalctl -u academy-lab-agent)"
fi
say "lab node ready: agent $(basename "$(readlink "$home/current")"); it shows under Admin console → Lab nodes within a minute (journalctl -u academy-lab-agent)"
