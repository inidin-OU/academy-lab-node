#!/usr/bin/env bash
# The log shipper beside the host probe (the portal's ADR 0670, the console's ADR 0052): every 20 seconds it reads
# what the server's journal and the logs of nginx, PostgreSQL and Redis got since its last run, keeps the warnings
# and errors of our services, the database, the web server, LiveKit, coturn, Docker and the kernel's out-of-memory
# kills, redacts them here (secrets, query strings, email addresses, content fields: the rules of the portal's
# log-redaction.ts) and sends them to the console in batches. Info lines stay on the server (30 days,
# log-retention.sh); the console fetches them on demand through the update helper's order "logs" (host-update.sh),
# which runs `log-ship lines` here as root.
#
#   log-ship.sh --install    (root: the host probe's install.sh and the updates run it; does nothing without the
#                             probe and its update helper, whose identity and settings it uses)
#   log-ship.sh --remove
#   academy-log-ship ship    (the timer, every 20 s, as the probe's user with the journal's and adm's groups)
#   academy-log-ship lines --from <epoch> --to <epoch> [--unit <unit>]... [--request <id>]   (root, the helper)
#
# The same identity and network as the update helper's pull: TLS 1.3 to the console's private address, the probe's
# own key and certificate (pinned by the console), the console's key pinned here (curl's --pinnedpubkey). It sends
# NDJSON lines of the common format (the portal's ADR 0667) to POST /host-update/events, at most 400 lines and
# 200 KiB at once. `error` lines of the portal's and the console's own components are left out: their APIs record
# them themselves. While the console can't be reached it waits longer each time (20 s up to 10 minutes); its queue
# keeps at most 20000 lines and 8 MiB, and the oldest go first, counted, so the disk never fills.
#
# This file exists in four repositories, byte for byte: the portal's deploy/host-probe/ (the original,
# copied-to.json), the console's and the lab node's deploy/host-probe/, and the website's deploy/.
set -euo pipefail
umask 027

CONF=${HOST_PROBE_CONF:-/etc/prometheus/academy-probe}
LIB=${HOST_PROBE_LIB:-/usr/local/lib/academy-host-probe}
STATE=${LOG_SHIP_STATE:-/var/lib/academy-log-ship}
SYSTEMD_DIR=${SYSTEMD_DIR:-/etc/systemd/system}
SETTINGS=$CONF/host-update.env
PROBE_USER=${HOST_PROBE_USER:-prometheus}
JOURNALCTL=${LOG_SHIP_JOURNALCTL:-journalctl}
# The log files beside the journal, each with the component its lines get.
FILES=${LOG_SHIP_FILES:-"nginx:/var/log/nginx/*error*.log postgresql:/var/log/postgresql/postgresql-*.log redis:/var/log/redis/redis-server*.log"}
QUEUE_LINES=20000
QUEUE_BYTES=$((8 * 1024 * 1024))
BATCH_LINES=400
BATCH_BYTES=$((200 * 1024))
# Journal entries read in one run at most (the rest in the next), bytes of one file at most.
READ_ENTRIES=20000
READ_BYTES=$((2 * 1024 * 1024))
FIELDS=MESSAGE,PRIORITY,_SYSTEMD_UNIT,UNIT,_TRANSPORT
UNIT_RE='^(academy-[a-z0-9.@_-]+|Academy[a-z0-9.@_-]*|postgresql@[0-9a-z_-]+|redis-server|nginx|livekit|coturn|docker|containerd|clamav-daemon|prometheus-node-exporter|ssh)[.]service$'
REQUEST_RE='^[A-Za-z0-9][A-Za-z0-9._:-]{7,63}$'
ADDR_RE='^(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|127\.0\.0\.1)$'

if ! declare -F say >/dev/null; then
  say() { printf '%s\n' "$*"; }
  warn() { printf '!! %s\n' "$*" >&2; }
  die() { printf '\n!! %s\n' "$*" >&2; exit 1; }
fi

# --- reading: journal entries and log lines into lines of the common format ---------------------------------

