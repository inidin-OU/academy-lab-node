#!/usr/bin/env bash
# The host probe's certificates as they rotate (the console's ADR 0031; the portal's ADR 0617, post-quantum stage 2).
# Beside install.sh and host-update.sh, which install it when it lies next to them. Two parts, apart on purpose:
#
# - pull, as the probe's user, every hour: the only part with the network. Over the update helper's channel (the
#   console's key pinned, this probe's certificate shown) it fetches the console's probe client certificates
#   (GET /host-update/client-ca: the current one and, while it rotates, the next one) into its spool, and when this
#   probe has a next key it announces that certificate (POST /host-update/next-cert) before it is used.
# - rotate, as root, every day: never trusts what it reads.
#   - the probe's own certificate lives a year and is renewed with the same key 60 days before its end, so the
#     console's pin (the key) holds; HOST_PROBE_KEY_ALG (ml-dsa-65 since post-quantum 3a-3, the portal's ADR 0625;
#     ec-p256 before) differing from the key starts a next key, used only once the console took its announcement: a
#     change of key type is just another rotation. An ML-DSA key waits until node_exporter is a build with Go 1.27
#     or later (install.sh's pinned release), and is written seed-only, the one form Go reads;
#   - the console's certificates fetched are installed as the probe's client CA only when every one is a client CA
#     certificate and one of them has a key the probe trusts now;
#   - the certificates' ends go to the probe's facts (academy_cert_not_after_seconds), for the console's warning;
#   - so does whether sshd offers a post-quantum key exchange (academy_sshd_kex_mlkem), for its post-quantum overview.
#
#   probe-cert.sh --install | pull | rotate
#
# This file exists in three repositories, byte for byte (the portal's deploy/host-probe/, the console's and the lab
# node's): the portal's is the original (copied-to.json).
set -euo pipefail
umask 027

CONF=${HOST_PROBE_CONF:-/etc/prometheus/academy-probe}
LIB=${HOST_PROBE_LIB:-/usr/local/lib/academy-host-probe}
TEXTFILE=${HOST_PROBE_TEXTFILE:-/var/lib/prometheus/node-exporter}
SPOOL=${HOST_PROBE_CERT_SPOOL:-/var/lib/academy-host-probe-cert}
SYSTEMD_DIR=${SYSTEMD_DIR:-/etc/systemd/system}
PROBE_USER=${HOST_PROBE_USER:-prometheus}
# Without HOST_PROBE_KEY_ALG: ML-DSA-65 where this server's openssl can make it (3.5 or newer), else P-256.
KEY_ALG=${HOST_PROBE_KEY_ALG:-}
[ -n "$KEY_ALG" ] || { if openssl genpkey -algorithm ML-DSA-65 >/dev/null 2>&1; then KEY_ALG=ml-dsa-65; else KEY_ALG=ec-p256; fi; }
BIN=${HOST_PROBE_BIN:-$LIB/node_exporter}
SSHD=${HOST_PROBE_SSHD:-$(command -v sshd || echo /usr/sbin/sshd)}
SETTINGS=$CONF/host-update.env
DAY=86400

# Status lines and the run's verdict: deploy/ui.sh (ADR 0626). Installed elsewhere without it, the plain lines.
# shellcheck source=deploy/ui.sh
if declare -F ui_end >/dev/null; then :; elif [ -r "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../ui.sh" ]; then . "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../ui.sh"; else
  log() { printf '\n== %s\n' "$*"; }; say() { printf '%s\n' "$*"; }; ok() { printf 'OK  %s\n' "$*"; }
  warn() { printf '!! %s\n' "$*" >&2; }; err() { warn "$@"; }; fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }; die() { fail "$@"; }
  ui_on_exit() { trap "$1" EXIT; }; ui_end() { :; }
fi

# The key type of a certificate, in HOST_PROBE_KEY_ALG's words.
key_alg_of() {
  case $(openssl x509 -noout -text -in "$1" 2>/dev/null | sed -n 's/^ *Public Key Algorithm: *//p' | head -1) in
    id-ecPublicKey) echo ec-p256 ;;
    ML-DSA-65) echo ml-dsa-65 ;;
    *) echo other ;;
  esac
}

# The SHA-256 of a certificate's public key, base64 (as curl pins it).
key_pin() { openssl x509 -in "$1" -noout -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64; }

