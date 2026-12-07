// Checks that every production dependency's licence can be combined with AGPLv3 (the portal's ADR 0178).
// Usage: pnpm licences:check   (after pnpm install; exits 1 on a licence not allowed below)
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Licences whose code may ship with AGPL-3.0-only code. */
export const ALLOWED = new Set([
  "MIT",
  "MIT-0",
  "ISC",
  "0BSD",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "Zlib",
  "BlueOak-1.0.0",
  "Unlicense",
  "CC0-1.0",
  "Python-2.0",
  "MPL-2.0",
  "LGPL-2.1-only",
  "LGPL-2.1-or-later",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  // Fonts and data, not code.
  "OFL-1.1",
  "CC-BY-4.0",
]);

/** Packages checked by hand: what their licence is, and why they may ship (none yet). */
export const CHECKED = {};

/** Whether an SPDX expression such as "(MIT OR GPL-3.0-or-later)" or "Apache-2.0 AND LGPL-3.0-or-later" is allowed. */
export function allowed(expression) {
  const e = expression.trim().replace(/^\((.*)\)$/, "$1");
  if (e.includes(" OR ")) return e.split(" OR ").some(allowed);
  if (e.includes(" AND ")) return e.split(" AND ").every(allowed);
  return ALLOWED.has(e);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  // Run as a pnpm script, the pnpm that started it; else the one on the path.
  const pnpm = process.env.npm_execpath ? [process.execPath, [process.env.npm_execpath]] : ["pnpm", []];
  const list = JSON.parse(
    execFileSync(pnpm[0], [...pnpm[1], "licenses", "list", "--prod", "--json"], {
      encoding: "utf8",
      maxBuffer: 64 << 20,
    }),
  );
  const refused = [];
  let count = 0;
  for (const [licence, packages] of Object.entries(list)) {
    for (const p of packages) {
      count++;
      if (!allowed(licence) && !(p.name in CHECKED)) refused.push(`${p.name}@${p.versions.join(",")}: ${licence}`);
    }
  }
  if (refused.length) {
    console.error(`Licences not allowed with AGPLv3 (scripts/licence-check.mjs, ADR 0178):\n  ${refused.join("\n  ")}`);
    process.exit(1);
  }
  console.log(
    `${count} production dependencies, all licences allowed (${Object.keys(CHECKED).length} checked by hand).`,
  );
}
