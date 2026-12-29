const REDACTED = '<redacted>';
/** A property or header name that holds a credential: `…authorization`, `Cookie`, `Set-Cookie`. */
const CREDENTIAL_NAME_RE = /(?:authorization|cookie)$/i;
/** The properties that name a header in a name/value pair, and those that hold its value. */
const PAIR_NAME_KEY_RE = /^(?:name|key|header)$/i;
const PAIR_VALUE_KEY_RE = /^values?$/i;

// Every pattern below runs on untrusted text of any size, so it must be linear:
// no leading `[…]*` that is retried at every position of a long word.

/**
 * A name/value header pair written as text (`"name":"Authorization"` or
 * `name: Cookie`, quoted or not, quotes escaped any number of times). The value
 * may precede or follow the name, on this line or another, so the whole string
 * is redacted.
 */
const HEADER_PAIR_TEXT_RE =
  /(?:name|key|header)(?:\\*["'])?\s*:\s*(?:\\*["'])?[\w-]*(?<=authorization|cookie)(?![\w-])/i;
/**
 * A credential name, optionally closed by a quote behind any number of
 * backslashes, then `:` or `=`. The value behind it ends where
 * {@link headerValueEnd} says.
 */
const HEADER_HEAD_RE = /(authorization|cookie)(?:\\*["'])?\s*[:=]\s*/gi;
/** The next non-blank line of a header value, line breaks in front of it included. */
const HEADER_VALUE_LINE_RE = /\s*[^\r\n]+/y;
/**
 * The end of a header value line whose credential is on the next line: a scheme
 * word, an assignment name, `=` or `:`. A header or assignment later on the
 * line is redacted with it, so what belongs to it must go too.
 */
const VALUE_CONTINUES_RE = /(?:bearer|basic|digest|token|api[_-]?key|secret|password|[=:])$/i;
/** A value that is already redacted, quoted or not, with or without a trailing comma. */
const REDACTED_VALUE_RE = /^(?:\\*["'])?<redacted>(?:\\*["'])?,?$/;
/** An authorization value that is one `Bearer` token and nothing else. */
const BEARER_ONLY_VALUE_RE = /^Bearer\s+(?:[A-Za-z0-9._~+/=-]+|<redacted>)\s*$/i;
/** The names whose assigned value is a credential. */
const ASSIGNMENT_NAME = String.raw`(?:api[_-]?key|token|secret|password)`;
/** An assignment name, optionally closed by a quote behind any number of backslashes. */
const QUOTED_NAME = String.raw`${ASSIGNMENT_NAME}(?:\\*["'])?`;
const BEARER_VALUE = String.raw`[A-Za-z0-9._~+/=-]+`;
/**
 * A name that heads an assignment: something other than `=` and space follows
 * the separator. Without it, the `=` closes a value that ends in a name.
 */
const ASSIGNMENT_HEAD = String.raw`${QUOTED_NAME}\s*[=:](?=[\s=]*[^\s=])`;
/** A word that names the value behind it, as in `Bearer token x` or `Bearer Bearer x`. */
const BEARER_LABEL = String.raw`(?:bearer|${ASSIGNMENT_NAME})(?!\s*[=:])\s+(?:\\*["'])?`;
/**
 * The value behind label words. A word that holds an assignment head or ends in
 * `Bearer` is not one: the rules below need it. The value is optional so that a
 * chain of labels is scanned once.
 */
const LABELLED_BEARER_RE = new RegExp(
  String.raw`Bearer\s+(?:${BEARER_LABEL})+` +
    String.raw`((?![A-Za-z0-9._~+/=-]*(?:${ASSIGNMENT_HEAD}|bearer\s))${BEARER_VALUE})?`,
  'gi'
);
/**
 * `Bearer x`. A name that heads an assignment (`Bearer token: x`) is left to
 * {@link ASSIGNMENT_RE}, which takes its value. The word has to be a name as a
 * whole (`access_token`), so that a credential ending in `token` stays redacted.
 */
const BEARER_RE = new RegExp(
  String.raw`Bearer\s+(?!(?:[A-Za-z]+[_-])*${ASSIGNMENT_HEAD})${BEARER_VALUE}`,
  'gi'
);
/**
 * `token=…`, `api_key: …`, `password=…`; a prefix such as `MISTRAL_` or a quote
 * around the name, behind any number of backslashes, does not hide it. The
 * value ends at a space or a line end; one that ends in the head of the next
 * assignment takes that assignment's value too. `Bearer` values are left to
 * {@link BEARER_RE}.
 */
const ASSIGNMENT_RE = new RegExp(
  String.raw`(${ASSIGNMENT_NAME})((?:\\*["'])?\s*[=:]\s*)(?!\s|<redacted>(?![^ \r\n])|Bearer\s)[^ \r\n]+` +
    String.raw`(?:(?:(?<=${QUOTED_NAME}\s*[=:])|(?<=${QUOTED_NAME})(?=\s*[=:]))\s*[^ \r\n]+)*`,
  'gi'
);
/** Provider-style secret keys (`sk-…`). */
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{10,}/gi;

/** The words a credential pattern starts with. */
const CREDENTIAL_HEAD_WORDS = [
  'authorization',
  'cookie',
  'bearer',
  'token',
  'secret',
  'password',
  'api[_-]?key',
  'sk-',
  'name',
  'key',
  'header',
];
/** {@link CREDENTIAL_HEAD_WORDS} in any case; the `i` flag would widen the final characters. */
const CREDENTIAL_HEAD = CREDENTIAL_HEAD_WORDS.join('|').replace(
  /[a-z]/g,
  (letter) => `[${letter}${letter.toUpperCase()}]`
);
/** The characters that end a control sequence for `stripVTControlCharacters`. */
const CONTROL_FINAL = String.raw`[\dA-PR-TZcf-nq-uy=><~]`;
/**
 * An ANSI escape sequence: a title sequence with its terminator or a control
 * sequence, with the final characters of `stripVTControlCharacters`. That
 * function is not used because it is quadratic on unterminated title sequences.
 * Unlike there, a title does not span another escape character: of a title
 * without a terminator, or with an escape inside, only the introducer is
 * removed, as a control sequence, and the rest stays. Where that sequence would
 * take the first letter of a credential head as its final character, the
 * introducer ends in front of the letter: `headAhead` says where that is.
 */
const ansiSequence = (headAhead: string): string =>
  String.raw`(?:\u001b\][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)|\u001b\][[\]()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*)?(?=${headAhead})|[\u001b\u009b][[\]()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*)?${CONTROL_FINAL})`;
const HEAD_AHEAD = `(?=${CONTROL_FINAL})(?:${CREDENTIAL_HEAD})`;
const ANSI_SEQUENCE = ansiSequence(HEAD_AHEAD);
/** For a matched run on its own, where the head behind an introducer is cut off. */
const ANSI_IN_RUN_RE = new RegExp(ansiSequence(`${HEAD_AHEAD}|$`), 'g');
// C0 and C1 control characters, DEL included.
const CONTROL_CHAR = String.raw`[\u0000-\u001f\u007f-\u009f]`;
const CONTROL_CHAR_RE = new RegExp(CONTROL_CHAR, 'g');
/** A run of ANSI sequences and control characters. */
const CONTROL_RUN_RE = new RegExp(`(?:${ANSI_SEQUENCE}|${CONTROL_CHAR})+`, 'g');

/** What a sink writes for a control character that is not part of an ANSI sequence. */
type ControlReplacement = (char: string) => string;
const isLineWhitespace = (char: string): boolean => char === '\t' || char === '\n' || char === '\r';
/** On screen: tabs and line breaks stay, the rest is shown as `?`. */
const shownAsQuestionMark: ControlReplacement = (char) => (isLineWhitespace(char) ? char : '?');
/** In a debug record, for matching: tabs and line breaks stay, the rest is dropped. */
const droppedExceptWhitespace: ControlReplacement = (char) => (isLineWhitespace(char) ? char : '');

/**
 * `text` without ANSI sequences, each other control character replaced by
 * `control`. A run directly behind `Bearer`/`Basic` or directly before `sk-`
 * separates two words: it leaves a space if it leaves no whitespace, because
 * joining the words would hide the credential.
 */
function withoutTerminalControls(text: string, control: ControlReplacement): string {
  // the last characters in front of a run, those of earlier runs left out: a
  // sequence may also split `Bearer`/`Basic`
  let before = '';
  let copied = 0;
  return text.replace(CONTROL_RUN_RE, (run: string, offset: number) => {
    const controls = run.replace(ANSI_IN_RUN_RE, '');
    const end = offset + run.length;
    before = (before + text.slice(copied, offset)).slice(-6);
    copied = end;
    const separates =
      /(?:bearer|basic)$/i.test(before) || text.slice(end, end + 3).toLowerCase() === 'sk-';
    if (!separates) return controls.replace(CONTROL_CHAR_RE, control);
    const whitespace = controls.replace(CONTROL_CHAR_RE, (char) =>
      isLineWhitespace(char) ? control(char) : ''
    );
    return whitespace || ' ';
  });
}

/**
 * Where the header value that starts at `start` ends: at the end of its line,
 * or behind following non-blank lines while the line so far cannot hold the
 * whole credential ({@link VALUE_CONTINUES_RE}; for an authorization value also
 * a first line of one single word).
 */
function headerValueEnd(text: string, start: number, isCookie: boolean): number {
  let end = start;
  for (let firstLine = true; ; firstLine = false) {
    HEADER_VALUE_LINE_RE.lastIndex = end;
    const line = HEADER_VALUE_LINE_RE.exec(text)?.[0].trim();
    if (line === undefined) return end;
    end = HEADER_VALUE_LINE_RE.lastIndex;
    const continues =
      VALUE_CONTINUES_RE.test(line) ||
      (!isCookie && firstLine && !REDACTED_VALUE_RE.test(line) && !/\s/.test(line));
    if (!continues) return end;
  }
}

/** Redacts the whole value of every textual credential header, whatever its scheme or quoting. */
function redactHeaderValues(text: string): string {
  let clean = '';
  let copied = 0;
  HEADER_HEAD_RE.lastIndex = 0;
  for (let head = HEADER_HEAD_RE.exec(text); head; head = HEADER_HEAD_RE.exec(text)) {
    const start = HEADER_HEAD_RE.lastIndex;
    const end = headerValueEnd(text, start, head[1]?.toLowerCase() === 'cookie');
    if (end === start) continue;
    const bearerOnly = BEARER_ONLY_VALUE_RE.test(text.slice(start, end));
    clean += text.slice(copied, start) + (bearerOnly ? `Bearer ${REDACTED}` : REDACTED);
    copied = end;
    HEADER_HEAD_RE.lastIndex = end;
  }
  return clean + text.slice(copied);
}

/** The credential patterns shared by the screen, the error record and the debug log. */
function redactCredentials(text: string): string {
  if (HEADER_PAIR_TEXT_RE.test(text)) return REDACTED;
  return (
    // headers first, so that no pattern below can consume a header name and
    // leave the credential behind it
    redactHeaderValues(text)
      .replace(LABELLED_BEARER_RE, (match, value: string | undefined) =>
        value === undefined ? match : `Bearer ${REDACTED}`
      )
      .replace(BEARER_RE, `Bearer ${REDACTED}`)
      .replace(ASSIGNMENT_RE, `$1$2${REDACTED}`)
      .replace(SK_KEY_RE, REDACTED)
  );
}

/**
 * Terminal-safe diagnostics text (ADR-0025). Config files, model names and
 * discovery errors are untrusted input: escape sequences would be interpreted by
 * a headless terminal, and an error message may echo a credential. It also
 * sanitises the error records (ADR-0013), which pass their own `control` to get
 * one line. Credentials are redacted on a best-effort basis
 * ({@link redactCredentials}).
 */
export function safeDiagnosticText(
  text: string,
  control: ControlReplacement = shownAsQuestionMark
): string {
  return redactCredentials(withoutTerminalControls(text, control));
}

function withoutSecrets(text: string, secrets: ReadonlySet<string>): string {
  let clean = text;
  for (const secret of secrets) {
    if (secret) clean = clean.split(secret).join(REDACTED);
  }
  return clean;
}

/**
 * A string of a debug record. Terminal controls are removed only when a
 * credential is redacted in what is left without them; otherwise the string is
 * redacted as it is, as a title or link sequence can hold a credential. Secrets
 * are looked for before that removal, which can take the start of a secret for
 * part of an ANSI sequence, and after it, which joins a secret that a sequence
 * splits.
 */
function redactText(text: string, secrets: ReadonlySet<string>): string {
  const hidden = withoutSecrets(text, secrets);
  const readable = withoutTerminalControls(hidden, droppedExceptWhitespace);
  const clean = redactCredentials(withoutSecrets(readable, secrets));
  return clean === readable ? redactCredentials(hidden) : clean;
}

/** Whether `holder` is a header pair naming a credential header, and `key` holds its value. */
function isCredentialPairValue(holder: object, key: string): boolean {
  return (
    PAIR_VALUE_KEY_RE.test(key) &&
    Object.entries(holder).some(
      ([name, header]) =>
        PAIR_NAME_KEY_RE.test(name) && typeof header === 'string' && CREDENTIAL_NAME_RE.test(header)
    )
  );
}

/**
 * `JSON.stringify` of a debug-log record with credentials redacted on a best
 * effort basis (AGENTS.md §15): registered `secrets`, the value of every
 * property or header pair named `…authorization` or `…cookie`, and in any
 * string what {@link redactCredentials} finds. It works on the record, not on
 * the serialised line, where escaping hides these forms. It prefers redacting
 * too much; the record itself is not changed.
 */
export function stringifyRedactedRecord(record: object, secrets: ReadonlySet<string>): string {
  return JSON.stringify(record, function (this: object, key: string, value: unknown): unknown {
    // an omitted property stays omitted
    if (value === undefined) return value;
    if (CREDENTIAL_NAME_RE.test(key) || isCredentialPairValue(this, key)) return REDACTED;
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
 * same text are numbered, so that no property is dropped. Credential values
 * are redacted here, by their original name: the redacted or numbered name may
 * no longer end in `authorization` or `cookie`.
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
      const hidden = entry !== undefined && CREDENTIAL_NAME_RE.test(name);
      return [unique, hidden ? REDACTED : entry];
    })
  );
}
