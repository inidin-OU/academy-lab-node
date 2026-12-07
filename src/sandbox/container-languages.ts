/**
 * The lab languages of the container sandbox (container-sandbox.ts): the file each saves the learner's code to, how
 * it runs it and its unit-test harness, its memory, start-up allowance and environment. Data only, kept apart from
 * the code that starts the containers.
 */
import type { LabLanguage } from "../protocol/lab.js";
import { COBOL } from "./cobol.js";
import type { LanguageSpec } from "./language-spec.js";
import { JS_HARNESS, PY_HARNESS } from "./sandbox.js";

const NODE = "node --max-old-space-size=256 --v8-pool-size=2 --disallow-code-generation-from-strings";

/** How the container sandbox runs each lab language; COBOL has a file of its own (cobol.ts). */
export const CONTAINER_LANGUAGES: Record<LabLanguage, LanguageSpec> = {
  python: {
    file: "solution.py",
    // Not -I: a project's other files are importable from its folder.
    run: (entry) => `python3 -B -E -s ${entry}`,
    harness: { file: "harness.py", source: PY_HARNESS, run: "python3 -I -B harness.py", testsFile: "tests.py" },
    memoryMb: 512,
    startupMs: 0,
    env: { PYTHONIOENCODING: "utf-8" },
  },
  javascript: {
    file: "solution.js",
    run: (entry) => `${NODE} ${entry}`,
    harness: { file: "harness.js", source: JS_HARNESS, run: `${NODE} harness.js`, testsFile: "tests.js" },
    memoryMb: 512,
    startupMs: 0,
  },
  go: {
    file: "main.go",
    // Every Go file of the project belongs to package main.
    run: () => "go run $(ls *.go | grep -v _test.go)",
    memoryMb: 1024,
    startupMs: 8000,
    // The image holds a warm build cache of the standard library; writes to it stay in the container.
    env: {
      GOCACHE: "/opt/go-cache",
      GOPATH: "/tmp/go",
      GOTOOLCHAIN: "local",
      GOPROXY: "off",
      GOFLAGS: "-buildvcs=false",
      CGO_ENABLED: "0",
      GOMAXPROCS: "2",
    },
  },
  java: {
    file: "Main.java",
    // The source launcher compiles in memory and runs the first class of the file.
    run: (entry) =>
      `java -XX:ActiveProcessorCount=1 -XX:+UseSerialGC -XX:TieredStopAtLevel=1 -XX:-UsePerfData -Xmx256m -Dfile.encoding=UTF-8 -Dstdout.encoding=UTF-8 ${entry}`,
    memoryMb: 768,
    startupMs: 4000,
  },
  powershell: {
    file: "solution.ps1",
    run: (entry) => `pwsh -NoLogo -NoProfile -NonInteractive -File ${entry}`,
    // Read-Host needs PowerShell's interactive mode.
    terminal: (entry) => `pwsh -NoLogo -NoProfile -File ${entry}`,
    memoryMb: 768,
    startupMs: 4000,
    env: {
      POWERSHELL_TELEMETRY_OPTOUT: "1",
      POWERSHELL_UPDATECHECK: "Off",
      DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      DOTNET_NOLOGO: "1",
      DOTNET_PROCESSOR_COUNT: "1",
    },
  },
  php: {
    file: "solution.php",
    // Errors go to standard error (the image's lab.ini), so input/output tests compare only what the program prints.
    run: (entry) => `php ${entry}`,
    // In the page, as PHP's development server shows them, and in its log.
    server: (docroot) => `php -d display_errors=1 -d log_errors=1 -S 127.0.0.1:8080 -t ${docroot}`,
    memoryMb: 512,
    startupMs: 0,
  },
  cobol: COBOL,
};
