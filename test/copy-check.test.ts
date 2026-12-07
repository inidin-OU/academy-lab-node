// The copy guard (scripts/copy-check.mjs, portal ADR 0568) on this repository's own lists and on made-up files.
// The same test, byte for byte, is in every repository of the academy: it finds the repository's root itself.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/** The repository's root: the nearest folder above this test that holds scripts/copy-check.mjs. */
function findRoot(dir: string): string {
  if (existsSync(join(dir, "scripts", "copy-check.mjs"))) return dir;
  const up = dirname(dir);
  if (up === dir) throw new Error("no scripts/copy-check.mjs above this test");
  return findRoot(up);
}

const root = findRoot(dirname(fileURLToPath(import.meta.url)));
const guard = await import(pathToFileURL(join(root, "scripts", "copy-check.mjs")).href);
const read = (file: string) =>
  existsSync(join(root, file)) ? JSON.parse(readFileSync(join(root, file), "utf8")) : null;
/** This repository's copies (a copying repository) or originals (the portal); the other one is null. */
const copies = read("copies.json") as { repository: string; copies: { file: string; from: string }[] } | null;
const originals = read("copied-to.json") as { file: string; copies: string[] }[] | null;

/** Made-up file texts, read by name the way the guard reads a checkout. */
const files = (texts: Record<string, string | null>) => (file: string) =>
  texts[file] === null || texts[file] === undefined ? null : Buffer.from(texts[file]);
const A = "export const a = 1;\n";
const B = "export const b = 2;\n";

describe.runIf(copies)("this repository's copies (copies.json)", () => {
  it("are the portal's text as taken, and the guard and its test are among them", () => {
    expect(guard.stale(copies!.copies)).toEqual([]);
    const from = copies!.copies.map((c) => c.from);
    expect(from).toContain("scripts/copy-check.mjs");
    expect(from).toContain("apps/api/test/copy-check.test.ts");
  });
});

describe.runIf(originals)("the portal's originals (copied-to.json)", () => {
  it("are as their copies were taken, each with at least one copy, each named once", () => {
    expect(guard.moved(originals)).toEqual([]);
    expect(originals!.filter((o) => o.copies.length === 0)).toEqual([]);
    expect(new Set(originals!.map((o) => o.file)).size).toBe(originals!.length);
  });

  it("list the guard and its test for every repository that copies", () => {
    const repos = guard.repositoriesOf(originals);
    for (const file of ["scripts/copy-check.mjs", "apps/api/test/copy-check.test.ts"]) {
      const named = originals!.find((o) => o.file === file)!.copies.map((c) => guard.splitCopy(c).repo);
      expect([...named].sort()).toEqual([...repos].sort());
    }
  });
});

