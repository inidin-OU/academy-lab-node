// The line limit for shell, Python, SQL and CSS (scripts/lines-check.mjs, portal ADR 0570) on made-up texts and files.
// The same test, byte for byte, is in every repository of the academy: it finds the repository's root itself.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/** The repository's root: the nearest folder above this test that holds scripts/lines-check.mjs. */
function findRoot(dir: string): string {
  if (existsSync(join(dir, "scripts", "lines-check.mjs"))) return dir;
  const up = dirname(dir);
  if (up === dir) throw new Error("no scripts/lines-check.mjs above this test");
  return findRoot(up);
}

const root = findRoot(dirname(fileURLToPath(import.meta.url)));
const check = await import(pathToFileURL(join(root, "scripts", "lines-check.mjs")).href);

/** A text of `n` code lines in the given syntax. */
const code = (n: number, line: string) => Array.from({ length: n }, () => line).join("\n") + "\n";

describe("which files the line limit reads", () => {
  it("knows shell, Python, SQL and CSS by their extension", () => {
    expect(["a.sh", "b.bash", "c.py", "d.sql", "e.css", "f.module.css"].map(check.kindOf)).toEqual([
      "hash",
      "hash",
      "hash",
      "sql",
      "css",
      "css",
    ]);
    expect(["a.ts", "b.mjs", "Dockerfile", "deploy/academy-network", "c.json"].map(check.kindOf)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it("leaves out migrations, fixtures, the schema snapshot, reports and installed or built files", () => {
    for (const file of [
      "apps/api/migrations/0353_own_privacy_policy.sql",
      "db/migrations/0001_init.sql",
      "apps/api/test/fixtures/big.sql",
      "db/core-schema.sql",
      "reports/Rechte-Matrix 2026-11/work/mig-portal/0359.sql",
      "node_modules/x/y.css",
      "apps/web/.next/static/chunks/a.css",
      "apps/web/dist/app.css",
    ])
      expect(check.excluded(file), file).toBe(true);
    for (const file of ["install.sh", "deploy/update.sh", "apps/api/test/console-tickets.sql", "apps/web/src/a.css"])
      expect(check.excluded(file), file).toBe(false);
  });
});

describe("what counts as a line", () => {
  it("skips blank lines and # comments in shell and Python, the #! line too", () => {
    expect(
      check.countLines('#!/usr/bin/env bash\n# what it does\n\nset -e\n  # indented\necho "a # b"\n', "hash"),
    ).toBe(2);
  });

  it("skips -- and /* */ comments in SQL, also over several lines and after code", () => {
    const sql = "-- head\n/* one\n   two */\nselect 1; -- why\n/* a */ select 2;\n\n/* b\n*/\n";
    expect(check.countLines(sql, "sql")).toBe(2);
  });

  it("skips /* */ comments in CSS, also over several lines", () => {
    const css = "/*\n * header\n */\n.a {\n  color: red; /* why */\n}\n\n/* end */\n";
    expect(check.countLines(css, "css")).toBe(3);
  });

  it("does not read -- as a comment in CSS", () => {
    expect(check.countLines(".a {\n  --gap: 4px;\n}\n", "css")).toBe(3);
  });

  it("counts Windows line ends like LF", () => {
    expect(check.countLines("a=1\r\n\r\nb=2\r\n", "hash")).toBe(2);
  });
});

describe("files past the limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "lines-check-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };

  it("passes a file of 500 counted lines however many comments it has, and fails one of 501", () => {
    put("ok.sh", "# head\n" + code(500, "echo a") + "# tail\n".repeat(50));
    put("long.sql", code(501, "select 1;"));
    put("long.css", "/* only comments */\n".repeat(900));
    expect(check.pastLimit(dir, ["ok.sh", "long.sql", "long.css"])).toEqual([{ file: "long.sql", lines: 501 }]);
  });

  it("skips a listed file that is not there", () => {
    expect(check.pastLimit(dir, ["gone.sh"])).toEqual([]);
  });

  it("holds the limit at 500", () => {
    expect(check.LIMIT).toBe(500);
  });
});
