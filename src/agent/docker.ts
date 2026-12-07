/** Provides the Docker command adapter used to inspect the node and its images. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Runs docker and gives its standard output; tests swap it. */
export type Docker = (args: string[], timeoutMs: number) => Promise<string | void>;
/** Executes the configured Docker binary with the caller’s timeout and returns standard output. */
export const dockerCli =
  (docker: string): Docker =>
  async (args, timeoutMs) => {
    const { stdout } = await run(docker, args, { timeout: timeoutMs });
    return stdout;
  };
