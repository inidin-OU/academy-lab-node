// Byte budgets for the portal's JSON control responses, shared by the default transport and the private lab CA.
import { nodePaths } from "../protocol/node-protocol.js";

const MIB = 1024 * 1024;

/** Includes JSON escaping for project files, base64 for recipes and the heartbeat's image and environment lists. */
export function controlResponseLimit(path: string): number {
  switch (path.split("?", 1)[0]) {
    // Up to 10 MiB of project files, six wire bytes per escaped control character, plus tests, input and fields.
    case nodePaths.claim:
      return 64 * MIB;
    // 500 images with 36 ASCII tags each, plus 20,000 environment hashes.
    case nodePaths.heartbeat:
      return 8 * MIB;
    // A build recipe holds up to 1 MiB before base64, plus its file names and metadata.
    case nodePaths.claimImageBuild:
    case nodePaths.claimBuild:
      return 2 * MIB;
    // Lease and result calls normally have no body, leaving room for a diagnostic.
    default:
      return 64 * 1024;
  }
}

/** Reads only a bounded control reply, cancelling its stream when the declared or actual size exceeds the budget. */
export async function controlResponseText(res: Response, limit: number): Promise<string> {
  const tooLarge = () => new Error(`lab control response exceeds ${limit} bytes`);
  if (Number(res.headers.get("content-length")) > limit) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (!res.body) return "";
  let bytes = 0;
  const bounded = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > limit) throw tooLarge();
        if (chunk.byteLength) controller.enqueue(chunk);
      },
    }),
  );
  return new Response(bounded).text();
}
