// The types of deploy/lab-cert.mjs (ADR 0008) for the agent's rotation, which imports it into its build.

/** The key types a node's certificate may have. */
export declare const KEY_ALGS: readonly ["ml-dsa-65", "ec-p256"];

/** A new key and a self-signed certificate for one IPv4 address, both as PEM. */
export declare function makeSelfSigned(options: {
  alg: "ml-dsa-65" | "ec-p256";
  address: string;
  days: number;
  now?: Date;
}): { key: string; cert: string };

/** Writes a new key and certificate beside their files, then moves them in. */
export declare function writeSelfSigned(
  alg: "ml-dsa-65" | "ec-p256",
  address: string,
  days: number,
  keyFile: string,
  certFile: string,
): void;

/** Whether a PEM text is one to four CA certificates and nothing else. */
export declare function isCaBundle(text: string): boolean;
