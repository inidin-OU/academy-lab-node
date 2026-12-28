#!/usr/bin/env bash
# The update helper beside the host probe (the console's ADR 0029, plan "Server-Updates aus der Konsole" U2 and U3):
# the admin console may ask a server to show or install exactly chosen Debian updates, to restart chosen services or
# to restart the server, or (the portal's ADR 0670) to show its log lines of a time window, redacted by the log
# shipper beside it (log-ship.sh). Nothing happens unless a person sends that order in the console; nothing here
# acts by itself.
#
#   host-update.sh --install [--console <address>] [--port 9101]   (root, after the host probe's install.sh)
#   host-update.sh --remove
#   academy-host-update pull   (the timer, every minute, as the probe's user)
#   academy-host-update run    (started by the path unit when an order waits, as root)
#
# Two parts, apart on purpose:
# - pull, as the probe's user, is the only part that talks to the network. It fetches the next order from the
#   console's private address with the probe's own key and certificate (the console pinned them at first contact,
#   its ADR 0001) and trusts only the console's key (the client certificate the probe already accepts). It drops
#   the order into a spool folder and sends back the results the helper left there.
# - run, as root, never trusts what it reads: fixed actions only (simulate, upgrade, restart, reboot, logs), every
#   package with its exact version, already installed, never downgraded, nothing removed, an upgrade only when
#   apt's plan is exactly the one the console's preview showed; services only from the probe's own list; each
#   order once, and not after it expired. It writes every order to /var/log/academy-host-update.log.
#
# This file exists in three repositories, byte for byte (the portal's deploy/host-probe/, the console's and the
# lab node's): the portal's is the original (copied-to.json).
set -euo pipefail
umask 027

CONF=${HOST_PROBE_CONF:-/etc/prometheus/academy-probe}
LIB=${HOST_PROBE_LIB:-/usr/local/lib/academy-host-probe}
SPOOL=${HOST_UPDATE_SPOOL:-/var/lib/academy-host-update}
LOG=${HOST_UPDATE_LOG:-/var/log/academy-host-update.log}
SYSTEMD_DIR=${SYSTEMD_DIR:-/etc/systemd/system}
ROLES_FILE=${ACADEMY_ROLES_FILE:-/etc/academy/roles.env}
SETTINGS=$CONF/host-update.env
PROBE_USER=${HOST_PROBE_USER:-prometheus}
MAX_ORDER=65536

# The services an order may restart: the probe's own list (its install.sh, UNITS), nothing else.
UNIT_RE='^(academy-[a-z0-9.@_-]+|Academy[a-z0-9.@_-]*|postgresql@[0-9a-z_-]+|redis-server|nginx|livekit|coturn|docker|containerd|clamav-daemon|prometheus-node-exporter|ssh)[.]service$'
ID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
PKG_RE='^[a-z0-9][a-z0-9+.-]{0,99}(:[a-z0-9]{1,16})?=[A-Za-z0-9.+~:-]{1,120}$'
REQUEST_RE='^[A-Za-z0-9][A-Za-z0-9._:-]{7,63}$'
ADDR_RE='^(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|127\.0\.0\.1)$'

# Status lines and the run's verdict: deploy/ui.sh (ADR 0626). Installed elsewhere without it, the plain lines.
# shellcheck source=deploy/ui.sh
if declare -F ui_end >/dev/null; then :; elif [ -r "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../ui.sh" ]; then . "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../ui.sh"; else
  log() { printf '\n== %s\n' "$*"; }; say() { printf '%s\n' "$*"; }; ok() { printf 'OK  %s\n' "$*"; }
  warn() { printf '!! %s\n' "$*" >&2; }; err() { warn "$@"; }; fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }; die() { fail "$@"; }
  ui_on_exit() { trap "$1" EXIT; }; ui_end() { :; }
fi

# --- pull: the probe's user, the only part with the network ------------------------------------------------

# The console's key as curl pins it: sha256// and the base64 of its public key's SHA-256.
console_pin() {
  openssl x509 -in "$CONF/client-ca.crt" -noout -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64
}

# One request to the console: TLS 1.3, the probe's certificate, the console's key pinned (its certificate is
# self-signed, so -k leaves out the CA check, never the pin).
console_curl() {
  curl -sS --noproxy '*' --max-time 30 --tlsv1.3 -k --pinnedpubkey "sha256//$PIN" \
    --cert "$CONF/server.crt" --key "$CONF/server.key" "$@"
}

