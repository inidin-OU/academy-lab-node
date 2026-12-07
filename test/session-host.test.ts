import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DockerSessionHost } from "../src/sandbox/session-host.js";
import { unpackTar } from "../src/sandbox/tar.js";

/**
 * A session's saved state (the portal's ADR 0187) with Git in the session (ADR 0195): read from the
 * session's working folder on the node, without docker (no service to dump).
 */

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Lea", "-c", "user.email=lea@example.test", "-c", "safe.directory=*", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();

describe("a session's saved state with Git", () => {
  it("keeps the working folder's .git, so local commits outlive stopping", async () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    const root = mkdtempSync(join(tmpdir(), "academy-state-git-"));
    const work = join(root, id, "workspace");
    mkdirSync(work, { recursive: true });
    git(root, "init", "-q", "-b", "main", work);
    writeFileSync(join(work, "index.php"), "<?php\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "Local only");
    const host = new DockerSessionHost({ root });
    const names = [...unpackTar(gunzipSync(await host.saveState(id, [])))].map(([name]) => name);
    expect(names).toEqual(expect.arrayContaining(["HEAD", "config"].map((n) => `.git/${n}`)));
    expect(names.some((n) => n.startsWith(".git/objects/"))).toBe(true);
    // Text files stay with the project, not in the state.
    expect(names).not.toContain("index.php");
    rmSync(root, { recursive: true, force: true });
  });
});
