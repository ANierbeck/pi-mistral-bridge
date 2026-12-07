import { stripVTControlCharacters } from 'node:util';

/**
 * Terminal-safe diagnostics text (ADR-0025). Config files, model names and
 * discovery errors are untrusted input: escape sequences would be interpreted by
 * a headless terminal, and an error message may echo a credential.
 */
export function safeDiagnosticText(text: string): string {
  // stripVTControlCharacters removes ANSI sequences; leftover C0/C1 control
  // characters (BEL, backspace, …) are neutralized in a codepoint loop (a
  // regex over that range trips no-control-regex) while tabs and newlines stay.
  let clean = '';
  for (const char of stripVTControlCharacters(text)) {
    const code = char.codePointAt(0) ?? 0;
    const printable =
      char === '\n' ||
      char === '\r' ||
      char === '\t' ||
      !(code < 0x20 || (code >= 0x7f && code <= 0x9f));
    clean += printable ? char : '?';
  }
  return (
    clean
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>')
      // `token=…`, `api_key: …`, `password=…`; `Bearer` values were handled above
      // a prefix such as `MISTRAL_` or a quote around the name does not hide it
      .replace(
        /([A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|token|secret|password|authorization))(["']?\s*[=:]\s*)(?!<redacted>)(?!Bearer\s)\S+/gi,
        '$1$2<redacted>'
      )
      // provider-style secret keys (e.g. `sk-…`)
      .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, '<redacted>')
  );
}
