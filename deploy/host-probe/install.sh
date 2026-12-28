#!/usr/bin/env bash
# The host probe (ADR 0001 here; the portal's ADR 0446, 0449): node_exporter on
# this server's private address, TLS 1.3 only, answering only the admin console's probe client
# certificate. The console's server status shows what it reads; its install.sh sets the probe up on
# its own machine, and this script on every other one. The same script on every server: portal, database, lab, console,
# website, live. Nothing of ours runs here but two timers, both as the probe's user: one writes the commits of
# /opt/academy, the other (the console's ADR 0027) the installed Debian packages, the updates waiting and whether
# a restart is due, so the console's security watch covers every server. Neither changes anything on the server.
# Beside it, host-update.sh (the console's ADR 0029) lets the console send exactly chosen updates; this script
# installs it when it lies in the same folder (HOST_UPDATE_CONSOLE: the console's address, else roles.env's), and
# runs log-retention.sh from there too (the portal's ADR 0666: the server's logs 30 days, also on the database server)
# and installs log-ship.sh (the portal's ADR 0670: the server's warnings and errors to the console).
#
#   install.sh [--listen <private address>] [--client-cert <file>] [--port 9100]
#   install.sh --remove
#
# --listen defaults to THIS_ADDR of /etc/academy/roles.env. The client certificate comes from
# --client-cert (the console's /etc/academy/admin/host-probe/client.crt, copied to the server) or
# from CLIENT_CERT_B64 below. Running it again repairs; the probe keeps its own key and certificate
# (the console pinned its key at first contact). The certificate lives a year; probe-cert.sh beside this script
# renews it before it runs out and takes the console's next certificates (the console's ADR 0031).
#
# node_exporter is the upstream release pinned below (the portal's ADR 0625, post-quantum 3a-3), not Debian's package:
# a build with Go 1.27 or later, the first Go that can show an ML-DSA certificate. Its archive is checked against
# the SHA-256 below before anything of it is used; it runs as our own unit under the package's old name
# (prometheus-node-exporter.service), as the user prometheus. Debian's package is removed when it is there.
#
# This file exists in both repositories, byte for byte (the console's deploy/host-probe/ and the portal's): the
# portal's copy is for the servers that have only the portal's checkout, lab nodes, media and TURN servers,
# whose installer runs it with HOST_PROBE_CLIENT_CERT (the portal's ADR 0484).
set -euo pipefail
umask 022

CLIENT_CERT_B64=""

# node_exporter: the upstream release and the SHA-256 of its archives (sha256sums.txt of the release). Built with
# go1.27.4 (go version -m). Raise it only to a release built with Go 1.27 or later.
NODE_EXPORTER_VERSION=1.13.0
NODE_EXPORTER_SHA256_AMD64=f6a6c72ee04fd6537efede3900ea45385eeade513c99de60d607d4b1611f8e6e
NODE_EXPORTER_SHA256_ARM64=01f65e7ab3e1f7c04e167fbe097968609eebc9d54cbe523b71d101b830f5d54a

CONF=${HOST_PROBE_CONF:-/etc/prometheus/academy-probe}
TEXTFILE=${HOST_PROBE_TEXTFILE:-/var/lib/prometheus/node-exporter}
DEFAULTS=${HOST_PROBE_DEFAULTS:-/etc/default/prometheus-node-exporter}
SYSTEMD_DIR=${SYSTEMD_DIR:-/etc/systemd/system}
LIB=${HOST_PROBE_LIB:-/usr/local/lib/academy-host-probe}
ROLES_FILE=${ACADEMY_ROLES_FILE:-/etc/academy/roles.env}
BIN=${HOST_PROBE_BIN:-/usr/local/lib/academy-host-probe/node_exporter}

# Status lines and the run's verdict (log, say, ok, warn, err, fail): deploy/ui.sh, ADR 0626.
# shellcheck source=deploy/ui.sh
declare -F ui_end >/dev/null || . "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../ui.sh"

