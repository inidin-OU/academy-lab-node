#!/usr/bin/env bash
# Installs an Academy lab node from this checkout (ADR 0001; read README.md first): a server that runs
# learners' code for the portal, in containers under gVisor (the portal's ADR 0182, 0213). It builds the
# images the admin console assigns to it itself (the portal's ADR 0493). Nothing of the portal is needed
# here: this repository is all a node has.
#
#   sudo ./install.sh                          asks what it needs, then shows a pairing code for
#                                              Admin console → Lab nodes → Add a node
#   sudo ./install.sh --answers node.env       unattended (install.env.example describes the answers)
#   sudo ./install.sh --check [--answers …]    only the checks before an installation
#   sudo ./install.sh --pair-again             a joined node pairs anew (after it was removed in the console,
#                                              or for another console): a new pairing code
#   sudo ./install.sh --tunnel lj_…            a self-hoster's node over the internet: a WireGuard tunnel to the
#                                              portal, with a join token from the console (good once, for a day)
#
# Updates: sudo git -C <checkout> pull --ff-only && sudo <checkout>/install.sh
# A second run repairs and updates: the node keeps its token and certificates and the way it joined by (the
# private network or the tunnel), the agent's new release goes to /opt/academy-lab/releases/<commit>, and a
# release that does not keep running is switched back.
#
# Built here: Node (the version in deploy/node-release.env, checked against its SHA-256) goes to
# /opt/academy-lab/node, pnpm through corepack builds the agent in this checkout, and only its one file goes
# to the release folder. The checkout is not needed while the node runs.
set -euo pipefail

here=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
# The questions and what this machine's installers were told before (answer, maybe): the console's
# deploy/answers.sh, byte for byte.
# shellcheck source=deploy/answers.sh
. "$here/deploy/answers.sh"
# Status lines and the run's verdict (log, say, ok, warn, err, fail): deploy/ui.sh, ADR 0626.
# shellcheck source=deploy/ui.sh
declare -F ui_end >/dev/null || . "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/deploy/ui.sh"
# The logs' retention, the same file on every server of the installation (the portal's ADR 0666; ADR 0009 here).
# shellcheck source=deploy/host-probe/log-retention.sh
. "$here/deploy/host-probe/log-retention.sh"

ROLES=lab
home=/opt/academy-lab
agent_env=/etc/academy/lab-agent.env
# A tunnel node's WireGuard configuration (deploy/node.sh writes it when the node joins).
wg_conf=/etc/wireguard/academy-lab.conf
# Every role's private address for academy-network's firewall.
ROLES_FILE=/etc/academy/roles.env
# corepack for the build: Node 26 comes without it (the same version as the portal's and the console's).
COREPACK_VERSION=0.36.0

main() {
  local answers=() check="" f
  while [ $# -gt 0 ]; do
    case $1 in
      --answers) answers+=("${2:?--answers needs a file}"); shift ;;
      --check) check=1 ;;
      --pair-again) PAIR_AGAIN=1 ;;
      --tunnel) LAB_NODES=wireguard LAB_JOIN_TOKEN=${2:?--tunnel needs the join token (lj_…)}; shift ;;
      --roles) [ "${2:-}" = lab ] || fail "this repository installs lab nodes only (--roles lab)"; shift ;;
      -h | --help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
      *) fail "unknown option $1 (--help)" ;;
    esac
    shift
  done
  [ "$(id -u)" -eq 0 ] || fail "run as root (sudo)"
  export PATH="$PATH:/usr/local/sbin:/usr/local/bin"
  cd "$here"
  for f in ${answers[@]+"${answers[@]}"}; do
    [ -f "$f" ] || fail "no answers file $f"
    # shellcheck disable=SC1090
    set -a; . "$f"; set +a
  done
  ask_everything
  checks
  [ -z "$check" ] || { log "The checks passed: the machine is ready for the lab node"; exit 0; }
  data_folders
  auto_updates
  # The journal 30 days on every run, the first and each update (ADR 0009); ACADEMY_LOG_RETENTION=no leaves it.
  log_retention || warn "the logs' retention could not be set (above): sudo bash deploy/host-probe/log-retention.sh"
  # The log shipper beside the host probe (the portal's ADR 0670): renewed on each run where the probe is.
  bash "$here/deploy/host-probe/log-ship.sh" --install || warn "the log shipper could not be renewed (above)"
  packages
  node_runtime
  build_agent
  # Before the pairing: the console comes in on the dispatch port then.
  other_firewalls
  node_part
  # A tunnel node's addresses come from its tunnel, which exists only once it has joined.
  [ "$LAB_NODES" = internal ] || tunnel_addresses ||
    fail "the tunnel's configuration ($wg_conf) has no addresses: join the node again (sudo ./install.sh --tunnel lj_…)"
  network_settings
  host_probe_node
  summary
}

# ── The answers ─────────────────────────────────────────────────────────

