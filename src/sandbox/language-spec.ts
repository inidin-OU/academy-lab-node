/**
 * The shape of one lab language in the container sandbox, in a file of its own so the language table and a
 * language with a file of its own (cobol.ts) share it without importing the sandbox.
 */

/** How the container sandbox runs one lab language (container-languages.ts, and a language in a file of its own like cobol.ts). */
export interface LanguageSpec {
  /** The learner's code is saved under this name. */
  file: string;
  /** Shell command that runs the program in the given file, and the one that runs the unit-test harness (if the language has one). */
  run: (entry: string) => string;
  /** The command in a terminal, where it may ask for input (default: `run`). */
  terminal?: (entry: string) => string;
  harness?: { file: string; source: string; run: string; testsFile: string };
  /** Shell command that serves the project's folder ($1) on 127.0.0.1:8080 inside the run, for page requests. */
  server?: (docroot: string) => string;
  memoryMb: number;
  /** Added to the lab's time limit: compiling Go or starting a JVM or PowerShell isn't the learner's code. */
  startupMs: number;
  env?: Record<string, string>;
}
