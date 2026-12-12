# shellcheck shell=bash
# This file exists in four repositories, byte for byte: the console's deploy/answers.sh is the source, the
# portal's, the website's and the lab node's are copies (the portal's installer-e2e.sh fails when they differ).
#
# The installers' questions, and what this machine's installers were told before (every
# installer asks the same way, and a second run shows the answers of the first, whichever installer ran then).
# ANSWERS_FILE (/etc/academy/answers.env, root only) holds the answers that are no secret, under the names of
# ANSWERS_KEPT; each question takes its default from there and writes back what it was told. Passwords, keys and
# tokens never go in: they aren't in ANSWERS_KEPT.
#
# Sourced by install.sh, which defines fail(). An answer comes from the environment (or an --answers file sourced
# before), else from the terminal, else it is the default: the earlier answer if there is one, else the installer's.
#
#   answer NAME "question" [default]   an answer that is needed
#   maybe NAME "question" [default]    an answer that may stay empty

# Status lines and the run's verdict (log, say, ok, warn, err, fail): deploy/ui.sh, ADR 0626.
# shellcheck source=deploy/ui.sh
declare -F ui_end >/dev/null || . "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/ui.sh"

ANSWERS_FILE=${ACADEMY_ANSWERS_FILE:-/etc/academy/answers.env}
ANSWERS_KEPT=" DB_HOST DB_PORT DB_NAME DB_SSLMODE DB_SSL_CA_FILE DB_ADMIN_USER REDIS_HOST REDIS_PORT REDIS_TLS REDIS_USER \
REDIS_CA_FILE CERT_EMAIL AUTO_UPDATES DATA_DIR THIS_ADDR PORTAL_ADDRS WEB_ADDRS DB_ADDRS LAB_ADDRS ADMIN_SSH_FROM SSH_PORT \
PORTAL_HOST BASE_DOMAIN API_HOST ADMIN_HOST SITE_HOST SITE_ALIASES MAIL_FROM ADMIN_FIRST_EMAIL \
ADMIN_ADDRS LIVE_ADDRS RTC_HOST RTC_NODE_IP RTC_REDIS_ADDRESS RTC_REDIS_TLS RTC_REDIS_CA_FILE TURN_HOST TURN_PUBLIC_IP \
HOST_PROBE_CLIENT_CERT PLATFORM_TIME_ZONE "

# What an earlier run was told for $1, if it is one that is kept (empty when none).
answer_saved() {
  [[ $ANSWERS_KEPT == *" $1 "* ]] && [ -r "$ANSWERS_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ANSWERS_FILE" | tail -1
}

# Keeps $2 as the answer to $1 for the next run (root only; a value over more lines isn't kept).
answer_keep() {
  local name=$1 value=$2 tmp
  [[ $ANSWERS_KEPT == *" $name "* ]] || return 0
  [[ $value != *$'\n'* ]] || return 0
  [ "$(answer_saved "$name")" != "$value" ] || return 0
  install -d -m 755 "$(dirname "$ANSWERS_FILE")" 2>/dev/null || return 0
  tmp=$(umask 077 && mktemp "$ANSWERS_FILE.XXXXXX") || return 0
  {
    if [ -f "$ANSWERS_FILE" ]; then
      grep -v "^$name=" "$ANSWERS_FILE" || true
    else
      printf '# The installers'"'"' answers on this machine, the defaults of their next run (deploy/answers.sh). No secrets.\n'
    fi
    printf '%s=%s\n' "$name" "$value"
  } > "$tmp"
  chmod 600 "$tmp" && mv -f "$tmp" "$ANSWERS_FILE"
}

# An answer that is needed (asked only on a terminal; unattended, the default counts).
answer() {
  local name=$1 question=$2 default=${3:-} value saved
  saved=$(answer_saved "$name")
  default=${saved:-$default}
  value=${!name:-}
  if [ -z "$value" ] && [ -t 0 ]; then
    read -r -p "$question${default:+ [$default]}: " value
  fi
  value=${value:-$default}
  [ -n "$value" ] || fail "$name is needed: $question"
  printf -v "$name" '%s' "$value"
  export "${name?}"
  answer_keep "$name" "$value"
}

# An answer that may stay empty ("-" on the terminal empties a default); one given beforehand (even empty) isn't asked.
maybe() {
  local name=$1 question=$2 default=${3:-} value saved
  if [ -n "${!name+x}" ]; then
    answer_keep "$name" "${!name}"
    return 0
  fi
  saved=$(answer_saved "$name")
  value=${saved:-$default}
  if [ -t 0 ]; then
    local hint="empty for none"
    [ -z "$value" ] || hint="Enter keeps it, - for none"
    read -r -p "$question${value:+ [$value]} ($hint): " value
    value=${value:-${saved:-$default}}
    [ "$value" != - ] || value=""
  fi
  printf -v "$name" '%s' "$value"
  export "${name?}"
  answer_keep "$name" "$value"
}