# In the private network (the default) the node pairs (the portal's ADR 0492): nothing of the portal's to
# ask, the console hands the node the rest. Through a tunnel (LAB_NODES=wireguard, a self-hoster's switch)
# the portal API's public address and a join token. A joined node's way is the default, so an update
# (Enter, or unattended without LAB_NODES) keeps it; another way only with a new join or pairing.
ask_everything() {
  local joined
  joined=$(joined_way)
  answer LAB_NODES "How this lab node reaches the portal: internal (the private network, TLS) or wireguard (a tunnel over the internet)" "${joined:-internal}"
  case $LAB_NODES in internal | wireguard) ;; *) fail "LAB_NODES is internal or wireguard" ;; esac
  if [ "$joined" = wireguard ] && [ "$LAB_NODES" = internal ] && [ -z "${PAIR_AGAIN:-}" ]; then
    fail "this node joined through the tunnel (LAB_NODES=wireguard), and an update keeps that way: answer wireguard, or pair it in the private network instead with sudo ./install.sh --pair-again"
  fi
  if [ "$LAB_NODES" = wireguard ]; then
    answer API_HOST "The portal API's address, e.g. api.academy.example.com (the host in the console's command, with :port if it has one)"
    api_host
    # A node that joined through the tunnel keeps its token; any other one joins with a new one.
    if [ "$joined" = wireguard ]; then LAB_JOIN_TOKEN=${LAB_JOIN_TOKEN:-}; else join_token; fi
  fi
  answer AUTO_UPDATES "Apply the system's security updates automatically every day (yes or no)" yes
  ask_data_dir
  ask_network
}

# How a joined node reaches the portal, told apart as deploy/node.sh does: through the tunnel when it has
# the tunnel's configuration and no lab CA in its settings, else through the door. Nothing when it hasn't
# joined.
joined_way() {
  [ -f "$agent_env" ] || return 0
  if [ -f "$wg_conf" ] && ! grep -q '^LAB_AGENT_API_CA=' "$agent_env"; then echo wireguard; else echo internal; fi
}

