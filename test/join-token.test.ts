import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * A tunnel node's join token (./install.sh --tunnel lj_…): taken only when it is one, a placeholder from
 * an answers file counts as none. Run in bash on install.sh's own function (moved from the portal's
 * deploy-installer-roles test, ADR 0001).
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const bash =
  process.platform === "win32" && existsSync("C:/Program Files/Git/bin/bash.exe")
    ? "C:/Program Files/Git/bin/bash.exe"
    : "bash";
const install = readFileSync(join(root, "install.sh"), "utf8").replace(/\r\n/g, "\n");
const fn = /^join_token\(\) \{\n[\s\S]*?\n\}\n/m.exec(install)![0];
const file = join(mkdtempSync(join(tmpdir(), "join-token-")), "fn.sh");
writeFileSync(file, `warn() { printf '!! %s\\n' "$*" >&2; }\nfail() { printf '!! %s\\n' "$*" >&2; exit 1; }\n${fn}`);

const joinToken = (value: string) =>
  spawnSync(
    bash,
    ["-c", '. "$0"; LAB_JOIN_TOKEN="$1"; join_token; echo "token=$LAB_JOIN_TOKEN"', file.replace(/\\/g, "/"), value],
    { encoding: "utf8", input: "" },
  );

describe("install.sh --tunnel: the join token", () => {
  it("takes a real join token and counts a placeholder as none", () => {
    const real = `lj_${"A".repeat(40)}x-_`;
    expect(joinToken(real).stdout).toContain(`token=${real}`);
    for (const placeholder of ["lj_…", "<Token>", "lj_abc"]) {
      const r = joinToken(placeholder);
      // Without a terminal it can't ask: it says why, instead of "starts with lj_" for a placeholder that does.
      expect(r.status, placeholder).not.toBe(0);
      expect(r.stderr, placeholder).toContain("no join token (a placeholder?): asking for it");
      expect(r.stderr, placeholder).toContain("LAB_JOIN_TOKEN is needed");
    }
  });
});
