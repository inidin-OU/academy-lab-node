import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * What install.sh decides before it changes anything, run in bash on its own functions: the way a joined
 * node keeps on an update, a tunnel node's addresses from its tunnel, the private address it suggests,
 * the portal API's host and firewalld's rules. And deploy/node.sh's order: the new release goes live
 * only after the checks that can fail.
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const bash =
  process.platform === "win32" && existsSync("C:/Program Files/Git/bin/bash.exe")
    ? "C:/Program Files/Git/bin/bash.exe"
    : "bash";
const read = (f: string) => readFileSync(join(root, f), "utf8").replace(/\r\n/g, "\n");
const install = read("install.sh");
const node = read("deploy/node.sh");
const fn = (text: string, name: string) => {
  const m = new RegExp(`^${name}\\(\\) \\{(\\n[\\s\\S]*?\\n\\}| .*\\})\\n`, "m").exec(text);
  if (!m) throw new Error(`${name} not found`);
  return m[0];
};
const dir = mkdtempSync(join(tmpdir(), "installer-update-"));
const unix = (p: string) => p.replace(/\\/g, "/");
const at = (name: string) => unix(join(dir, name));

const functions = [
  "joined_way",
  "api_host",
  "private_address",
  "private_ipv4",
  "tunnel_addresses",
  "rich_rule",
  "ask_everything",
  "join_token",
]
  .map((name) => fn(install, name))
  .join("");
const harness = at("fn.sh");
writeFileSync(
  harness,
  [
    // deploy/ui.sh from the repository (ADR 0626): answers.sh, written in here, reads it from its own folder.
    `. '${unix(join(root, "deploy/ui.sh"))}'`,
    `warn() { printf '!! %s\\n' "$*" >&2; }`,
    `fail() { printf '!! %s\\n' "$*" >&2; exit 1; }`,
    `ACADEMY_ANSWERS_FILE=${at("answers.env")}`,
    read("deploy/answers.sh"),
    functions,
    // What ask_everything asks after the way is somebody else's test.
    "ask_data_dir() { :; }",
    "ask_network() { :; }",
    "",
  ].join("\n"),
);

/** Runs a script after the functions, with agent_env and wg_conf in the temporary folder. */
const run = (script: string, env: Record<string, string> = {}) =>
  spawnSync(
    bash,
    ["-c", `set -euo pipefail; . "$0"; agent_env=${at("agent.env")}; wg_conf=${at("wg.conf")}; ${script}`, harness],
    { encoding: "utf8", input: "", env: { ...process.env, ...env } },
  );
const files = (agentEnv: string | null, wg: string | null) => {
  for (const [name, text] of [
    ["agent.env", agentEnv],
    ["wg.conf", wg],
  ] as const) {
    if (text === null) rmSync(join(dir, name), { force: true });
    else writeFileSync(join(dir, name), text);
  }
};
const tunnelConf =
  "[Interface]\nAddress = 10.77.0.7/32\nPrivateKey = x\n\n[Peer]\nPublicKey = y\nEndpoint = 203.0.113.5:51820\nAllowedIPs = 10.77.0.1/32\n";