# The portal API's host as deploy/node.sh takes it: an https:// or a path pasted with it goes, the
# letters in lower case; a port stays (the console's command names one when the API has it).
api_host() {
  API_HOST=${API_HOST#[Hh][Tt][Tt][Pp][Ss]://}
  API_HOST=${API_HOST%%/*}
  API_HOST=$(printf '%s' "$API_HOST" | tr '[:upper:]' '[:lower:]')
  [[ $API_HOST =~ ^[a-z0-9.-]+(:[0-9]{1,5})?$ ]] || fail "API_HOST is the portal API's host, e.g. api.academy.example.com (with :port if it has one), not \"$API_HOST\""
  export API_HOST
}

# The join token: from the answers only when it is one (lj_ and 43 characters, the console's); a
# placeholder there ("lj_…", "<Token>") counts as none. On a terminal it is asked for hidden, again
# after a wrong one; without a terminal a missing or wrong one ends the installation.
join_token() {
  local valid='^lj_[A-Za-z0-9_-]{43}$' tries=0
  [[ ${LAB_JOIN_TOKEN:-} =~ $valid ]] && { export LAB_JOIN_TOKEN; return 0; }
  [ -z "${LAB_JOIN_TOKEN:-}" ] || warn "LAB_JOIN_TOKEN is no join token (a placeholder?): asking for it"
  [ -t 0 ] || fail "LAB_JOIN_TOKEN is needed: Admin console → Lab nodes → Add a node (starts with lj_, good once for a day)"
  while [ "$tries" -lt 3 ]; do
    read -r -s -p "The join token (Admin console → Lab nodes → Add a node; starts with lj_, good once for a day): " LAB_JOIN_TOKEN
    echo
    LAB_JOIN_TOKEN=$(printf '%s' "$LAB_JOIN_TOKEN" | tr -d '[:space:]')
    [[ $LAB_JOIN_TOKEN =~ $valid ]] && { export LAB_JOIN_TOKEN; return 0; }
    warn "that is no join token (lj_ and 43 letters, digits, - or _)"
    tries=$((tries + 1))
  done
  fail "no join token: copy it from the admin console (Lab nodes → Add a node) and run the installer again"
}

# The private address of this machine the portal reaches it by: the first in 10/8, 172.16/12 or
# 192.168/16, else the first of all. Container bridges (docker0 is 172.17.0.1), virtual machines' and
# tunnels' interfaces are no way in from another machine: they are never suggested.
private_address() {
  local dev a first=""
  while read -r dev a; do
    case $dev in lo | docker* | br-* | podman* | virbr* | cni* | veth* | flannel* | cali* | vxlan* | wg* | academy-lab) continue ;; esac
    a=${a%/*}
    [ -n "$first" ] || first=$a
    if private_ipv4 "$a"; then
      echo "$a"
      return
    fi
  done < <(ip -o -4 addr show 2>/dev/null | awk '{print $2, $4}')
  echo "$first"
}

# An IPv4 address in 10/8, 172.16/12 or 192.168/16: the only ones a node pairs on (deploy/node.sh).
private_ipv4() { [[ $1 =~ ^(10\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}|192\.168\.[0-9]{1,3})\.[0-9]{1,3}$ ]]; }

# The data folder (the portal's ADR 0447): a disk or partition of its own for docker's images and the
# sessions, so the system disk stays small. Every folder keeps its path; deploy/data-dir.sh binds
# DATA_DIR<folder> there. The default: the one this machine has already (/etc/academy/data-dir.env), else
# /data when a disk is mounted there, else a bigger disk than the system's (data_disk_guess), else none.
ask_data_dir() {
  local given=""
  [ ! -f /etc/academy/data-dir.env ] || given=$(sed -n 's/^DATA_DIR=//p' /etc/academy/data-dir.env | tail -1 | tr -d "\"'")
  [ -n "$given" ] || ! mountpoint -q /data 2>/dev/null || given=/data
  if [ -z "$given" ]; then
    given=$(data_disk_guess)
    [ -z "$given" ] || echo "data folder: the system disk has $(free_gb /) GB free, $given $(free_gb "$given") GB: suggested below"
  fi
  maybe DATA_DIR "The data folder, a disk of its own (e.g. /data; none keeps everything on the system disk)" "$given"
  case ${DATA_DIR:-} in none | -) DATA_DIR="" ;; esac
  DATA_DIR=${DATA_DIR%/}
  export DATA_DIR
}

# GB free on the disk that holds a folder.
free_gb() { df -Pm "$1" 2>/dev/null | awk 'NR == 2 {print int($4 / 1024)}'; }

# A data disk to suggest when /data isn't a mount of its own (a node may have little room on its system
# disk and much more on a data disk, and docker would go to the small one): /data when it is on another
# disk than /, else the mount with the most room that isn't the system's, with at least 50 GB and more
# than the system disk. Nothing when there is none.
data_disk_guess() {
  local root_dev best="" best_gb=0 dev gb mnt
  root_dev=$(df -P / 2>/dev/null | awk 'NR == 2 {print $1}')
  if [ -d /data ] && [ "$(df -P /data 2>/dev/null | awk 'NR == 2 {print $1}')" != "$root_dev" ]; then echo /data; return; fi
  while read -r dev gb mnt; do
    [ "$dev" != "$root_dev" ] || continue
    case $mnt in / | /boot* | /efi | /proc* | /sys* | /dev* | /run* | /snap/*) continue ;; esac
    [ "$gb" -gt "$best_gb" ] || continue
    best=$mnt best_gb=$gb
  done < <(df -Pm -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null | awk 'NR > 1 {print $1, int($4 / 1024), $6}')
  [ -n "$best" ] && [ "$best_gb" -ge 50 ] && [ "$best_gb" -gt "$(free_gb /)" ] && echo "$best"
  return 0
}

# The private addresses, for /etc/academy/roles.env, from which academy-network makes this machine's
# firewall: the portal servers (and the console) reach the agent's dispatch port and the pairing there.
# Through the tunnel there are none to ask for: the hub on the portal's server reaches the node at its
# address in the tunnel (tunnel_addresses), which a node that hasn't joined yet gets when it joins.
ask_network() {
  if [ "$LAB_NODES" = wireguard ]; then
    tunnel_addresses || echo "network: the tunnel's addresses (this node's and the portal's hub) come with the join"
  else
    answer THIS_ADDR "This machine's private address in the network it shares with the portal (in 10/8, 172.16/12 or 192.168/16; the portal and the console reach it there)" "$(private_address)"
    answer PORTAL_ADDRS "The portal servers' private addresses (spaces between them)"
    maybe ADMIN_ADDRS "The admin console's private address (it pairs the node and reads this server's status)" "$PORTAL_ADDRS"
    LAB_ADDRS=$THIS_ADDR
  fi
  maybe ADMIN_SSH_FROM "Where SSH may come from (addresses or networks; empty: from anywhere)"
  answer SSH_PORT "SSH's port" 22
  maybe HOST_PROBE_CLIENT_CERT "The admin console's probe certificate, copied here (its /etc/academy/admin/host-probe/client.crt; empty: no server status for now)"
  if [ -n "$HOST_PROBE_CLIENT_CERT" ]; then
    [ -f "$HOST_PROBE_CLIENT_CERT" ] && grep -q "BEGIN CERTIFICATE" "$HOST_PROBE_CLIENT_CERT" ||
      fail "HOST_PROBE_CLIENT_CERT: $HOST_PROBE_CLIENT_CERT is no certificate (copy the console's /etc/academy/admin/host-probe/client.crt here)"
  fi
  local a
  for a in ${THIS_ADDR:-} ${PORTAL_ADDRS:-} ${ADMIN_ADDRS:-}; do
    [[ $a =~ ^[0-9a-fA-F.:]{2,45}$ ]] || fail "$a isn't an address (roles.env takes addresses, spaces between them)"
  done
}

# A tunnel node's addresses from the tunnel's configuration deploy/node.sh wrote when it joined: its own
# (THIS_ADDR, where the host probe listens) and the hub's (PORTAL_ADDRS: the portal and a console on its
# server come from there). The tunnel lets in only the hub, so no console address of its own (ADMIN_ADDRS).
# 1 when the node hasn't joined yet.
tunnel_addresses() {
  local me hub ipv4='^[0-9]{1,3}(\.[0-9]{1,3}){3}$'
  [ -f "$wg_conf" ] || return 1
  me=$(sed -n 's/^Address[[:space:]]*=[[:space:]]*\([0-9.]*\).*$/\1/p' "$wg_conf" | head -1)
  hub=$(sed -n 's/^AllowedIPs[[:space:]]*=[[:space:]]*\([0-9.]*\).*$/\1/p' "$wg_conf" | head -1)
  [[ $me =~ $ipv4 && $hub =~ $ipv4 ]] || return 1
  THIS_ADDR=$me PORTAL_ADDRS=$hub ADMIN_ADDRS="" LAB_ADDRS=$me
  export THIS_ADDR PORTAL_ADDRS ADMIN_ADDRS LAB_ADDRS
}

# ── Checks before ───────────────────────────────────────────────────────

os_family() {
  # shellcheck disable=SC1091
  . /etc/os-release
  case "$ID:${VERSION_ID%%.*}" in
    almalinux:9 | rocky:9 | rhel:9 | almalinux:10 | rocky:10 | rhel:10) echo rhel ;;
    debian:12 | debian:13) echo debian ;;
    ubuntu:24) echo ubuntu ;;
    *) echo "unsupported:$PRETTY_NAME" ;;
  esac
}

checks() {
  log "Checking this machine (a lab node)"
  local family mem disk failed=""
  family=$(os_family)
  case $family in unsupported:*) fail "a lab node on ${family#unsupported:}: supported are AlmaLinux/Rocky/RHEL 9 and 10, Debian 12 and 13 and Ubuntu 24.04" ;; esac
  echo "system: $family"
  case "$(uname -m)" in x86_64 | aarch64) ;; *) fail "no lab node on $(uname -m): x86_64 or aarch64" ;; esac
  mem=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)
  if [ "$mem" -lt 1800 ]; then failed=1; warn "memory: ${mem} MB; at least 2 GB are needed"; else echo "memory: ${mem} MB"; fi
  disk=$(free_gb /var/lib)
  if [ -n "${DATA_DIR:-}" ]; then
    if [ ! -d "$DATA_DIR" ]; then failed=1; warn "data folder: $DATA_DIR doesn't exist; mount the data disk there first"
    else
      local data_disk
      data_disk=$(free_gb "$DATA_DIR")
      if [ "$data_disk" -lt 20 ]; then failed=1; warn "data folder: ${data_disk} GB free in $DATA_DIR; at least 20 GB are needed"; else echo "data folder: ${data_disk} GB free in $DATA_DIR"; fi
    fi
    if [ "$disk" -lt 10 ]; then failed=1; warn "disk: ${disk} GB free in /var/lib; at least 10 GB are needed beside the data folder"; else echo "disk: ${disk} GB free in /var/lib"; fi
  elif [ "$disk" -lt 20 ]; then failed=1; warn "disk: ${disk} GB free in /var/lib; at least 20 GB are needed"; else echo "disk: ${disk} GB free"; fi
  if [ "$LAB_NODES" = internal ]; then
    echo "lab node: pairs with the admin console (a code at the end)"
    # The pairing takes a private IPv4 address only (deploy/node.sh): said now, before anything is installed.
    if { [ ! -f "$agent_env" ] || [ -n "${PAIR_AGAIN:-}" ]; } && ! private_ipv4 "$THIS_ADDR"; then
      failed=1
      warn "THIS_ADDR $THIS_ADDR isn't a private IPv4 address (10/8, 172.16/12, 192.168/16): a node pairs only in a private network it shares with the portal; elsewhere it goes through the tunnel (README.md)"
    fi
  elif curl -fsS -o /dev/null --max-time 10 "https://$API_HOST/healthz"; then echo "api: https://$API_HOST answers"
  else failed=1; warn "api: https://$API_HOST/healthz doesn't answer: install the portal first"; fi
  [ ! -f "$agent_env" ] || echo "lab node: joined already; running again updates and repairs it"
  lab_disk_check
  [ -z "$failed" ] || fail "the machine isn't ready (above); fix it and run again (--check checks only)"
}

# docker's images on a lab node (the portal's ADR 0487): a few GB per language. On the system disk with
# little room, say so and how they move; only a warning, a small node may be meant.
lab_disk_check() {
  [ -z "${DATA_DIR:-}" ] || return 0
  local gb guess
  gb=$(free_gb /var/lib)
  [ "${gb:-0}" -lt 100 ] || return 0
  guess=$(data_disk_guess)
  warn "lab images: docker keeps them on the system disk (${gb} GB free in /var/lib)${guess:+; $guess has $(free_gb "$guess") GB: answer DATA_DIR=$guess}"
  [ ! -f "$agent_env" ] || echo "   a node that is set up moves them with: sudo deploy/data-dir.sh move ${guess:-<data folder>}, then confirm"
  return 0
}

# ── Setting up ──────────────────────────────────────────────────────────

# The data folder on this machine: new folders there, before anything writes into them.
data_folders() {
  [ -n "${DATA_DIR:-}" ] || { echo "data folder: none, everything on the system disk"; return 0; }
  log "Data folder $DATA_DIR (deploy/data-dir.sh)"
  ACADEMY_ROLES=$ROLES bash "$here/deploy/data-dir.sh" apply "$DATA_DIR" ||
    fail "the data folder $DATA_DIR couldn't take every folder (above); fix it and run again"
}

# The system's security updates every day (AUTO_UPDATES=yes, the default): dnf-automatic with security
# updates only on RHEL-like systems, unattended-upgrades from the security archive on Debian and Ubuntu.
# They don't restart services or the server.
auto_updates() {
  if [ "${AUTO_UPDATES:-yes}" != yes ]; then echo "automatic security updates: off (AUTO_UPDATES=${AUTO_UPDATES})"; return 0; fi
  log "Automatic security updates"
  if command -v dnf >/dev/null; then
    dnf install -y -q dnf-automatic >/dev/null || { warn "dnf-automatic could not be installed: apply security updates by hand"; return 0; }
    local conf=/etc/dnf/automatic.conf
    if [ -f "$conf" ]; then
      sed -i -E 's/^upgrade_type[[:space:]]*=.*/upgrade_type = security/; s/^apply_updates[[:space:]]*=.*/apply_updates = yes/' "$conf"
    fi
    systemctl enable --now dnf-automatic.timer >/dev/null 2>&1 || systemctl enable --now dnf-automatic-install.timer >/dev/null 2>&1 ||
      { warn "dnf-automatic's timer could not be switched on: apply security updates by hand"; return 0; }
    echo "dnf-automatic: security updates every day, applied"
  elif command -v apt-get >/dev/null; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq unattended-upgrades >/dev/null || { warn "unattended-upgrades could not be installed: apply security updates by hand"; return 0; }
    printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades
    systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true
    echo "unattended-upgrades: security updates every day"
  fi
}

# The system's packages and docker from Docker's own repository: the distributions' docker.io and runc
# lag behind (Debian 12 has runc 1.1.5, with open container breakouts such as CVE-2025-31133).
packages() {
  local wg_pkg=""
  [ "$LAB_NODES" = internal ] || wg_pkg=wireguard-tools
  log "Packages and docker"
  if command -v dnf >/dev/null; then
    # libatomic: Node 26's Linux build needs libatomic.so.1; nftables: academy-network loads its rules with nft.
    # shellcheck disable=SC2086
    dnf install -y -q dnf-plugins-core curl tar xz bzip2 openssl git libatomic nftables $wg_pkg >/dev/null
    if ! command -v docker >/dev/null; then
      dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo >/dev/null
      dnf install -y -q docker-ce docker-ce-cli containerd.io >/dev/null
    fi
  else
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    # libatomic1: Node 26's Linux build needs libatomic.so.1; nftables: academy-network loads its rules with nft.
    # shellcheck disable=SC2086
    apt-get install -y -qq curl tar xz-utils bzip2 openssl git libatomic1 nftables $wg_pkg >/dev/null
    if ! command -v docker >/dev/null; then
      (
        # shellcheck disable=SC1091
        . /etc/os-release
        install -d -m 755 /etc/apt/keyrings
        curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc && chmod a+r /etc/apt/keyrings/docker.asc
        printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' "$(dpkg --print-architecture)" "$ID" "$VERSION_CODENAME" > /etc/apt/sources.list.d/docker.list
        apt-get update -qq
        apt-get install -y -qq docker-ce docker-ce-cli containerd.io >/dev/null
      ) || fail "Docker could not be installed from download.docker.com"
    fi
  fi
  systemctl enable --now --quiet docker
}

# Node from nodejs.org into /opt/academy-lab/node, once, when the folder isn't there yet: exactly the version
# this repository is tested with (versions.json), checked against the SHA-256 in deploy/node-release.env. The
# agent and its build use it, nothing else on the machine. A later run (an update) leaves it as it is: keeping
# it current is the server operation's, as the system's own Node, which is never touched (ADR 0005, the
# portal's ADR 0565).
node_runtime() {
  local NODE_VERSION NODE_SHA256_X64 NODE_SHA256_ARM64 arch sum pack tmp
  # shellcheck source=deploy/node-release.env
  . "$here/deploy/node-release.env"
  case "$(uname -m)" in x86_64) arch=x64 sum=$NODE_SHA256_X64 ;; aarch64) arch=arm64 sum=$NODE_SHA256_ARM64 ;; esac
  if [ ! -x "$home/node/bin/node" ]; then
    log "Node $NODE_VERSION"
    tmp=$(mktemp -d)
    pack="node-v$NODE_VERSION-linux-$arch.tar.xz"
    curl -fsSL -o "$tmp/$pack" "https://nodejs.org/dist/v$NODE_VERSION/$pack"
    (cd "$tmp" && printf '%s  %s\n' "$sum" "$pack" | sha256sum -c --quiet -) || fail "node doesn't match the SHA-256 pinned in deploy/node-release.env"
    install -d -m 755 "$home"
    rm -rf "$home/node.new" && mkdir "$home/node.new"
    tar -xJf "$tmp/$pack" -C "$home/node.new" --strip-components=1
    rm -rf "$home/node" && mv "$home/node.new" "$home/node"
    rm -rf "$tmp"
  fi
  # Under SELinux a program outside the usual folders carries a file label (usr_t), and the agent as a
  # systemd service may then not make the JIT's executable memory: V8 stops at once. Node gets the
  # label of programs (bin_t), kept with semanage where it is there.
  if command -v selinuxenabled >/dev/null && selinuxenabled; then
    if command -v semanage >/dev/null; then
      semanage fcontext -a -t bin_t "$home/node/bin(/.*)?" 2>/dev/null || semanage fcontext -m -t bin_t "$home/node/bin(/.*)?" 2>/dev/null || true
      restorecon -R "$home/node/bin" 2>/dev/null || true
    else
      chcon -R -t bin_t "$home/node/bin" 2>/dev/null || true
    fi
  fi
  echo "node $("$home/node/bin/node" --version) in $home/node"
}