# Every certificate of a PEM file, one file each, into a folder (csplit-free: awk).
split_pem() { awk -v d="$2" '/BEGIN CERTIFICATE/{n++} n{print > (d "/" n ".pem")}' "$1"; }

# --- pull: the probe's user, the only part with the network ---------------------------------------------------

pull() {
  local CONSOLE="" PORT="" pins="" f code tmp dir
  [ -f "$SETTINGS" ] || return 0
  # shellcheck disable=SC1090
  . "$SETTINGS"
  dir=$(mktemp -d)
  # Once: a RETURN trap outlives the function, and main's return would find dir gone (set -u stops the run).
  trap 'rm -rf "${dir:-}"; trap - RETURN' RETURN
  split_pem "$CONF/client-ca.crt" "$dir"
  for f in "$dir"/*.pem; do pins="${pins:+$pins;}sha256//$(key_pin "$f")"; done
  [ -n "$pins" ] || return 1
  local curl_args=(-sS --noproxy '*' --max-time 30 --tlsv1.3 -k --pinnedpubkey "$pins" --cert "$CONF/server.crt" --key "$CONF/server.key")
  local base="https://$CONSOLE:$PORT/host-update"
  tmp=$(mktemp "$SPOOL/.client-ca.XXXXXX")
  code=$(curl "${curl_args[@]}" -o "$tmp" -w '%{http_code}' --max-filesize 32768 "$base/client-ca") || code=000
  if [ "$code" = 200 ]; then mv -f -- "$tmp" "$SPOOL/client-ca.pem"; else rm -f -- "$tmp"; fi
  # This probe's next certificate, announced once: the console takes its key before the probe shows it.
  if [ -s "$CONF/next.crt" ] && ! cmp -s "$CONF/next.crt" "$SPOOL/next.announced" 2>/dev/null; then
    code=$(curl "${curl_args[@]}" -o /dev/null -w '%{http_code}' -X POST -H 'content-type: text/plain' \
      --data-binary "@$CONF/next.crt" "$base/next-cert") || code=000
    [ "$code" != 204 ] || cp -f -- "$CONF/next.crt" "$SPOOL/next.announced"
  fi
}

# --- rotate: root, no trust in what it reads ------------------------------------------------------------------

# Whether the probe's node_exporter can show an ML-DSA certificate: a build with Go 1.27 or later (its --version).
exporter_reads_mldsa() {
  local go
  go=$("$BIN" --version 2>&1 | sed -n 's/.*go version: *go1\.\([0-9]*\).*/\1/p' | head -1)
  [ -n "$go" ] && [ "$go" -ge 27 ]
}

# A new ML-DSA-65 key, seed-only (go1.27's x509 refuses OpenSSL's default "seed and expanded key"): 54 bytes of
# PKCS#8, or none at all.
mldsa_key() {
  if openssl genpkey -algorithm ML-DSA-65 -provparam ml-dsa.output_formats=seed-only -out "$1" 2>/dev/null &&
    [ "$(sed '1d;$d' "$1" | base64 -d | wc -c)" -eq 54 ]; then
    return 0
  fi
  rm -f "$1"
  warn "no seed-only ML-DSA-65 key (OpenSSL 3.5 or later is needed)" 2>&1
  return 1
}

# A certificate for the probe's address: with its own key ($1, kept) or a new one of KEY_ALG (made as $1).
probe_cert() {
  local key=$1 out=$2 addr=$3 args=()
  if [ ! -s "$key" ]; then
    case $KEY_ALG in
      ec-p256) args=(-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -keyout "$key") ;;
      ml-dsa-65) mldsa_key "$key" && args=(-key "$key") || return 1 ;;
      *) err "HOST_PROBE_KEY_ALG is ec-p256 or ml-dsa-65, not $KEY_ALG" 2>&1; return 1 ;;
    esac
  else
    args=(-key "$key")
  fi
  openssl req -x509 -new -nodes "${args[@]}" -days 365 -out "$out.new" -subj "/CN=$(hostname) host probe" \
    -addext "subjectAltName=IP:$addr" -addext "extendedKeyUsage=serverAuth" 2>/dev/null || { rm -f "$out.new"; return 1; }
  chown "root:$PROBE_USER" "$key" "$out.new"
  chmod 0640 "$key"
  chmod 0644 "$out.new"
  mv -f -- "$out.new" "$out"
}

