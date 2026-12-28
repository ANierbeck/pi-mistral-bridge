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

const REDACTED = '<redacted>';
/**
 * The JSON form of an authorization key: `"authorization": "..."`, also
 * prefixed (`proxy-authorization`), in any letter case, spaces around the colon
 * allowed. Group 1 keeps the key, separator and opening quote, group 2 the
 * closing quote, so the line keeps its shape. The value consumes whole escape
 * pairs, so an escaped quote does not end it. It is an unrolled loop: each
 * character has one way to match, which rules out catastrophic backtracking.
 */
const AUTH_HEADER_JSON_RE = /("[\w-]*authorization"\s*:\s*")[^"\\]*(?:\\.[^"\\]*)*(")/gi;
/**
 * The same form one level down, in a JSON document logged as a string: the
 * delimiting quotes are `\"`, and every backslash of the inner value is doubled
 * (an inner `\"` reads `\\\"`, an inner `\\` reads `\\\\`).
 */
const AUTH_HEADER_STRINGIFIED_JSON_RE =
  /(\\"[\w-]*authorization\\"\s*:\s*\\")[^"\\]*(?:\\\\(?:\\"|\\\\|[^"\\])[^"\\]*)*(\\")/gi;
/**
 * The plain header form `Authorization: VALUE`: the value starts with a
 * non-quote character and runs to the next quote, backslash or line end.
 */
const AUTH_HEADER_PLAIN_RE = /(\bauthorization\s*:\s*)[^"\\\s][^"\\]*/gi;

/**
 * Redacts the VALUE of any Authorization header in a debug-log line
 * (AGENTS.md §15): the JSON form (`"authorization":"Basic ..."`), also
 * stringified once inside another string, and the plain header form
 * (`Authorization: ApiKey ...`), in any letter case. Only the value is
 * replaced; key, separator and quotes stay, so a JSONL line keeps its shape.
 */
export function redactAuthorizationHeaderValues(line: string): string {
  return line
    .replace(AUTH_HEADER_JSON_RE, `$1${REDACTED}$2`)
    .replace(AUTH_HEADER_STRINGIFIED_JSON_RE, `$1${REDACTED}$2`)
    .replace(AUTH_HEADER_PLAIN_RE, `$1${REDACTED}`);
}
