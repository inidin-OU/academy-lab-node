// The documentation rules of the code-quality check (portal ADR 0567): every file starts with a
// comment that says what it holds, and every export carries a doc comment (`/** … */`) that says
// more than its name. A file over 500 lines including comments gets a warning. The rules run inside
// oxlint as part of scripts/quality/academy-plugin.mjs; scripts/comment-check.mjs keeps the ratchet.
import { basename } from "node:path";
import { docText, isDirective, wordsBeyond, words } from "./text.mjs";

/** A doc comment or file header needs at least this many words to say anything. */
const MIN_WORDS = 3;

/** A file with more lines than this, comments and blank lines included, gets the file-length warning. */
const MAX_TOTAL_LINES = 500;

/** The Next.js files whose exports the framework defines (app router, middleware, instrumentation). */
const FRAMEWORK_FILE =
  /^(page|layout|route|loading|error|global-error|not-found|template|default|head|opengraph-image|twitter-image|icon|apple-icon|sitemap|robots|manifest|middleware|instrumentation)\.[cm]?[jt]sx?$/;

/** The exports of those files that Next.js reads by name; what they are is the framework's contract. */
const FRAMEWORK_EXPORTS = new Set([
  "default",
  "metadata",
  "generateMetadata",
  "generateStaticParams",
  "generateViewport",
  "generateImageMetadata",
  "generateSitemaps",
  "viewport",
  "dynamic",
  "dynamicParams",
  "revalidate",
  "fetchCache",
  "runtime",
  "preferredRegion",
  "maxDuration",
  "experimental_ppr",
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "config",
  "middleware",
  "register",
  "onRequestError",
  "alt",
  "size",
  "contentType",
]);

/** Whether an export needs no doc comment by one of the rules written down in CONTRIBUTING. */
export function exemptExport(filename, name) {
  const file = basename(filename);
  if (/\.[jt]sx$/.test(file) && name.endsWith("Props")) return true;
  return FRAMEWORK_FILE.test(file) && FRAMEWORK_EXPORTS.has(name);
}

/** What is wrong with a doc comment for `name`, or null when it is good. */
export function docProblem(comment, name) {
  if (!comment) return "has no doc comment";
  const text = docText(comment.value);
  if (words(text).length < MIN_WORDS) return "has a doc comment of fewer than three words";
  if (wordsBeyond(text, [name]).length === 0) return "has a doc comment that only repeats its name";
  return null;
}

/** The doc comment right above a node: a `/** … *\/` block that ends on the line above it or on its line. */
function docCommentOf(sourceCode, node) {
  const before = sourceCode.getCommentsBefore(node);
  const last = before[before.length - 1];
  if (!last || last.type !== "Block" || !last.value.startsWith("*")) return null;
  return last.loc.end.line >= node.loc.start.line - 1 ? last : null;
}

/** The names a declaration exports: one for a function, class, type or enum, every binding of a `const`. */
function declaredNames(decl) {
  if (!decl) return [];
  if (decl.type === "VariableDeclaration")
    return decl.declarations.filter((d) => d.id.type === "Identifier").map((d) => d.id.name);
  if (decl.type === "TSModuleDeclaration" || decl.type === "TSImportEqualsDeclaration") return [];
  return decl.id?.name ? [decl.id.name] : [];
}

/** The top-level statement that declares `name`, looked up for `export { name }`. */
function topLevelDeclaration(program, name) {
  for (const s of program.body) {
    const decl = s.type === "ExportNamedDeclaration" ? s.declaration : s;
    if (decl && declaredNames(decl).includes(name)) return s;
  }
  return null;
}

/** Every exported declaration of a file with the statement its doc comment belongs above. */
function exportedDeclarations(program) {
  const found = [];
  for (const s of program.body) {
    if (s.type === "ExportNamedDeclaration" && s.declaration) {
      for (const name of declaredNames(s.declaration)) found.push({ name, node: s });
    } else if (s.type === "ExportNamedDeclaration" && !s.source && s.exportKind !== "type") {
      for (const spec of s.specifiers) {
        const node = topLevelDeclaration(program, spec.local.name ?? spec.local.value);
        if (node) found.push({ name: spec.exported.name ?? spec.exported.value, node });
      }
    } else if (s.type === "ExportDefaultDeclaration") {
      const kind = s.declaration.type;
      if (kind === "FunctionDeclaration" || kind === "ClassDeclaration") found.push({ name: "default", node: s });
    }
  }
  return found;
}

/** Rule `export-doc`: an export without a doc comment, or with one that says nothing. */
export const exportDoc = {
  meta: { type: "suggestion", docs: { description: "Every export has a doc comment that says more than its name." } },
  create(context) {
    return {
      Program(program) {
        const seen = new Set();
        for (const { name, node } of exportedDeclarations(program)) {
          // An overloaded function is documented once, above its first signature.
          if (seen.has(name)) continue;
          seen.add(name);
          if (exemptExport(context.filename, name)) continue;
          const problem = docProblem(docCommentOf(context.sourceCode, node), name);
          if (problem) context.report({ node, message: `Export "${name}" ${problem}.` });
        }
      },
    };
  },
};

/** Whether a statement is a directive such as `"use client"`, which may stand above the header. */
const isDirectiveStatement = (s) => s.type === "ExpressionStatement" && typeof s.directive === "string";

/** What is wrong with a file's header comment, or null when it has a good one. */
export function headerProblem(sourceCode, program) {
  const first = program.body.find((s) => !isDirectiveStatement(s));
  const end = first ? first.range[0] : sourceCode.text.length;
  const comments = sourceCode.getAllComments().filter((c) => c.range[1] <= end && !isDirective(c.value));
  if (!comments.length) return "has no header comment saying what the file holds";
  // A doc comment glued to a first exported declaration documents that declaration, not the file.
  const documents = first && exportedDeclarations(program).some((e) => e.node === first);
  const glued = documents && comments[comments.length - 1].loc.end.line >= first.loc.start.line - 1;
  const header = glued ? comments.slice(0, -1) : comments;
  if (!header.length)
    return "has no header comment of its own (the comment above the first export documents the export)";
  const text = header.map((c) => (c.type === "Block" ? docText(c.value) : c.value)).join(" ");
  return words(text).length < MIN_WORDS ? "has a header comment of fewer than three words" : null;
}

/** Rule `file-header`: the file does not start with a comment that says what it holds. */
export const fileHeader = {
  meta: { type: "suggestion", docs: { description: "Every file starts with a comment that says what it holds." } },
  create(context) {
    return {
      Program(program) {
        const problem = headerProblem(context.sourceCode, program);
        if (problem) context.report({ node: program, message: `The file ${problem}.` });
      },
    };
  },
};

/** Rule `file-length`: a warning for a file over 500 lines, comments and blank lines included. */
export const fileLength = {
  meta: { type: "suggestion", docs: { description: "A file stays under 500 lines, comments included." } },
  create(context) {
    return {
      Program(program) {
        const lines = context.sourceCode.lines;
        const total = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
        if (total > MAX_TOTAL_LINES)
          context.report({
            node: program,
            message: `The file has ${total} lines with comments (over ${MAX_TOTAL_LINES}).`,
          });
      },
    };
  },
};