# The probe's own certificate: the next one in once the console took it, a next one for another key type (only with
# the update helper, the way to announce it), else the same key renewed 60 days before the end.
rotate_own() {
  local crt=$CONF/server.crt addr
  [ -s "$crt" ] && [ -s "$CONF/server.key" ] || return 0
  addr=$(openssl x509 -noout -ext subjectAltName -in "$crt" 2>/dev/null | sed -n 's/.*IP Address:\([0-9.]*\).*/\1/p' | head -1)
  [ -n "$addr" ] || return 0
  if [ -s "$CONF/next.crt" ] && cmp -s "$CONF/next.crt" "$SPOOL/next.announced" 2>/dev/null; then
    mv -f -- "$CONF/next.key" "$CONF/server.key" && mv -f -- "$CONF/next.crt" "$crt"
    say "host probe: its next key is in use (the console took it)"
    return 2
  fi
  if [ ! -s "$CONF/next.crt" ] && [ -f "$SETTINGS" ] && [ "$(key_alg_of "$crt")" != "$KEY_ALG" ] &&
    { [ "$KEY_ALG" != ml-dsa-65 ] || exporter_reads_mldsa; }; then
    rm -f "$CONF/next.key"
    probe_cert "$CONF/next.key" "$CONF/next.crt" "$addr" && say "host probe: a next key ($KEY_ALG) waits until the console took it"
  fi
  if ! openssl x509 -noout -checkend $((60 * DAY)) -in "$crt" >/dev/null 2>&1; then
    probe_cert "$CONF/server.key" "$crt" "$addr" && say "host probe: certificate renewed with its key, until $(openssl x509 -noout -enddate -in "$crt" | sed 's/^notAfter=//')"
    return 2
  fi
}

