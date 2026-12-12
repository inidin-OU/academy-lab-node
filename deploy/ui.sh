# shellcheck shell=bash
# Status lines and the closing verdict of the academy's shell scripts: the installers, the updates and every script
# they run (portal ADR 0626). Sourced, never run. The portal holds the original; the console, the site, the lab node
# and the fleet keep exact copies (the copy guard, ADR 0568).
#
#   log  "heading"   a new step: a heading in blue; the verdict lists every step
#   say  "text"      plain information
#   ok   "text"      something done, in green
#   warn "text"      a warning, in yellow, to stderr ("!! text"); the run goes on
#   err  "text"      an error the run survives, in red, to stderr ("!! text"); the run goes on
#   fail "text"      an error that stops the run, in red, to stderr, exit 1 (die is the same)
#   warn_block "summary" "line" …   a warning of several lines, on stdout; the verdict lists only the summary
#   A message that went to stdout before keeps going there: `warn "text" 2>&1`.
#   ui_on_exit 'cmd' a cleanup for the end of the script; it runs before the verdict (a script's own `trap … EXIT`
#                    would take the verdict's place)
#
# The first script of a run (the one a person starts) keeps a small state file and passes it on to every script it
# starts (UI_STATE in the environment); each of them adds its steps, warnings and errors there. When the first script
# ends, it prints the verdict:
#   ALL OK      finished, no warning, no error
#   PARTLY OK   finished, with warnings or errors: each listed under its step
#   FAILED      stopped: the step it stopped in, the reason, and what was done before
# The verdict never changes a script's exit status.
#
# Colours only on a terminal (NO_COLOR switches them off; UI_COLOR=always or never decides it for a log file).
# The verdict comes when the run has a terminal (stdin or stderr), so a test or a pipe gets the same output as
# before; UI_SUMMARY=1 asks for it anyway (an unattended run that writes a log), UI_SUMMARY=0 leaves it out.

# Sourced again (a part that sources it after its script did): everything is there already. A function, not a
# variable, says so: functions don't reach the scripts this one starts, even with `set -a`.
! declare -F ui_end >/dev/null || return 0

# Whether the stream on file descriptor $1 gets colours.
ui_colour() {
  case ${UI_COLOR:-auto} in
    always) return 0 ;;
    never) return 1 ;;
  esac
  [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ] && [ -t "$1" ]
}

# printf with a colour around the whole line when file descriptor $1 is a terminal. $2 is the colour's SGR code.
ui_print() {
  local fd=$1 code=$2 fmt=$3
  shift 3
  if ui_colour "$fd"; then
    # shellcheck disable=SC2059 # the format is the caller's
    printf "\033[${code}m${fmt}\033[0m\n" "$@"
  else
    # shellcheck disable=SC2059
    printf "${fmt}\n" "$@"
  fi
}

