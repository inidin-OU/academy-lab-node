#!/usr/bin/env bash
# The same file is in the portal's, the console's, the website's and the lab node's checkout, byte for byte, the
# portal's being the original (the copy guard, portal ADR 0568: copied-to.json). Each repository has its own list of
# folders (deploy/data-dirs.list).
# One data folder for what the Academy keeps on a server (ADR 0447): uploads and media, the erasure
# log's copy, the dumps before migrations, docker's data (the Git area, the code lab, the registry),
# Docling's environments and models, ClamAV's signatures. The system disk stays small; DATA_DIR
# (e.g. /data, a disk or partition of its own) holds the data.
#
# Every folder keeps its path. DATA_DIR<folder> takes its place as a bind mount in /etc/fstab, so
# /var/lib/academy is /data/var/lib/academy: settings, units, the services' users and their sandboxes,
# SELinux's labels and AppArmor's profiles stay as they are. The folder beneath the mount stays empty
# and immutable, so a service whose mount is missing fails instead of filling the system disk. The
# folders are listed in deploy/data-dirs.list (this repository's), and every repository on this
# machine registers its list in /etc/academy/data-dir.d.
#
#   sudo deploy/data-dir.sh status              each folder: where it is, its size; the free space
#   sudo deploy/data-dir.sh apply [DATA_DIR]    new and empty folders onto DATA_DIR (install.sh and
#                                               every update run it); folders with data stay, and say so
#   sudo deploy/data-dir.sh move [DATA_DIR] [--yes]
#                                               once, for an installation that exists: the services
#                                               stopped, the folders copied, checked, switched, the
#                                               services started; the old copies stay beside them
#   sudo deploy/data-dir.sh confirm [--yes]     the old copies deleted, once everything runs
#   sudo deploy/data-dir.sh undo [--yes]        back to the old copies (before confirm), with what was
#                                               written since the move
#   deploy/data-dir.sh report                   the sizes for the fleet agent (its timer, hourly)
#
# DATA_DIR is kept in /etc/academy/data-dir.env, so the console's and the website's installers find it.
set -euo pipefail

here=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)
data_conf=${ACADEMY_DATA_DIR_CONF:-/etc/academy/data-dir.env}
data_lists=${ACADEMY_DATA_LISTS:-/etc/academy/data-dir.d}
data_moved=${ACADEMY_DATA_MOVED:-/etc/academy/data-dir.moved}
fstab=${ACADEMY_FSTAB:-/etc/fstab}
# The textfile folders of a node_exporter: the fleet agent's, and the server probe's (Debian's
# prometheus-node-exporter, the portal's ADR 0446), which the console reads where no fleet agent runs.
textfiles=${ACADEMY_DATA_TEXTFILE:-/var/lib/academy-fleet/textfile /var/lib/prometheus/node-exporter}
own_list=${ACADEMY_DATA_LIST:-$here/data-dirs.list}
units_dir=${ACADEMY_DATA_UNITS:-/etc/systemd/system}
sbin=${ACADEMY_DATA_SBIN:-/usr/local/sbin}
kept_suffix=.before-data-dir
data=""

# Status lines and the run's verdict: deploy/ui.sh (ADR 0626). Installed elsewhere without it, the plain lines.
# shellcheck source=deploy/ui.sh
if declare -F ui_end >/dev/null; then :; elif [ -r "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/ui.sh" ]; then . "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/ui.sh"; else
  log() { printf '\n== %s\n' "$*"; }; say() { printf '%s\n' "$*"; }; ok() { printf 'OK  %s\n' "$*"; }
  warn() { printf '!! %s\n' "$*" >&2; }; err() { warn "$@"; }; fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }; die() { fail "$@"; }
  ui_on_exit() { trap "$1" EXIT; }; ui_end() { :; }
fi

# A folder as fstab and the list take it: absolute, no spaces, no "..", not / itself.
good_path() { [[ $1 =~ ^/[A-Za-z0-9._/-]+$ ]] && [[ $1 != *..* ]] && [[ $1 != */ ]]; }

