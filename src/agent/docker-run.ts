/** Runs bounded Docker commands and captures the diagnostic tail of their output. */
import { spawn } from "node:child_process";

/** Runs docker and gives its exit code and output (both streams); tests swap it. */
export type RunDocker = (args: string[], timeoutMs: number) => Promise<{ code: number | null; output: string }>;

/** The end of the output that goes to the console. */
const LOG_TAIL = 60_000;

/** Runs the selected Docker binary with a deadline and returns its exit code and diagnostic output. */
export const dockerRunner =
  (docker: string): RunDocker =>
  (args, timeoutMs) =>
    new Promise((resolve) => {
      const child = spawn(docker, args, { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-2 * LOG_TAIL);
      };
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      const timer = setTimeout(() => {
        output += `\n!! docker ${args[0]} ran longer than ${Math.round(timeoutMs / 60_000)} minutes and was stopped`;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: null, output: `${output}\n!! ${err.message}` });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, output });
      });
    });