# The awk program that turns `journalctl -o json` entries (mode ship or lines) or a log file's lines (mode file)
# into lines of the common format. ship keeps warnings and errors and leaves out the APIs' own error lines; lines
# keeps every level. The journal's last cursor goes to the file `cursor` names.
read_awk() {
  cat <<'EOF'
function field(name,   re) {
  re = "\"" name "\":\"([^\"\\\\]|\\\\.)*\""
  if (!match($0, re)) return ""
  return substr($0, RSTART + length(name) + 4, RLENGTH - length(name) - 5)
}
function jfield(s, name,   re) {
  re = "\"" name "\":\"([^\"\\\\]|\\\\.)*\""
  if (!match(s, re)) return ""
  return substr(s, RSTART + length(name) + 4, RLENGTH - length(name) - 5)
}
function unescape(s,   out, i, c) {
  out = ""
  while ((i = index(s, "\\")) > 0) {
    out = out substr(s, 1, i - 1)
    c = substr(s, i + 1, 1)
    if (c == "u") { out = out " "; s = substr(s, i + 6); continue }
    if (c == "n") out = out "\n"
    else if (c == "t" || c == "r" || c == "b" || c == "f") out = out " "
    else out = out c
    s = substr(s, i + 2)
  }
  return out s
}
function esc(s,   out, i, c) {
  out = ""
  for (i = 1; i <= length(s); i++) {
    c = substr(s, i, 1)
    if (c == "\\" || c == "\"") out = out "\\" c
    else if (c < " ") out = out " "
    else out = out c
  }
  return out
}
function cut(s, n,   t, k) {
  if (length(s) <= n) return s
  t = substr(s, 1, n)
  k = index(substr(t, n - 5), "\\")
  if (k > 0) t = substr(t, 1, n - 6 + k - 1)
  k = 0
  while (substr(t, length(t) - k, 1) == "\\") k++
  if (k % 2) t = substr(t, 1, length(t) - 1)
  return t "..."
}
function textlevel(m,   p) {
  p = tolower(substr(m, 1, 120))
  gsub(/\\t/, " ", p)
  if (p ~ /(^|[ \t])(panic|fatal):/ || p ~ /\[(emerg|alert)\]/) return "fatal"
  if (p ~ /(^|[ \t])error:/ || p ~ /\[(error|crit)\]/) return "error"
  if (p ~ /(^|[ \t])warning:/ || p ~ /\[warn\]/ || p ~ /^[0-9]+:[a-z] [^#]*# /) return "warn"
  if (p ~ /(^|[^a-z])(fatal|panic)([^a-z]|$)/) return "fatal"
  if (p ~ /(^|[^a-z])(error|err)([^a-z]|$)/) return "error"
  if (p ~ /(^|[^a-z])(warn|warning)([^a-z]|$)/) return "warn"
  return ""
}
function jsonlevel(m,   n) {
  if (match(m, /"level":[0-9]+/)) {
    n = substr(m, RSTART + 8, RLENGTH - 8) + 0
    return n >= 60 ? "fatal" : n >= 50 ? "error" : n >= 40 ? "warn" : n >= 30 ? "info" : "debug"
  }
  if (match(m, /"level":"[a-z]+"/)) return substr(m, RSTART + 9, RLENGTH - 10)
  return ""
}
function component(unit,   c) {
  c = tolower(unit)
  sub(/\.(service|scope|socket|timer)$/, "", c)
  sub(/@.*$/, "", c)
  gsub(/[^a-z0-9-]/, "-", c)
  if (c !~ /^[a-z]/) c = "unit-" c
  return substr(c, 1, 40)
}
function wanted(level) {
  if (mode == "lines") return 1
  return level == "warn" || level == "error" || level == "fatal"
}
function emit(level, time, comp, msg, raw,   line, c) {
  if (raw != "") {
    if (mode == "ship" && level == "error") {
      c = jfield(raw, "component")
      if (c ~ /^portal-/ || c == "console-api") return
    }
    line = raw
    if (line !~ /"component":"/) line = "{\"component\":\"" comp "\"," substr(line, 2)
    if (line !~ /"time":/ && time != "") line = "{\"time\":" time "," substr(line, 2)
    if (length(line) <= 16384) { print line; return }
    msg = jfield(raw, "msg")
  }
  line = "{\"level\":\"" (level == "" ? "info" : level) "\""
  if (time != "") line = line ",\"time\":" time
  print line ",\"component\":\"" comp "\",\"msg\":\"" cut(msg, 4000) "\"" (raw != "" ? ",\"code\":\"line_too_long\"" : "") "}"
}
mode == "file" {
  level = textlevel($0)
  if (wanted(level)) emit(level, "", comp, esc(substr($0, 1, 4000)), "")
  next
}
{
  c = field("__CURSOR")
  if (c != "") last = c
  unit = field("_SYSTEMD_UNIT"); pri = field("PRIORITY"); kernel = field("_TRANSPORT") == "kernel"
  p = pri == "" ? 9 : pri + 0
  # systemd's own lines about a unit (it failed, it was killed) name it in UNIT.
  own = 1
  if (unit == "init.scope" && p <= 4) { unit = field("UNIT"); own = 0 }
  if (unit ~ /^academy-log-ship/) next
  if (!kernel && unit !~ units) next
  msg = field("MESSAGE")
  if (msg == "") next
  raw = ""
  level = ""
  if (substr(msg, 1, 2) == "{\\") {
    raw = unescape(msg)
    if (raw !~ /^\{.*\}$/ || index(raw, "\n")) raw = ""
    else level = jsonlevel(raw)
  }
  if (raw == "" || level == "") {
    raw = ""
    level = p <= 2 ? "fatal" : p == 3 ? "error" : p == 4 ? "warn" : ""
    if (kernel) {
      # The kernel's out-of-memory kills always; its other warnings are noise, its errors not.
      if (msg ~ /Out of memory|oom-kill|oom_reaper|Killed process/) { if (level == "" || level == "warn") level = "error" }
      else if (mode == "ship" && level == "warn") next
    } else if (level == "") level = textlevel(msg)
  }
  if (!wanted(level)) next
  # The website records its server's errors and warnings itself (site-server, the console's ADR 0051).
  if (mode == "ship" && own && unit == "Academy.service" && level != "fatal") next
  t = field("__REALTIME_TIMESTAMP")
  emit(level, length(t) > 3 ? substr(t, 1, length(t) - 3) : "", kernel ? "kernel" : component(unit), msg, raw)
}
END { if (cursor != "" && last != "") print last > cursor }
EOF
}

# The redaction of the portal's log-redaction.ts (redactText, SECRET_FIELDS, CONTENT_FIELDS) for sed -E, on lines
# of JSON: secret and content fields' values, JWTs, bearer and basic credentials, name=secret pairs, query strings,
# email addresses and long secret-like runs.
redact() {
  sed -E \
    -e 's/"(password|token|secret|apiKey|authorization|cookie|accessToken|refreshToken|body|content|text|html|markdown|prompt|messages|answer|transcript)":"([^"\\]|\\.)*"/"\1":"[redacted]"/g' \
    -e 's/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/[token]/g' \
    -e 's/\b(Bearer|Basic|Token)[[:space:]]+[A-Za-z0-9._~+/=-]{6,}/\1 [redacted]/gI' \
    -e "s/\\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization|cookie|session|signature)([[:space:]]*(\\\\?[\"'])?[[:space:]]*[:=][[:space:]]*(\\\\?[\"'])?)[^][[:space:]\"'&,;){}\\\\]+/\\1\\2[redacted]/gI" \
    -e "s/\\?[^[:space:]\"'#<>\\\\]*=[^[:space:]\"'#<>\\\\]*/?[query]/g" \
    -e 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/[email]/g' \
    -e 's/\b[A-Za-z0-9_-]{40,}\b/[secret]/g'
}

# The journal's entries since the last run, as lines of the common format on stdout. The first run starts now.
journal_new() {
  local cursor
  cursor=$(cat "$STATE/cursor" 2>/dev/null || true)
  if [ -z "$cursor" ]; then
    "$JOURNALCTL" -n 1 -o json --no-pager --output-fields=PRIORITY 2>/dev/null |
      LC_ALL=C awk -v cursor="$STATE/cursor" 'match($0, /"__CURSOR":"[^"]*"/) { c = substr($0, RSTART + 12, RLENGTH - 13) }
        END { if (c != "") print c > cursor }' || true
    return 0
  fi
  rm -f "$STATE/cursor.new"
  { "$JOURNALCTL" -o json --no-pager --after-cursor "$cursor" --output-fields="$FIELDS" 2>"$STATE/journal.err" || true; } |
    head -n "$READ_ENTRIES" | LC_ALL=C awk -v mode=ship -v units="${UNIT_RE%\$}" -v cursor="$STATE/cursor.new" "$(read_awk)" || true
  if [ -s "$STATE/cursor.new" ]; then
    mv -f "$STATE/cursor.new" "$STATE/cursor"
  elif grep -qi cursor "$STATE/journal.err" 2>/dev/null; then
    # A cursor the journal no longer knows (vacuumed, a new machine id): from now on again.
    rm -f "$STATE/cursor"
  fi
}

# Each log file's lines since the last run: by inode and offset; a file seen first starts at its end, a rotated one
# (a new inode, or shorter than read) at its start. At most READ_BYTES a file and run, ended at a whole line.
files_new() {
  local spec comp path ino size offset whole known
  touch "$STATE/files"
  : > "$STATE/files.new"
  for spec in $FILES; do
    comp=${spec%%:*}
    for path in ${spec#*:}; do
      [ -f "$path" ] && [ -r "$path" ] || continue
      ino=$(stat -c %i -- "$path") size=$(stat -c %s -- "$path")
      # A path seen first starts at its end; another file under a known path (rotated), or a shorter one, at 0.
      known=$(awk -v p="$path" '$3 == p { print $1, $2 }' "$STATE/files" | tail -1 || true)
      offset=${known#* }
      if [ -z "$known" ]; then
        offset=$size
      elif [ "${known%% *}" != "$ino" ] || [ "$offset" -gt "$size" ]; then
        offset=0
      fi
      if [ "$size" -gt "$offset" ]; then
        # Only whole lines: a line still being written waits for the next run.
        { tail -c +"$((offset + 1))" -- "$path" || true; } | head -c "$READ_BYTES" > "$STATE/chunk" || true
        whole=$(wc -l < "$STATE/chunk")
        head -n "$whole" "$STATE/chunk" > "$STATE/chunk.whole"
        offset=$((offset + $(wc -c < "$STATE/chunk.whole")))
        LC_ALL=C awk -v mode=file -v comp="$comp" "$(read_awk)" "$STATE/chunk.whole" || true
        rm -f "$STATE/chunk" "$STATE/chunk.whole"
      fi
      printf '%s %s %s\n' "$ino" "$offset" "$path" >> "$STATE/files.new"
    done
  done
  mv -f "$STATE/files.new" "$STATE/files"
}

# --- the queue and sending ------------------------------------------------------------------------------------

# A number kept in a state file, 0 when there is none.
count_of() { local n; n=$(cat "$STATE/$1" 2>/dev/null || true); [[ $n =~ ^[0-9]+$ ]] && printf '%s' "$n" || printf 0; }

# Adds n to the lines dropped so far.
dropped_add() { printf '%s\n' "$(($(count_of dropped) + $1))" > "$STATE/dropped"; }

# Keeps the queue within QUEUE_LINES and QUEUE_BYTES: past them the oldest go (down to three quarters), counted.
queue_cap() {
  local lines bytes left
  lines=$(wc -l < "$STATE/queue") bytes=$(wc -c < "$STATE/queue")
  [ "$lines" -gt "$QUEUE_LINES" ] || [ "$bytes" -gt "$QUEUE_BYTES" ] || return 0
  tail -n "$((QUEUE_LINES * 3 / 4))" "$STATE/queue" > "$STATE/queue.cap"
  if [ "$(wc -c < "$STATE/queue.cap")" -gt "$((QUEUE_BYTES * 3 / 4))" ]; then
    tail -c "$((QUEUE_BYTES * 3 / 4))" "$STATE/queue.cap" | tail -n +2 > "$STATE/queue.cap2"
    mv -f "$STATE/queue.cap2" "$STATE/queue.cap"
  fi
  left=$(wc -l < "$STATE/queue.cap")
  mv -f "$STATE/queue.cap" "$STATE/queue"
  dropped_add "$((lines - left))"
}

# The console's key as curl pins it (as host-update.sh does).
console_pin() {
  openssl x509 -in "$CONF/client-ca.crt" -noout -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64
}

# One POST of the file $1 to the console's events route; prints the HTTP status (000: not reached).
post_events() {
  local code
  code=$(curl -sS --noproxy '*' --max-time 30 --tlsv1.3 -k --pinnedpubkey "sha256//$PIN" \
    --cert "$CONF/server.crt" --key "$CONF/server.key" -o "$STATE/answer" -w '%{http_code}' -X POST \
    -H 'content-type: application/x-ndjson' -H 'expect:' -H "x-academy-dropped: $(count_of dropped)" \
    -H "x-academy-queued: $(wc -l < "$STATE/queue")" --data-binary "@$1" "$BASE/events" 2>/dev/null) || code=000
  printf '%s' "${code:-000}"
}

# The next batch from the queue's start; 0 sent (and taken off the queue), 1 the console wasn't reached.
send_batch() {
  local n code
  LC_ALL=C awk -v lines="$BATCH_LINES" -v max="$BATCH_BYTES" '{ size += length($0) + 1; if (NR > lines || (NR > 1 && size > max)) exit; print }' \
    "$STATE/queue" > "$STATE/batch"
  n=$(wc -l < "$STATE/batch")
  code=$(post_events "$STATE/batch")
  case $code in
    200) ;;
    413) dropped_add "$n" ;;
    *) return 1 ;;
  esac
  tail -n +"$((n + 1))" "$STATE/queue" > "$STATE/queue.rest"
  mv -f "$STATE/queue.rest" "$STATE/queue"
  date +%s > "$STATE/shipped"
}

# Waits longer after each failure: 20 s, doubled up to 10 minutes; a success ends the wait.
backoff_set() {
  local delay
  delay=$(awk '{ print $2 }' "$STATE/backoff" 2>/dev/null || true)
  [[ $delay =~ ^[0-9]+$ ]] || delay=10
  delay=$((delay * 2 > 600 ? 600 : delay * 2))
  printf '%s %s\n' "$(($(date +%s) + delay))" "$delay" > "$STATE/backoff"
}

# Sends what waits: up to five batches a run, nothing while the wait after a failure lasts. With nothing to send,
# an empty batch every five minutes says the shipper is alive (the console alerts after 15 minutes without one).
send_all() {
  local i until now
  now=$(date +%s)
  until=$(awk '{ print $1 }' "$STATE/backoff" 2>/dev/null || true)
  if [[ $until =~ ^[0-9]+$ ]] && [ "$now" -lt "$until" ]; then return 0; fi
  for i in 1 2 3 4 5; do
    [ -s "$STATE/queue" ] || break
    send_batch || { backoff_set; return 0; }
  done
  rm -f "$STATE/backoff"
  if [ ! -s "$STATE/queue" ] && [ "$((now - $(count_of shipped)))" -ge 300 ]; then
    : > "$STATE/batch"
    [ "$(post_events "$STATE/batch")" = 200 ] && date +%s > "$STATE/shipped" || backoff_set
  fi
}

# One run of the timer: read, redact, queue, cap, send.
ship() {
  local CONSOLE="" PORT=""
  [ -r "$SETTINGS" ] || { say "no update helper's settings ($SETTINGS): nothing to send to"; return 0; }
  # shellcheck disable=SC1090
  . "$SETTINGS"
  [[ $CONSOLE =~ $ADDR_RE ]] || die "$SETTINGS: CONSOLE isn't a private address"
  [[ $PORT =~ ^[0-9]{2,5}$ ]] || die "$SETTINGS: PORT isn't a port"
  PIN=$(console_pin) || die "the console's certificate ($CONF/client-ca.crt) can't be read"
  BASE="https://$CONSOLE:$PORT/host-update"
  touch "$STATE/queue"
  { journal_new; files_new; } | redact >> "$STATE/queue" || true
  queue_cap
  send_all
}

# --- on demand: the info lines for the update helper's order "logs" ---------------------------------------------

# The lines of a time window (all levels), of chosen units or all of ours, or only those naming a request; redacted,
# the newest that fit in 45 KB, after a first line "# <n> lines" (the helper's answer holds 48 KB).
lines() {
  local from="" to="" request="" units=() args u
  while [ $# -gt 0 ]; do
    case $1 in
      --from) from=${2:-}; shift 2 ;;
      --to) to=${2:-}; shift 2 ;;
      --unit) [[ ${2:-} =~ $UNIT_RE ]] || die "not a unit of ours: ${2:-}"; units+=("$2"); shift 2 ;;
      --request) request=${2:-}; shift 2 ;;
      *) die "unknown argument \"$1\" (see the header of $0)" ;;
    esac
  done
  [[ $from =~ ^[0-9]{10}$ ]] && [[ $to =~ ^[0-9]{10}$ ]] && [ "$from" -le "$to" ] || die "--from and --to: seconds since 1970"
  [ -z "$request" ] || [[ $request =~ $REQUEST_RE ]] || die "--request: not a request id"
  args=(-o json --no-pager --since "@$from" --until "@$to" --output-fields="$FIELDS")
  for u in ${units[@]+"${units[@]}"}; do args+=(-u "$u"); done
  { "$JOURNALCTL" "${args[@]}" 2>/dev/null || true; } | { if [ -n "$request" ]; then grep -F -- "$request" || true; else cat; fi; } |
    LC_ALL=C awk -v mode=lines -v units="${UNIT_RE%\$}" "$(read_awk)" | redact |
    LC_ALL=C awk -v max=45000 '{ l[NR] = $0 } END {
      for (i = NR; i >= 1 && size + length(l[i]) + 1 <= max; i--) size += length(l[i]) + 1
      printf "# %d lines, the newest %d shown\n", NR, NR - i
      for (j = i + 1; j <= NR; j++) print l[j] }'
}