describe("install.sh: an update keeps the way the node joined by", () => {
  it("tells a tunnel node from a door node as deploy/node.sh does, and nothing before a join", () => {
    files(null, null);
    expect(run("joined_way").stdout.trim()).toBe("");
    files("LAB_AGENT_TOKEN=ln_x\n", tunnelConf);
    expect(run("joined_way").stdout.trim()).toBe("wireguard");
    files("LAB_AGENT_TOKEN=ln_x\nLAB_AGENT_API_CA=/etc/academy/lab-ca.crt\n", tunnelConf);
    expect(run("joined_way").stdout.trim()).toBe("internal");
    files("LAB_AGENT_TOKEN=ln_x\nLAB_AGENT_API_CA=/etc/academy/lab-ca.crt\n", null);
    expect(run("joined_way").stdout.trim()).toBe("internal");
  });

  it("answers wireguard for a tunnel node without a terminal, and keeps its token without asking", () => {
    files("LAB_AGENT_TOKEN=ln_x\n", tunnelConf);
    const r = run('ask_everything; echo "way=$LAB_NODES host=$API_HOST token=${LAB_JOIN_TOKEN:-}"', {
      API_HOST: "API.Example.com",
    });
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("way=wireguard host=api.example.com token=");
  });

  it("refuses to turn a tunnel node into a door node on an update, but pairs it again when asked", () => {
    files("LAB_AGENT_TOKEN=ln_x\n", tunnelConf);
    const r = run("ask_everything", { LAB_NODES: "internal" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("this node joined through the tunnel");
    expect(run('ask_everything; echo "way=$LAB_NODES"', { LAB_NODES: "internal", PAIR_AGAIN: "1" }).stdout).toContain(
      "way=internal",
    );
  });

  it("stays internal for a door node and a new one, and a door node goes to the tunnel only with a token", () => {
    files("LAB_AGENT_TOKEN=ln_x\nLAB_AGENT_API_CA=/etc/academy/lab-ca.crt\n", null);
    expect(run('ask_everything; echo "way=$LAB_NODES"').stdout).toContain("way=internal");
    files(null, null);
    expect(run('ask_everything; echo "way=$LAB_NODES"').stdout).toContain("way=internal");
    files("LAB_AGENT_TOKEN=ln_x\nLAB_AGENT_API_CA=/etc/academy/lab-ca.crt\n", null);
    const r = run("ask_everything", { LAB_NODES: "wireguard", API_HOST: "api.example.com" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("LAB_JOIN_TOKEN is needed");
  });
});

describe("install.sh: the portal API's host", () => {
  it("takes a port and upper case as the console's command has them, and refuses anything else", () => {
    const host = (value: string) => run('api_host; echo "host=$API_HOST"', { API_HOST: value });
    expect(host("api.example.com").stdout).toContain("host=api.example.com\n");
    expect(host("API.Example.com:8443").stdout).toContain("host=api.example.com:8443\n");
    expect(host("https://api.example.com/").stdout).toContain("host=api.example.com\n");
    for (const bad of ["api example.com", "api.example.com:port", "user@api.example.com"])
      expect(host(bad).status, bad).not.toBe(0);
  });

  it("deploy/node.sh takes the same: a port, the host in lower case", () => {
    expect(node).toContain("api=${api,,}");
    expect(node).toContain("[[ $api =~ ^https://[a-z0-9.-]+(:[0-9]{1,5})?$ ]]");
  });
});

describe("install.sh: a tunnel node's addresses come from its tunnel", () => {
  it("reads its own and the hub's address, with no console address of its own", () => {
    files("LAB_AGENT_TOKEN=ln_x\n", tunnelConf);
    const r = run(
      'ADMIN_ADDRS=10.0.0.11; tunnel_addresses; echo "this=$THIS_ADDR portal=$PORTAL_ADDRS admin=[$ADMIN_ADDRS] lab=$LAB_ADDRS"',
    );
    expect(r.stdout).toContain("this=10.77.0.7 portal=10.77.0.1 admin=[] lab=10.77.0.7");
  });

  it("has none before the join, and asks no private address in the tunnel", () => {
    files(null, null);
    expect(run("tunnel_addresses").status).toBe(1);
    const ask = fn(install, "ask_network");
    expect(ask).toMatch(/if \[ "\$LAB_NODES" = wireguard \]; then\n\s+tunnel_addresses \|\|/);
    // After the join, before roles.env is written.
    const main = fn(install, "main");
    expect(main.indexOf("tunnel_addresses")).toBeGreaterThan(main.indexOf("node_part"));
    expect(main.indexOf("tunnel_addresses")).toBeLessThan(main.indexOf("network_settings"));
  });
});

describe("install.sh: the private address it suggests", () => {
  const suggest = (lines: string) =>
    run(
      `ip() { printf '%s\\n' ${lines
        .split("\n")
        .map((l) => `'${l}'`)
        .join(" ")}; }; private_address`,
    ).stdout.trim();

  it("skips container bridges, virtual machines' and tunnels' interfaces", () => {
    const docker = [
      "1: lo    inet 127.0.0.1/8 scope host lo",
      "3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0",
      "4: br-1a2b3c    inet 172.18.0.1/16 brd 172.18.255.255 scope global br-1a2b3c",
      "5: podman0    inet 10.88.0.1/16 scope global podman0",
      "6: virbr0    inet 192.168.122.1/24 scope global virbr0",
      "2: eth0    inet 203.0.113.9/24 scope global eth0",
      "7: eth1    inet 10.0.0.30/24 scope global eth1",
    ].join("\n");
    expect(suggest(docker)).toBe("10.0.0.30");
  });

  it("suggests the first address when none is private, never a bridge's", () => {
    const publicOnly = [
      "3: docker0    inet 172.17.0.1/16 scope global docker0",
      "2: eth0    inet 203.0.113.9/24 scope global eth0",
    ].join("\n");
    expect(suggest(publicOnly)).toBe("203.0.113.9");
  });

  it("pairs only on private IPv4 addresses, checked before anything is installed", () => {
    for (const ok of ["10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.5"])
      expect(run(`private_ipv4 ${ok}`).status, ok).toBe(0);
    for (const bad of ["172.32.0.1", "192.0.2.30", "203.0.113.9", "fd00::1"])
      expect(run(`private_ipv4 ${bad}`).status, bad).toBe(1);
    expect(fn(install, "checks")).toContain('! private_ipv4 "$THIS_ADDR"');
  });
});

describe("install.sh: firewalld and ufw beside academy-network", () => {
  it("writes firewalld's rich rules as firewall-cmd lists them", () => {
    expect(run("rich_rule 10.0.0.10 7071; echo; rich_rule fd00::10 9100").stdout).toBe(
      'rule family="ipv4" source address="10.0.0.10" port port="7071" protocol="tcp" accept\n' +
        'rule family="ipv6" source address="fd00::10" port port="9100" protocol="tcp" accept',
    );
  });

  it("opens the dispatch port before the pairing, in the tunnel only on its interface", () => {
    const main = fn(install, "main");
    expect(main.indexOf("other_firewalls")).toBeLessThan(main.indexOf("node_part"));
    const firewalld = fn(install, "firewalld_ports");
    expect(firewalld).toContain('--zone="$zone" --add-interface=academy-lab');
    expect(firewalld).toContain('--add-port="$port/tcp"');
    // Rules of an earlier run for addresses no longer answered go; only the dispatch port's.
    expect(firewalld).toContain('--remove-rich-rule="$rule"');
    expect(firewalld).toContain(`[[ $rule == *' port port="7071" protocol="tcp" accept' ]] || continue`);
    // Without firewalld or ufw on, nothing is touched.
    const other = fn(install, "other_firewalls");
    expect(other).toContain("command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1");
    expect(other).toContain("ufw status 2>/dev/null | grep -q '^Status: active'");
  });

  it("installs nftables, which academy-network loads its rules with", () => {
    const packages = fn(install, "packages");
    expect(packages).toMatch(/dnf install [^\n]* nftables /);
    expect(packages).toMatch(/apt-get install [^\n]* nftables /);
  });
});

describe("deploy/node.sh: a failed update leaves the release before running", () => {
  it("switches current only after the lab CA, the API and the node's token, or for a pairing", () => {
    const switches = [...node.matchAll(/^\s*switch_release$/gm)].map((m) => m.index);
    expect(switches).toHaveLength(2);
    const [pairing, joined] = switches as [number, number];
    expect(pairing).toBeGreaterThan(node.indexOf('if [ -n "$pairing" ]; then'));
    expect(pairing).toBeLessThan(node.indexOf('say "The pairing code of this lab node'));
    expect(joined).toBeGreaterThan(node.indexOf('die "no lab CA in $ca_file'));
    expect(joined).toBeGreaterThan(node.indexOf("the portal refuses this node's token"));
    expect(joined).toBeLessThan(node.indexOf("systemctl restart academy-lab-agent"));
    // The release is staged before, but current isn't touched outside switch_release.
    const outside = node.replace(fn(node, "switch_release"), "");
    expect(outside.match(/ln -sfn "\$release"/g)).toBeNull();
  });
});

describe("the logs' retention (ADR 0009, the portal's ADR 0666)", () => {
  it("is set on every run of install.sh, the first and each update, from the shared script", () => {
    expect(install).toContain('. "$here/deploy/host-probe/log-retention.sh"');
    expect(install).toMatch(/\n {2}auto_updates\n(?: {2}#[^\n]*\n)* {2}log_retention \|\| warn/);
  });

  it("renews the log shipper beside the host probe on every run (the portal's ADR 0670)", () => {
    expect(install).toMatch(
      /\n {2}log_retention \|\| warn[^\n]*\n(?: {2}#[^\n]*\n)* {2}bash "\$here\/deploy\/host-probe\/log-ship\.sh" --install \|\| warn/,
    );
  });

  it("keeps the journal 30 days and rotates the update helper's log", () => {
    const base = at("retention");
    const r = spawnSync(
      bash,
      [
        "-c",
        [
          `. '${unix(join(root, "deploy/ui.sh"))}'`,
          `systemctl() { :; }`,
          `mkdir -p ${base}/logrotate.d && : > ${base}/academy-host-update.log`,
          `export ACADEMY_LOG_SETTINGS=${base}/none.env ACADEMY_JOURNALD_DIR=${base}/journald.conf.d`,
          `export ACADEMY_NGINX_LOGROTATE=${base}/nginx ACADEMY_LOGROTATE_DIR=${base}/logrotate.d HOST_UPDATE_LOG=${base}/academy-host-update.log`,
          `. '${unix(join(root, "deploy/host-probe/log-retention.sh"))}'`,
          "log_retention",
        ].join("\n"),
      ],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(0);
    expect(readFileSync(join(base, "journald.conf.d/academy-retention.conf"), "utf8")).toContain(
      "MaxRetentionSec=30day",
    );
    expect(readFileSync(join(base, "logrotate.d/academy-host-update"), "utf8")).toMatch(/^\s+rotate 30$/m);
  });
});
