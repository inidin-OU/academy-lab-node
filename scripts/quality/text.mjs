// Word helpers for the comment rules of the code-quality check (scripts/quality/academy-plugin.mjs):
// they split comments and identifiers into plain words, so that a rule can count the words of a
// comment, see whether it only repeats the code next to it, and notice one that is not in English.

/** Short words that carry no meaning of their own when a comment is compared with the code. */
const STOPWORDS = new Set(["a", "an", "the", "to", "of", "and", "or", "in", "on", "for", "by", "it", "is", "this"]);

/**
 * German function words. A comment that uses three different ones is German, not English; a single
 * German name of a feature (`Vertiefungen`, `Übersicht`) never reaches three.
 */
const GERMAN = new Set([
  "und",
  "oder",
  "nicht",
  "wird",
  "werden",
  "wurde",
  "ist",
  "sind",
  "für",
  "mit",
  "auf",
  "eine",
  "einen",
  "einem",
  "der",
  "das",
  "dem",
  "den",
  "des",
  "auch",
  "noch",
  "bei",
  "nach",
  "über",
  "wenn",
  "dann",
  "sonst",
  "weil",
  "damit",
  "hier",
  "muss",
  "kann",
  "soll",
]);

/** The words of a text: runs of letters, lower case, at least two long (`a`, `x` and numbers are left out). */
export function words(text) {
  return (text.toLowerCase().match(/[\p{L}][\p{L}']+/gu) ?? []).map((w) => w.replace(/'s?$/, ""));
}

/** A word without its common English endings, so that `returns`, `returned` and `return` compare equal. */
export function stem(word) {
  return word.replace(/(ing|ed|es|s)$/, "") || word;
}

/** The words an identifier is made of: `getUserName` and `get_user_name` both give get, user, name. */
export function identifierWords(name) {
  return words(name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_$]/g, " "));
}

/** The words of a comment that say something beyond the stopwords and the given identifiers' own words. */
export function wordsBeyond(text, identifiers) {
  const known = new Set(identifiers.flatMap(identifierWords).map(stem));
  return words(text).filter((w) => !STOPWORDS.has(w) && !known.has(stem(w)));
}

/**
 * Whether a comment is German: it uses three or more different German function words outside
 * quotes. Quoted text is left out, since a comment may cite a German title or an example.
 */
export function isGerman(text) {
  const own = text.replace(/"[^"]*"|“[^”]*”|„[^“”]*[“”]|`[^`]*`/g, " ");
  const found = new Set(words(own).filter((w) => GERMAN.has(w)));
  return found.size >= 3;
}

/**
 * The description of a doc comment without its `*` margins and without the tag lines (`@param`,
 * `@returns` …), which describe the parts rather than the whole.
 */
export function docText(raw) {
  const lines = raw.split("\n").map((l) => l.replace(/^\s*\*?\s?/, ""));
  const description = [];
  for (const line of lines) {
    if (/^@\w/.test(line.trim())) break;
    description.push(line);
  }
  const text = description.join(" ").trim();
  return text || lines.join(" ").trim();
}

/** Whether a comment is an instruction to a tool or to a check, not prose: those are never judged. */
export function isDirective(text) {
  return /^\s*(oxlint-|eslint-|@ts-|prettier-ignore|istanbul |c8 |v8 |#region|#endregion|fixed clock:|zone:|@vitest-|global |webpackChunkName|\/ <reference)/.test(
    text,
  );
}