# The console's certificates fetched: taken only when each is a client CA certificate (at most three) and one has a
# key the probe trusts now (the console's own continuity). Returns 2 when the probe's client CA changed.
take_client_ca() {
  local got=$SPOOL/client-ca.pem dir f n=0 known=0 now
  [ -f "$got" ] && [ ! -L "$got" ] || return 0
  dir=$(mktemp -d)
  split_pem "$got" "$dir"
  rm -f -- "$got"
  now=$(mktemp -d)
  split_pem "$CONF/client-ca.crt" "$now"
  for f in "$dir"/*.pem; do
    [ -e "$f" ] || continue
    n=$((n + 1))
    openssl x509 -noout -ext basicConstraints,extendedKeyUsage -in "$f" 2>/dev/null | tr -d '\n' | grep -q 'CA:TRUE.*TLS Web Client Authentication' || { n=99; break; }
    grep -qxF "$(key_pin "$f")" <(for g in "$now"/*.pem; do key_pin "$g"; done) && known=1
  done
  if [ "$n" -lt 1 ] || [ "$n" -gt 3 ] || [ "$known" != 1 ]; then
    rm -rf "$dir" "$now"
    warn "host probe: the console's certificates fetched were refused (not client CAs, or none the probe trusts now)" 2>&1
    return 0
  fi
  cat "$dir"/*.pem > "$CONF/client-ca.crt.new"
  rm -rf "$dir" "$now"
  chown "root:$PROBE_USER" "$CONF/client-ca.crt.new" && chmod 0644 "$CONF/client-ca.crt.new"
  if cmp -s "$CONF/client-ca.crt.new" "$CONF/client-ca.crt"; then rm -f "$CONF/client-ca.crt.new"; return 0; fi
  mv -f -- "$CONF/client-ca.crt.new" "$CONF/client-ca.crt"
  say "host probe: the console's probe certificates taken ($n)"
  return 2
}

# The ends of the certificates on this server, for the console (its server status warns before one runs out).
cert_facts() {
  local out=$TEXTFILE/academy-certs.prom i file end
  local names=(probe probe_client lab_ca lab_door lab_dispatch)
  local files=("$CONF/server.crt" "$CONF/client-ca.crt" /etc/academy/lab-ca.crt /etc/academy/lab-door.crt /etc/academy/lab-dispatch.crt)
  {
    echo '# HELP academy_cert_not_after_seconds When a certificate on this server runs out (the latest, for a bundle).'
    echo '# TYPE academy_cert_not_after_seconds gauge'
    for i in "${!names[@]}"; do
      file=${files[$i]}
      [ -s "$file" ] || continue
      end=$(dir=$(mktemp -d) && split_pem "$file" "$dir" && for f in "$dir"/*.pem; do
        date -d "$(openssl x509 -noout -enddate -in "$f" | sed 's/^notAfter=//')" +%s; done | sort -n | tail -1; rm -rf "$dir")
      [ -z "$end" ] || echo "academy_cert_not_after_seconds{cert=\"${names[$i]}\"} $end"
    done
  } > "$out.tmp"
  chmod 0644 "$out.tmp" && mv -f -- "$out.tmp" "$out"
}

# Whether sshd offers a post-quantum key exchange (the console's post-quantum overview): 1 when `sshd -T` lists the
# hybrid ML-KEM or sntrup761 one, else 0. No sshd here (or a configuration it can't read): no fact at all.
sshd_facts() {
  local out=$TEXTFILE/academy-sshd.prom kex pq=0
  kex=$("$SSHD" -T 2>/dev/null | sed -n 's/^kexalgorithms //p') || kex=
  if [ -z "$kex" ]; then
    rm -f -- "$out"
    return 0
  fi
  case ",$kex," in
    *,mlkem768x25519-sha256,* | *,sntrup761x25519-sha512,* | *,sntrup761x25519-sha512@openssh.com,*) pq=1 ;;
  esac
  {
    echo '# HELP academy_sshd_kex_mlkem Whether sshd offers a post-quantum key exchange (1) or only classic ones (0).'
    echo '# TYPE academy_sshd_kex_mlkem gauge'
    echo "academy_sshd_kex_mlkem $pq"
  } > "$out.tmp"
  chmod 0644 "$out.tmp" && mv -f -- "$out.tmp" "$out"
}

rotate() {
  local changed=0
  rotate_own || [ $? -ne 2 ] || changed=1
  take_client_ca || [ $? -ne 2 ] || changed=1
  cert_facts || true
  sshd_facts || true
  [ "$changed" = 0 ] || systemctl restart prometheus-node-exporter || warn "the probe did not restart: it shows its certificates of before" 2>&1
}

# --- install --------------------------------------------------------------------------------------------------

install_it() {
  install -d -m 0755 "$LIB"
  install -m 0755 "$0" "$LIB/probe-cert"
  install -d -m 0700 -o "$PROBE_USER" -g "$PROBE_USER" "$SPOOL"
  cat > "$SYSTEMD_DIR/academy-host-probe-cert.service" <<EOF
# Written by the host probe's probe-cert.sh (the console's ADR 0031): renews the probe's certificate, takes the console's.
[Unit]
Description=Academy host probe: its certificates, renewed when due

[Service]
Type=oneshot
ExecStart=$LIB/probe-cert rotate
EOF
  cat > "$SYSTEMD_DIR/academy-host-probe-cert.timer" <<EOF
[Unit]
Description=Academy host probe: its certificates, every day

[Timer]
OnBootSec=5min
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF
  cat > "$SYSTEMD_DIR/academy-host-probe-cert-pull.service" <<EOF
# Written by the host probe's probe-cert.sh (the console's ADR 0031): fetches the console's certificates.
[Unit]
Description=Academy host probe: the console's certificates
After=network-online.target

[Service]
Type=oneshot
User=$PROBE_USER
Group=$PROBE_USER
ExecStart=$LIB/probe-cert pull
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$SPOOL
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
EOF
  cat > "$SYSTEMD_DIR/academy-host-probe-cert-pull.timer" <<EOF
[Unit]
Description=Academy host probe: the console's certificates, every hour

[Timer]
OnBootSec=3min
OnUnitActiveSec=1h

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now academy-host-probe-cert.timer academy-host-probe-cert-pull.timer >/dev/null
  say "probe certificates: renewed every day when due; the console's fetched every hour (with the update helper)"
}

main() {
  case ${1:-} in
    pull) pull ;;
    rotate) [ "$(id -u)" -eq 0 ] || fail "run as root" 2>&1; rotate ;;
    --install) [ "$(id -u)" -eq 0 ] || fail "run as root" 2>&1; install_it ;;
    *) say "probe-cert.sh --install | pull | rotate (see its header)"; exit 1 ;;
  esac
}

# Sourced (the tests): the functions only.
[ "${BASH_SOURCE[0]}" != "$0" ] || main "$@"