# Adds a line to the run's state file: kind, step id, step name, text (tabs and line ends of the text become spaces).
ui_note() {
  [ -n "${UI_STATE:-}" ] && [ -w "$UI_STATE" ] || return 0
  local text=${4//$'\t'/ }
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "${text//$'\n'/ }" >>"$UI_STATE" 2>/dev/null || true
}

# The step this process is in: an id unique in the run, and its heading (before the first heading: the script).
UI_STEP_NO=0
UI_STEP_ID="$$.0"
UI_STEP_NAME=${0##*/}

log() {
  UI_STEP_NO=$((UI_STEP_NO + 1))
  UI_STEP_ID="$$.$UI_STEP_NO"
  UI_STEP_NAME=$*
  ui_note step "$UI_STEP_ID" "$UI_STEP_NAME" ""
  printf '\n'
  ui_print 1 '1;34' '== %s' "$*"
}
say() { printf '%s\n' "$*"; }
info() { printf '%s\n' "$*"; }
ok() { ui_print 1 '32' 'OK  %s' "$*"; }
warn() {
  ui_note warn "$UI_STEP_ID" "$UI_STEP_NAME" "$*"
  ui_print 2 '33' '!! %s' "$*" >&2
}
err() {
  ui_note err "$UI_STEP_ID" "$UI_STEP_NAME" "$*"
  ui_print 2 '1;31' '!! %s' "$*" >&2
}
fail() {
  ui_note fail "$UI_STEP_ID" "$UI_STEP_NAME" "$*"
  printf '\n' >&2
  ui_print 2 '1;31' '!! %s' "$*" >&2
  exit 1
}
die() { fail "$@"; }
# A notice of several lines, each "!! line" in yellow on stdout; the verdict lists it once, as $1.
warn_block() {
  local summary=$1 line
  shift
  ui_note warn "$UI_STEP_ID" "$UI_STEP_NAME" "$summary"
  for line in "$@"; do ui_print 1 '33' '!! %s' "$line"; done
}

# Cleanups of the script, run at its end before the verdict, in the order they were added. Each belongs to the shell
# that added it: a subshell runs its own at its end, never its parent's.
UI_EXIT_CMDS=()
ui_on_exit() {
  UI_EXIT_CMDS+=("${BASHPID:-$$}"$'\t'"$1")
  trap 'ui_end $?' EXIT
}

# The last command that failed in the first script, for a run that stops without a message of its own.
ui_err_trap() {
  UI_ERR_CMD=$1
  UI_ERR_WHERE=$2
}

# The verdict of the run ($1: its exit status) on stderr.
ui_verdict() {
  local rc=$1 line kind id name text c_ok c_warn c_err c_bold c_off
  local -a order=()
  local -A names=() marks=() texts=()
  local warns=0 errs=0 failed_id="" last_id="" stopped_by=""
  while IFS=$'\t' read -r kind id name text; do
    [ -n "$kind" ] || continue
    if [ -z "${names[$id]+x}" ]; then
      order+=("$id")
      names[$id]=$name
      marks[$id]=OK
    fi
    last_id=$id
    case $kind in
      warn)
        warns=$((warns + 1))
        [ "${marks[$id]}" != OK ] || marks[$id]=WARN
        texts[$id]+="!! $text"$'\n'
        ;;
      err | fail)
        errs=$((errs + 1))
        marks[$id]=ERR
        texts[$id]+="!! $text"$'\n'
        [ "$kind" != fail ] || failed_id=$id
        ;;
    esac
  done <"$UI_STATE"

  c_ok="" c_warn="" c_err="" c_bold="" c_off=""
  if ui_colour 2; then
    c_ok=$'\033[1;32m' c_warn=$'\033[1;33m' c_err=$'\033[1;31m' c_bold=$'\033[1m' c_off=$'\033[0m'
  fi

  local head colour script=${UI_NAME:-${0##*/}}
  if [ "$rc" -ne 0 ]; then
    colour=$c_err
    if [ "$rc" -ge 128 ]; then head="FAILED: interrupted (exit $rc)"; else head="FAILED: stopped (exit $rc)"; fi
    # The step it stopped in: the one with the message that stopped it, else the last one of the run.
    stopped_by=$failed_id
    [ -n "$failed_id" ] || failed_id=${last_id:-}
    [ -z "$failed_id" ] || marks[$failed_id]=FAIL
  elif [ "$errs" -gt 0 ] || [ "$warns" -gt 0 ]; then
    colour=$c_warn
    head="PARTLY OK: finished with $warns warning(s) and $errs error(s); read the lines marked below"
  else
    colour=$c_ok
    head="ALL OK: finished, no warning, no error"
  fi

  local rule="=========================================================================="
  {
    printf '\n%s%s%s\n' "$colour" "$rule" "$c_off"
    printf '%s %s: %s%s\n' "$colour" "$script" "$head" "$c_off"
    printf '%s%s%s\n' "$colour" "${rule//=/-}" "$c_off"
    local mark tag tc reached=1
    for id in "${order[@]}"; do
      mark=${marks[$id]}
      case $mark in
        OK) tag="[ OK ]" tc=$c_ok ;;
        WARN) tag="[WARN]" tc=$c_warn ;;
        ERR) tag="[ERR ]" tc=$c_err ;;
        FAIL) tag="[FAIL]" tc=$c_err ;;
      esac
      # Steps without a heading of their own (a script's lines before its first one) only when something happened there.
      if [[ $id == *.0 ]] && [ "$mark" = OK ]; then continue; fi
      printf ' %s%s%s %s\n' "$tc" "$tag" "$c_off" "${names[$id]}"
      if [ -n "${texts[$id]:-}" ]; then
        while IFS= read -r line; do
          [ -z "$line" ] || printf '        %s%s%s\n' "$tc" "$line" "$c_off"
        done <<<"${texts[$id]}"
      fi
      if [ "$mark" = FAIL ]; then
        if [ -z "$stopped_by" ] && [ -n "${UI_ERR_CMD:-}" ]; then
          printf '        %sstopped at: %s (%s)%s\n' "$tc" "$UI_ERR_CMD" "${UI_ERR_WHERE:-}" "$c_off"
        fi
        reached=0
      fi
    done
    [ "$reached" = 1 ] || printf ' %sNot done: every step after the one marked FAIL.%s\n' "$c_bold" "$c_off"
    printf '%s%s%s\n' "$colour" "$rule" "$c_off"
  } >&2
}