# The agent built in this checkout: pnpm through corepack (in /opt/academy-lab/build-tools, beside Node),
# the lockfile as it is, the one file dist/lab-agent.mjs. Its commit names the release.
build_agent() {
  local tools=$home/build-tools
  log "Building the agent"
  ACADEMY_VERSION=$(git -c safe.directory="$here" -C "$here" rev-parse HEAD 2>/dev/null) || fail "this isn't a git checkout: clone the repository (README.md)"
  git -c safe.directory="$here" -C "$here" diff --quiet HEAD 2>/dev/null || warn "the checkout has changes not committed: the release is named $ACADEMY_VERSION all the same"
  export PATH="$home/node/bin:$tools/bin:$PATH" COREPACK_HOME="$tools/corepack" COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  if [ "$("$tools/bin/corepack" --version 2>/dev/null)" != "$COREPACK_VERSION" ]; then
    npm install -g --prefix "$tools" --silent --no-fund --no-audit "corepack@$COREPACK_VERSION" >/dev/null ||
      fail "corepack can't be installed through npm"
  fi
  (cd "$here" && corepack pnpm install --frozen-lockfile --silent && corepack pnpm -s build) || fail "the agent could not be built (above)"
  [ -s "$here/dist/lab-agent.mjs" ] || fail "the build made no dist/lab-agent.mjs"
  echo "agent $ACADEMY_VERSION built"
}

