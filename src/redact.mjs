/**
 * Mask credential-bearing query parameters so a URL is safe to write to a log.
 *
 * Work/websocket endpoints carry API keys in the query string (e.g. Nanswap's
 * `?api_key=…`), and those URLs surface in startup lines and failover warnings.
 * Redact at the point a URL becomes log text so a key can never reach stderr,
 * the journal, or a shared terminal.
 *
 * Accepts a single URL or a comma-separated list (NANO_WORK_URL is a list).
 * Unparseable input still gets a blunt regex scrub so nothing slips through.
 */
const SECRET_PARAM = /key|token|secret|pass|auth|sig/i;

export function redactUrl(value) {
  if (!value) return value;
  return String(value)
    .split(",")
    .map((part) => {
      const s = part.trim();
      try {
        const u = new URL(s);
        let masked = false;
        for (const name of [...u.searchParams.keys()]) {
          if (SECRET_PARAM.test(name)) { u.searchParams.set(name, "***"); masked = true; }
        }
        return masked ? u.toString() : s;
      } catch {
        // not a parseable URL — mask any query pair whose name looks secret
        return s.replace(/([?&][^=&]*(?:key|token|secret|pass|auth|sig)[^=&]*)=[^&]*/gi, "$1=***");
      }
    })
    .join(",");
}

/** Punctuation that ends a sentence after a URL, rather than belonging to it. */
const SENTENCE_END = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}"]);

/**
 * Free text with every http(s) URL in it cut to its origin ("https://host/…"),
 * for a reply a caller reads. A failed download's error names the provider's
 * media URL (nanoodle's "couldn't download media (404): <url>"); the caller
 * is told which host failed, never the address of the file. Punctuation that
 * ends a sentence after a URL is kept as text.
 */
export function urlOrigins(text) {
  return String(text).replace(/\bhttps?:\/\/[^\s"'<>`]+/gi, (match) => {
    // Counted from the end in one pass (a regex anchored at the end could take quadratic time on a long URL).
    let end = match.length;
    while (end > 0 && SENTENCE_END.has(match[end - 1])) end--;
    const url = match.slice(0, end), trailing = match.slice(end);
    let shown;
    try {
      const u = new URL(url);
      shown = `${u.protocol}//${u.host}${u.pathname === "/" && !u.search && !u.hash ? "" : "/…"}`;
    } catch {
      shown = "(a URL)";
    }
    return shown + trailing;
  });
}
