// The prose rules of the code-quality check (portal ADR 0567): no code left behind in comments, no
// filler comment that only says again what the next line does, and comments in English. They run
// inside oxlint as part of scripts/quality/academy-plugin.mjs; scripts/comment-check.mjs keeps the ratchet.
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";
import { identifierWords, isDirective, isGerman, stem, words } from "./text.mjs";

/** A line that looks like a statement: it ends like one, starts with a keyword, assigns or calls. */
const CODE_LINE = [
  /[;{}]\s*$/,
  /^\s*[)\]}]/,
  /^\s*(const|let|var|if|else|for|while|do|return|import|export|await|function|class|switch|case|try|catch|throw|new|async|yield|type|interface)\b.*[\w)\]}'"`(=:;{,]\s*$/,
  /=>/,
  /^\s*[\w$.[\]]+\s*[-+*/%|&]?=\s*[^=\s]/,
  /^\s*[\w$.]+\([^)]*\)[;,]?\s*$/,
  /^\s*<\/?[A-Za-z][\w.]*[\s>/]/,
];

/** Whether one comment line looks like code. */
export const looksLikeCode = (line) => CODE_LINE.some((re) => re.test(line));

/** Whether a text is valid JavaScript or TypeScript, as statements in an async function body. */
export function parses(text) {
  const attempts = [text];
  try {
    attempts.push(quietly(() => stripTypeScriptTypes(text)));
  } catch {
    // Not TypeScript either; the plain attempt decides.
  }
  for (const code of attempts) {
    const body = code.replace(/^\s*export\s+(default\s+)?/gm, "").replace(/^\s*import\s[^;]*;?\s*$/gm, ";");
    try {
      new vm.Script(`(async function* () {\n${body}\n})`);
      return true;
    } catch {
      // Try the next form.
    }
  }
  return false;
}

/** Runs `fn` without Node's experimental-feature warning for stripTypeScriptTypes on stderr. */
function quietly(fn) {
  const emit = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return fn();
  } finally {
    process.emitWarning = emit;
  }
}

/**
 * Whether a run of comment lines is code that was commented out: most lines look like code, and the
 * text parses. English prose fails one of the two (a sentence does not parse, a label like `TODO:`
 * or a URL does not look like a statement), a JSX fragment of two or more lines passes the first alone.
 */
export function isCommentedCode(lines) {
  const text = lines.filter((l) => l.trim());
  if (!text.length || text.some(isDirective)) return false;
  const code = text.filter(looksLikeCode).length;
  if (code * 2 < text.length) return false;
  if (text.length >= 2 && text.every((l) => /^\s*<.*>\s*$/.test(l))) return true;
  return parses(text.join("\n"));
}

/**
 * Whether a short comment says nothing but the words of the code line below it. A heading (a single
 * word, or one set off with rules like `── Inbox ──`) names a section and is not filler.
 */
export function isFiller(comment, nextLine) {
  if (isDirective(comment) || /[─—=#*]{2}|-{2}/.test(comment)) return false;
  // A comment above an entry of a list or an object heads the entries that follow, not the one line.
  if (/[,[{(]\s*$/.test(nextLine)) return false;
  const said = words(comment);
  if (!said.length || said.length > 4) return false;
  const code = new Set(identifierWords(nextLine.replace(/[^\w$]+/g, " ")).map(stem));
  const content = said.filter((w) => !["the", "a", "an", "to", "of", "by", "it"].includes(w));
  return content.length >= 2 && content.every((w) => code.has(stem(w)));
}

/** Whether a comment stands alone on its line, with only whitespace before it. */
const aloneOnLine = (sourceCode, comment) =>
  sourceCode.lines[comment.loc.start.line - 1].slice(0, comment.loc.start.column).trim() === "";

/** The comments of a file in groups: consecutive `//` lines alone on their lines, or one block comment. */
function commentGroups(sourceCode) {
  const groups = [];
  let run = null;
  for (const c of sourceCode.getAllComments()) {
    if (c.type === "Block") {
      run = null;
      if (!c.value.startsWith("*"))
        groups.push({ first: c, lines: c.value.split("\n").map((l) => l.replace(/^\s*\*?/, "")) });
    } else if (!aloneOnLine(sourceCode, c)) {
      run = null;
    } else if (run && c.loc.start.line === run.last + 1) {
      run.lines.push(c.value);
      run.last = c.loc.start.line;
    } else {
      run = { first: c, lines: [c.value], last: c.loc.start.line };
      groups.push(run);
    }
  }
  return groups;
}

/** Rule `no-commented-code`: code left behind in a comment; delete it, Git keeps the history. */
export const noCommentedCode = {
  meta: { type: "suggestion", docs: { description: "No code that was commented out." } },
  create(context) {
    return {
      Program() {
        for (const group of commentGroups(context.sourceCode))
          if (isCommentedCode(group.lines))
            context.report({ loc: group.first.loc, message: "This comment is code that was commented out." });
      },
    };
  },
};

/** Rule `no-filler-comment`: a short comment that only repeats the code below it. */
export const noFillerComment = {
  meta: { type: "suggestion", docs: { description: "A comment says why or what for, not what the next line says." } },
  create(context) {
    return {
      Program() {
        const sc = context.sourceCode;
        for (const c of sc.getAllComments()) {
          if (c.type !== "Line" || !aloneOnLine(sc, c)) continue;
          const next = sc.lines[c.loc.end.line] ?? "";
          const previous = sc.lines[c.loc.start.line - 2] ?? "";
          // Only a comment of one line: a longer one explains, even when its last line is short.
          if (next.trim().startsWith("//") || previous.trim().startsWith("//")) continue;
          if (isFiller(c.value, next))
            context.report({ loc: c.loc, message: "This comment only repeats the next line." });
        }
      },
    };
  },
};

/** Rule `english-comment`: a comment written in German; the code base's comments are English. */
export const englishComment = {
  meta: { type: "suggestion", docs: { description: "Comments are in English." } },
  create(context) {
    return {
      Program() {
        for (const c of context.sourceCode.getAllComments())
          if (isGerman(c.value)) context.report({ loc: c.loc, message: "This comment is not in English." });
      },
    };
  },
};
