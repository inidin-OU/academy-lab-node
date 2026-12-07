/** Defines the execution contract, supported run files and test-report harnesses used by lab sandboxes. */
import {
  LAB_FILE_NAME,
  type LabHttpRequest,
  type LabHttpResponse,
  type LabLanguage,
  type LabTestResult,
} from "../protocol/lab.js";

/** Describes the submitted program, project files, limits and optional tests for one sandbox run. */
export interface SandboxRequest {
  language: LabLanguage;
  code: string;
  /** Hidden tests; without them the code is just run. */
  tests?: string;
  /** Standard input of the program. */
  stdin?: string;
  /** The file name of `code` in a free run (a project's own name for it); unit tests always use the usual one. */
  entry?: string;
  /** A project's other files, beside the program. */
  files?: Record<string, string>;
  timeoutMs: number;
  /** Pages to request from the project's web server instead of running the program (PHP only, ADR 0177). */
  http?: LabHttpRequest[];
  /** The organisation the work belongs to: its own nodes run it when it has some (ADR 0182). */
  owner?: string | null;
  /** An environment's image instead of the language's (ADR 0183): `academy-env/<hash>:latest`. */
  image?: string;
  /** Free learners' code (ADR 0215): only nodes apart from the platform's own server take it. */
  remoteOnly?: boolean;
}

/** Reports output, exit status, timing, test results and HTTP responses from a sandbox run. */
export interface SandboxResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Per-test outcomes when tests were given; a harness failure yields one failed pseudo-test. */
  tests: LabTestResult[];
  /** The web server's answers, when pages were requested. */
  http?: LabHttpResponse[];
}

/** A program run in a terminal: a person types while it runs (ADR 0107). */
export interface TerminalRequest {
  language: LabLanguage;
  code: string;
  entry: string;
  files: Record<string, string>;
  cols: number;
  rows: number;
  maxMs: number;
  /** As for runs: the organisation whose nodes run it, when it has its own. */
  owner?: string | null;
  /** As for runs: an environment's image instead of the language's. */
  image?: string;
  /** As for runs: free learners' terminals only on remote nodes. */
  remoteOnly?: boolean;
}

/** Provides input, output notifications and termination for one running interactive program. */
export interface TerminalSession {
  /** Keystrokes for the program. */
  input(data: string): void;
  onData(listener: (chunk: Buffer) => void): void;
  /** Ends it at once. */
  kill(): void;
  /** The program's exit code once it has ended (null when it was killed). */
  done: Promise<number | null>;
}

/** An environment's image to build, and the smoke test it must pass (ADR 0183). */
export interface BuildRequest {
  hash: string;
  image: string;
  dockerfile: string;
  smoke: string[];
}

/** Returns the build success flag and the captured tail of build and smoke-test output. */
export interface BuildResult {
  ok: boolean;
  /** The end of the build's and the smoke test's output. */
  log: string;
}

/** Environment images are named by their hash. */
export const ENV_IMAGE_NAME = /^academy-env\/[0-9a-f]{16}:latest$/;

/** Defines execution, terminal and image operations available from a sandbox implementation. */
export interface Sandbox {
  /** The languages this sandbox can run right now. */
  languages(): Promise<LabLanguage[]>;
  /** Only container sandboxes build environment images. */
  build?(req: BuildRequest): Promise<BuildResult>;
  /** The environment images it has. */
  images?(): Promise<string[]>;
  /**
   * Drops the environment images whose hash isn't in `keep` (the portal's ADR 0517: those no course uses any
   * more); docker refuses one a container still uses, which goes at a later beat.
   */
  pruneEnvironments?(keep: string[]): Promise<void>;
  execute(req: SandboxRequest): Promise<SandboxResult>;
  /** Removes what runs left when the agent stopped mid-run (container sandboxes); the names removed. */
  removeLeftovers?(): Promise<string[]>;
  /** Only sandboxes that can give a program a terminal of its own have this. */
  terminal?(req: TerminalRequest): Promise<TerminalSession>;
}