pull() {
  local CONSOLE="" PORT="" f id tmp code
  # shellcheck disable=SC1090
  . "$SETTINGS"
  [[ $CONSOLE =~ $ADDR_RE ]] || die "$SETTINGS: CONSOLE isn't a private address"
  [[ $PORT =~ ^[0-9]{2,5}$ ]] || die "$SETTINGS: PORT isn't a port"
  PIN=$(console_pin) || die "the console's certificate ($CONF/client-ca.crt) can't be read"
  local base="https://$CONSOLE:$PORT/host-update"
  # The results the helper left, first: each goes once the console has it.
  for f in "$SPOOL"/out/*.result; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    id=${f##*/}
    id=${id%.result}
    [[ $id =~ $ID_RE ]] || { rm -f -- "$f"; continue; }
    console_curl -f -o /dev/null -X POST -H 'content-type: text/plain' --data-binary "@$f" "$base/orders/$id/result" && rm -f -- "$f"
  done
  # Then the next order, if there is one (204: none). Its name is its id; anything else is dropped.
  tmp=$(mktemp "$SPOOL/in/.pull.XXXXXX")
  code=$(console_curl -o "$tmp" -w '%{http_code}' --max-filesize "$MAX_ORDER" "$base/order") || { rm -f -- "$tmp"; return 1; }
  id=$(sed -n 's/^id //p' "$tmp" | head -1)
  if [ "$code" = 200 ] && [[ $id =~ $ID_RE ]]; then mv -f -- "$tmp" "$SPOOL/in/$id.order"; else rm -f -- "$tmp"; fi
}

# --- run: root, no trust in what it reads -------------------------------------------------------------------

# Reads one order into ID, ACTION, EXPIRES, PKGS, EXPECT, UNITS and (logs) FROM, TO and REQUEST; 1 when any line
# is not as it must be.
parse() {
  local line val header=""
  ID="" ACTION="" EXPIRES="" PKGS=() EXPECT=() UNITS=() FROM="" TO="" REQUEST=""
  while IFS= read -r line || [ -n "$line" ]; do
    val=${line#* }
    case $line in
      "academy-host-update 1") header=1 ;;
      "id "*) [[ $val =~ $ID_RE ]] && [ -z "$ID" ] || return 1; ID=$val ;;
      "action "*) [ -z "$ACTION" ] || return 1; case $val in simulate | upgrade | restart | reboot | logs) ACTION=$val ;; *) return 1 ;; esac ;;
      "expires "*) [[ $val =~ ^[0-9]{10}$ ]] && [ -z "$EXPIRES" ] || return 1; EXPIRES=$val ;;
      "pkg "*) [[ $val =~ $PKG_RE ]] || return 1; PKGS+=("$val") ;;
      "expect "*) [[ $val =~ $PKG_RE ]] || return 1; EXPECT+=("$val") ;;
      "unit "*) [[ $val =~ $UNIT_RE ]] || return 1; UNITS+=("$val") ;;
      "from "*) [[ $val =~ ^[0-9]{10}$ ]] && [ -z "$FROM" ] || return 1; FROM=$val ;;
      "to "*) [[ $val =~ ^[0-9]{10}$ ]] && [ -z "$TO" ] || return 1; TO=$val ;;
      "request "*) [[ $val =~ $REQUEST_RE ]] && [ -z "$REQUEST" ] || return 1; REQUEST=$val ;;
      "") ;;
      *) return 1 ;;
    esac
  done < "$1"
  [ -n "$header" ] && [ -n "$ID" ] && [ -n "$ACTION" ] && [ -n "$EXPIRES" ] || return 1
  [ "${#PKGS[@]}" -le 200 ] && [ "${#EXPECT[@]}" -le 400 ] && [ "${#UNITS[@]}" -le 20 ] || return 1
  # A time window only for logs, at most 31 days long; a request only there too.
  if [ "$ACTION" = logs ]; then
    [ -n "$FROM" ] && [ -n "$TO" ] && [ "$FROM" -le "$TO" ] && [ "$((TO - FROM))" -le 2678400 ] || return 1
  else
    [ -z "$FROM$TO$REQUEST" ] || return 1
  fi
  case $ACTION in
    simulate) [ "${#PKGS[@]}" -gt 0 ] && [ "${#EXPECT[@]}" -eq 0 ] && [ "${#UNITS[@]}" -eq 0 ] ;;
    upgrade) [ "${#PKGS[@]}" -gt 0 ] && [ "${#EXPECT[@]}" -gt 0 ] && [ "${#UNITS[@]}" -eq 0 ] ;;
    restart) [ "${#UNITS[@]}" -gt 0 ] && [ "${#PKGS[@]}" -eq 0 ] && [ "${#EXPECT[@]}" -eq 0 ] ;;
    reboot) [ "${#PKGS[@]}" -eq 0 ] && [ "${#EXPECT[@]}" -eq 0 ] && [ "${#UNITS[@]}" -eq 0 ] ;;
    logs) [ "${#PKGS[@]}" -eq 0 ] && [ "${#EXPECT[@]}" -eq 0 ] ;;
  esac
}

