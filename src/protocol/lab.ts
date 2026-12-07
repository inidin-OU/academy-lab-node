/** Defines the language, project file and test-result types shared with the portal. */
import { z } from "zod";

/*
 * What the lab node shares with the portal's @academy/contracts: the languages, the file names a run
 * may use, a PHP project's web requests and the test results. A copy (ADR 0001): the portal's
 * packages/contracts is the original, and a change there that the node must follow raises
 * NODE_PROTOCOL in protocol/node-protocol.ts on both sides.
 */

/** Language identifiers accepted by the lab protocol and used for sandbox dispatch. */
export const labLanguages = ["python", "javascript", "go", "java", "powershell", "php", "cobol"] as const;
/** Validates a language identifier against the list supported by lab execution requests. */
export const LabLanguage = z.enum(labLanguages);
export type LabLanguage = z.infer<typeof LabLanguage>;

/**
 * A request to a PHP project's built-in web server during a run (portal ADR 0177): the server starts with
 * the project, the requests go in order (cookies carry over, so a session holds), then it stops.
 */
export const LabHttpRequest = z.object({
  method: z.enum(["GET", "POST"]).default("GET"),
  /** Path and query, as after the host in a browser's address bar. */
  path: z
    .string()
    .trim()
    .max(500)
    .regex(/^\/[^\s#]*$/),
  /** The fields of a POST, sent as a form sends them. */
  form: z.record(z.string().max(100), z.string().max(10_000)).optional(),
});
export type LabHttpRequest = z.infer<typeof LabHttpRequest>;

/** What the web server answered; the body is capped. */
export interface LabHttpResponse {
  method: string;
  path: string;
  status: number;
  contentType: string;
  /** Where a redirect points. */
  location: string;
  body: string;
}

/** Describes a single named test outcome and the feedback returned to the learner. */
export interface LabTestResult {
  name: string;
  passed: boolean;
  message: string;
}

/**
 * A file's name, in up to three folders (`public/css/style.css`): each part starts with a letter,
 * digit or _, or with one dot before one (`.gitignore`, `.vscode/settings.json`, ADR 0505), so no part
 * is `.` or `..`; 99 characters at most, as a tar header holds them. A dot never starts the names the
 * sandbox keeps for itself: the session's Git history, data, home and packages, and a run's own files.
 */
export const LAB_FILE_NAME =
  /^(?=.{1,99}$)(?:(?:\.(?!(?:git|data|home|venv|stdin|exit|ms|o|e|report)(?:\/|$)))?[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}\/){0,3}(?:\.(?!(?:git|data|home|venv|stdin|exit|ms|o|e|report)$))?[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

/** The folder PHP's web server serves: `public/` when the project has one, else the project itself. */
export const labPhpDocroot = (files: Record<string, unknown>): string =>
  Object.keys(files).some((name) => name.startsWith("public/")) ? "public" : ".";