# --- install and remove ---------------------------------------------------------------------------------------

units() {
  cat > "$SYSTEMD_DIR/academy-log-ship.service" <<EOF
# Written by the host probe's log-ship.sh (the portal's ADR 0670): sends the journal's warnings and errors.
[Unit]
Description=Academy log shipper: warnings and errors to the console
After=network-online.target

[Service]
Type=oneshot
User=$PROBE_USER
Group=$PROBE_USER
SupplementaryGroups=systemd-journal adm
ExecStart=$LIB/log-ship ship
Nice=10
TimeoutStartSec=5min
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$STATE
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
EOF
  cat > "$SYSTEMD_DIR/academy-log-ship.timer" <<EOF
[Unit]
Description=Academy log shipper: every 20 seconds

[Timer]
OnBootSec=1min
OnUnitActiveSec=20s
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF
}

remove() {
  systemctl disable --now academy-log-ship.timer >/dev/null 2>&1 || true
  rm -f "$SYSTEMD_DIR"/academy-log-ship.{service,timer} "$LIB/log-ship"
  rm -rf "$STATE"
  systemctl daemon-reload
  say "the log shipper is gone"
}

# Installs or renews the shipper where the host probe and its update helper are; elsewhere says why not.
install_it() {
  local self
  self=$(readlink -f "${BASH_SOURCE[0]}")
  command -v journalctl >/dev/null || { say "log shipper: not installed, this server has no journal"; return 0; }
  if [ ! -s "$CONF/server.key" ] || [ ! -s "$SETTINGS" ]; then
    say "log shipper: not installed, no host probe with its update helper here (the probe's install.sh with host-update.sh and log-ship.sh beside it)"
    return 0
  fi
  install -d -m 0755 "$LIB"
  [ "$self" = "$(readlink -f "$LIB/log-ship" 2>/dev/null || true)" ] || install -m 0755 "$self" "$LIB/log-ship"
  install -d -m 0750 -o "$PROBE_USER" -g "$PROBE_USER" "$STATE"
  units
  systemctl daemon-reload
  systemctl enable --now academy-log-ship.timer >/dev/null
  say "log shipper: this server's warnings and errors go to the console every 20 seconds; its info lines stay here"
}

main() {
  case ${1:-} in
    ship) ship ;;
    lines) shift; lines "$@" ;;
    --install) [ "$(id -u)" -eq 0 ] || die "run as root"; install_it ;;
    --remove) [ "$(id -u)" -eq 0 ] || die "run as root"; remove ;;
    *) die "log-ship.sh --install | --remove | ship | lines (see its header)" ;;
  esac
}

# Sourced (the tests): the functions only.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