# apt's plan for PKGS, without changing anything, as "name<TAB>installed<TAB>new<TAB>origin" lines into PLAN.
# Returns 1 (with REASON) when a package isn't installed, apt refuses, something would be removed or downgraded,
# or a chosen package wouldn't come in at its chosen version.
plan() {
  local p name out line n old new
  PLAN=""
  for p in "${PKGS[@]}"; do
    name=${p%%=*}
    [ "$(dpkg-query -W -f='${db:Status-Abbrev}' "$name" 2>/dev/null | cut -c1-2)" = ii ] || { REASON="$name is not installed"; return 1; }
  done
  out=$(LC_ALL=C apt-get -s -q -o Debug::NoLocking=1 install --only-upgrade --no-install-recommends -- "${PKGS[@]}" 2>&1) ||
    { REASON="apt refuses this choice"; OUTPUT=$out; return 1; }
  OUTPUT=$out
  if grep -q '^Remv ' <<<"$out"; then REASON="apt would remove packages"; return 1; fi
  PLAN=$(sed -nE 's/^Inst ([^ ]+) (\[([^]]+)\] )?\(([^ ]+) (.*) \[[^]]*\]\).*$/\1\t\3\t\4\t\5/p' <<<"$out" | LC_ALL=C sort -u)
  [ -n "$PLAN" ] || { REASON="nothing to install: the chosen versions are installed already"; return 1; }
  while IFS=$'\t' read -r n old new _; do
    [ -z "$old" ] || dpkg --compare-versions "$new" gt "$old" || { REASON="$n would go down from $old to $new"; return 1; }
  done <<<"$PLAN"
  for p in "${PKGS[@]}"; do
    grep -qxF "${p%%=*}=${p#*=}" <<<"$(cut -f1,3 <<<"$PLAN" | tr '\t' '=')" || { REASON="${p%%=*} would not come in at ${p#*=}"; return 1; }
  done
}

# Installs exactly the plan the console's preview showed (EXPECT); refuses when apt's plan is another now.
upgrade() {
  plan || return 1
  local want have p v
  want=$(printf '%s\n' "${EXPECT[@]}" | LC_ALL=C sort -u)
  have=$(cut -f1,3 <<<"$PLAN" | tr '\t' '=' | LC_ALL=C sort -u)
  [ "$want" = "$have" ] || { REASON="apt's plan is no longer the preview's: show the preview again"; return 1; }
  OUTPUT=$(DEBIAN_FRONTEND=noninteractive LC_ALL=C apt-get install -y -q --only-upgrade --no-install-recommends \
    -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -- "${PKGS[@]}" 2>&1) ||
    { REASON="apt failed"; STATUS=failed; return 1; }
  for p in "${EXPECT[@]}"; do
    v=$(dpkg-query -W -f='${Version}' "${p%%=*}" 2>/dev/null || true)
    [ "$v" = "${p#*=}" ] || { REASON="${p%%=*} is at ${v:-nothing}, not ${p#*=}"; STATUS=failed; return 1; }
  done
}

# Restarts the chosen services: each must be one the probe watches and loaded here.
restart() {
  local u
  for u in "${UNITS[@]}"; do
    [ "$(systemctl show -p LoadState --value -- "$u" 2>/dev/null)" = loaded ] || { REASON="$u doesn't exist here"; return 1; }
  done
  OUTPUT=$(systemctl restart -- "${UNITS[@]}" 2>&1) || { REASON="a restart failed"; STATUS=failed; }
  for u in "${UNITS[@]}"; do STATES+=("$u $(systemctl is-active -- "$u" 2>/dev/null || true)"); done
  [ "$STATUS" != failed ]
}

