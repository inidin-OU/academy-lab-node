// The oxlint plugin of the code-quality check (portal ADR 0567). .oxlintrc.comment.json loads it, and
// scripts/comment-check.mjs runs that configuration and keeps the ratchet in comment-baseline.json.
// Each rule lives with its kin: the documentation rules in doc-rules.mjs, the prose rules in
// comment-rules.mjs. oxlint's JS plugins follow ESLint's rule API (`create(context)`).
import { englishComment, noCommentedCode, noFillerComment } from "./comment-rules.mjs";
import { exportDoc, fileHeader, fileLength } from "./doc-rules.mjs";

/** The plugin as oxlint loads it; its rules are named `academy/<rule>` in the configuration. */
const plugin = {
  meta: { name: "academy" },
  rules: {
    "file-header": fileHeader,
    "export-doc": exportDoc,
    "no-commented-code": noCommentedCode,
    "no-filler-comment": noFillerComment,
    "english-comment": englishComment,
    "file-length": fileLength,
  },
};

export default plugin;
