/** Forwards a hosted session’s allowed model calls over the portal transport. */
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import type { ModelUpstream } from "./model-bridge.js";
import { doorTls, publicTls, watchHandshake } from "./tls-groups.js";

const flat = (headers: IncomingHttpHeaders): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : v]])),
  );

/**
 * The model bridge's calls to the API (ADR 0003): the node's own token, through the door as its other calls
 * (with the lab CA, TLS 1.3 and the hybrid key exchange of ADR 0006 only; under a public name the hybrid group
 * first), and the answer as a stream, so the model's server-sent events come through as
 * they are made. It rejects when the API can't be reached.
 */
export function apiModelUpstream(
  apiUrl: string,
  token: string,
  caNow: string | null | (() => string | null),
): ModelUpstream {
  return (call) =>
    new Promise((resolve, reject) => {
      const ca = typeof caNow === "function" ? caNow() : caNow;
      const url = new URL(`${apiUrl}${call.path}`);
      const https = url.protocol === "https:";
      const req = (https ? httpsRequest : httpRequest)(
        {
          hostname: url.hostname.replace(/^\[|\]$/g, ""),
          port: url.port,
          path: url.pathname,
          method: call.method,
          headers: {
            ...call.headers,
            authorization: `Bearer ${token}`,
            ...(call.body ? { "content-length": String(call.body.length) } : {}),
          },
          ...(https ? (ca ? { ca, ...doorTls() } : publicTls()) : {}),
          signal: call.signal,
        },
        (res) => resolve({ status: res.statusCode ?? 502, headers: flat(res.headers), body: res }),
      );
      if (https) watchHandshake(req, url.hostname.replace(/^\[|\]$/g, ""));
      req.on("error", reject);
      req.end(call.body ?? undefined);
    });
}