# This server's log lines of the order's window, of its services (all of ours without) or naming its request: read
# and redacted by the log shipper beside this helper (log-ship.sh lines), at most 45 KB, the newest.
logs() {
  local args=(lines --from "$FROM" --to "$TO") u
  [ -x "$LIB/log-ship" ] || { REASON="no log shipper here: the host probe's install.sh with log-ship.sh beside it"; return 1; }
  for u in ${UNITS[@]+"${UNITS[@]}"}; do args+=(--unit "$u"); done
  [ -z "$REQUEST" ] || args+=(--request "$REQUEST")
  OUTPUT=$("$LIB/log-ship" "${args[@]}" 2>&1) || { REASON="the journal could not be read"; STATUS=failed; return 1; }
  REASON=$(head -1 <<<"$OUTPUT" | sed -n 's/^# //p' || true)
}

# The result for the console, made in the root-only work folder and moved into out/ (a rename replaces whatever
# the probe's user put there, and follows no link).
result() {
  local file="$SPOOL/work/$ID.result" line
  {
    printf 'academy-host-update-result 1\nid %s\nstatus %s\nreason %s\n' "$ID" "$STATUS" "$REASON"
    [ -z "$PLAN" ] || while IFS= read -r line; do printf 'change %s\n' "$line"; done <<<"$PLAN"
    for line in "${STATES[@]}"; do printf 'unit %s\n' "$line"; done
    printf -- '--- output\n'
    tail -n "$([ "$ACTION" = logs ] && echo 2000 || echo 300)" <<<"$OUTPUT" | head -c 49152 || true
  } > "$file"
  chown "$PROBE_USER:$PROBE_USER" "$file"
  chmod 0600 "$file"
  mv -f -T -- "$file" "$SPOOL/out/$ID.result"
  printf '%s %s %s %s %s\n' "$(date -u +%FT%TZ)" "$ID" "$ACTION" "$STATUS" "$REASON" >> "$LOG"
}

# One order file: moved into the root-only work folder first (so it can't be swapped under the checks), then
# checked, run once and answered.
handle() {
  local name=${1##*/} work
  work="$SPOOL/work/$name"
  mv -f -T -- "$1" "$work" || return 0
  ID=${name%.order} ACTION="" STATUS=refused REASON="" OUTPUT="" PLAN="" STATES=()
  if [ -L "$work" ] || [ ! -f "$work" ] || [ "$(stat -c '%U %h' -- "$work")" != "$PROBE_USER 1" ] ||
    [ "$(stat -c %s -- "$work")" -gt "$MAX_ORDER" ] || ! [[ $ID =~ $ID_RE ]]; then
    rm -f -- "$work"
    return 0
  fi
  local file_id=$ID
  if ! parse "$work"; then
    ID=$file_id ACTION=unknown REASON="the order is not well-formed"
  elif [ "$ID" != "$file_id" ]; then
    ID=$file_id REASON="the order's id is not its file's"
  elif [ "$EXPIRES" -lt "$(date +%s)" ]; then
    REASON="the order expired"
  elif ! mkdir -- "$SPOOL/done/$ID" 2>/dev/null; then
    REASON="this order ran already"
  else
    STATUS="done"
    case $ACTION in
      simulate) plan || STATUS=refused ;;
      upgrade) upgrade || { [ "$STATUS" = failed ] || STATUS=refused; } ;;
      restart) restart || { [ "$STATUS" = failed ] || STATUS=refused; } ;;
      reboot) REASON="restarting in a minute" ;;
      logs) logs || { [ "$STATUS" = failed ] || STATUS=refused; } ;;
    esac
  fi
  rm -f -- "$work"
  result
  if [ "$ACTION" = reboot ] && [ "$STATUS" = "done" ]; then shutdown -r +1 "academy-host-update order $ID" || true; fi
}