# DATA_DIR: the argument, else the one kept; without a trailing slash.
read_data_dir() {
  local given=${1:-}
  if [ -z "$given" ] && [ -f "$data_conf" ]; then
    given=$(sed -n 's/^DATA_DIR=//p' "$data_conf" | tail -1 | tr -d "\"'")
  fi
  given=${given%/}
  case $given in "" | none | -) data=""; return 0 ;; esac
  good_path "$given" || fail "DATA_DIR $given isn't a folder fstab can take (absolute, letters, digits, . _ - /)"
  data=$given
}

need_data_dir() {
  [ -n "$data" ] || fail "no DATA_DIR: give it (sudo deploy/data-dir.sh $1 /data) or set it in $data_conf"
  [ -d "$data" ] || fail "DATA_DIR $data doesn't exist: mount the data disk there first"
}

keep_data_dir() {
  install -d -m 755 "$(dirname "$data_conf")"
  printf '# Where the Academy keeps its data on this machine (deploy/data-dir.sh, ADR 0447).\nDATA_DIR=%s\n' "$data" > "$data_conf.new"
  chmod 644 "$data_conf.new"
  mv -f "$data_conf.new" "$data_conf"
}

# ── The folders ─────────────────────────────────────────────────────────

# This machine's roles: ACADEMY_ROLES (install.sh passes it), else roles.env's, else portal.
machine_roles() {
  local roles=${ACADEMY_ROLES:-}
  [ -n "$roles" ] || roles=$(sed -n 's/^ACADEMY_ROLES=//p' /etc/academy/roles.env 2>/dev/null | tail -1 | tr -d "\"'")
  printf '%s' "${roles:-portal}" | tr ',' ' '
}

# This repository's list, its lines for this machine's roles, into data-dir.d (so the copy in
# /usr/local/sbin and the other repositories' scripts know them too).
register_list() {
  [ -f "$own_list" ] || return 0
  local repo roles path r rest role mine
  repo=$(sed -n 's/^repo=//p' "$own_list" | head -1)
  [[ $repo =~ ^[a-z]+$ ]] || fail "$own_list names no repo=…"
  roles=$(machine_roles)
  install -d -m 755 "$data_lists"
  while read -r path r rest; do
    case $path in "" | "#"* | repo=*) continue ;; esac
    good_path "$path" || fail "$own_list: $path isn't a folder"
    mine=""
    for role in ${r//,/ }; do case " $roles " in *" $role "*) mine=1 ;; esac; [ "$role" != all ] || mine=1; done
    [ -z "$mine" ] || printf '%s %s\n' "$path" "$rest"
  done < "$own_list" > "$data_lists/$repo.list.new"
  mv -f "$data_lists/$repo.list.new" "$data_lists/$repo.list"
}

