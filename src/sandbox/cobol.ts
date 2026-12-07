/** Configures the COBOL sandbox and the compiler output shown to learners. */
import type { LanguageSpec } from "./language-spec.js";

/**
 * Debian's libcob of GnuCOBOL 3.2 was built against newer libxml2 headers than the library Debian 13
 * ships, so every COBOL program prints this one line on standard error when it starts. It says
 * nothing about the learner's program; the run leaves it out (the portal's ADR 0521).
 */
export const COBOL_NOISE = "^Warning: program compiled against libxml ";

/**
 * COBOL with GnuCOBOL 3.2 (the portal's lab image infra/lab-images/cobol, Debian's gnucobol3 3.2-3).
 * cobc translates the program to C and gcc compiles it into a binary under /tmp, which then runs; the
 * project's folder is the first place COPY looks for copybooks. The source format is cobc's default,
 * fixed (code from column 8); a program may switch with `>>SOURCE FORMAT FREE` on its first line.
 * A failed translation ends with cobc's messages on standard error and its exit code, and nothing
 * runs. The program's own standard error comes after its run, without the line above, with its exit code.
 */
export const COBOL: LanguageSpec = {
  file: "solution.cob",
  run: (entry) =>
    `cobc -x -O0 -o /tmp/lab-program ${entry} && { /tmp/lab-program 2>/tmp/lab-stderr; s=$?; grep -v '${COBOL_NOISE}' /tmp/lab-stderr >&2; exit $s; }`,
  memoryMb: 512,
  // Translating and compiling with gcc isn't the learner's code (about 1.3 s without gVisor).
  startupMs: 5000,
};