run() {
  [ "$(id -u)" -eq 0 ] || die "run as root"
  local f answered=""
  install -d -m 0700 -o root -g root "$SPOOL/work" "$SPOOL/done"
  for f in "$SPOOL"/in/*.order; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    handle "$f"
    answered=1
  done
  # The answers go back now, not at the next minute's pull (the portal's ADR 0670: a log fetch waits on them).
  [ -z "$answered" ] || systemctl start --no-block academy-host-update-pull.service >/dev/null 2>&1 || true
  # An order is kept as done for 40 days: far longer than any order lives (30 minutes).
  find "$SPOOL/done" -mindepth 1 -maxdepth 1 -type d -mtime +40 -exec rmdir -- {} + 2>/dev/null || true
}

# --- install and remove ---------------------------------------------------------------------------------------

units() {
  cat > "$SYSTEMD_DIR/academy-host-update-pull.service" <<EOF
# Written by the host probe's host-update.sh (the console's ADR 0029): fetches the console's next order.
[Unit]
Description=Academy host update: fetch the console's orders
After=network-online.target

[Service]
Type=oneshot
User=$PROBE_USER
Group=$PROBE_USER
ExecStart=$LIB/host-update pull
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$SPOOL/in $SPOOL/out
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
EOF
  cat > "$SYSTEMD_DIR/academy-host-update-pull.timer" <<EOF
[Unit]
Description=Academy host update: ask the console every minute

[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
EOF
  cat > "$SYSTEMD_DIR/academy-host-update.path" <<EOF
[Unit]
Description=Academy host update: an order from the console waits

[Path]
PathExistsGlob=$SPOOL/in/*.order
Unit=academy-host-update.service

[Install]
WantedBy=paths.target
EOF
  cat > "$SYSTEMD_DIR/academy-host-update.service" <<EOF
# Written by the host probe's host-update.sh (the console's ADR 0029): runs the orders that wait, as root.
[Unit]
Description=Academy host update: run the console's orders

[Service]
Type=oneshot
ExecStart=$LIB/host-update run
TimeoutStartSec=1h
EOF
}

remove() {
  systemctl disable --now academy-host-update-pull.timer academy-host-update.path >/dev/null 2>&1 || true
  rm -f "$SYSTEMD_DIR"/academy-host-update-pull.{service,timer} "$SYSTEMD_DIR"/academy-host-update.{path,service} \
    "$LIB/host-update" "$SETTINGS"
  rm -rf "$SPOOL"
  systemctl daemon-reload
  say "the update helper is gone (its log $LOG stays)"
}

# The console's address: --console, else the first of ADMIN_ADDRS (or PORTAL_ADDRS while the console shares the
# portal's machine) in roles.env.
console_addr() {
  local ADMIN_ADDRS="" PORTAL_ADDRS=""
  [ -f "$ROLES_FILE" ] || return 0
  # shellcheck disable=SC1090
  . "$ROLES_FILE"
  # shellcheck disable=SC2086 # the list's first address
  set -- ${ADMIN_ADDRS:-$PORTAL_ADDRS}
  printf '%s' "${1:-}"
}

install_it() {
  local console="" port=9101
  while [ $# -gt 0 ]; do
    case $1 in
      --console) console=${2:-}; shift 2 ;;
      --port) port=${2:-}; shift 2 ;;
      *) die "unknown argument \"$1\" (see the header of $0)" ;;
    esac
  done
  if ! command -v apt-get >/dev/null; then
    say "update helper: not installed, it knows Debian's apt only; this server's updates stay by hand"
    return 0
  fi
  [ -n "$console" ] || console=$(console_addr)
  if [ -z "$console" ]; then
    say "update helper: not installed, no console address (--console, or ADMIN_ADDRS in $ROLES_FILE); the console can't send this server updates"
    return 0
  fi
  [[ $console =~ $ADDR_RE ]] || die "--console $console is not a private address"
  [[ $port =~ ^[0-9]{2,5}$ ]] || die "--port $port isn't a port"
  [ -s "$CONF/server.key" ] && [ -s "$CONF/client-ca.crt" ] || die "no host probe here: its install.sh first"
  command -v curl >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends curl >/dev/null ||
    die "curl could not be installed"
  install -d -m 0755 "$LIB"
  install -m 0755 "$0" "$LIB/host-update"
  printf 'CONSOLE=%s\nPORT=%s\n' "$console" "$port" > "$SETTINGS"
  chown "root:$PROBE_USER" "$SETTINGS"
  chmod 0640 "$SETTINGS"
  install -d -m 0755 -o root -g root "$SPOOL"
  install -d -m 0700 -o "$PROBE_USER" -g "$PROBE_USER" "$SPOOL/in" "$SPOOL/out"
  install -d -m 0700 -o root -g root "$SPOOL/work" "$SPOOL/done"
  touch "$LOG" && chmod 0640 "$LOG"
  units
  systemctl daemon-reload
  systemctl enable --now academy-host-update-pull.timer academy-host-update.path >/dev/null
  say "update helper: asks the console at $console:$port every minute; it runs only what a person sends there"
}

main() {
  case ${1:-} in
    pull) pull ;;
    run) run ;;
    --install) [ "$(id -u)" -eq 0 ] || die "run as root"; shift; install_it "$@" ;;
    --remove) [ "$(id -u)" -eq 0 ] || die "run as root"; remove ;;
    *) die "host-update.sh --install | --remove | pull | run (see its header)" ;;
  esac
}

# Sourced (the tests): the functions only.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