# The node's own part (deploy/node.sh): the release, gVisor, pairing or joining, the agent's service.
node_part() {
  local api=""
  if [ "$LAB_NODES" = internal ]; then
    if [ -f "$agent_env" ] && [ -z "${PAIR_AGAIN:-}" ]; then
      log "Lab node (private network): updating and repairing"
    else
      log "Lab node (private network): it pairs with the admin console"
    fi
  else
    api="https://$API_HOST"
    log "Lab node for $api (tunnel)"
  fi
  LAB_NODES=$LAB_NODES LAB_NODE_ADDR=${THIS_ADDR:-} LAB_API_URL=$api LAB_PAIR_AGAIN=${PAIR_AGAIN:-} \
    LAB_AGENT_BUILD="$here/dist/lab-agent.mjs" ACADEMY_VERSION=$ACADEMY_VERSION \
    bash "$here/deploy/node.sh" ${LAB_JOIN_TOKEN:+"$LAB_JOIN_TOKEN"}
}

roles_env() {
  cat <<EOF
# Written by install.sh: the private addresses; academy-network makes this machine's firewall from it.
# Root only. Spaces between addresses.
ACADEMY_ROLES="$1"
THIS_ADDR=$THIS_ADDR
PORTAL_ADDRS="$PORTAL_ADDRS"
ADMIN_ADDRS="${ADMIN_ADDRS:-}"
WEB_ADDRS="${WEB_ADDRS:-}"
DB_ADDRS="${DB_ADDRS:-}"
LAB_ADDRS="${LAB_ADDRS:-}"
LIVE_ADDRS="${LIVE_ADDRS:-}"
RTC_ADDRS="${RTC_ADDRS:-}"
RTC_TCP_PORTS="${RTC_TCP_PORTS:-}"
RTC_UDP_PORTS="${RTC_UDP_PORTS:-}"
RTC_REDIS_PORT=${RTC_REDIS_PORT:-}
MONITOR_SERVERS="${MONITOR_SERVERS:-}"
ADMIN_SSH_FROM="${ADMIN_SSH_FROM:-}"
SSH_PORT=${SSH_PORT:-22}
# How lab nodes reach the portal (the portal's ADR 0213): internal (the private network, the door with TLS) or wireguard.
LAB_NODES=${LAB_NODES:-internal}
EOF
}

