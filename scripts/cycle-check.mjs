#!/usr/bin/env node
// The cycle check (portal ADR 0567): no module imports itself through others. oxlint's import/no-cycle
// (.oxlintrc.cycle.json) finds each import that closes a circle; type-only imports are left out, since
// they vanish when the code is built. The circles that were there when the check came are in
// cycle-baseline.json and may only shrink.
//
//   node scripts/cycle-check.mjs            check (part of `pnpm lint`, so CI runs it)
//   node scripts/cycle-check.mjs --update   lower the baseline (main's nightly run does, ADR 0539)
//
// A new circle fails, and so does a listed one whose import line the branch changed.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCheck } from "./quality/ratchet.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The module an import that closes a circle reads, from oxlint's note (`╭──▶ ./look (…)`). */
export const importedModule = (note) => /▶\s*(\S+)/.exec(note)?.[1] ?? null;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  process.exit(
    runCheck({
      name: "cycle check",
      root,
      config: ".oxlintrc.cycle.json",
      baseline: "cycle-baseline.json",
      keyOf: (d) => importedModule(d.note),
      hints: {
        "import/no-cycle":
          "move what both files need into a third module that both import, or import only types (`import type`).",
      },
    }),
  );
