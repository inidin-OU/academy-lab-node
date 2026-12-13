// The installer's calls to the portal's API (ADR 0006): what curl did, with the agent's own Node (26, OpenSSL 3.5),
// because the curl of Debian 12 or Ubuntu 24 (OpenSSL 3.0) can't agree on the post-quantum key exchange. Over https
// only TLS 1.3, the hybrid X25519MLKEM768 first: the join's answer carries the node's token and the tunnel's preshared
// key. X25519 is the way to a portal whose OpenSSL is older than 3.5; the installer then says that a quantum computer
// could open a recording of that answer later. Only Node's own modules.
//
//   node lab-call.mjs <url> [--ca <file>] [--data <json>] [--max-time <seconds>]
//
// POSTs to <url>; the bearer token comes from LAB_CALL_TOKEN (never the command line). Prints the answer's body,
// a newline and its status code, as `curl -sS -w '\n%{http_code}'`; a connection that fails exits 1 with the reason.
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The TLS options of every https call here: TLS 1.3, the hybrid group first (ADR 0006). */
export const CALL_TLS = { minVersion: "TLSv1.3", ecdhCurve: "X25519MLKEM768:X25519" };

/** The arguments: the URL first, then --ca, --data and --max-time. */
export function parseArgs(argv) {
  const [url, ...rest] = argv;
  if (!url || !/^https?:\/\//.test(url)) throw new Error("lab-call: the first argument is the URL");
  const opts = { url, ca: null, data: null, maxTime: 60 };
  for (let i = 0; i < rest.length; i += 2) {
    const value = rest[i + 1];
    if (value === undefined) throw new Error(`lab-call: ${rest[i]} needs a value`);
    if (rest[i] === "--ca") opts.ca = value;
    else if (rest[i] === "--data") opts.data = value;
    else if (rest[i] === "--max-time") opts.maxTime = Number(value);
    else throw new Error(`lab-call: unknown option ${rest[i]}`);
  }
  return opts;
}

/** One POST: resolves with the status and the body, rejects when the connection or its TLS fails. */
export function call({ url, ca, data, maxTime }, token = "") {
  const target = new URL(url);
  const https = target.protocol === "https:";
  const body = data ?? "";
  const headers = { "content-length": String(Buffer.byteLength(body)) };
  // As curl without --data: the API answers 400 to JSON that is empty, before it looks at the token (401).
  if (data !== null) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  return new Promise((done, fail) => {
    const req = (https ? httpsRequest : httpRequest)(
      {
        hostname: target.hostname.replace(/^\[|\]$/g, ""),
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "POST",
        headers,
        timeout: maxTime * 1000,
        ...(https ? { ...CALL_TLS, ...(ca ? { ca: readFileSync(ca, "utf8") } : {}) } : {}),
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (text += d));
        res.on("end", () => done({ status: res.statusCode ?? 0, body: text }));
      },
    );
    // Said on stderr: the installer reads the answer from stdout.
    req.on("socket", (socket) =>
      socket.once("secureConnect", () => {
        const group = socket.getEphemeralKeyInfo?.()?.name;
        if (group === "X25519")
          process.stderr.write(
            "!! the portal's server has no post-quantum key exchange (its OpenSSL is older than 3.5): this connection uses X25519\n",
          );
      }),
    );
    req.on("timeout", () => req.destroy(new Error(`no answer within ${maxTime} s`)));
    req.on("error", fail);
    req.end(body);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const answer = await call(parseArgs(process.argv.slice(2)), process.env.LAB_CALL_TOKEN ?? "");
    process.stdout.write(`${answer.body}\n${answer.status}`);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