# roles.env and the firewall tool (academy-network: check, then apply, then confirm from a new SSH
# session). Another installer on this machine may have written roles.env already: its roles and addresses
# stay, the role lab is added, and what was answered now wins. A lab node has no console to bring the
# firewall tool (the console's ADR 0007): this repository's deploy/academy-network, byte for byte the
# console's, goes into /usr/local/sbin when the one there has a lower version (or none).
network_settings() {
  local key old roles have want dest=${ACADEMY_NETWORK_TOOL:-/usr/local/sbin/academy-network}
  install -d -m 755 "$(dirname "$ROLES_FILE")"
  for key in DB_ADDRS WEB_ADDRS LIVE_ADDRS MONITOR_SERVERS RTC_ADDRS RTC_TCP_PORTS RTC_UDP_PORTS RTC_REDIS_PORT; do
    [ -z "${!key:-}" ] || continue
    old=$(sed -n "s/^$key=//p" "$ROLES_FILE" 2>/dev/null | tail -1 | tr -d "\"'" || true)
    printf -v "$key" '%s' "$old"
  done
  roles=$(sed -n 's/^ACADEMY_ROLES=//p' "$ROLES_FILE" 2>/dev/null | tail -1 | tr -d "\"'" | tr ',' ' ' || true)
  case " $roles " in *" lab "*) ;; *) roles="${roles:+$roles }lab" ;; esac
  ( umask 077; roles_env "$roles" > "$ROLES_FILE.new" )
  mv "$ROLES_FILE.new" "$ROLES_FILE"
  want=$(bash "$here/deploy/academy-network" version 2>/dev/null || echo 0)
  have=$( [ -x "$dest" ] && "$dest" version 2>/dev/null || echo 0)
  [[ $have =~ ^[0-9]+$ ]] || have=0
  if [[ $want =~ ^[0-9]+$ ]]; then
    if [ "$want" -gt "$have" ]; then
      install -m 0755 "$here/deploy/academy-network" "$dest"
      echo "academy-network $want in $(dirname "$dest")"
    fi
  else
    warn "deploy/academy-network gives no version: the firewall tool isn't installed"
  fi
  echo "network: $ROLES_FILE; the firewall: sudo academy-network check, then apply, then confirm from a new SSH session"
  # firewalld stays on beside it (other_firewalls opened the node's ports there), and academy-network's
  # status doesn't count it: said here, so "the only firewall" below isn't taken for all there is.
  if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    echo "firewall: firewalld is on beside academy-network; the node's ports are open in both (a packet needs both)"
  fi
  # Whether it is the machine's only firewall (version 6 on), shown on every run: a second table that drops
  # forwarded packets lets no container out, and the node's image builds download there (pip, apt).
  have=$( [ -x "$dest" ] && "$dest" version 2>/dev/null || echo 0)
  [[ $have =~ ^[0-9]+$ ]] && [ "$have" -ge 6 ] || return 0
  "$dest" status 2>&1 | sed 's/^/firewall: /' ||
    warn "academy-network isn't this node's only firewall yet (the lines above say what to do): image builds that download something fail"
}

