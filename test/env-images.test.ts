import { describe, expect, it } from "vitest";
import { checkShortBases, checkVersionedBases } from "../src/sandbox/env-images.js";

/** The bases an environment's recipe names (ADR 0493, the portal's ADR 0517): only images the node built itself. */

const v1 = `academy-img/platform/python:v1-${"a".repeat(16)}`;
const relay = `academy-img/platform/relay:v3-${"b".repeat(16)}`;
const recipe = `FROM ${v1}\nRUN pip install pytest\nCOPY --from=${relay} /relay /usr/local/bin/academy-relay\n`;

describe("an environment's bases", () => {
  it("takes versioned bases the node built itself, and refuses one it didn't", async () => {
    await expect(checkVersionedBases(recipe, async () => true)).resolves.toBeUndefined();
    await expect(checkVersionedBases(recipe, async (tag) => tag === v1)).rejects.toThrow(
      `${relay} is not an image built on this node`,
    );
    // The main server builds on what it has.
    await expect(checkVersionedBases(recipe, undefined)).resolves.toBeUndefined();
  });

  it("checks the short names as before: languageImage throws for one not built here", () => {
    const refuse = () => {
      throw new Error("no php image built on this node yet");
    };
    expect(() => checkShortBases("FROM academy-lab/php:latest\n", "academy-lab", refuse)).toThrow("no php image");
    expect(checkShortBases(recipe, "academy-lab", refuse)).toBe(recipe);
  });
});
