#!/usr/bin/env bash
# Server and access logs kept 30 days on every server of the installation (the portal's ADR 0324 and ADR 0666;
# the console's ADR 0007): the portal's, the console's, the website's, the database's, a lab node, a media and a
# TURN server. One implementation for all of them, set up the same way wherever it runs:
#   - the journal: /etc/systemd/journald.conf.d/academy-retention.conf, MaxRetentionSec=<days>day and a new file
#     every day (it holds every service's output and the server's sign-ins);
#   - nginx's access and error logs, where nginx is: its logrotate file rotated daily, <days> kept, none older;
#   - the update helper's log (/var/log/academy-host-update.log, host-update.sh beside this file), where it is:
#     its own logrotate file, daily, <days> kept, compressed. That log is ours, so it is rotated even where the
#     server's logs are left to the operator.
# Running it again changes nothing; the journal is restarted only when its file changed.
#
#   sudo bash log-retention.sh          on its own: the database server, or any server by hand
#   . log-retention.sh; log_retention   sourced by the updates and installers (the console's, the portal's, the
#                                       website's update.sh, the lab node's and the portal's node installers) and
#                                       run by the host probe's install.sh when it lies beside it
#
# ACADEMY_LOG_DAYS changes the days; ACADEMY_LOG_RETENTION=no leaves the journal and nginx's logs to whoever runs
# the server. Either counts from the environment (a caller's deploy settings, already read) or, when unset there,
# from the first of this machine's deploy settings that sets it: the console's /etc/academy/admin/deploy.env,
# the portal's /etc/academy-portal-deploy.env, the website's /etc/academy/site/deploy.env. Not set here: Docker's
# own container logs, the database's server log and what the hosting provider keeps.
#
# This file exists in four repositories, byte for byte: the portal's deploy/host-probe/ (the original,
# copied-to.json), the console's and the lab node's deploy/host-probe/, and the website's deploy/.

# The deploy settings files that may set ACADEMY_LOG_RETENTION or ACADEMY_LOG_DAYS, in the order they count.
# ACADEMY_LOG_SETTINGS (a list of files) is for the tests.
LOG_SETTINGS_FILES=${ACADEMY_LOG_SETTINGS:-/etc/academy/admin/deploy.env /etc/academy-portal-deploy.env /etc/academy/site/deploy.env}

# Prints the value of setting $1: the environment's, else the first deploy settings file's that sets it.
log_setting() {
  local name=$1 file value
  if [ -n "${!name:-}" ]; then
    printf '%s' "${!name}"
    return 0
  fi
  for file in $LOG_SETTINGS_FILES; do
    [ -r "$file" ] || continue
    value=$(sed -n "s/^$name=//p" "$file" | tail -1 | tr -d "\"'" || true)
    if [ -n "$value" ]; then
      printf '%s' "$value"
      return 0
    fi
  done
}

# The journal's drop-in: written only when it differs, and the journal restarted then. $1 the days.
log_journal() {
  local days=$1 jdir=${ACADEMY_JOURNALD_DIR:-/etc/systemd/journald.conf.d} want
  want=$(printf '[Journal]\nMaxRetentionSec=%sday\nMaxFileSec=1day' "$days")
  mkdir -p "$jdir"
  if [ "$(cat "$jdir/academy-retention.conf" 2>/dev/null)" != "$want" ]; then
    printf '%s\n' "$want" > "$jdir/academy-retention.conf"
    systemctl restart systemd-journald 9>&- >/dev/null 2>&1 || warn "journald did not restart: it keeps $days days from its next start" 2>&1
  fi
  echo "journal: $days days"
}

# nginx's logrotate file as the distribution shipped it, set to daily, $1 kept and none older. Without nginx
# nothing; with nginx but without the file, a warning.
log_nginx() {
  local days=$1 rotate=${ACADEMY_NGINX_LOGROTATE:-/etc/logrotate.d/nginx} add
  if [ -f "$rotate" ]; then
    sed -i -E "s/^([[:space:]]*)(weekly|monthly|yearly)[[:space:]]*$/\1daily/; s/^([[:space:]]*)rotate[[:space:]]+[0-9]+/\1rotate $days/; s/^([[:space:]]*)maxage[[:space:]]+[0-9]+/\1maxage $days/" "$rotate"
    # What the file doesn't say yet goes right after its first opening brace.
    for add in daily "rotate $days" "maxage $days"; do
      grep -qE "^[[:space:]]*${add%% *}([[:space:]]|$)" "$rotate" || sed -i -E "0,/\{[[:space:]]*$/s//{\n    $add/" "$rotate"
    done
    echo "nginx logs: daily, $days kept ($rotate)"
  elif command -v nginx > /dev/null; then
    warn "$rotate is missing: nginx's logs are not rotated by the deploy" 2>&1
  fi
}

# The update helper's own log (host-update.sh, the console's ADR 0029): a logrotate file of its own where the log
# is, daily, $1 kept, compressed. Written only when it differs. Without logrotate, a warning.
log_host_update() {
  local days=$1 file=${HOST_UPDATE_LOG:-/var/log/academy-host-update.log}
  local dir=${ACADEMY_LOGROTATE_DIR:-/etc/logrotate.d} want
  [ -e "$file" ] || return 0
  if [ ! -d "$dir" ]; then
    warn "logrotate isn't installed: $file is not rotated" 2>&1
    return 0
  fi
  want=$(printf '%s {\n    daily\n    rotate %s\n    maxage %s\n    compress\n    delaycompress\n    missingok\n    notifempty\n    create 0640 root root\n}' "$file" "$days" "$days")
  if [ "$(cat "$dir/academy-host-update" 2>/dev/null)" != "$want" ]; then
    printf '%s\n' "$want" > "$dir/academy-host-update"
    chmod 0644 "$dir/academy-host-update"
  fi
  echo "update helper's log: daily, $days kept, compressed ($dir/academy-host-update)"
}

# Sets the logs' retention on this server (see the header). Returns 0 unless a file could not be written.
log_retention() {
  log "Log retention"
  local days off
  days=$(log_setting ACADEMY_LOG_DAYS)
  days=${days:-30}
  off=$(log_setting ACADEMY_LOG_RETENTION)
  case $days in '' | *[!0-9]* | 0)
    warn "ACADEMY_LOG_DAYS is not a number of days (\"$days\"): logs left as they are" 2>&1
    return 0
    ;;
  esac
  log_host_update "$days"
  if [ "$off" = no ]; then
    echo "journal and nginx logs: left to you (ACADEMY_LOG_RETENTION=no)"
    return 0
  fi
  log_journal "$days"
  log_nginx "$days"
}

# Run on its own: root, the status lines of ui.sh where it lies (beside, or one folder up), else plain ones.
log_retention_main() {
  set -euo pipefail
  local here
  here=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
  if declare -F ui_end > /dev/null; then
    :
  elif [ -r "$here/ui.sh" ]; then
    # shellcheck source=deploy/ui.sh
    . "$here/ui.sh"
  elif [ -r "$here/../ui.sh" ]; then
    # shellcheck source=deploy/ui.sh
    . "$here/../ui.sh"
  else
    log() { printf '\n== %s\n' "$*"; }
    warn() { printf '!! %s\n' "$*" >&2; }
    fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }
  fi
  [ $# -eq 0 ] || fail "log-retention.sh takes no arguments (see its header)"
  [ "$(id -u)" -eq 0 ] || fail "run as root"
  log_retention
}

# Sourced (the updates, the tests): the functions only.
[ "${BASH_SOURCE[0]}" != "$0" ] || log_retention_main "$@"
