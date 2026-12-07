/** Shared contracts for interactive session processes, services and workspace operations. */
import type { Duplex, Readable, Writable } from "node:stream";
import type { TerminalSession } from "./sandbox.js";

/** Describes initialization, start and optional readiness or persistence commands for a session service. */
export interface SessionService {
  name: string;
  init: string;
  start: string;
  ready?: string;
  dump?: string;
  restore?: string;
}

/** Defines an interactive session’s image, resource limits, services and initial workspace. */
export interface SessionSpec {
  id: string;
  image: string;
  cpus: number;
  memoryMb: number;
  diskMb: number;
  services: SessionService[];
  files: Record<string, string>;
  /** A saved state to bring back first: services' dumps and binary files (ADR 0187). */
  state?: Buffer;
  /** The model bridge (ADR 0003): OPENAI_BASE_URL and OPENAI_API_KEY in the session, and a label the agent finds it by. */
  modelBridge?: boolean;
}

/** The relay of a session's model bridge (ADR 0003): its `docker exec`, frames in and out. */
export interface RelayChannel {
  stdin: Writable;
  stdout: Readable;
  kill(): void;
  exited: Promise<unknown>;
}

/** Reports a hosted command’s output, elapsed time, exit code and timeout status. */
export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

/** Defines the container operations exposed to the node’s session dispatch handlers. */
export interface SessionHost {
  start(spec: SessionSpec): Promise<void>;
  stop(id: string): Promise<void>;
  /** A command line for sh in the session (an action's button), with a time limit. */
  exec(id: string, command: string, timeoutMs: number): Promise<ExecResult>;
  /** A program with its arguments in the session, no shell in between (ADR 0004), with a time limit. */
  execArgv(id: string, argv: readonly string[], timeoutMs: number): Promise<ExecResult>;
  /** A shell (or a command) with a terminal of its own. */
  shell(id: string, opts: { cols: number; rows: number; command?: string }): Promise<TerminalSession>;
  /** The project's text files as they are in the session (data, packages and hidden folders left out). */
  readFiles(id: string): Promise<Record<string, string>>;
  writeFiles(id: string, files: Record<string, string>, removed: string[]): Promise<void>;
  /** Sessions this node runs now. */
  list(): Promise<string[]>;
  /** The session's data as a saved state (ADR 0187): its services' dumps and the binary files the project can't hold. */
  saveState(id: string, services: SessionService[]): Promise<Buffer>;
  /** A connection to a port on the session's own loopback, for its preview (ADR 0186). */
  tunnel(id: string, port: number): Promise<Duplex>;
  /** The model bridge's relay in the session (ADR 0003), listening on MODEL_BRIDGE.listen. */
  relay?(id: string): RelayChannel;
  /** Sessions this node runs with the model bridge (after the agent started again, it opens their bridges). */
  bridged?(): Promise<string[]>;
  /** Git (ADR 0195): the repository's bundle (none: empty) becomes origin; a fresh working folder gets its main branch. */
  gitIn?(id: string, bundle: Buffer | null, who: { name: string; email: string }): Promise<ExecResult>;
  /** What was pushed to origin, as one bundle; null when origin holds nothing. */
  gitOut?(id: string): Promise<Buffer | null>;
}