# firewalld or ufw, where one is on (AlmaLinux, Rocky and RHEL come with firewalld): academy-network's
# rules sit beside it and don't open its ports, and a packet gets in only when both let it. So the node's
# ports are opened there too, as the portal's installer does for its own: the dispatch port 7071 (the
# pairing waits there) and, with a host probe, its port 9100. In the private network from the portal
# servers and the console only (firewalld's rules for 7071 of an earlier run for other addresses go);
# through the tunnel only on its interface (firewalld: a zone academy-lab of its own, as the hub's on the
# portal's server), which lets in the hub alone. Docker keeps its containers' way out with firewalld
# itself (its zone docker). Without either, nothing changes.
other_firewalls() {
  local a port probe=${HOST_PROBE_CLIENT_CERT:+9100} sources
  # shellcheck disable=SC2086
  sources=$(printf '%s\n' ${PORTAL_ADDRS:-} ${ADMIN_ADDRS:-} | sort -u | tr '\n' ' ')
  if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    firewalld_ports "$sources" "$probe" ||
      warn "firewalld: not every port could be opened (above): open TCP 7071 to the portal servers and the console by hand"
  fi
  if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    log "ufw: the node's ports"
    for port in 7071 $probe; do
      if [ "$LAB_NODES" = wireguard ]; then
        ufw allow in on academy-lab to any port "$port" proto tcp >/dev/null || warn "ufw: port $port could not be opened in the tunnel"
      else
        for a in $sources; do
          ufw allow from "$a" to any port "$port" proto tcp >/dev/null || warn "ufw: port $port could not be opened for $a"
        done
      fi
    done
    if [ "$LAB_NODES" = wireguard ]; then echo "ufw: TCP 7071${probe:+ and $probe} open in the tunnel (academy-lab)"; else echo "ufw: TCP 7071${probe:+ and $probe} open to ${sources% }"; fi
  fi
  return 0
}

