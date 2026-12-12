// The lab node's pairing (ADR 0492): before it has joined, the node waits here, on its dispatch port with
// its own certificate, for the admin console. The console has the pairing code the installer showed: this
// node's address, its certificate's SHA-256 and a one-time secret. It checks the certificate, then sends
// the secret with what joining needs (a join token, the portal's door and its lab CA). Then the installer
// joins as before, with those values, and this service ends. Only Node's own modules: nothing to install.
//
//   node lab-pair.mjs /etc/academy/lab-pair.env
import { createHash, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BODY_LIMIT = 64 * 1024;
const WRONG_LIMIT = 5;

/** KEY=value lines, as the installer writes them. */
export function readEnv(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

const sha256 = (s) => createHash("sha256").update(s).digest();

/** What the console sends: checked strictly, nothing else passes. */
export function parsePairing(body) {
  const v = JSON.parse(body);
  const ok =
    v &&
    typeof v === "object" &&
    typeof v.secret === "string" &&
    /^[0-9a-f]{32}$/.test(v.secret) &&
    typeof v.token === "string" &&
    /^lj_[A-Za-z0-9_-]{43}$/.test(v.token) &&
    typeof v.doorUrl === "string" &&
    /^https:\/\/\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(v.doorUrl) &&
    typeof v.ca === "string" &&
    v.ca.includes("-----BEGIN CERTIFICATE-----") &&
    v.ca.length < 16_384;
  if (!ok) throw new Error("not a pairing");
  return { secret: v.secret, token: v.token, doorUrl: v.doorUrl, ca: v.ca };
}

/**
 * The pairing server. `run(values)` joins once the secret matched; `done(code)` ends the service. The
 * secret is good once, until LAB_PAIR_EXPIRES (Unix seconds), and five wrong ones end it (a new code
 * then: run the installer again).
 */
export function pairServer(env, { run, done, now = () => Date.now() }) {
  const want = Buffer.from(env.LAB_PAIR_SECRET_SHA256 ?? "", "hex");
  const expires = Number(env.LAB_PAIR_EXPIRES) * 1000;
  let wrong = 0;
  let used = false;
  const server = createServer(
    {
      cert: readFileSync(env.LAB_PAIR_CERT),
      key: readFileSync(env.LAB_PAIR_KEY),
      minVersion: "TLSv1.3",
      ecdhCurve: "X25519MLKEM768",
    },
    (req, res) => {
      const answer = (code, message) => {
        res.writeHead(code, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ message }));
      };
      if (req.method !== "POST" || req.url !== "/v1/pair") return answer(404, "no such path");
      let body = "";
      let tooLong = false;
      req.setEncoding("utf8");
      req.on("data", (d) => {
        body += d;
        if (body.length > BODY_LIMIT) tooLong = true;
      });
      req.on("end", () => {
        if (tooLong) return answer(413, "too long");
        if (used) return answer(409, "this node is paired already");
        if (!(now() < expires)) {
          answer(410, "the pairing code has expired: run the installer on the node again for a new one");
          return server.close(() => done(1));
        }
        let pairing;
        try {
          pairing = parsePairing(body);
        } catch {
          return answer(400, "not a pairing");
        }
        const given = sha256(pairing.secret);
        if (want.length !== given.length || !timingSafeEqual(want, given)) {
          wrong += 1;
          answer(403, "the pairing code doesn't match this node");
          if (wrong >= WRONG_LIMIT) server.close(() => done(1));
          return;
        }
        used = true;
        answer(202, "paired: the node joins now");
        server.close(() => run(pairing).then(done, () => done(1)));
      });
    },
  );
  return server;
}

/** The installer's join with the values from the console, in its environment only. */
export function runInstaller(env, pairing) {
  return new Promise((resolve) => {
    const child = spawn("bash", [env.LAB_PAIR_INSTALLER], {
      stdio: "inherit",
      env: {
        ...process.env,
        LAB_NODES: "internal",
        LAB_JOIN_TOKEN: pairing.token,
        LAB_DOOR_URL: pairing.doorUrl,
        LAB_CA_B64: Buffer.from(pairing.ca).toString("base64"),
        LAB_NODE_ADDR: env.LAB_NODE_ADDR,
        LAB_PAIRED: "1",
      },
    });
    child.on("exit", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
}

const file = process.argv[2];
if (file && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const env = readEnv(readFileSync(file, "utf8"));
  const left = Number(env.LAB_PAIR_EXPIRES) * 1000 - Date.now();
  if (!(left > 0)) {
    console.log("the pairing code has expired: run the installer on the node again for a new one");
    process.exit(1);
  }
  const server = pairServer(env, {
    run: (pairing) => runInstaller(env, pairing),
    done: (code) => process.exit(code),
  });
  server.on("error", (err) => {
    console.log(`the pairing service cannot listen on ${env.LAB_NODE_ADDR}:${env.LAB_PAIR_PORT}: ${err.message}`);
    process.exit(1);
  });
  server.listen(Number(env.LAB_PAIR_PORT), env.LAB_NODE_ADDR, () =>
    console.log(`waiting for the admin console's pairing on ${env.LAB_NODE_ADDR}:${env.LAB_PAIR_PORT}`),
  );
  // Past its time it ends by itself.
  setTimeout(() => server.close(() => process.exit(1)), left).unref();
}
