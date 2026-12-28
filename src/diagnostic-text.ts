import { stripVTControlCharacters } from 'node:util';

const REDACTED = '<redacted>';
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/g;
/** A property name that holds a credential: `authorization`, `Proxy-Authorization`, … */
const AUTHORIZATION_KEY_RE = /authorization$/i;
/** The properties that name a header in a name/value pair, and those that hold its value. */
const PAIR_NAME_KEY_RE = /^(?:name|key|header)$/i;
const PAIR_VALUE_KEY_RE = /^values?$/i;
/**
 * A name/value header pair written as text (`"name":"Authorization"` or
 * `name: 'Authorization'`, quotes escaped any number of times). The value may
 * precede or follow the name, on this line or another, so the whole string is
 * redacted.
 */
const AUTHORIZATION_PAIR_TEXT_RE =
  /(?:name|key|header)(?:\\*["'])?\s*:\s*\\*["'][\w-]*authorization\\*["']/i;
/**
 * `authorization`, optionally closed by a quote behind any number of
 * backslashes, then `:` or `=`: group 1. Everything from there to the end of
 * the line is the value, whatever its quoting (Digest parameters included). A
 * line of the value that ends in `Bearer` takes the next non-blank line with it:
 * the token is there, and no later pattern can find it without the scheme.
 */
const AUTHORIZATION_TEXT_RE =
  /(authorization(?:\\*["'])?\s*[:=]\s*)[^\r\n]+(?:(?<=Bearer[^\S\r\n]*)\s+[^\r\n]+)*/gi;
/** An authorization value that is one `Bearer` token and nothing else. */
const BEARER_ONLY_VALUE_RE = /^Bearer\s+(?:[A-Za-z0-9._~+/=-]+|<redacted>)\s*$/i;

/**
 * Terminal-safe diagnostics text (ADR-0025). Config files, model names and
 * discovery errors are untrusted input: escape sequences would be interpreted by
 * a headless terminal, and an error message may echo a credential. It also
 * sanitises the error records (ADR-0013). After an `…authorization:` or `=` the
 * rest of the line is redacted (and the next one behind a trailing `Bearer`),
 * and a text holding a name/value authorization header pair is redacted as a
 * whole.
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
  if (AUTHORIZATION_PAIR_TEXT_RE.test(clean)) return REDACTED;
  return (
    clean
      // the whole value, whatever its scheme; first, so that no pattern below can
      // consume the header name and leave the credential behind it
      .replace(AUTHORIZATION_TEXT_RE, (match, head: string) =>
        BEARER_ONLY_VALUE_RE.test(match.slice(head.length))
          ? `${head}Bearer ${REDACTED}`
          : `${head}${REDACTED}`
      )
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
      // `token=…`, `api_key: …`, `password=…`; `Bearer` values were handled above
      // a prefix such as `MISTRAL_` or a quote around the name does not hide it
      .replace(
        /([A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|token|secret|password))(["']?\s*[=:]\s*)(?!<redacted>)(?!Bearer\s)\S+/gi,
        `$1$2${REDACTED}`
      )
      // provider-style secret keys (e.g. `sk-…`)
      .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, REDACTED)
  );
}

function redactText(text: string, secrets: ReadonlySet<string>): string {
  let clean = text;
  for (const secret of secrets) {
    if (secret) clean = clean.split(secret).join(REDACTED);
  }
  if (AUTHORIZATION_PAIR_TEXT_RE.test(clean)) return REDACTED;
  return clean
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(AUTHORIZATION_TEXT_RE, `$1${REDACTED}`);
}

/** Whether `holder` is a header pair naming an authorization header, and `key` holds its value. */
function isAuthorizationPairValue(holder: object, key: string): boolean {
  return (
    PAIR_VALUE_KEY_RE.test(key) &&
    Object.entries(holder).some(
      ([name, header]) =>
        PAIR_NAME_KEY_RE.test(name) &&
        typeof header === 'string' &&
        AUTHORIZATION_KEY_RE.test(header)
    )
  );
}

/**
 * `JSON.stringify` of a debug-log record with credentials redacted on a best
 * effort basis (AGENTS.md §15): registered `secrets`, `Bearer` values, the
 * value of every property or header pair named `…authorization`, and in any
 * string the rest of a line after an `…authorization:` or `=`. A string holding
 * a textual name/value authorization pair is redacted as a whole. It works on
 * the record, not on the serialised line, where escaping hides these forms. It
 * prefers redacting too much; the record itself is not changed.
 */
export function stringifyRedactedRecord(record: object, secrets: ReadonlySet<string>): string {
  return JSON.stringify(record, function (this: object, key: string, value: unknown): unknown {
    // an omitted property stays omitted
    if (value === undefined) return value;
    if (AUTHORIZATION_KEY_RE.test(key) || isAuthorizationPairValue(this, key)) return REDACTED;
    if (typeof value === 'string') return redactText(value, secrets);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    // a replacer cannot rename a property: copy the object if a name holds a credential
    const entries = Object.entries(value);
    if (entries.every(([name]) => redactText(name, secrets) === name)) return value;
    return withRedactedNames(entries, secrets);
  });
}

/**
 * A copy of the object with redacted property names. Names that redact to the
 * same text are numbered, so that no property is dropped. Authorization values
 * are redacted here, by their original name: the redacted or numbered name may
 * no longer end in `authorization`.
 */
function withRedactedNames(
  entries: [string, unknown][],
  secrets: ReadonlySet<string>
): Record<string, unknown> {
  const taken = new Set<string>();
  return Object.fromEntries(
    entries.map(([name, entry]) => {
      const redactedName = redactText(name, secrets);
      let unique = redactedName;
      for (let count = 2; taken.has(unique); count++) unique = `${redactedName} (${count})`;
      taken.add(unique);
      const hidden = entry !== undefined && AUTHORIZATION_KEY_RE.test(name);
      return [unique, hidden ? REDACTED : entry];
    })
  );
}
