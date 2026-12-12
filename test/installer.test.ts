import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The lab node's installer (ADR 0001): install.sh asks, checks and builds the agent in this checkout;
 * deploy/node.sh puts the release in place, sets up gVisor, pairs or joins, and starts the agent. Read as
 * text here: the steps that need root, docker and systemd run in the portal's installer e2e.
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (f: string) => readFileSync(join(root, f), "utf8").replace(/\r\n/g, "\n");
const node = read("deploy/node.sh");
const install = read("install.sh");
const fn = (text: string, name: string) => {
  const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(text);
  if (!m) throw new Error(`${name} not found`);
  return m[0];
};

describe("deploy/node.sh: pairing instead of a join token in the private network (the portal's ADR 0492)", () => {
  it("pairs when it hasn't joined and has no token, and shows the code with address, fingerprint, secret and time", () => {
    expect(node).toContain('if [ -z "$token" ] && [ ! -f "$agent_env" ]; then');
    expect(node).toContain(`printf '%s:%s:%s:%s:%s' "$LAB_NODE_ADDR" "$pair_port" "$fingerprint" "$secret" "$expires"`);
    // The secret only as its hash on the disk, and the service not enabled: it waits now, not after a reboot.
    expect(node).toMatch(/LAB_PAIR_SECRET_SHA256=\$\(printf '%s' "\$secret" \| sha256sum/);
    expect(node).not.toMatch(/systemctl enable[^\n]*academy-lab-pair/);
    // The join after it keeps the certificate the console checked.
    expect(node).toContain(
      'if [ -z "${LAB_PAIRED:-}" ] || [ ! -s "$tls_cert.new" ] || [ ! -s "$tls_key.new" ]; then dispatch_cert; fi',
    );
    expect(node).toContain("token=${1:-${LAB_JOIN_TOKEN:-}}");
    // The pairing's join runs the copy beside the release, without the checkout.
    expect(node).toContain("LAB_PAIR_INSTALLER=$home/node.sh");
    expect(node).toContain('install -m 700 "$here/node.sh" "$home/node.sh"');
  });

  it("install.sh asks a node in the private network for nothing of the portal's", () => {
    const ask = fn(install, "ask_everything");
    expect(ask).not.toMatch(/answer LAB_DOOR_URL|answer LAB_CA_B64/);
    expect(ask).toMatch(/if \[ "\$LAB_NODES" = wireguard \]; then\n\s+answer API_HOST/);
    expect(fn(install, "node_part")).toContain("LAB_PAIR_AGAIN=${PAIR_AGAIN:-}");
    expect(fn(install, "node_part")).toContain('bash "$here/deploy/node.sh"');
  });
});

describe("the private network by default, WireGuard only when asked", () => {
  it("takes the door unless LAB_NODES=wireguard, from the pairing only, with its address, its CA and this node's address", () => {
    expect(node).toMatch(
      /if \[ -z "\$token" \] && \[ -f "\/etc\/wireguard\/\$wg_name\.conf" \] && ! grep -q '\^LAB_AGENT_API_CA=' "\$agent_env" 2>\/dev\/null; then mode=wireguard; else mode=internal; fi/,
    );
    expect(fn(install, "packages")).toContain('[ "$LAB_NODES" = internal ] || wg_pkg=wireguard-tools');
    expect(node).toContain('die "the pairing brought no door (LAB_DOOR_URL)"');
    expect(node).toContain('die "the pairing brought no lab CA (LAB_CA_B64)"');
    expect(node).toMatch(/die "LAB_NODE_ADDR \(/);
    // A token by hand in the private network isn't taken: only the pairing hands one over.
    expect(node).toMatch(
      /\[ -n "\$\{LAB_PAIRED:-\}" \] \|\| die "a lab node in the private network pairs with the console/,
    );
    // A tunnel names the portal's API itself (./install.sh --tunnel asks for it).
    expect(install).toContain("--tunnel) LAB_NODES=wireguard LAB_JOIN_TOKEN=");
    expect(node).toContain('"$api/v1/lab-nodes/join"');
  });

  it("writes the tunnel's preshared key from the join's answer into the root-only configuration (ADR 0006)", () => {
    expect(node).toContain("psk=$(get presharedKey 2>/dev/null || true)");
    expect(node).toContain("[[ $psk =~ ^[A-Za-z0-9+/]{43}=$ ]]");
    expect(node).toMatch(
      /\(umask 077 && cat > "\/etc\/wireguard\/\$wg_name\.conf" <<EOF[\s\S]*?PublicKey = \$\(get hubKey\)\n\$psk_line\n/,
    );
    // The key is in the configuration only: never shown, and forgotten with the answer.
    expect(node).not.toMatch(/say [^\n]*\$psk\b/);
    expect(node).toContain('answer="" psk="" psk_line=""');
    // A must since ADR 0007: an answer without a valid key is refused, never a tunnel without one.
    expect(node).toContain(
      "[[ $psk =~ ^[A-Za-z0-9+/]{43}=$ ]] || die \"the portal's answer has no valid preshared key for the tunnel",
    );
    expect(node).not.toMatch(/runs without it/);
  });

  it("makes the dispatch key on the node, root only, and sends only the certificate", () => {
    // ML-DSA-65 by the agent's Node (ADR 0008); lab-cert.mjs writes the key root only (0600).
    expect(node).toContain(
      'lab_cert make "${LAB_DISPATCH_KEY_ALG:-ml-dsa-65}" "$LAB_NODE_ADDR" 90 "$tls_key.new" "$tls_cert.new"',
    );
    expect(node).toContain('install -m 644 "$here/lab-cert.mjs" "$home/lab-cert.mjs"');
    expect(node).toContain('fingerprint=$(lab_cert fingerprint "$tls_cert.new")');
    expect(node).toContain('lab_cert check-ca "$ca_file.new"');
    expect(node).toContain(`JSON.stringify({address:process.env.LAB_NODE_ADDR,dispatchCert:c}))' "$tls_cert.new"`);
    expect(node).not.toMatch(/dispatchCert:[^}]*tls_key/);
  });

  it("trusts only the lab CA through the door, and clears what the registry of before left", () => {
    expect(node).toContain('call_ca=(--ca "$ca_file")');
    expect(node).toContain('api_call() { "$node" "$here/lab-call.mjs" "$@" "${call_ca[@]}"; }');
    // Every call to the API goes through lab-call.mjs (TLS 1.3, hybrid key exchange; ADR 0006), never curl.
    expect(node).not.toMatch(/curl [^\n]*(LAB_AGENT_API_URL|LAB_DOOR_URL|\$api\/)/);
    expect(node).toContain('install -m 644 "$here/lab-call.mjs" "$home/lab-call.mjs"');
    expect(node).toContain('rm -rf "/etc/docker/certs.d/$door"');
    expect(node).toContain("sed -i -E '/^LAB_REGISTRY(_PUSH)?=/d' \"$agent_env\"");
    // The agent without the tunnel's unit in the private network.
    expect(node).toContain(
      '[ "$mode" = internal ] || { after="$after wg-quick@$wg_name.service" needs="Requires=wg-quick@$wg_name.service"; }',
    );
  });

  it("pairs a joined node anew only when asked, and names a node the console removed", () => {
    expect(install).toContain("      --pair-again) PAIR_AGAIN=1 ;;");
    expect(fn(install, "node_part")).toContain('if [ -f "$agent_env" ] && [ -z "${PAIR_AGAIN:-}" ]; then');
    // Its settings go aside (never deleted) and its agent stops; then the pairing of a new node.
    expect(node).toMatch(
      /if \[ -n "\$\{LAB_PAIR_AGAIN:-\}" \] && \[ -z "\$token" \] && \[ -f "\$agent_env" \]; then\n[\s\S]*?systemctl stop academy-lab-agent[^\n]*\n\s+mv -f "\$agent_env" "\$agent_env\.before-pairing"/,
    );
    expect(node.indexOf('mv -f "$agent_env" "$agent_env.before-pairing"')).toBeLessThan(node.indexOf('pairing=""'));
    // A repair asks with the node's own token: 401 means it was removed in the console.
    expect(node).toMatch(
      /LAB_CALL_TOKEN=\$LAB_AGENT_TOKEN api_call [\s\S]*?= 401 \]; then\n[^\n]*sudo \.\/install\.sh --pair-again/,
    );
  });
});

describe("the agent comes from this checkout, never from the portal (E1 of the plan)", () => {
  it("fetches nothing of the portal's: no agent file, no installer, no self-update", () => {
    for (const text of [node, install]) {
      expect(text).not.toMatch(/\/v1\/lab-nodes\/(agent|install\.sh|install-sandbox\.sh)/);
      expect(text).not.toContain("__ACADEMY_API_URL__");
    }
    // A node of before stops replacing its own file.
    expect(node).toContain("sed -i '/^LAB_AGENT_SELF_UPDATE=/d' \"$agent_env\"");
    expect(node).not.toMatch(/^LAB_AGENT_SELF_UPDATE=on$/m);
  });

  it("builds the agent in the checkout with the lockfile as it is, named by the commit", () => {
    const build = fn(install, "build_agent");
    expect(build).toContain("corepack pnpm install --frozen-lockfile");
    expect(build).toContain("corepack pnpm -s build");
    expect(build).toMatch(/ACADEMY_VERSION=\$\(git -c safe\.directory="\$here" -C "\$here" rev-parse HEAD/);
    expect(fn(install, "node_part")).toContain(
      'LAB_AGENT_BUILD="$here/dist/lab-agent.mjs" ACADEMY_VERSION=$ACADEMY_VERSION',
    );
    // Node checked against its pin before anything runs on it.
    expect(fn(install, "node_runtime")).toContain('. "$here/deploy/node-release.env"');
    // Only on the first installation: an update (a second run) leaves the agent's Node alone (ADR 0005).
    expect(fn(install, "node_runtime")).toContain('if [ ! -x "$home/node/bin/node" ]; then');
    expect(fn(install, "node_runtime")).toContain("sha256sum -c --quiet -");
  });

  it("puts the release in releases/<commit> and switches back when the new one doesn't keep running", () => {
    expect(node).toContain("release=$home/releases/$ACADEMY_VERSION");
    expect(node).toContain('ln -sfn "$release" "$home/current.new" && mv -Tf "$home/current.new" "$home/current"');
    expect(node).toContain("ExecStart=$node $home/current/lab-agent.mjs");
    expect(node).toContain("EnvironmentFile=-$home/current/release.env");
    expect(node).toMatch(/if ! agent_runs; then\n[\s\S]*?ln -sfn "\$previous" "\$home\/current\.new"/);
    // The release the node switches back to is never pruned.
    expect(node).toContain('[ "${old%/}" = "${previous%/}" ] || rm -rf "${old:?}"');
  });

  it("sets up gVisor from its own script, and the portal's files of before go", () => {
    expect(node).toContain('bash "$home/install-gvisor.sh"');
    expect(node).toContain(
      'rm -f "$home/lab-agent.mjs" "$home/lab-agent.mjs.new" "$home/install-lab-sandbox.sh" "$home/install-lab-node.sh"',
    );
    const gvisor = read("deploy/install-gvisor.sh");
    expect(gvisor).toMatch(/^gvisor_release=\d{8}\.\d+$/m);
    expect(gvisor).toContain('runtimeArgs: ["--platform=systrap", "--overlay2=root:memory"]');
    expect(gvisor).not.toContain("infra/lab-images");
  });
});

describe("pins and lists", () => {
  it("pins Node once, with both archives' SHA-256", () => {
    const pins = read("deploy/node-release.env");
    expect(pins).toMatch(/^NODE_VERSION=26\.\d+\.\d+$/m);
    expect(pins).toMatch(/^NODE_SHA256_X64=[0-9a-f]{64}$/m);
    expect(pins).toMatch(/^NODE_SHA256_ARM64=[0-9a-f]{64}$/m);
    // The agent runs on exactly the version CI and development test with (ADR 0005), and the README says so.
    const tested = JSON.parse(read("versions.json")).node;
    expect(read(".nvmrc").trim()).toBe(tested);
    expect(/^NODE_VERSION=(\S+)$/m.exec(pins)![1]).toBe(tested);
    expect(read("README.md")).toContain(`Tested with Node ${tested}`);
  });

  it("keeps the lab node's folders on the data disk and nothing of the portal's", () => {
    const list = read("deploy/data-dirs.list");
    expect(list).toMatch(/^repo=lab$/m);
    const folders = list
      .split("\n")
      .filter((l) => l.startsWith("/"))
      .map((l) => l.split(/\s+/));
    expect(folders.map((f) => f[0])).toEqual(["/var/lib/docker", "/var/lib/containerd", "/var/lib/academy-lab"]);
    expect(folders.every((f) => f[1] === "lab")).toBe(true);
  });
});

describe("the firewall: academy-network is the node's only one (the console's ADR 0007)", () => {
  it("shows on every run whether it is, and warns when not: image builds that download need containers to get out", () => {
    const net = fn(install, "network_settings");
    expect(net).toMatch(/"\$have" -ge 6 \] \|\| return 0/);
    expect(net).toMatch(
      /"\$dest" status 2>&1 \| sed 's\/\^\/firewall: \/' \|\|\n\s+warn "academy-network isn't this node's only firewall yet/,
    );
  });

  it("carries academy-network 7: it loads after nftables.service, has status, opens the console's update port", () => {
    const tool = read("deploy/academy-network");
    expect(tool).toMatch(/^ACADEMY_NETWORK_VERSION=8$/m);
    expect(tool).toContain('"$HOST_UPDATE_PORT"');
    expect(tool).toMatch(/^After=nftables\.service$/m);
    expect(tool).toContain("status) cmd_status ;;");
  });
});
