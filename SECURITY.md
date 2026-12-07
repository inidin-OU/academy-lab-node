# Security

## Reporting a vulnerability

Please report vulnerabilities privately, not in a public issue. Use **Report a vulnerability** on
the repository's **Security** tab (GitHub private vulnerability reporting).

Include what you found, how to reproduce it, and what an attacker could do with it. We confirm
receipt within five working days, keep you informed while we fix it, and credit you in the
release notes unless you'd rather not be named.

A lab node runs code that learners wrote. Findings that let such code leave its container are
treated with priority: ways around gVisor or the container's limits, network access from a run or a
session, reaching another learner's files, or reaching the node's token, its certificates or the
portal's API through the node.

Please don't access other people's data, disrupt a service, or keep data you came across while
testing. Test against your own installation ([README.md](README.md)).

## Supported versions

The lab node is in a public beta, together with the portal. Fixes go into `main`, and there are no
maintained older versions yet. A node runs work only for a portal that speaks its protocol version
(`NODE_PROTOCOL` in `src/protocol/node-protocol.ts`): update the portal first, then the nodes.

## Running your own nodes

Whoever runs a node is responsible for its server and updates:

- Keep it on the latest `main` (`git pull --ff-only`, then `sudo ./install.sh`).
- Keep the node in a private network with the portal, and open nothing on it to the internet that
  the installation doesn't open itself.
- Keep `/etc/academy/lab-agent.env` (the node's token) out of any repository and backup that others
  can read.
