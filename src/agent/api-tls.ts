/**
 * The agent's calls to the API through the door (ADR 0213, private-network addendum): TLS 1.3, trusting
 * only the lab CA (LAB_AGENT_API_CA), and the door's certificate must be for the door's address. The
 * system's CAs don't count here; the lab CA counts nowhere else. A fetch for NodeClient.
 */
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";

/** Pulls one TLS response chunk at a time; cancelling the fetch body closes its underlying response. */
function responseBody(message: IncomingMessage): ReadableStream<Uint8Array> {
  const chunks = message[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const chunk = await chunks.next();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel() {
      message.destroy();
    },
  });
}

/** A fetch using the lab CA that exposes the response stream as soon as the door sends its headers. */
export function caFetch(ca: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.protocol !== "https:") throw new Error("the lab CA is for https only");
    const body =
      init?.body === undefined || init.body === null
        ? undefined
        : Buffer.from(typeof init.body === "string" ? init.body : new Uint8Array(init.body as ArrayBuffer));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    return new Promise<Response>((resolve, reject) => {
      const req = httpsRequest(
        {
          host: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: init?.method ?? "GET",
          headers: { ...headers, ...(body ? { "content-length": String(body.length) } : {}) },
          ca,
          minVersion: "TLSv1.3",
          signal: init?.signal ?? undefined,
        },
        (r) => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(r.headers))
            if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
          const status = r.statusCode ?? 0;
          const empty = [101, 204, 205, 304].includes(status);
          if (empty) r.resume();
          const stream = empty ? null : responseBody(r);
          resolve(new Response(stream, { status, headers }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }) as typeof fetch;
}