# The units whose state the probe shows (anchored by node_exporter): ours, the database, Redis, the
# web server, LiveKit, coturn (the installation's own TURN server), Docker, ClamAV, SSH and the probe itself.
UNITS='(academy-.+|Academy.*|postgresql@.+|redis-server|nginx|livekit|coturn|docker|containerd|clamav-daemon|prometheus-node-exporter|ssh)[.]service'
FS_TYPES='^(autofs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|efivarfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|erofs|sysfs|tmpfs|tracefs)$'
MOUNTS='^/(dev|proc|run|sys|snap|boot/efi|var/lib/docker|var/lib/containers)($|/)'

# A private or loopback IPv4 address: the probe never listens on a public one or on all of them.
private_addr() {
  [[ $1 =~ ^(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|127\.0\.0\.1)$ ]]
}

args() {
  printf '%s' "--web.listen-address=$1:$2 --web.config.file=$CONF/web.yml --collector.disable-defaults"
  printf ' %s' --collector.cpu --collector.loadavg --collector.meminfo --collector.uname --collector.time --collector.stat \
    --collector.filesystem "--collector.filesystem.fs-types-exclude=$FS_TYPES" "--collector.filesystem.mount-points-exclude=$MOUNTS" \
    --collector.systemd "--collector.systemd.unit-include=$UNITS" \
    --collector.textfile "--collector.textfile.directory=$TEXTFILE"
}

web_yml() {
  cat <<EOF
# Written by the host probe's install.sh (ADR 0446): TLS 1.3 only, and only the console's client certificate.
tls_server_config:
  cert_file: $CONF/server.crt
  key_file: $CONF/server.key
  client_auth_type: RequireAndVerifyClientCert
  client_ca_file: $CONF/client-ca.crt
  min_version: TLS13
EOF
}

