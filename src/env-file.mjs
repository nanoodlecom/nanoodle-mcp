// The .env-style file `--env-file` names: NanoGPT keys, wallet secrets and a
// few settings (bin/nanoodle-mcp.mjs reads them; src/near/keys.mjs reads
// NEAR_PRIVATE_KEY). Every reader of that file splits it into lines here, so
// they agree on where a line ends.
//
// An entry is NAME=value at the start of its line. A value ends where its line
// ends, whatever ends it: LF, CRLF or a lone CR (a file saved with old Mac line
// ends), and also a vertical tab, a form feed, NEL or a Unicode line or
// paragraph separator, which are line breaks to other readers and never part of
// a key. Only spaces and tabs may pad the "=". So an empty `NAME=` placeholder
// is empty: the line after it (often another secret) is never read as its value.
//
// A byte-order mark at the very start of the file (Windows Notepad and some
// other editors write one; reading the file as UTF-8 keeps it) is not part of
// the first line: without this, an entry on that line would not start with its
// NAME and would be silently missed.

/** Splits an env file into its lines: at CRLF, or at any one character that ends a line. */
const LINE_BREAK = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/;

/** The lines of an env file's text, without a leading byte-order mark. */
export const envFileLines = (text) => String(text).replace(/^\ufeff/, "").split(LINE_BREAK);

/**
 * One NAME=value entry of an env file: the value on that entry's own line,
 * quotes and surrounding spaces removed; the first such entry wins. An empty
 * entry is the same as none, as an empty variable in the environment is, so
 * the name's next entry (if any) applies; undefined when there is none.
 * `prefixed`: the entry may also be indented with spaces or tabs and start
 * with `export ` (as SIGHUP reads it). `name` is a fixed variable name.
 * @param {string} text
 * @param {string} name
 * @param {{ prefixed?: boolean }} [o]
 * @returns {string|undefined}
 */
export function envFileEntry(text, name, { prefixed = false } = {}) {
  const entry = new RegExp(`^${prefixed ? "[ \\t]*(?:export[ \\t]+)?" : ""}${name}[ \\t]*=[ \\t]*"?([^"]*)"?`);
  for (const line of envFileLines(text)) {
    const m = entry.exec(line);
    if (!m) continue;
    const value = m[1].trim();
    if (value !== "") return value;
  }
  return undefined;
}

/**
 * A switch's NAME=value entry, read as a file that is edited by appending is
 * meant: the LAST entry for `name` wins, an empty one included. So
 * `NAME=nano` followed later by `NAME=` turns the switch off, where
 * envFileEntry would keep reading "nano". The value is read as envFileEntry
 * reads it (on its own line, quotes and surrounding spaces removed); "" for an
 * empty last entry, undefined when the file has none.
 * @param {string} text
 * @param {string} name  a fixed variable name
 * @returns {string|undefined}
 */
export function envFileLastEntry(text, name) {
  const entry = new RegExp(`^${name}[ \\t]*=[ \\t]*"?([^"]*)"?`);
  let value;
  for (const line of envFileLines(text)) {
    const m = entry.exec(line);
    if (m) value = m[1].trim();
  }
  return value;
}

/**
 * The first word of a NAME=value entry, in either kind of quotes, indented or
 * after `export ` too (how NEAR_USDC is read); the first entry with a word
 * wins, so an empty `NAME=` is no entry. undefined when there is none.
 * @param {string} text
 * @param {string} name  a fixed variable name
 * @returns {string|undefined}
 */
export function envFileWord(text, name) {
  const entry = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*["']?([^\\s"']+)`);
  for (const line of envFileLines(text)) {
    const m = entry.exec(line);
    if (m) return m[1];
  }
  return undefined;
}

/** True when the file has an entry for `name` at all, empty or not, indented or after `export ` too. */
export const envFileHasEntry = (text, name) => {
  const entry = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=`);
  return envFileLines(text).some((line) => entry.test(line));
};