# Every folder of every list: "<folder> <mode> <owner> <units…>", each folder once.
entries() {
  local f
  for f in "$data_lists"/*.list; do [ -f "$f" ] && cat "$f"; done | awk 'NF >= 3 && !seen[$1]++'
}
folders() { entries | awk '{print $1}'; }
# Whether another folder of the lists holds <folder>: it moves with that one.
inside_listed() {
  local p=$1 t
  while read -r t; do
    [[ $p == "$t"/* ]] && return 0
  done < <(folders)
  return 1
}
entry() { entries | awk -v p="$1" '$1 == p'; }

# The folders fstab binds from DATA_DIR: lines whose source is DATA_DIR followed by the target.
bound() {
  [ -f "$fstab" ] || return 0
  awk -v d="$data" '!/^[[:space:]]*#/ && $3 == "none" && $4 ~ /(^|,)bind(,|$)/ && $1 == d $2 {print $2}' "$fstab"
}

# The folder bound that holds <folder>: itself or one above it.
covering() {
  local p=$1 t
  while read -r t; do
    [ -n "$t" ] || continue
    if [ "$p" = "$t" ] || [[ $p == "$t"/* ]]; then printf '%s' "$t"; return 0; fi
  done < <(bound)
}

# Where a folder is:
#   data     bound from DATA_DIR and mounted
#   pending  bound in fstab, not mounted (yet)
#   covered  inside a folder that is bound
#   own      a mount or link of its own (someone set it up by hand): left alone
#   empty    missing or empty: it can be bound right away
#   system   it holds data on the system disk: deploy/data-dir.sh move
where_is() {
  local p=$1 t
  t=$(covering "$p")
  if [ -n "$t" ] && [ "$t" != "$p" ]; then echo covered; return; fi
  if [ -n "$t" ]; then
    if mountpoint -q "$p" 2>/dev/null; then echo data; else echo pending; fi
    return
  fi
  if [ -L "$p" ] || mountpoint -q "$p" 2>/dev/null; then echo own; return; fi
  if [ ! -e "$p" ] || { [ -d "$p" ] && [ -z "$(ls -A "$p" 2>/dev/null)" ]; }; then echo empty; return; fi
  echo system
}

# ── SELinux, the placeholder, fstab, the mount ──────────────────────────

# A folder with its mode and owner (<user>:<group>, names or numbers); the owner only as root.
mk_dir() {
  if [ "$(id -u)" -eq 0 ]; then install -d -m "$1" -o "${2%%:*}" -g "${2##*:}" "$3"; else install -d -m "$1" "$3"; fi
}

selinux_on() { command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; }

# Under SELinux DATA_DIR<folder> is labelled as the folder is (an equivalence rule), so a relabel
# of the whole system gives its files the labels they have now. AppArmor needs nothing: its profiles
# name the folder's path, and the services reach the files through it.
label() {
  local p=$1 d=$2
  selinux_on || return 0
  if ! command -v semanage >/dev/null 2>&1 && command -v dnf >/dev/null 2>&1; then
    dnf install -y -q policycoreutils-python-utils >/dev/null 2>&1 || true
  fi
  if command -v semanage >/dev/null 2>&1; then
    semanage fcontext -l -C 2>/dev/null | grep -qx "$d = $p" || semanage fcontext -a -e "$p" "$d" ||
      warn "SELinux: no equivalence $d = $p (semanage fcontext -a -e $p $d by hand)"
    restorecon "$d" 2>/dev/null || true
  elif [ -e "$p" ]; then
    chcon --reference="$p" "$d" 2>/dev/null || true
  fi
}

# The folder beneath the mount: empty, immutable (where the file system allows it).
hold() { chattr +i "$1" 2>/dev/null || true; }
release() { chattr -i "$1" 2>/dev/null || true; }

fstab_add() {
  local p=$1
  bound | grep -qxF "$p" && return 0
  [ -f "$fstab.before-data-dir" ] || cp -p "$fstab" "$fstab.before-data-dir"
  [ -z "$(tail -c1 "$fstab")" ] || echo >> "$fstab"
  # nofail: a missing data disk doesn't stop the boot; the empty, immutable folder beneath keeps the
  # services from writing to the system disk meanwhile.
  printf '%s %s none bind,nofail,x-systemd.requires-mounts-for=%s 0 0\n' "$data$p" "$p" "$data" >> "$fstab"
}

fstab_remove() {
  local p=$1 tmp
  tmp=$(mktemp)
  awk -v s="$data$p" -v t="$p" '!($1 == s && $2 == t && $3 == "none")' "$fstab" > "$tmp"
  cat "$tmp" > "$fstab"
  rm -f "$tmp"
}

mount_folder() {
  systemctl daemon-reload 2>/dev/null || true
  mount "$1" || return 1
  mountpoint -q "$1"
}

# A missing or empty folder onto DATA_DIR: DATA_DIR<folder> made (its mode and owner those of the
# folder, or the list's for a new one), the folder beneath held, the bind in fstab, mounted.
bind_folder() {
  local p=$1 mode=$2 owner=$3 d=$data$1
  if [ -d "$p" ]; then
    mode=$(stat -c %a "$p")
    owner=$(stat -c %U:%G "$p")
  fi
  id -u "${owner%%:*}" >/dev/null 2>&1 && getent group "${owner##*:}" >/dev/null 2>&1 || owner=root:root
  install -d -m 755 "$(dirname "$d")"
  [ -d "$d" ] || mk_dir "$mode" "$owner" "$d"
  label "$p" "$d"
  [ -d "$p" ] || mk_dir "$mode" "$owner" "$p"
  hold "$p"
  fstab_add "$p"
  if ! mount_folder "$p"; then
    fstab_remove "$p"
    release "$p"
    warn "$p could not be mounted from $d: it stays on the system disk"
    return 1
  fi
  echo "$p → $d"
}

# ── apply ───────────────────────────────────────────────────────────────

apply_folders() {
  read_data_dir "${1:-}"
  register_list
  # The sizes for the monitoring, with a data folder or without.
  report_timer
  [ -n "$data" ] || { echo "data folder: none (DATA_DIR): everything stays on the system disk"; return 0; }
  need_data_dir apply
  keep_data_dir
  same_disk_note
  local p mode owner units left="" failed=""
  while read -r p mode owner units; do
    case $(where_is "$p") in
      empty) bind_folder "$p" "$mode" "$owner" || failed=1 ;;
      pending) mount_folder "$p" || { warn "$p is bound in $fstab but doesn't mount ($data$p)"; failed=1; } ;;
      system) inside_listed "$p" || left="$left $p" ;;
      *) ;;
    esac
  done < <(entries)
  if [ -n "$left" ]; then
    warn "these folders still hold their data on the system disk:$left. Move them once (the services stop meanwhile): sudo $(command_name) move"
  fi
  [ -z "$failed" ]
}

# On the system disk itself DATA_DIR gains nothing; it works all the same.
same_disk_note() {
  [ "$(stat -c %d "$data")" != "$(stat -c %d /)" ] || echo "note: $data is on the system disk itself; a disk of its own mounted there is what frees the system disk"
}

command_name() { if [ "$here" = "$sbin" ]; then echo academy-data-dir; else echo "$here/data-dir.sh"; fi; }

# ── move ────────────────────────────────────────────────────────────────

# The units that run now and match the patterns (services, sockets, timers, targets).
active_units() {
  [ $# -gt 0 ] || return 0
  systemctl list-units --type=service,socket,timer,target --state=active --no-legend --plain "$@" 2>/dev/null | awk '{print $1}' | sort -u
}

files_count() { find "$1" -xdev | wc -l | tr -d ' '; }
files_bytes() { find "$1" -xdev -type f -printf '%s\n' | awk '{s += $1} END {printf "%d", s}'; }
used_bytes() { du -sxB1 "$1" 2>/dev/null | cut -f1; }
free_bytes() { df --output=avail -B1 "$1" | awk 'NR == 2 {print $1}'; }
human() { numfmt --to=iec --suffix=B "$1" 2>/dev/null || echo "$1 bytes"; }

# <from>/ into <to>/ with owners, modes, links, hard links, ACLs and extended attributes (SELinux's
# labels among them).
copy_tree() {
  if command -v rsync >/dev/null 2>&1; then
    rsync -aHAXx --numeric-ids --sparse ${3:+--delete} "$1/" "$2/"
  else
    cp -a "$1/." "$2/"
  fi
}

# Both trees the same: as many entries, as many bytes in the files, and rsync finds nothing to do.
same_tree() {
  local a b
  a="$(files_count "$1") $(files_bytes "$1")"
  b="$(files_count "$2") $(files_bytes "$2")"
  [ "$a" = "$b" ] || { warn "$1 has $a (entries, bytes), $2 has $b"; return 1; }
  if command -v rsync >/dev/null 2>&1; then
    [ -z "$(rsync -aHAXxn --numeric-ids --delete --out-format='%n' "$1/" "$2/" | grep -v '^\./$' || true)" ] ||
      { warn "$1 and $2 differ (rsync -aHAXn --delete --itemize-changes $1/ $2/)"; return 1; }
  else
    diff -rq --no-dereference "$1" "$2" >/dev/null || { warn "$1 and $2 differ"; return 1; }
  fi
}

need_rsync() {
  command -v rsync >/dev/null 2>&1 && return 0
  if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y -qq rsync >/dev/null
  elif command -v dnf >/dev/null 2>&1; then dnf install -y -q rsync >/dev/null; fi
  command -v rsync >/dev/null 2>&1 || fail "rsync is needed for the move and couldn't be installed"
}

ask_yes() {
  [ -n "$yes" ] && return 0
  [ -t 0 ] || fail "$1: not asked without a terminal; run it with --yes"
  local a
  read -r -p "$1 (yes/no): " a
  [ "$a" = yes ]
}

start_units() {
  [ -n "$*" ] || return 0
  # shellcheck disable=SC2086
  systemctl start $* || true
  local u down=""
  for u in $*; do systemctl is-active --quiet "$u" || down="$down $u"; done
  [ -z "$down" ] || warn "not running again:$down (systemctl status$down)"
}

# The deploys of the three repositories wait while folders move, and a move waits for no deploy.
take_locks() {
  local run=${ACADEMY_DATA_RUN:-/run}
  exec 7>"$run/academy-data-dir.lock"
  flock -n 7 || fail "another data-dir.sh runs"
  # The portal's, the console's and the website's deploys share one lock.
  exec 6>>"$run/academy-deploy.lock"
  flock -n 6 || fail "a deploy runs: move once it is done"
}

move_folders() {
  read_data_dir "${1:-}"
  register_list
  need_data_dir move
  take_locks
  local p mode owner units todo="" patterns="" need=0 have kept
  while read -r p mode owner units; do
    [ "$(where_is "$p")" = system ] || continue
    ! inside_listed "$p" || continue
    [ ! -e "$p$kept_suffix" ] || fail "$p$kept_suffix is there from an earlier move: confirm or undo that one first"
    if [ -e "$data$p" ] && [ -n "$(ls -A "$data$p" 2>/dev/null)" ]; then
      fail "$data$p isn't empty: nothing is copied over what is there (look at it, then empty or remove it)"
    fi
    todo="$todo $p"
    patterns="$patterns $units"
    need=$((need + $(used_bytes "$p")))
  done < <(entries)
  keep_data_dir
  if [ -z "$todo" ]; then
    echo "nothing to move: every folder is on $data already, or empty"
    apply_folders "$data"
    return 0
  fi
  have=$(free_bytes "$data")
  # The copy needs the folders' size and a margin (5 % and 1 GB).
  [ "$have" -ge $((need + need / 20 + 1073741824)) ] ||
    fail "$data has $(human "$have") free; the folders need $(human "$need") and a margin"
  same_disk_note
  log "Moving to $data:$todo ($(human "$need"); $(human "$have") free there)"
  # The patterns are the list's, never expanded by the shell.
  local stop
  set -f
  # shellcheck disable=SC2086
  stop=$(active_units $patterns | tr '\n' ' ')
  set +f
  echo "stopped meanwhile: ${stop:-nothing runs that writes there}"
  ask_yes "Stop these services and move the folders" || fail "nothing moved"
  need_rsync
  # shellcheck disable=SC2086
  [ -z "$stop" ] || systemctl stop $stop
  local done_=""
  for p in $todo; do
    log "$p"
    install -d -m 755 "$(dirname "$data$p")"
    mk_dir "$(stat -c %a "$p")" "$(stat -c %u:%g "$p")" "$data$p"
    label "$p" "$data$p"
    if ! copy_tree "$p" "$data$p" || ! same_tree "$p" "$data$p"; then
      rm -rf --one-file-system "${data:?}$p"
      warn "$p could not be copied to $data$p (above): it stays where it is"
      start_units "$stop"
      fail "the move stopped at $p; moved before it:${done_:- nothing}"
    fi
    echo "copied and checked: $(files_count "$p") entries, $(human "$(files_bytes "$p")")"
    kept=$p$kept_suffix
    mv "$p" "$kept"
    mk_dir "$(stat -c %a "$kept")" "$(stat -c %u:%g "$kept")" "$p"
    ! selinux_on || chcon --reference="$kept" "$p" 2>/dev/null || true
    hold "$p"
    fstab_add "$p"
    if ! mount_folder "$p"; then
      fstab_remove "$p"; release "$p"; rmdir "$p"; mv "$kept" "$p"
      rm -rf --one-file-system "${data:?}$p"
      start_units "$stop"
      fail "$data$p couldn't be mounted on $p: $p is back as it was; moved before it:${done_:- nothing}"
    fi
    printf '%s %s %s\n' "$p" "$kept" "$(date -u +%FT%TZ)" >> "$data_moved"
    done_="$done_ $p"
    echo "$p is now $data$p; the old copy stays in $kept"
  done
  start_units "$stop"
  apply_folders "$data"
  log "Moved:$done_"
  echo "Check that the portal, the console and the website work, then delete the old copies: sudo $(command_name) confirm"
  echo "Back to them instead (with what was written since): sudo $(command_name) undo"
}

# ── confirm, undo ───────────────────────────────────────────────────────

moved_lines() { [ -f "$data_moved" ] && awk 'NF >= 2' "$data_moved"; }

confirm_moves() {
  read_data_dir ""
  local p kept rest list=""
  while read -r p kept rest; do list="$list $kept"; done < <(moved_lines)
  [ -n "$list" ] || { echo "no old copies to delete"; return 0; }
  echo "old copies:$list"
  ask_yes "Delete them for good" || fail "nothing deleted"
  while read -r p kept rest; do
    [ "$(where_is "$p")" = data ] || { warn "$p isn't mounted from $data: its old copy $kept stays"; continue; }
    good_path "$kept" && [[ $kept == *"$kept_suffix" ]] || continue
    rm -rf --one-file-system "$kept"
    echo "deleted $kept"
    awk -v p="$p" '$1 != p' "$data_moved" > "$data_moved.new" && mv -f "$data_moved.new" "$data_moved"
  done < <(moved_lines)
}

undo_moves() {
  read_data_dir ""
  take_locks
  local p kept rest todo="" patterns="" mode owner units
  while read -r p kept rest; do
    todo="$todo $p"
    read -r _ mode owner units < <(entry "$p") || true
    patterns="$patterns $units"
  done < <(moved_lines)
  [ -n "$todo" ] || { echo "no move to undo"; return 0; }
  local stop
  set -f
  # shellcheck disable=SC2086
  stop=$(active_units $patterns | tr '\n' ' ')
  set +f
  echo "back to the old copies:$todo; stopped meanwhile: ${stop:-nothing}"
  ask_yes "Stop these services and go back" || fail "nothing changed"
  need_rsync
  # shellcheck disable=SC2086
  [ -z "$stop" ] || systemctl stop $stop
  while read -r p kept rest; do
    # What was written since the move goes back with it (from DATA_DIR<folder>, what the mount shows).
    copy_tree "$data$p" "$kept" delete && same_tree "$data$p" "$kept" || { start_units "$stop"; fail "$p couldn't be copied back to $kept: it stays on $data"; }
    umount "$p" || { start_units "$stop"; fail "$p couldn't be unmounted"; }
    fstab_remove "$p"
    release "$p"
    rmdir "$p"
    mv "$kept" "$p"
    awk -v p="$p" '$1 != p' "$data_moved" > "$data_moved.new" && mv -f "$data_moved.new" "$data_moved"
    # The copy there is the same as the one back in place (checked above): it goes, so a move later
    # finds DATA_DIR<folder> empty.
    rm -rf --one-file-system "${data:?}$p"
    echo "$p is on the system disk again"
  done < <(moved_lines)
  start_units "$stop"
}

# ── status, report ──────────────────────────────────────────────────────

status_folders() {
  read_data_dir ""
  register_list
  printf '%-28s %-9s %10s  %s\n' folder where size "in"
  local p rest w size
  while read -r p rest; do
    w=$(where_is "$p")
    size=-
    [ ! -d "$p" ] || size=$(human "$(used_bytes "$p")")
    printf '%-28s %-9s %10s  %s\n' "$p" "$w" "$size" "$( [ "$w" = data ] && echo "$data$p" || echo "")"
  done < <(entries)
  if [ -n "$data" ] && [ -d "$data" ]; then
    df -hP "$data" / | awk 'NR == 1 || !seen[$6]++'
  else
    echo "data folder: none (DATA_DIR)"
    df -hP /
  fi
}

# For node_exporter's textfile collector, into each of its folders that is there (the fleet agent's,
# the server probe's): each folder's size and whether it is on the data folder, the data folder's and
# the system disk's size and free space. Only numbers and the folders' names; nothing of what is in them.
report_folders() {
  read_data_dir ""
  local dirs="" d
  for d in $textfiles; do [ ! -d "$d" ] || dirs="$dirs $d"; done
  [ -n "$dirs" ] || return 0
  local body p rest w on bytes tmp
  body=$(
    echo "# HELP academy_data_folder_bytes What a folder the Academy keeps data in takes on disk."
    echo "# TYPE academy_data_folder_bytes gauge"
    echo "# HELP academy_data_folder_on_data_dir 1 when the folder is on DATA_DIR (deploy/data-dir.sh), 0 on the system disk."
    echo "# TYPE academy_data_folder_on_data_dir gauge"
    while read -r p rest; do
      w=$(where_is "$p")
      on=0
      case $w in data | covered) on=1 ;; esac
      bytes=0
      [ ! -d "$p" ] || bytes=$(used_bytes "$p" || true)
      echo "academy_data_folder_bytes{folder=\"$p\"} ${bytes:-0}"
      echo "academy_data_folder_on_data_dir{folder=\"$p\"} $on"
    done < <(entries)
    echo "# HELP academy_data_dir_size_bytes The size of the disk under DATA_DIR, and of the system disk (data_dir=\"/\")."
    echo "# TYPE academy_data_dir_size_bytes gauge"
    echo "# HELP academy_data_dir_free_bytes The free space there."
    echo "# TYPE academy_data_dir_free_bytes gauge"
    for p in ${data:+"$data"} /; do
      df --output=size,avail -B1 "$p" | awk -v d="$p" 'NR == 2 {printf "academy_data_dir_size_bytes{data_dir=\"%s\"} %s\nacademy_data_dir_free_bytes{data_dir=\"%s\"} %s\n", d, $1, d, $2}'
    done
  )
  # Each written beside and then renamed (a name not ending .prom: the collector skips it meanwhile),
  # readable by the exporter's user.
  for d in $dirs; do
    tmp=$(mktemp "$d/academy_data_dirs.prom.XXXXXX")
    printf '%s\n' "$body" > "$tmp"
    chmod 644 "$tmp"
    mv -f "$tmp" "$d/academy_data_dirs.prom"
  done
}

# The script as /usr/local/sbin/academy-data-dir (it works from the registered lists alone) and its
# timer for the report, hourly.
report_timer() {
  [ -d "$units_dir" ] && command -v systemctl >/dev/null 2>&1 || return 0
  [ "$here" = "$sbin" ] || install -m 755 "$here/data-dir.sh" "$sbin/academy-data-dir"
  local unit=$units_dir/academy-data-dir-report.service timer=$units_dir/academy-data-dir-report.timer changed=""
  local want_unit want_timer
  want_unit=$(printf '%s\n' "[Unit]" "Description=Academy: the data folders' sizes for the monitoring (deploy/data-dir.sh)" "" \
    "[Service]" "Type=oneshot" "ExecStart=$sbin/academy-data-dir report" "Nice=19" "IOSchedulingClass=idle")
  want_timer=$(printf '%s\n' "[Unit]" "Description=Academy: the data folders' sizes, hourly" "" \
    "[Timer]" "OnBootSec=5min" "OnUnitActiveSec=1h" "RandomizedDelaySec=5min" "" "[Install]" "WantedBy=timers.target")
  [ "$(cat "$unit" 2>/dev/null)" = "$want_unit" ] || { printf '%s\n' "$want_unit" > "$unit"; changed=1; }
  [ "$(cat "$timer" 2>/dev/null)" = "$want_timer" ] || { printf '%s\n' "$want_timer" > "$timer"; changed=1; }
  [ -z "$changed" ] || systemctl daemon-reload 2>/dev/null || true
  systemctl enable -q --now academy-data-dir-report.timer 2>/dev/null || true
}

need_root() { [ "$(id -u)" -eq 0 ] || fail "run as root (sudo)"; }

main() {
  local cmd=${1:-status} arg="" a
  shift || true
  yes=""
  for a in "$@"; do
    case $a in
      --yes) yes=1 ;;
      -*) fail "unknown option $a" ;;
      *) arg=$a ;;
    esac
  done
  case $cmd in
    status) status_folders ;;
    report) report_folders ;;
    apply | move | confirm | undo)
      need_root
      case $cmd in
        apply) apply_folders "$arg" ;;
        move) move_folders "$arg" ;;
        confirm) confirm_moves ;;
        undo) undo_moves ;;
      esac ;;
    -h | --help) sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
    *) fail "unknown command $cmd (status, apply, move, confirm, undo, report)" ;;
  esac
}

yes=""
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
