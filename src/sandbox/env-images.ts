/** Checks build recipe image tags against locally built bases and removes unused environment images. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { LabLanguage } from "../protocol/lab.js";
import { ENV_IMAGE_NAME } from "./sandbox.js";

const run = promisify(execFile);

/**
 * Environment images and the versions they build on (the portal's ADR 0517): an environment's recipe names
 * its base and the relay by their versioned tags, and the node drops the environment images no course uses.
 */

/**
 * An environment's recipe names its base by the tag (`FROM academy-lab/php:latest`, and the relay
 * with `COPY --from=academy-lab/relay:latest`). On a remote node only an image it built itself
 * (ADR 0493) is a base: a local image that merely carries the tag never is. languageImage throws
 * for one it hasn't built, and the build is refused; without it (the main server) every tag goes.
 */
export function checkShortBases(
  dockerfile: string,
  prefix: string,
  languageImage: ((language: LabLanguage) => string | undefined) | undefined,
): string {
  const tagged = new RegExp(
    `(^FROM |--from=)${prefix.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/([a-z]+):latest\\b`,
    "gm",
  );
  if (languageImage) for (const m of dockerfile.matchAll(tagged)) languageImage(m[2] as LabLanguage);
  return dockerfile;
}

/** A base named by its version, in a FROM line or a COPY --from. */
const VERSIONED_BASE =
  /(?:^FROM |--from=)(academy-img\/platform\/[a-z0-9][a-z0-9-]{0,39}:v\d{1,6}-[0-9a-f]{16})(?=\s|$)/gm;

/**
 * On a remote node each base a recipe names by its version must be an image it built itself, as with the
 * short names (checkShortBases). Throws for the first that isn't; without `builtHere` (the
 * main server) every one goes.
 */
export async function checkVersionedBases(
  dockerfile: string,
  builtHere: ((tag: string) => Promise<boolean>) | undefined,
): Promise<void> {
  if (!builtHere) return;
  for (const [, tag] of dockerfile.matchAll(VERSIONED_BASE))
    if (tag && !(await builtHere(tag)))
      throw new Error(`${tag} is not an image built on this node: the build is not started`);
}

/**
 * Drops the environment images whose hash (label academy.env.hash) isn't in `keep`. docker refuses one a
 * container still uses; it goes at a later beat.
 */
export async function pruneEnvironmentImages(docker: string, keep: string[]): Promise<void> {
  const kept = new Set(keep);
  let listed: string;
  try {
    ({ stdout: listed } = await run(
      docker,
      ["image", "ls", "--filter", "label=academy.env.hash", "--format", "{{.Repository}}:{{.Tag}}"],
      { timeout: 15_000 },
    ));
  } catch {
    return;
  }
  for (const ref of listed.split("\n").map((l) => l.trim())) {
    if (!ENV_IMAGE_NAME.test(ref)) continue;
    const hash = await run(
      docker,
      ["image", "inspect", "--format", '{{index .Config.Labels "academy.env.hash"}}', ref],
      {
        timeout: 15_000,
      },
    )
      .then(({ stdout }) => stdout.trim())
      .catch(() => "");
    if (!hash || kept.has(hash)) continue;
    await run(docker, ["image", "rm", ref], { timeout: 60_000 }).catch(() => {});
  }
}