# The end of the first script: its cleanups, the verdict, the state file away. The exit status stays the script's.
ui_end() {
  # Nothing here may end the script early or change its status, under `set -e` neither (local -: the options come back).
  local -
  set +eu
  local rc=$1 entry
  for entry in "${UI_EXIT_CMDS[@]}"; do
    [ "${entry%%$'\t'*}" != "${BASHPID:-$$}" ] || eval "${entry#*$'\t'}" || true
  done
  [ "${BASHPID:-$$}" = "${UI_OWNER:-}" ] || return 0
  if [ -n "${UI_STATE:-}" ] && [ -f "$UI_STATE" ]; then
    case ${UI_SUMMARY:-auto} in
      1 | yes | always) ui_verdict "$rc" ;;
      0 | no | never) ;;
      *) if [ -t 0 ] || [ -t 2 ]; then ui_verdict "$rc"; fi ;;
    esac
    rm -f -- "$UI_STATE" 2>/dev/null || true
  fi
  return 0
}

# A cleanup the script set with `trap … EXIT` before it read this file stays: it runs as one of its cleanups.
ui_keep_trap() {
  local set
  set=$(trap -p EXIT)
  [ -n "$set" ] || return 0
  set=${set#trap -- }
  set=${set% EXIT}
  eval "set=$set"
  [ "$set" = 'ui_end $?' ] || UI_EXIT_CMDS+=("${BASHPID:-$$}"$'\t'"$set")
}
ui_keep_trap

# The first script of a run (or one that took its place with exec) owns the state and prints the verdict; a script
# it starts only adds to the state.
if [ -z "${UI_STATE:-}" ] || [ ! -f "${UI_STATE}" ] || [ "${UI_OWNER:-}" = "$$" ]; then
  if [ -z "${UI_STATE:-}" ] || [ ! -f "${UI_STATE}" ]; then
    UI_STATE=$(mktemp "${TMPDIR:-/tmp}/academy-run.XXXXXX" 2>/dev/null) || UI_STATE=""
  fi
  UI_OWNER=$$
  export UI_STATE UI_OWNER
  # A script that has an ERR trap of its own keeps it; the verdict then names no failed command.
  [ -n "$(trap -p ERR)" ] || trap 'ui_err_trap "$BASH_COMMAND" "${BASH_SOURCE[0]:-$0}:$LINENO"' ERR
fi
trap 'ui_end $?' EXIT