facts_script() {
  cat <<EOF
#!/bin/sh
# The host probe's facts (ADR 0446): the commit of ours in every /opt/academy/<repo>/current.
set -eu
out=$TEXTFILE/academy.prom
tmp=\$out.tmp
{
  echo '# HELP academy_release_info The commit of a repository of ours that runs here.'
  echo '# TYPE academy_release_info gauge'
  for link in /opt/academy/*/current; do
    [ -L "\$link" ] || continue
    repo=\$(basename "\$(dirname "\$link")")
    commit=\$(basename "\$(readlink "\$link")")
    case \$repo in '' | *[!a-z0-9-]*) continue ;; esac
    case \$commit in '' | *[!0-9a-f]*) continue ;; esac
    printf 'academy_release_info{repo="%s",commit="%s"} 1\n' "\$repo" "\$commit"
  done
} > "\$tmp"
mv -f "\$tmp" "\$out"
EOF
}

# The package facts (the console's ADR 0027), once an hour: every installed Debian source package with its
# version (the names Debian's advisories use), each update apt offers with its origin (security or not), whether
# a restart is due, and the versions of docker, containerd and gVisor where they are. Only reads: apt-get
# simulates (-s) without a lock and without its cache files, so it runs as the probe's user in a read-only system.
# The package lists are as fresh as the system's daily apt update left them. Names and versions that don't look
# like Debian's are left out.
packages_script() {
  cat <<'EOF'
#!/bin/sh
set -eu
out=${1:?the facts file}
tmp=$out.tmp
# Without intervals: Debian 12's mawk doesn't know them. The lengths are checked apart.
NAME='^[a-z0-9][a-z0-9.+-]*$'
VERSION='^[A-Za-z0-9.+~:-]+$'
# A component's version, when it looks like one.
component() {
  if printf '%s\n' "$2" | grep -Eq "$VERSION" && [ ${#2} -le 120 ]; then
    printf 'academy_host_component_info{name="%s",version="%s"} 1\n' "$1" "$2"
  fi
}
{
  echo '# HELP academy_host_package_info An installed Debian source package and its version.'
  echo '# TYPE academy_host_package_info gauge'
  dpkg-query -W -f='${db:Status-Abbrev}\t${source:Package}\t${source:Version}\n' 2>/dev/null |
    awk -F'\t' -v n="$NAME" -v v="$VERSION" '$1 ~ /^ii/ && $2 ~ n && length($2) <= 100 && $3 ~ v && length($3) <= 120 &&
      !seen[$2 "\t" $3]++ { printf "academy_host_package_info{name=\"%s\",version=\"%s\"} 1\n", $2, $3 }'
  echo '# HELP academy_host_update_info An update apt offers: the package, its source package, its version now and the new one, where from.'
  echo '# TYPE academy_host_update_info gauge'
  # Each binary package's source package: Debian's advisories name the source (libssl3t64 is openssl's).
  dpkg-query -W -f='${Package}\t${source:Package}\n' > "$tmp.src" 2>/dev/null || : > "$tmp.src"
  LC_ALL=C apt-get -s -o Debug::NoLocking=1 -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= dist-upgrade 2>/dev/null |
    sed -nE 's/^Inst ([^ ]+) (\[([^]]+)\] )?\(([^ ]+) (.*) \[[^]]*\]\).*$/\1\t\3\t\4\t\5/p' |
    awk -F'\t' -v n="$NAME" -v v="$VERSION" -v map="$tmp.src" '
      BEGIN { while ((getline line < map) > 0) { split(line, f, "\t"); src[f[1]] = f[2] } }
      $1 ~ n && length($1) <= 100 && $3 ~ v && length($3) <= 120 && ($2 == "" || ($2 ~ v && length($2) <= 120)) {
      origin = $4; gsub(/[^A-Za-z0-9.:\/, _-]/, "", origin); origin = substr(origin, 1, 120)
      security = (origin ~ /[Ss]ecurity/) ? 1 : 0
      source = ($1 in src && src[$1] ~ n && length(src[$1]) <= 100) ? src[$1] : $1
      printf "academy_host_update_info{package=\"%s\",source=\"%s\",installed=\"%s\",candidate=\"%s\",origin=\"%s\",security=\"%d\"} 1\n", $1, source, $2, $3, origin, security
      all++; sec += security }
      END {
        print "# HELP academy_host_updates_pending The updates apt offers, all and those from a security origin."
        print "# TYPE academy_host_updates_pending gauge"
        printf "academy_host_updates_pending{kind=\"all\"} %d\nacademy_host_updates_pending{kind=\"security\"} %d\n", all, sec }'
  rm -f "$tmp.src"
  echo '# HELP academy_host_reboot_required 1 when the system asks for a restart after an update.'
  echo '# TYPE academy_host_reboot_required gauge'
  if [ -e /run/reboot-required ] || [ -e /var/run/reboot-required ]; then echo 'academy_host_reboot_required 1'; else echo 'academy_host_reboot_required 0'; fi
  echo '# HELP academy_host_component_info A component outside Debian: docker, containerd, gVisor (runsc).'
  echo '# TYPE academy_host_component_info gauge'
  # Docker's packages carry an epoch and a build suffix (5:27.3.1-1~debian.13~trixie): the version is 27.3.1.
  for p in docker-ce:docker containerd.io:containerd; do
    v=$(dpkg-query -W -f='${Version}' "${p%%:*}" 2>/dev/null | sed -E 's/^[0-9]+://; s/-[^-]*$//') || v=""
    component "${p#*:}" "$v"
  done
  v=$(runsc --version 2>/dev/null | sed -n 's/^runsc version //p' | head -1) || v=""
  component runsc "$v"
  echo '# HELP academy_host_packages_timestamp_seconds When these package facts were written.'
  echo '# TYPE academy_host_packages_timestamp_seconds gauge'
  echo "academy_host_packages_timestamp_seconds $(date +%s)"
} > "$tmp"
mv -f "$tmp" "$out"
EOF
}

facts_units() {
  cat > "$SYSTEMD_DIR/academy-host-probe-facts.service" <<EOF
# Written by the host probe's install.sh (ADR 0446).
[Unit]
Description=Academy host probe: the commits that run here

[Service]
Type=oneshot
User=prometheus
ExecStart=$LIB/facts.sh
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$TEXTFILE
ProtectHome=yes
PrivateTmp=yes
EOF
  cat > "$SYSTEMD_DIR/academy-host-probe-facts.timer" <<EOF
# Written by the host probe's install.sh (ADR 0446).
[Unit]
Description=Academy host probe: the commits that run here, every two minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
EOF
}

# The package facts' units (the console's ADR 0027): once an hour, and soon after dpkg changed anything (an
# update by hand or by unattended-upgrades), as the probe's user, without network and with a read-only system.
packages_units() {
  cat > "$SYSTEMD_DIR/academy-host-probe-packages.service" <<EOF
# Written by the host probe's install.sh (the console's ADR 0027).
[Unit]
Description=Academy host probe: the installed packages and the updates waiting

[Service]
Type=oneshot
User=prometheus
ExecStart=$LIB/packages.sh $TEXTFILE/academy-packages.prom
Nice=10
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$TEXTFILE
ProtectHome=yes
PrivateTmp=yes
PrivateNetwork=yes
EOF
  cat > "$SYSTEMD_DIR/academy-host-probe-packages.timer" <<EOF
# Written by the host probe's install.sh (the console's ADR 0027).
[Unit]
Description=Academy host probe: the installed packages, every hour

[Timer]
OnBootSec=3min
OnUnitActiveSec=1h
RandomizedDelaySec=5min

[Install]
WantedBy=timers.target
EOF
  cat > "$SYSTEMD_DIR/academy-host-probe-packages.path" <<EOF
# Written by the host probe's install.sh (the console's ADR 0027).
[Unit]
Description=Academy host probe: the installed packages again after dpkg changed them

[Path]
PathChanged=/var/lib/dpkg/status
Unit=academy-host-probe-packages.service

[Install]
WantedBy=paths.target
EOF
}

# The pinned node_exporter, once per release: the archive checked against its SHA-256 first, then its binary
# into $BIN. Nothing is used from an archive that doesn't match.
install_exporter() {
  local arch sum tmp name
  case $(uname -m) in
    x86_64) arch=amd64 sum=$NODE_EXPORTER_SHA256_AMD64 ;;
    aarch64) arch=arm64 sum=$NODE_EXPORTER_SHA256_ARM64 ;;
    *) die "no node_exporter build pinned for $(uname -m)" ;;
  esac
  if [ -x "$BIN" ] && [ "$(cat "$BIN.release" 2>/dev/null)" = "$NODE_EXPORTER_VERSION $sum" ]; then return 0; fi
  name=node_exporter-$NODE_EXPORTER_VERSION.linux-$arch
  tmp=$(mktemp -d)
  curl -fsSL --proto '=https' --max-time 300 -o "$tmp/$name.tar.gz" \
    "https://github.com/prometheus/node_exporter/releases/download/v$NODE_EXPORTER_VERSION/$name.tar.gz" ||
    { rm -rf "$tmp"; die "node_exporter $NODE_EXPORTER_VERSION could not be downloaded"; }
  (cd "$tmp" && printf '%s  %s\n' "$sum" "$name.tar.gz" | sha256sum -c --quiet -) ||
    { rm -rf "$tmp"; die "node_exporter $NODE_EXPORTER_VERSION: the archive's SHA-256 is not the pinned one"; }
  tar -xzf "$tmp/$name.tar.gz" -C "$tmp" "$name/node_exporter" || { rm -rf "$tmp"; die "node_exporter: the archive could not be unpacked"; }
  install -d -m 0755 "$(dirname "$BIN")"
  install -m 0755 "$tmp/$name/node_exporter" "$BIN.new" && mv -f "$BIN.new" "$BIN"
  printf '%s %s\n' "$NODE_EXPORTER_VERSION" "$sum" > "$BIN.release"
  rm -rf "$tmp"
  say "node_exporter $NODE_EXPORTER_VERSION ($("$BIN" --version 2>&1 | sed -n 's/.*go version: *\(go[0-9.]*\).*/\1/p' | head -1))"
}

# Our unit under the package's name, so everything that names it (the probe's facts, the update helper, the console's
# hints) stays true. The arguments come from $DEFAULTS, as with the package.
exporter_unit() {
  cat > "$SYSTEMD_DIR/prometheus-node-exporter.service" <<EOF
# Written by the host probe's install.sh (the portal's ADR 0625): the pinned upstream node_exporter.
[Unit]
Description=Academy host probe: node_exporter $NODE_EXPORTER_VERSION (TLS 1.3, the console's client certificate only)
After=network-online.target
Wants=network-online.target

[Service]
User=prometheus
Group=prometheus
EnvironmentFile=$DEFAULTS
ExecStart=$BIN \$ARGS
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=full
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF
}

# The probe's user: the package's when it made one, else our own of the same name.
probe_user() {
  id -u prometheus >/dev/null 2>&1 && return 0
  useradd --system --no-create-home --home-dir /var/lib/prometheus --shell /usr/sbin/nologin prometheus ||
    die "the user prometheus could not be made"
}

# Debian's package, when it is there: stopped and removed (not purged: its user and the probe's files stay). Our unit
# in $SYSTEMD_DIR takes its name.
drop_package() {
  dpkg -s prometheus-node-exporter >/dev/null 2>&1 || return 0
  systemctl stop prometheus-node-exporter >/dev/null 2>&1 || true
  DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq prometheus-node-exporter >/dev/null ||
    die "Debian's prometheus-node-exporter could not be removed"
  say "Debian's prometheus-node-exporter removed: the pinned node_exporter $NODE_EXPORTER_VERSION takes its place"
}

# A new key for the probe: ML-DSA-65 (post-quantum 3a-3) in the seed-only form, the only one Go reads (go1.27's
# x509 refuses OpenSSL's default "seed and expanded key"). Its PKCS#8 is then exactly 54 bytes; any other is refused.
# An OpenSSL older than 3.5 can't make it: the probe gets a P-256 key, and probe-cert.sh moves it on once it can.
new_probe_key() {
  if openssl genpkey -algorithm ML-DSA-65 -provparam ml-dsa.output_formats=seed-only -out "$1" 2>/dev/null &&
    [ "$(sed '1d;$d' "$1" | base64 -d | wc -c)" -eq 54 ]; then
    return 0
  fi
  rm -f "$1"
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null || { rm -f "$1"; return 1; }
  warn "this server's OpenSSL is older than 3.5: the probe gets a P-256 key, not a post-quantum one" 2>&1
}

remove() {
  log "Host probe: removing"
  systemctl disable --now academy-host-probe-facts.timer academy-host-probe-packages.timer academy-host-probe-packages.path >/dev/null 2>&1 || true
  rm -f "$SYSTEMD_DIR/academy-host-probe-facts.service" "$SYSTEMD_DIR/academy-host-probe-facts.timer" "$TEXTFILE/academy.prom" \
    "$SYSTEMD_DIR/academy-host-probe-packages.service" "$SYSTEMD_DIR/academy-host-probe-packages.timer" \
    "$SYSTEMD_DIR/academy-host-probe-packages.path" "$TEXTFILE/academy-packages.prom"
  [ ! -x "$LIB/host-update" ] || "$LIB/host-update" --remove || true
  [ ! -x "$LIB/log-ship" ] || "$LIB/log-ship" --remove || true
  systemctl disable --now prometheus-node-exporter >/dev/null 2>&1 || true
  rm -f "$SYSTEMD_DIR/prometheus-node-exporter.service"
  rm -rf "$LIB" "$CONF"
  systemctl daemon-reload
  if dpkg -s prometheus-node-exporter >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq prometheus-node-exporter >/dev/null
  fi
  say "The probe is gone. Close port 9100 in the firewall again if you opened it by hand."
}

main() {
  local listen="" port=9100 cert_file="" remove_it=""
  while [ $# -gt 0 ]; do
    case $1 in
      --listen) listen=${2:-}; shift 2 ;;
      --port) port=${2:-}; shift 2 ;;
      --client-cert) cert_file=${2:-}; shift 2 ;;
      --remove) remove_it=1; shift ;;
      *) die "unknown argument \"$1\" (see the header of $0)" ;;
    esac
  done
  [ "$(id -u)" -eq 0 ] || die "run as root"
  if [ -n "$remove_it" ]; then remove; return 0; fi
  command -v apt-get >/dev/null || die "this script knows Debian only: install node_exporter by hand with the settings of docs/host-probe.md"

  if [ -z "$listen" ] && [ -f "$ROLES_FILE" ]; then listen=$(sed -n 's/^THIS_ADDR=//p' "$ROLES_FILE" | tr -d '"' | tail -1); fi
  [ -n "$listen" ] || die "--listen <this server's private address> (or THIS_ADDR in $ROLES_FILE)"
  private_addr "$listen" || die "$listen is not a private address: the probe only listens in the private network"
  [[ $port =~ ^[0-9]{2,5}$ ]] || die "--port $port isn't a port"

  local client
  client=$(mktemp)
  ui_on_exit 'rm -f "${client:-}"'
  if [ -n "$cert_file" ]; then cp "$cert_file" "$client"
  elif [ -n "$CLIENT_CERT_B64" ]; then printf '%s' "$CLIENT_CERT_B64" | base64 -d > "$client"
  elif [ -f "$CONF/client-ca.crt" ]; then cp "$CONF/client-ca.crt" "$client"
  else die "no client certificate: --client-cert with a copy of the console's /etc/academy/admin/host-probe/client.crt"
  fi
  openssl x509 -in "$client" -noout 2>/dev/null || die "the client certificate isn't a certificate"

  log "Host probe on $listen:$port"
  # Nothing listens before the settings below are in place: the unit is written and started only at the end.
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends openssl dbus curl ca-certificates >/dev/null ||
    die "openssl, dbus and curl could not be installed"
  install_exporter
  drop_package
  probe_user

  install -d -m 0750 -o root -g prometheus "$CONF"
  # The probe's own key and certificate: kept as long as they name this address (the console pins its key). A year;
  # probe-cert.sh renews it with the same key before it runs out (the console's ADR 0031). A new one is ML-DSA-65 (P-256 with an OpenSSL older than 3.5); an
  # older EC key moves to ML-DSA-65 through probe-cert.sh's announced next key, never by a new pin.
  if ! openssl x509 -in "$CONF/server.crt" -noout -ext subjectAltName 2>/dev/null | grep -q "IP Address:$listen\$"; then
    new_probe_key "$CONF/server.key" || die "the probe's key could not be made (openssl)"
    openssl req -x509 -new -key "$CONF/server.key" -days 365 -out "$CONF/server.crt" -subj "/CN=$(hostname) host probe" \
      -addext "subjectAltName=IP:$listen" -addext "extendedKeyUsage=serverAuth" 2>/dev/null ||
      die "the probe's certificate could not be made"
    say "new probe certificate for $listen (the portal accepts it at first contact; after a reinstall: \"accept the new certificate\" in the console)"
  fi
  chown root:prometheus "$CONF/server.key" "$CONF/server.crt"
  chmod 0640 "$CONF/server.key"
  chmod 0644 "$CONF/server.crt"
  install -m 0644 -o root -g prometheus "$client" "$CONF/client-ca.crt"
  web_yml > "$CONF/web.yml"
  chown root:prometheus "$CONF/web.yml"
  chmod 0640 "$CONF/web.yml"

  [ -f "$DEFAULTS.before-academy" ] || { [ ! -f "$DEFAULTS" ] || cp -p "$DEFAULTS" "$DEFAULTS.before-academy"; }
  printf '# Written by the host probe install.sh (ADR 0446); the original is %s.before-academy.\nARGS="%s"\n' "$DEFAULTS" "$(args "$listen" "$port")" > "$DEFAULTS"

  install -d -m 0755 "$LIB"
  facts_script > "$LIB/facts.sh"
  chmod 0755 "$LIB/facts.sh"
  packages_script > "$LIB/packages.sh"
  chmod 0755 "$LIB/packages.sh"
  install -d -m 0755 -o prometheus -g prometheus "$TEXTFILE"
  facts_units
  packages_units
  exporter_unit
  systemctl daemon-reload
  systemctl enable --now academy-host-probe-facts.timer academy-host-probe-packages.timer academy-host-probe-packages.path >/dev/null
  systemctl start academy-host-probe-facts.service || warn "the facts didn't run: journalctl -u academy-host-probe-facts" 2>&1
  systemctl start academy-host-probe-packages.service || warn "the package facts didn't run: journalctl -u academy-host-probe-packages" 2>&1
  systemctl enable prometheus-node-exporter >/dev/null 2>&1 || true
  systemctl restart prometheus-node-exporter
  sleep 2
  systemctl is-active -q prometheus-node-exporter || die "the probe doesn't run: journalctl -u prometheus-node-exporter"

  # Without the client certificate nobody gets an answer.
  if command -v curl >/dev/null && curl -sk --noproxy '*' --max-time 5 -o /dev/null "https://$listen:$port/metrics"; then
    die "the probe answered without a client certificate: check $CONF/web.yml"
  fi
  # The certificates' rotation (the console's ADR 0031) and the update helper (its ADR 0029), where they lie beside.
  local here
  here=$(dirname "$(readlink -f "$0")")
  if [ -f "$here/probe-cert.sh" ]; then
    bash "$here/probe-cert.sh" --install && "$LIB/probe-cert" rotate || warn "the probe's certificates won't renew by themselves (above)" 2>&1
  else
    warn "probe-cert.sh isn't beside this script: the probe's certificate won't renew by itself (it lives a year)" 2>&1
  fi
  if [ -f "$here/host-update.sh" ]; then
    bash "$here/host-update.sh" --install ${HOST_UPDATE_CONSOLE:+--console "$HOST_UPDATE_CONSOLE"} ||
      warn "the update helper isn't installed (above): the console can't send this server updates" 2>&1
  else
    say "update helper: copy host-update.sh beside this script and run it again, so the console can send updates"
  fi
  # The log shipper (the portal's ADR 0670): with the update helper's identity and settings, so after it.
  if [ -f "$here/log-ship.sh" ]; then
    bash "$here/log-ship.sh" --install || warn "the log shipper isn't installed (above): this server's errors stay here" 2>&1
  else
    say "log shipper: copy log-ship.sh beside this script and run it again, so this server's errors reach the console"
  fi
  # The logs' retention (the portal's ADR 0666): 30 days for the journal, nginx's logs and the helper's log above.
  if [ -f "$here/log-retention.sh" ]; then
    bash "$here/log-retention.sh" || warn "the logs' retention could not be set (above)" 2>&1
  else
    say "log retention: copy log-retention.sh beside this script and run it again, so this server keeps its logs 30 days"
  fi
  say "probe: https://$listen:$port/metrics, only with the console's client certificate"
  say "its certificate: $(openssl x509 -in "$CONF/server.crt" -noout -fingerprint -sha256 | sed 's/^.*=//')"
  say "firewall: port $port only from the console's server (academy-network does it; on the database server by hand)"
}

# Sourced (the tests): the functions only.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
