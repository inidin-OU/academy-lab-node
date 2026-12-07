import { describe, expect, it } from "vitest";
import { LAB_FILE_NAME, labPhpDocroot } from "../src/protocol/lab.js";
import {
  CONTAINER_LANGUAGES,
  ContainerSandbox,
  PHP_HTTP_CLIENT,
  dockerRunArgs,
  httpCommand,
  parseHttpReport,
} from "../src/sandbox/container-sandbox.js";
import { checkRunFiles } from "../src/sandbox/sandbox.js";
import { packTar, unpackTar } from "../src/sandbox/tar.js";

// The real thing needs docker with gVisor and the lab images (deploy/install-gvisor.sh, images the node built); CI has neither.
const sandbox = new ContainerSandbox();
const available = await sandbox.languages();

describe("container sandbox", () => {
  it("packs and unpacks files as tar", () => {
    const files = unpackTar(packTar({ "main.go": "package main\n", ".stdin": "", "big.txt": "x".repeat(1300) }));
    expect([...files.keys()]).toEqual(["main.go", ".stdin", "big.txt"]);
    expect(files.get("main.go")!.toString()).toBe("package main\n");
    expect(files.get(".stdin")!.length).toBe(0);
    expect(files.get("big.txt")!.length).toBe(1300);
    expect(() => packTar({ "../escape": "" })).toThrow();
  });

  it("packs files in folders with their folders first", () => {
    const archive = packTar({
      "public/index.php": "<?php echo 1;",
      "src/db/schema.sql": "create table t (n int);",
      "index.php": "",
    });
    const names: string[] = [];
    for (let at = 0; at + 512 <= archive.length;) {
      const head = archive.subarray(at, at + 512);
      if (head.every((b) => b === 0)) break;
      names.push(head.toString("utf8", 0, 100).replace(/\0.*$/s, "") + ":" + String.fromCharCode(head[156]!));
      const size = parseInt(head.toString("ascii", 124, 136).replace(/\0.*$/s, "").trim() || "0", 8);
      at += 512 + Math.ceil(size / 512) * 512;
    }
    expect(names).toEqual([
      "public/:5",
      "src/:5",
      "src/db/:5",
      "public/index.php:0",
      "src/db/schema.sql:0",
      "index.php:0",
    ]);
    expect([...unpackTar(archive).keys()]).toEqual(["public/index.php", "src/db/schema.sql", "index.php"]);
    for (const bad of ["a/../b", "../a", "./a", "a//b", "/a", "a/", "a/./b", "x".repeat(100)])
      expect(() => packTar({ [bad]: "" }), bad).toThrow();
  });

  it("takes a project's names with up to three folders, never one that leaves it", () => {
    for (const ok of [
      "index.php",
      "public/index.php",
      "src/Model/User.php",
      "a/b/c/d.txt",
      "lib/text.py",
      // A configuration file's dot (the portal's ADR 0505).
      "a/.env",
      ".htaccess",
      ".gitignore",
      ".vscode/settings.json",
      ".github/workflows/build.yml",
    ])
      expect(LAB_FILE_NAME.test(ok), ok).toBe(true);
    for (const bad of [
      "../x",
      "a/../b",
      ".",
      "..env",
      // The sandbox's own: the session's history, data and home, a run's input and results.
      ".git/config",
      "a/.git/hooks/pre-commit",
      ".data/x",
      ".home/.bashrc",
      ".venv/bin/python",
      ".stdin",
      ".report",
      ".exit",
      ".o",
      ".e",
      "/a",
      "a/",
      "a//b",
      "a/b/c/d/e.txt",
      "a b.php",
      `${"x".repeat(60)}/${"y".repeat(60)}`,
    ])
      expect(LAB_FILE_NAME.test(bad), bad).toBe(false);
    expect(() =>
      checkRunFiles({ language: "python", code: "", files: { "lib/text.py": "" }, timeoutMs: 1000 }),
    ).not.toThrow();
    expect(() => checkRunFiles({ language: "python", code: "", files: { "tmp/x.py": "" }, timeoutMs: 1000 })).toThrow();
    expect(labPhpDocroot({ "index.php": "" })).toBe(".");
    expect(labPhpDocroot({ "index.php": "", "public/index.php": "" })).toBe("public");
  });

  it("serves a PHP project's pages on the run's own loopback and reads the answers apart from its output", () => {
    const command = httpCommand(CONTAINER_LANGUAGES.php.server!("public"));
    expect(command).toContain("-S 127.0.0.1:8080 -t public");
    expect(command).toContain("php .client.php");
    expect(PHP_HTTP_CLIENT).toContain("php://fd/3");
    expect(PHP_HTTP_CLIENT).toContain("strlen($body) > 200000");
    const args = dockerRunArgs({
      name: "academy-lab-x",
      runtime: "runsc",
      image: "academy-lab/php:latest",
      spec: CONTAINER_LANGUAGES.php,
      timeoutMs: 15000,
      command,
    });
    expect(args).toEqual(expect.arrayContaining(["--network=none", "--user=65534:65534", "--memory=512m"]));
    const answer = {
      method: "GET",
      path: "/",
      status: 200,
      contentType: "text/html; charset=UTF-8",
      location: "",
      body: "<h1>42</h1>",
    };
    expect(parseHttpReport(Buffer.from(JSON.stringify([answer])))).toEqual([answer]);
    expect(parseHttpReport(Buffer.from("not json"))).toEqual([]);
    expect(parseHttpReport(undefined)).toEqual([]);
  });

  it.skipIf(!available.includes("php"))(
    "answers a PHP project's pages with a session and SQLite in one run",
    async () => {
      const files = {
        "public/index.php":
          '<?php\nsession_start();\nrequire __DIR__ . "/../src/db.php";\nif ($_SERVER["REQUEST_METHOD"] === "POST") { add($_POST["name"]); $_SESSION["by"] = $_POST["name"]; header("Location: /"); exit; }\necho "<h1>" . implode(",", names()) . "</h1><p>" . ($_SESSION["by"] ?? "-") . "</p>";\n',
        "src/db.php":
          '<?php\nfunction db(): PDO { $db = new PDO("sqlite:" . __DIR__ . "/../app.db"); $db->exec("create table if not exists n (name text)"); return $db; }\nfunction add(string $name): void { db()->prepare("insert into n values (?)")->execute([$name]); }\nfunction names(): array { return db()->query("select name from n")->fetchAll(PDO::FETCH_COLUMN); }\n',
      };
      const result = await sandbox.execute({
        language: "php",
        code: "<?php echo 'cli';",
        entry: "index.php",
        files,
        timeoutMs: 15000,
        http: [
          { method: "POST", path: "/", form: { name: "Ada" } },
          { method: "GET", path: "/" },
        ],
      });
      expect(result.http, result.stderr).toMatchObject([
        { method: "POST", status: 302, location: "/" },
        { method: "GET", status: 200, body: "<h1>Ada</h1><p>Ada</p>" },
      ]);
      const cli = await sandbox.execute({
        language: "php",
        code: "<?php echo strtoupper(trim(fgets(STDIN)));",
        stdin: "hallo\n",
        timeoutMs: 5000,
      });
      expect(cli).toMatchObject({ stdout: "HALLO", exitCode: 0 });
    },
  );

  it("runs every container without network, privileges or the server's files", () => {
    const args = dockerRunArgs({
      name: "academy-lab-x",
      runtime: "runsc",
      image: "academy-lab/java:latest",
      spec: CONTAINER_LANGUAGES.java,
      timeoutMs: 9000,
      command: CONTAINER_LANGUAGES.java.run("Main.java"),
    });
    expect(args).toEqual(
      expect.arrayContaining([
        "--runtime=runsc",
        "--network=none",
        "--user=65534:65534",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=256",
        "--memory=768m",
        "--pull=never",
      ]),
    );
    expect(
      args.some(
        (a) => a.startsWith("-v") || a.startsWith("--volume") || a.startsWith("--mount") || a === "--privileged",
      ),
    ).toBe(false);
    expect(args.slice(-2)).toEqual(["9.0", CONTAINER_LANGUAGES.java.run("Main.java")]);
  });

  it.skipIf(!available.includes("python"))("runs Python in gVisor with standard input and no network", async () => {
    const code =
      "import socket\nprint(input().upper())\ntry:\n    socket.create_connection(('1.1.1.1', 53), timeout=1)\n    print('net open')\nexcept OSError:\n    print('net blocked')\n";
    const result = await sandbox.execute({ language: "python", code, stdin: "hi\n", timeoutMs: 5000 });
    expect(result).toMatchObject({ stdout: "HI\nnet blocked\n", exitCode: 0, timedOut: false });
    const spin = await sandbox.execute({ language: "python", code: "while True: pass", timeoutMs: 1000 });
    expect(spin.timedOut).toBe(true);
  });

  it.skipIf(!available.includes("python"))("gives a program a terminal to answer its questions in", async () => {
    const session = await sandbox.terminal({
      language: "python",
      code: "name = input('Name? ')\nprint('Hi ' + name)\n",
      entry: "main.py",
      files: {},
      cols: 80,
      rows: 24,
      maxMs: 15000,
    });
    let out = "";
    session.onData((b) => (out += b.toString()));
    await expect.poll(() => out, { timeout: 10_000 }).toContain("Name?");
    session.input("Ada\r");
    expect(await session.done).toBe(0);
    expect(out).toContain("Hi Ada");
  });

  it.skipIf(!available.includes("go"))("compiles and runs Go", async () => {
    const result = await sandbox.execute({
      language: "go",
      code: 'package main\nimport "fmt"\nfunc main() { var n int; fmt.Scan(&n); fmt.Println(n * 2) }\n',
      stdin: "21",
      timeoutMs: 5000,
    });
    expect(result).toMatchObject({ stdout: "42\n", exitCode: 0 });
  });

  it.skipIf(!available.includes("java"))("runs Java from source", async () => {
    const result = await sandbox.execute({
      language: "java",
      code: 'public class Main { public static void main(String[] a) { System.out.println("ok"); } }\n',
      timeoutMs: 5000,
    });
    expect(result).toMatchObject({ stdout: "ok\n", exitCode: 0 });
  });

  it.skipIf(!available.includes("powershell"))("runs PowerShell", async () => {
    const result = await sandbox.execute({
      language: "powershell",
      code: '$x = 1..3 | ForEach-Object { $_ * 2 }\nWrite-Output ($x -join ",")\n',
      timeoutMs: 5000,
    });
    expect(result).toMatchObject({ stdout: "2,4,6\n", exitCode: 0 });
  });

  it.skipIf(!available.includes("cobol"))("compiles and runs COBOL, with a copybook and standard input", async () => {
    const program = [
      "       IDENTIFICATION DIVISION.",
      "       PROGRAM-ID. LAGER.",
      "       DATA DIVISION.",
      "       WORKING-STORAGE SECTION.",
      "       COPY BESTAND.",
      "       PROCEDURE DIVISION.",
      "           ACCEPT WS-NAME",
      '           DISPLAY "Hallo, " FUNCTION TRIM(WS-NAME) "!"',
      "           STOP RUN.",
      "",
    ].join("\n");
    const result = await sandbox.execute({
      language: "cobol",
      code: program,
      files: { "BESTAND.cpy": "       01 WS-NAME PIC X(20).\n" },
      stdin: "Ada\n",
      timeoutMs: 5000,
    });
    expect(result).toMatchObject({ stdout: "Hallo, Ada!\n", stderr: "", exitCode: 0 });
  });

  it.skipIf(!available.includes("cobol"))("ends a COBOL run that does not compile, before anything runs", async () => {
    const result = await sandbox.execute({
      language: "cobol",
      code: "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. KAPUTT.\n       PROCEDURE DIVISION.\n           MOVE.\n",
      timeoutMs: 5000,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toBe("");
  });
});

describe("the languages' commands", () => {
  it("compile COBOL to a program under /tmp and run it only when the compiler succeeded", () => {
    const command = CONTAINER_LANGUAGES.cobol.run("main.cob");
    expect(command).toMatch(/^cobc -x .*-o \/tmp\/lab-program main\.cob && \{ \/tmp\/lab-program /);
    // The program's exit code is the run's, and its standard error stays but for libcob's libxml line.
    expect(command).toContain("s=$?;");
    expect(command).toMatch(
      /grep -v '\^Warning: program compiled against libxml ' \/tmp\/lab-stderr >&2; exit \$s; \}$/,
    );
    expect(CONTAINER_LANGUAGES.cobol.startupMs).toBeGreaterThan(0);
  });
});