# firewalld's part of other_firewalls: $1 the addresses that reach the dispatch port, $2 the probe's port
# (or nothing). 1 when a change wasn't taken.
firewalld_ports() {
  local sources=$1 probe=$2 zone dev rule a port want="" bad=0
  local fw=(firewall-cmd --quiet --permanent)
  log "firewalld: the node's ports"
  if [ "$LAB_NODES" = wireguard ]; then
    zone=academy-lab
    firewall-cmd --permanent --get-zones | tr ' ' '\n' | grep -qx "$zone" || "${fw[@]}" --new-zone="$zone" || bad=1
    "${fw[@]}" --zone="$zone" --query-interface=academy-lab || "${fw[@]}" --zone="$zone" --add-interface=academy-lab || bad=1
    for port in 7071 $probe; do
      "${fw[@]}" --zone="$zone" --query-port="$port/tcp" || "${fw[@]}" --zone="$zone" --add-port="$port/tcp" || bad=1
    done
  else
    # The zone of the interface the portal comes in by (THIS_ADDR's), else the default one.
    dev=$(ip -o -4 addr show 2>/dev/null | awk -v a="$THIS_ADDR/" 'index($4, a) == 1 {print $2; exit}')
    zone=""
    [ -z "$dev" ] || zone=$(firewall-cmd --get-zone-of-interface="$dev" 2>/dev/null || true)
    [ -n "$zone" ] || zone=$(firewall-cmd --get-default-zone)
    for a in $sources; do want+=$(rich_rule "$a" 7071)$'\n'; done
    if [ -n "$probe" ]; then
      for a in ${ADMIN_ADDRS:-$PORTAL_ADDRS}; do want+=$(rich_rule "$a" "$probe")$'\n'; done
    fi
    while IFS= read -r rule; do
      [[ $rule == *' port port="7071" protocol="tcp" accept' ]] || continue
      grep -qxF -- "$rule" <<< "$want" || "${fw[@]}" --zone="$zone" --remove-rich-rule="$rule" || bad=1
    done < <(firewall-cmd --permanent --zone="$zone" --list-rich-rules 2>/dev/null)
    while IFS= read -r rule; do
      [ -n "$rule" ] || continue
      "${fw[@]}" --zone="$zone" --query-rich-rule="$rule" || "${fw[@]}" --zone="$zone" --add-rich-rule="$rule" || bad=1
    done <<< "$want"
  fi
  firewall-cmd --quiet --reload || { warn "firewalld did not reload: the ports open at its next start"; bad=1; }
  if [ "$LAB_NODES" = wireguard ]; then
    echo "firewalld: TCP 7071${probe:+ and $probe} open in its zone $zone, for the tunnel's interface academy-lab only"
  else
    echo "firewalld: TCP 7071${probe:+ and $probe} open in its zone $zone, to ${sources% } only"
  fi
  return "$bad"
}

# firewalld's rich rule that lets one address in on one TCP port, as firewall-cmd lists it.
rich_rule() {
  local family=ipv4
  [[ $1 != *:* ]] || family=ipv6
  printf 'rule family="%s" source address="%s" port port="%s" protocol="tcp" accept' "$family" "$1" "$2"
}

# The console's host probe (its server status), after roles.env (its address is THIS_ADDR there). Debian's
# node_exporter: on another system the summary says so and docs/host-probe.md of the console says how by hand.
host_probe_node() {
  [ -n "${HOST_PROBE_CLIENT_CERT:-}" ] || return 0
  log "The console's host probe (its server status)"
  if ! command -v apt-get >/dev/null; then
    warn "the host probe's script knows Debian and Ubuntu only: set node_exporter up by hand (the console's docs/host-probe.md)"
    return 0
  fi
  bash "$here/deploy/host-probe/install.sh" --client-cert "$HOST_PROBE_CLIENT_CERT" --listen "$THIS_ADDR" ||
    warn "the host probe could not be set up (above): run it again, sudo bash deploy/host-probe/install.sh --client-cert <file>"
}

# ── At the end ──────────────────────────────────────────────────────────

summary() {
  log "Installed (a lab node, agent $(basename "$(readlink "$home/current" 2>/dev/null || echo none)"))"
  cat <<EOF
Lab node:    $( if [ "$LAB_NODES" = internal ]; then echo "a new node: paste the pairing code above in Admin console → Lab nodes → Add a node"; else echo "joined https://$API_HOST through the tunnel"; fi ); logs: journalctl -u academy-lab-pair -u academy-lab-agent
Data:        ${DATA_DIR:-on the system disk (no DATA_DIR)}$( [ -z "${DATA_DIR:-}" ] || echo "; sudo academy-data-dir status" )
Network:     $ROLES_FILE; the firewall: sudo academy-network check, then apply, then confirm from a new SSH session
Status:      $( [ -n "${HOST_PROBE_CLIENT_CERT:-}" ] && echo "the console's host probe on $THIS_ADDR:9100; on the console's server, add $THIS_ADDR to LAB_ADDRS in /etc/academy/roles.env, then sudo deploy/update.sh there" || echo "no host probe (HOST_PROBE_CLIENT_CERT): run the installer again with it for the console's server status" )
Updates:     sudo git -C $here pull --ff-only && sudo $here/install.sh
EOF
}

main "$@"
