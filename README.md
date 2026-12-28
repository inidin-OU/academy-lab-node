# Academy lab node

**Isolated coding exercises and interactive lab sessions for Academy.**

[Portal](https://github.com/inidin-OU/academy-portal) · [Install](#install-a-node) · [Develop](#develop) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Licence](LICENSE)

The lab node is for platform operators who want to offer practical programming exercises alongside
their courses. It provides the execution environment; the portal manages the learning experience,
and the admin console manages nodes and the lab images assigned to them.

> [!NOTE]
> The lab node is in **public beta**, together with the portal. Install a compatible portal and
> admin console first, then add a node. Read [Before you start](#before-you-start) for the network
> and deployment requirements.

## What the node provides

A lab node runs learners' code for the Academy portal. Every run and every lab session runs in a
container of its own under gVisor, without general network access. Supported model requests use
the controlled bridge described below. The node builds the lab images the admin
console assigns to it itself. This repository is all a node needs. The
[portal](https://github.com/inidin-OU/academy-portal) carries only the API side: pairing and joining, sending work to nodes and
handing out image builds.

- **Agent:** `src/agent/`, one file after the build (`dist/lab-agent.mjs`). It talks to the portal's
  API through its door and runs the dispatch server the portal calls for terminals and sessions.
- **Sandbox:** `src/sandbox/`, the containers under gVisor, sessions, PHP's web server and tests.
- **Protocol:** `src/protocol/`, what the agent and the portal's API say to each other. The portal has
  the same `node-protocol.ts`, byte for byte, with the version `NODE_PROTOCOL` (ADR 0001).
- **Model bridge:** `src/agent/model-bridge.ts` (ADR 0003). A session whose environment asks for it reaches a
  model at `http://127.0.0.1:8088/v1` while it keeps running without network: the node carries those
  requests to the portal's API, through its door, and to nothing else.
- **Installer:** `install.sh` and `deploy/`.

## Before you start

A node needs a portal (with the module `lab`) and its admin console, installed first. The portal's
guide [Add a lab node](https://github.com/inidin-OU/academy-portal/blob/main/docs/operate/lab-nodes.md)
has the details. There are two ways for a node to reach the portal, and the portal decides which one
it offers.

**In the private network** (`internal`, the default): the node and the portal's server sit in one
private network, and the node pairs with the console.

- The node's address is a private IPv4 address (10/8, 172.16/12 or 192.168/16), and so is the
  portal's. The pairing takes no other address. If the two machines don't share such a network, use
  the tunnel.
- The portal has its **lab door**: its installer was answered `LAB_NODES=internal`, which writes
  `ACADEMY_LAB_NODES=internal` and `ACADEMY_LAB_DOOR_ADDR=<its private address>` to
  `/etc/academy-portal-deploy.env`, and its update made the door (TCP 4443) and the lab CA. A portal
  installed without the module `lab` gets the two lines by hand, then an update.
- The console knows the door: run `sudo ./install.sh --portal-settings` in the console's checkout
  after the door is up.
- After the node is installed, add its address to `LAB_ADDRS` in the portal server's
  `/etc/academy/roles.env` and run `sudo academy-network check`, `apply` and `confirm` there. Only
  those addresses reach the door.

**Over the internet** (`wireguard`, for a node anywhere): the node joins through a WireGuard tunnel.

- The portal was installed with `LAB_NODES=wireguard` and the address nodes reach its tunnel by
  (`LAB_TUNNEL_HOST`, a public one). Its update set up the hub on UDP 51820: let UDP 51820 in on the
  portal's server, in your provider's firewall too.
- The console knows the tunnel: `sudo ./install.sh --portal-settings` in its checkout.
- The console offers a join token (`lj_…`) only when the portal has the tunnel and **no** door. A
  portal with a door gives pairing codes only.

**Outgoing access from the node.** The installer downloads Docker (`download.docker.com`), Node
(`nodejs.org`), pnpm and the agent's packages (`registry.npmjs.org`), gVisor
(`storage.googleapis.com`) and the system's packages. The lab images are built on the node: their
base images come from Docker Hub, Python's libraries from PyPI (`pypi.org`,
`files.pythonhosted.org`), PowerShell from Debian's mirrors (`deb.debian.org`) and GitHub's
release downloads (`github.com`), and GnuCOBOL from Debian's mirrors. A proxy or firewall that blocks one of them makes the image fail
to build; the build's log in the console says why.

## Install a node

You need AlmaLinux, Rocky or RHEL 9 or 10, Debian 12 or 13, or Ubuntu 24.04 on x86_64 or aarch64,
with at least 2 GB of memory and 20 GB of disk. A data disk for docker's images is better: answer
`DATA_DIR`, e.g. `/data`.

Run as root:

```
sudo git clone https://github.com/inidin-OU/academy-lab-node.git /srv/Academy-lab-node
cd /srv/Academy-lab-node
sudo ./install.sh
```

The installer asks a few questions:

- how the node reaches the portal (`LAB_NODES`: `internal`, or `wireguard` for the tunnel);
- in the private network: this machine's private address, the portal servers' and the console's;
- the data folder;
- the admin console's probe certificate, if you want the server status.

For an unattended run, copy `install.env.example`, fill it in and run
`sudo ./install.sh --answers node.env`.

Then the installer sets up everything the node needs:

1. Docker from Docker's repository.
2. Node in `/opt/academy-lab/node`, for the agent only, on the first installation: exactly the tested version, checked
   against the SHA-256 in `deploy/node-release.env`. Tested with Node 26.14.0 (`versions.json`). An update leaves it
   as it is, and the system's own Node, if any, is never touched (ADR 0005).
3. The agent, built in this checkout. Its file goes to `/opt/academy-lab/releases/<commit>`.
4. gVisor (`deploy/install-gvisor.sh`).

At the end it shows a **pairing code** (`lp1_…`). The code works once, for one hour.

1. In the admin console, open **Lab nodes → Add a node** and paste the code.
2. The console checks the node's certificate against the code. Then it hands the node its join token,
   the portal's door and the lab CA.
3. The node joins by itself and shows under Lab nodes within a few minutes
   (`journalctl -u academy-lab-pair -u academy-lab-agent`). With a host probe, its log shipper
   (`deploy/host-probe/log-ship.sh`, the portal's ADR 0670, renewed by every run of the installer) sends the agent's
   and the system's warnings and errors to the console's Logs → Errors and events; the info lines stay here 30 days
   and the console fetches them on demand.
4. Assign images to the node under **Lab → Images**. The node builds and tests them.

The firewall: `sudo academy-network check`, then `apply`, then `confirm` from a new SSH session. It is the machine's only firewall: `confirm` takes over an `/etc/nftables.conf` that drops traffic (kept as `/etc/academy/network/nftables.conf.before`; `off` puts it back), and it lets containers out, which the node's image builds need. `sudo academy-network status` says whether it is the only firewall and what to do if not; the installer shows it on every run, and a build that fails because containers get no name looked up says so in its log.

With firewalld on (AlmaLinux, Rocky and RHEL have it by default) or ufw, the installer leaves it on
and opens the node's ports there too: TCP 7071 for the portal servers and the console (through the
tunnel: on the tunnel's interface `academy-lab` only, in a firewalld zone of the same name), and 9100
with a host probe. A packet needs both firewalls then. `academy-network status` doesn't count
firewalld; the installer says so when it is on.

### Install over the internet (self-hosters)

A node outside the portal's private network uses a WireGuard tunnel to the portal (see
[Before you start](#before-you-start)). Get a join token in the admin console under
**Lab nodes → Add a node**. The console shows the command, e.g.
`sudo API_HOST=api.academy.example.com ./install.sh --tunnel lj_…`; without `API_HOST` the
installer asks for the portal API's address (a host, with `:port` if it has one). It asks for no
private addresses: the node's and the hub's come from the tunnel when it joins. The node opens no
port to the internet; the portal reaches it inside the tunnel only.

### Pair again

Pair the node again after it was removed in the console, or to move it to another console:
`sudo ./install.sh --pair-again`. Its old settings go to `/etc/academy/lab-agent.env.before-pairing`.

## Update a node

```
sudo git -C /srv/Academy-lab-node pull --ff-only
sudo /srv/Academy-lab-node/install.sh
```

The node keeps its token, its certificates and the way it joined by (private network or tunnel:
Enter keeps it, and so does an unattended run without `LAB_NODES`). The new agent goes to a new
release folder and runs only once the node has reached the API with its token; if that fails, the
release before keeps running. If the new agent doesn't keep running, the installer switches back to
the release before. The console shows each
node's release (its commit) and whether its protocol matches the portal's.

The portal is updated first when the protocol changes (`NODE_PROTOCOL`). It runs work on nodes from
the oldest version it still knows (`NODE_PROTOCOL_OLDEST`) up to its own. Then the nodes follow.
Sessions with the model bridge (protocol 2, ADR 0003) go only to nodes that speak version 2 or later;
they also need the newer relay in the lab images: build the relay template the portal's update offers
in the console (Lab → Images) on the node, then the environments that use the bridge.
Protocol 3 (ADR 0004) adds an exec with an argument array, run with no shell in between: the workplace lab's
checks and its class button use it. Until a node runs version 3, the portal sends it none: sessions with the
model bridge (the workplace lab) start only on nodes of version 3, and such a call to a session on an older node
answers that the node needs its update. Everything else keeps running there. Update the nodes right after the
portal, with `git pull` and `./install.sh` as above.

## A node that was installed from the portal's checkout

Nodes installed before this repository existed got their agent from the portal and updated it
themselves. They move over without pairing again:

```
sudo git clone https://github.com/inidin-OU/academy-lab-node.git /srv/Academy-lab-node
sudo /srv/Academy-lab-node/install.sh
```

The run finds `/etc/academy/lab-agent.env` and repairs the node:

- it keeps the token, the lab CA and the dispatch certificate;
- it puts the agent built here in place of `/opt/academy-lab/lab-agent.mjs`;
- it ends the self-update (`LAB_AGENT_SELF_UPDATE`);
- it removes the portal's installer copies.

The portal's checkout on the node, if there is one, is no longer needed.

## Develop

- `corepack pnpm install`
- `corepack pnpm test`: the agent against a stand-in API. The sandbox's tests need docker with gVisor
  and skip without it.
- `corepack pnpm typecheck`
- `corepack pnpm build`: `dist/lab-agent.mjs`

To run the agent against a portal on your machine, register a node there and start
`dist/lab-agent.mjs` with `LAB_AGENT_API_URL=http://127.0.0.1:4000` and the node's token
(`LAB_AGENT_TOKEN=ln_…`) in its environment. It needs docker with gVisor's `runsc` runtime.

### Format and lint

- **Format:** `pnpm format` (Prettier, 120 columns); `pnpm format:check` in CI.
- **Lint:** `pnpm lint` runs Oxlint, with `maxWarnings` in `.oxlintrc.json`, and the size check
  `scripts/size-check.mjs`.
- **Size baseline:** only a person raises `size-baseline.json`. `pnpm size:update` only lowers it, and only main's nightly run does, as one pull request from `ci/baselines` with the other baselines (the portal's ADR 0539).
- **Comments and structure** (portal ADR 0567), checked by `pnpm lint` through `scripts/comment-check.mjs`
  (an Oxlint plugin in `scripts/quality/`, `.oxlintrc.comment.json`) and `scripts/cycle-check.mjs`
  (`.oxlintrc.cycle.json`), on the same code as the size limits. The scripts are the portal's, copied:
  - every file starts with a comment that says what it holds;
  - every export has a `/** … */` right above it, of at least three words, that says more than its name.
    Not needed for re-exports, `export default <expression>`, a `…Props` type in a `.tsx` file, and the
    exports Next.js reads by name in its route files (`default`, `metadata`, `GET` …);
  - no code left in comments (delete it, Git keeps it), no comment that only repeats the next line, and
    comments in English;
  - no import circles (type-only imports don't count): move what both files need into a third module;
  - a file over 500 lines including comments and blank lines gets a warning, not an error.
  The gaps from when the checks came are in `comment-baseline.json` and `cycle-baseline.json`. They may
  only shrink, like the size baseline (the nightly run lowers them). New code complies at once, and so does
  code you change: a listed gap in lines your branch changed fails too, so a function you change gets its
  doc comment and a file you change gets its header.
- **Copies of the portal's files** (portal ADR 0568): `copies.json` lists the files this repository keeps byte
  for byte as the portal's (the quality and lint scripts, `scripts/pin-node.sh`, the lab protocol in
  `src/protocol/`, deploy helpers, `LICENSE`, the GitHub templates), each with the hash it was taken with.
  `pnpm lint` runs `scripts/copy-check.mjs`, itself such a copy, and fails on a copy changed here alone.
  Change the portal's file first; after its merge take it over with `node scripts/copy-check.mjs --from
  <portal checkout>`, in a pull request here. `--from` also adds the copies the portal newly lists for this
  repository.

### Copies of the portal's files

`copies.json` names them (see "Format and lint"): among them the server tools `deploy/academy-network`,
`deploy/answers.sh` and `deploy/host-probe/install.sh`, whose originals the portal holds like every original
(portal ADR 0568). `deploy/data-dir.sh` is the portal's and the console's too; it joins the list once the
portal has split it into smaller files. `deploy/install-gvisor.sh` is this repository's own; the portal has an
adapted version for the container of its Git area. Bump gVisor's pin in both.

## Licence

AGPL-3.0-only, as the portal.