describe("the guard's rules", () => {
  it("finds a copy changed here alone or gone, and reads CRLF as LF", () => {
    const list = [{ file: "x.ts", from: "x.ts", sha256: guard.sha256(Buffer.from(A)) }];
    expect(guard.stale(list, files({ "x.ts": A }))).toEqual([]);
    expect(guard.stale(list, files({ "x.ts": A.replaceAll("\n", "\r\n") }))).toEqual([]);
    expect(guard.stale(list, files({ "x.ts": A + B }))).toEqual(list);
    expect(guard.stale(list, files({ "x.ts": null }))).toEqual(list);
  });

  it("finds a changed original, records it, and names the repositories that must take it over", () => {
    const list = [
      { file: "a.ts", sha256: guard.sha256(Buffer.from(A)), copies: ["console:a.ts", "site:lib/a.ts"] },
      { file: "b.ts", sha256: guard.sha256(Buffer.from(B)), copies: ["fleet:b.ts", "console:b.ts"] },
    ];
    const now = files({ "a.ts": A + B, "b.ts": B });
    expect(guard.moved(list, now)).toEqual([list[0]]);
    expect(guard.repositoriesOf(guard.moved(list, now))).toEqual(["console", "site"]);
    const { originals: next, changed } = guard.record(list, now);
    expect(changed).toEqual([list[0]]);
    expect(guard.moved(next, now)).toEqual([]);
    expect(next[1]).toBe(list[1]);
  });

  it("takes over what the portal lists for this repository and says what it lists alone", () => {
    const portal = [
      { file: "a.ts", sha256: "", copies: ["console:src/a.ts", "site:a.ts"] },
      { file: "b.ts", sha256: "", copies: ["console:b.ts"] },
    ];
    const here = {
      repository: "console",
      copies: [
        { file: "src/a.ts", from: "a.ts", sha256: guard.sha256(Buffer.from(A)) },
        { file: "old.ts", from: "old.ts", sha256: "x" },
      ],
    };
    const result = guard.takeOver(here, portal, files({ "a.ts": A, "b.ts": B }), files({ "src/a.ts": A }));
    expect(result.list).toEqual({
      repository: "console",
      copies: [
        { file: "src/a.ts", from: "a.ts", sha256: guard.sha256(Buffer.from(A)) },
        { file: "b.ts", from: "b.ts", sha256: guard.sha256(Buffer.from(B)) },
      ],
    });
    expect(result.writes.map((w: { file: string }) => w.file)).toEqual(["b.ts"]);
    expect(result.dropped).toEqual([here.copies[1]]);
  });

  it("creates missing destination directories when taking a copy from main", () => {
    const dir = mkdtempSync(join(tmpdir(), "academy-copy-check-"));
    try {
      const portal = join(dir, "portal");
      const target = join(dir, "target");
      mkdirSync(portal);
      mkdirSync(join(target, "scripts"), { recursive: true });
      const destination = "new/nested/source.ts";
      const digest = guard.sha256(Buffer.from(A));
      writeFileSync(join(portal, "source.ts"), A);
      writeFileSync(
        join(portal, "copied-to.json"),
        JSON.stringify([{ file: "source.ts", sha256: digest, copies: [`test:${destination}`] }]),
      );
      const git = (...args: string[]) => execFileSync("git", ["-C", portal, ...args], { stdio: "pipe" });
      git("init", "--quiet");
      git("add", "source.ts", "copied-to.json");
      git(
        "-c",
        "user.name=Copy Test",
        "-c",
        "user.email=copy@example.test",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "original",
      );
      git("update-ref", "refs/remotes/gitea/main", "HEAD");
      const command = join(target, "scripts", "copy-check.mjs");
      copyFileSync(join(root, "scripts", "copy-check.mjs"), command);
      writeFileSync(join(target, "copies.json"), JSON.stringify({ repository: "test", copies: [] }));
      execFileSync(process.execPath, [command, "--from", portal], { stdio: "pipe" });
      expect(readFileSync(join(target, destination), "utf8").replace(/\r\n/g, "\n")).toBe(A);
      expect(JSON.parse(readFileSync(join(target, "copies.json"), "utf8")).copies).toEqual([
        { file: destination, from: "source.ts", sha256: digest },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compares the portal's list with the other repositories': behind, missing, unknown", () => {
    const portal = [{ file: "a.ts", sha256: "new", copies: ["console:a.ts", "site:a.ts", "fleet:a.ts"] }];
    const lists = {
      console: { repository: "console", copies: [{ file: "a.ts", from: "a.ts", sha256: "new" }] },
      site: { repository: "site", copies: [{ file: "a.ts", from: "a.ts", sha256: "old" }] },
      fleet: { repository: "fleet", copies: [{ file: "z.ts", from: "z.ts", sha256: "z" }] },
    };
    expect(guard.compare(portal, lists)).toEqual({
      behind: [{ repo: "site", file: "a.ts", from: "a.ts" }],
      missing: [{ repo: "fleet", file: "a.ts", from: "a.ts" }],
      unknown: [{ repo: "fleet", file: "z.ts", from: "z.ts" }],
    });
  });

  it("writes its lists as Prettier does: a list of strings on one line where it fits in 120 columns", () => {
    const long = "x".repeat(60);
    const text = guard.toJson([
      { file: "a", copies: ["r:a", "s:a"] },
      { file: "b", copies: [`r:${long}`, `s:${long}`] },
    ]);
    expect(text).toContain('"copies": ["r:a", "s:a"]\n');
    expect(text).toContain(`"copies": [\n      "r:${long}",\n      "s:${long}"\n    ]`);
    expect(text.endsWith("]\n")).toBe(true);
    expect(JSON.parse(text)[1].copies).toEqual([`r:${long}`, `s:${long}`]);
  });
});