/** Maximum output bytes returned per captured stream before appending the truncation notice. */
export const OUTPUT_LIMIT = 64 * 1024;

/** File names a run may use: a project's names (in folders), never the sandbox's own (.stdin, .report …), nothing a shell would read. */
export const RUN_FILE_NAME = LAB_FILE_NAME;
const RESERVED = new Set(["harness.py", "harness.js", "tests.py", "tests.js", "tmp"]);

/** Refuses names that could reach outside the run's folder, a shell, or the harness. */
export function checkRunFiles(req: SandboxRequest): void {
  for (const name of [...Object.keys(req.files ?? {}), ...(req.entry ? [req.entry] : [])]) {
    if (!RUN_FILE_NAME.test(name) || RESERVED.has(name) || RESERVED.has(name.split("/")[0]!))
      throw new Error(`unusable file name in a lab run: ${name}`);
  }
}

// The harness reports through file descriptor 3, a pipe owned by the runner, so
// what the learner's code prints cannot be mistaken for test results.
/** Loads a Python solution, runs its named tests and writes structured results to file descriptor three. */
export const PY_HARNESS = String.raw`
import json, os, sys, traceback
sys.path.insert(0, os.getcwd())
report = os.fdopen(3, "w")
results = []
try:
    import solution
except BaseException as e:
    report.write(json.dumps([{"name": "load solution", "passed": False, "message": "".join(traceback.format_exception_only(type(e), e)).strip()}]))
    report.close()
    sys.exit(1)
ns = {"__name__": "tests", "solution": solution}
exec(compile(open("tests.py").read(), "tests.py", "exec"), ns)
for name, fn in list(ns.items()):
    if not (name.startswith("test_") and callable(fn)):
        continue
    try:
        fn()
        results.append({"name": name, "passed": True, "message": ""})
    except AssertionError as e:
        results.append({"name": name, "passed": False, "message": str(e) or "assertion failed"})
    except BaseException as e:
        results.append({"name": name, "passed": False, "message": f"{type(e).__name__}: {e}"})
report.write(json.dumps(results))
report.close()
`;

/** Loads a JavaScript solution and reports each registered test on the dedicated result descriptor. */
export const JS_HARNESS = String.raw`
const fs = require("node:fs");
const tests = [];
globalThis.test = (name, fn) => tests.push({ name, fn });
globalThis.assert = require("node:assert/strict");
const done = (results, code = 0) => { fs.writeSync(3, JSON.stringify(results)); process.exitCode = code; };
let solution;
try {
  solution = require("./solution.js");
} catch (e) {
  done([{ name: "load solution", passed: false, message: String(e && e.message || e) }], 1);
  return;
}
globalThis.solution = solution;
require("./tests.js");
(async () => {
  const results = [];
  for (const t of tests) {
    try {
      await t.fn();
      results.push({ name: t.name, passed: true, message: "" });
    } catch (e) {
      results.push({ name: t.name, passed: false, message: String(e && e.message || e).slice(0, 2000) });
    }
  }
  done(results);
})();
`;

/** Returns the captured output prefix with a visible notice when it exceeded the byte limit. */
export function cap(chunks: Buffer[]): string {
  const all = Buffer.concat(chunks);
  return all.length > OUTPUT_LIMIT
    ? all.subarray(0, OUTPUT_LIMIT).toString("utf8") + "\n… output truncated"
    : all.toString("utf8");
}

/** Reads the harness's report; anything else (a crash, a limit) counts as one failed pseudo-test. */
export function parseReport(report: Buffer, timedOut: boolean, timeoutMs: number): LabTestResult[] {
  try {
    return (JSON.parse(report.toString("utf8")) as LabTestResult[]).map((t) => ({
      name: String(t.name).slice(0, 200),
      passed: t.passed === true,
      message: String(t.message ?? "").slice(0, 2000),
    }));
  } catch {
    return [
      {
        name: "run tests",
        passed: false,
        message: timedOut ? `timed out after ${timeoutMs} ms` : "the tests did not finish (crash or resource limit)",
      },
    ];
  }
}
