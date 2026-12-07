# Contributing to the lab node

Thank you for helping. The lab node is in a public **beta**, together with the portal. Bug reports,
fixes and documentation are the most welcome contributions right now. For a larger change, open an
issue first so we can agree on the approach before you build it.

## Licence of contributions

The lab node is licensed under the [GNU AGPLv3](LICENSE) (`AGPL-3.0-only`). Contributions are
accepted under the same licence: what you contribute is licensed to everyone under AGPL-3.0-only,
as the rest of the code is. There is no contributor licence agreement and no separate commercial
licence.

Sign off every commit to confirm you may contribute it under that licence
([Developer Certificate of Origin](https://developercertificate.org/)):

```bash
git commit -s -m "What the change does"
```

Only contribute code you wrote yourself, or code whose licence allows it to be included here.
Every production dependency must have a licence that can be combined with AGPLv3:
`pnpm licences:check` checks them, and CI runs it.

## Setting up and checking

You need Node.js (the version in `.nvmrc`) and pnpm (the version `packageManager` names in
`package.json`). Then `pnpm install`. A pull request must pass `pnpm format:check`, `pnpm lint`,
`pnpm scripts:check`, `pnpm typecheck`, `pnpm test` and `pnpm build`. `bash scripts/pre-push-check.sh --full` runs them as CI does.

## Agreed versions

Node, pnpm, every container image and every pinned tool are in `versions.json`: Node exactly as `.nvmrc`, pnpm as
`packageManager` in `package.json`, each image by its digest (the versions bench, the portal's ADR 0525). CI's step
**Versions are the agreed ones** (`node scripts/versions-check.mjs`) fails on anything that floats (a major only, a
tag without a digest, `:latest`) or differs from the list. A version changes only after the owner approved it, in a
pull request of its own:

1. Try it in a candidate run: start CI by hand (workflow_dispatch) with the input `candidate`, for example
   `{"node": "26.15.0"}` or `{"images": ["caddy:2.12@sha256:…"]}`. The run's working copy takes it, nothing is
   committed, and its last step, **Candidate report**, says how the run went.
2. Show the owner the report. With the approval, change `versions.json` and the files it names in one pull request.

Node is one version everywhere (ADR 0005): CI and development take `.nvmrc`, and `install.sh` lays out the same
version for the agent on a node's first installation (`deploy/node-release.env`, the pin "node install.sh lays out for the agent"). Raising it is a
version change like any other: a candidate run, then the owner's approval, then one pull request with
`versions.json`, `.nvmrc` and `deploy/node-release.env` (`scripts/pin-node.sh <version>`).

Before a push, `bash scripts/pre-push-check.sh` checks the change with the agreed Node and pnpm and prints the report
the push is agreed with (a: the newest main is in, b: the kinds of change, c: format, lint, typecheck, versions,
migrations, d: dependencies, e: the tests of the change: changed or new test files and those next to, importing or
naming a changed file). One test run per change (the portal's ADR 0539): the pull request's CI runs the rest, a push
to main only builds, lints and typechecks, and every night main runs all tests. `--full` runs CI's steps here. What
runs for which change is in `scripts/pre-push.conf`.

## The rules of the lab node

- **Learners' code is untrusted.** It runs only in a container under gVisor, without network. A
  change must never give a run or a session more than it has now: no network, no host paths, no
  extra privileges.
- **The protocol is copied, not shared** (ADR 0001).
  `src/protocol/node-protocol.ts` is the same file as the portal's `apps/api/src/labs/node-protocol.ts`.
  A change the other side must follow raises `NODE_PROTOCOL` in both repositories.
- **The node fetches nothing at run time** from the portal or elsewhere: it is updated from its
  checkout.

## How the code is written

Read the neighbouring code first, and write it the same way: its naming, comment density and idiom.
Prettier formats the code at 120 characters a line (`.prettierrc.json`), Oxlint checks it
(`.oxlintrc.json`), and `pnpm lint` also checks the size limits (`.oxlintrc.size.json`,
`size-baseline.json`, which may only shrink), and through `scripts/lines-check.mjs` (portal ADR 0570) it holds
every `.sh`, `.bash`, `.py`, `.sql` and `.css` file to 500 lines without blank lines and comments, with no baseline:
a file past it is split by topic into parts it loads. An exception names its reason:
`// oxlint-disable-next-line <rule> -- <why>`. Commit messages say in a full sentence what the
change does for the people using it.

A test checks behaviour, not the wording of Node or a library, and it uses no real clock (the portal's
ADR 0518 and 0532). `pnpm lint` runs two checks for that, the same as the portal's, the console's, the
site's and the fleet's:

- `scripts/clock-check.mjs`: a test that takes the year, month, day or hour of the real clock fails unless
  its file fixes the time or the line says why (`// fixed clock: <why>`).
- `scripts/wording-check.mjs`: a line that checks a message with the words of Node, OpenSSL or Postgres
  ("socket hang up", "ECONNRESET", "permission denied" …) fails; check `err.code` instead, or say why the
  words are right (`// own words: <why>`).
- `scripts/workflow-keys.mjs` (the portal's ADR 0531): a key written twice in one mapping of a workflow
  file fails (YAML parsers differ there; one drops a block without a word).

`clock-baseline.json` and `wording-baseline.json` are empty and may only stay so.

## Reporting security issues

Please don't open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
