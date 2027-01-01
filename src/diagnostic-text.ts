const REDACTED = '<redacted>';
/** `word` as a pattern that matches it in any case, for a pattern without the `i` flag. */
const anyCase = (word: string): string =>
  word.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
/** A property or header name that holds a credential: `…authorization`, `Cookie`, `Set-Cookie`. */
const CREDENTIAL_NAME_RE = /(?:authorization|cookie)$/i;
/** An API key name; alone it also announces a value without a separator. */
const API_KEY_NAME = String.raw`api[_-]?key`;
/**
 * The names whose assigned value is a credential. `secret` also with `key` or
 * `access_key` behind it, as in `AWS_SECRET_ACCESS_KEY`, and `access_key` also
 * with `id` (`AWS_ACCESS_KEY_ID`); no other suffix, so that `max_tokens` or
 * `password_policy` are not names.
 */
const ASSIGNMENT_NAME = String.raw`(?:${API_KEY_NAME}|token|secret(?:(?:[_-]?access)?[_-]?key)?|access[_-]?key(?:[_-]?id)?|private[_-]?key|password)`;
/**
 * A text that ends in an assignment name, possibly behind a prefix
 * (`client_secret`, `accessToken`): a property of a debug record whose string
 * value is a credential, or the name in an assignment head.
 */
const ENDS_WITH_ASSIGNMENT_NAME_RE = new RegExp(`${ASSIGNMENT_NAME}$`, 'i');
/** Properties that end in `token` but hold a progress or page marker. */
const MARKER_TOKEN_NAMES: ReadonlySet<string> = new Set([
  'progressToken',
  'nextToken',
  'pageToken',
]);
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
const VALUE_CONTINUES_RE = new RegExp(`(?:bearer|basic|digest|${ASSIGNMENT_NAME}|[=:])$`, 'i');
/** A value that is already redacted, quoted or not, with or without a trailing comma. */
const REDACTED_VALUE_RE = /^(?:\\*["'])?<redacted>(?:\\*["'])?,?$/;
/** An authorization value that is one `Bearer` token and nothing else. */
const BEARER_ONLY_VALUE_RE = /^Bearer\s+(?:[A-Za-z0-9._~+/=-]+|<redacted>)\s*$/i;
/** An assignment name, optionally closed by a quote behind any number of backslashes. */
const QUOTED_NAME = String.raw`${ASSIGNMENT_NAME}(?:\\*["'])?`;
const BEARER_VALUE_CHAR = String.raw`[A-Za-z0-9._~+/=-]`;
const BEARER_VALUE = `${BEARER_VALUE_CHAR}+`;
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
/**
 * The first line of a PEM or PGP private key block; the groups are the words in
 * front of `PRIVATE KEY` and the ` BLOCK` of PGP behind it.
 */
const KEY_BLOCK_BEGIN_RE = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----/g;
/** A header or assignment name; key data holds none. */
const KEY_BLOCK_NAME_RE = new RegExp(`authorization|cookie|${ASSIGNMENT_NAME}`, 'i');
/** Provider-style secret keys (`sk-…`). */
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{10,}/gi;
/**
 * An assignment name, separator and the opening quote of its value; the groups
 * are the backslashes in front of the quote and the quote.
 */
const QUOTED_VALUE_HEAD_RE = new RegExp(String.raw`${QUOTED_NAME}\s*[=:]\s*(\\*)(["'])`, 'gi');
/** More than the longest assignment name takes. */
const ASSIGNMENT_NAME_WINDOW = 20;
const BACKSLASH_RE = /\\/;
const SPACE_RE = /\s/;
/**
 * Stands for a space of a quoted value while {@link ASSIGNMENT_RE} runs; no
 * input holds it ({@link withoutJoinedSpace}).
 */
const JOINED_SPACE = '\uffff';
/** The characters of a value behind a URL-encoded separator, up to a quote. */
const ENCODED_VALUE = String.raw`[^&\s"'\\<]+`;
/** An assignment whose separator is URL-encoded; the value ends in front of the next parameter. */
const ENCODED_ASSIGNMENT_RE = new RegExp(`(${ASSIGNMENT_NAME}%3D)${ENCODED_VALUE}`, 'gi');
/** Punctuation and then nothing more of the value: what stands behind a closing quote. */
const CLOSING_PUNCTUATION = String.raw`[)\]}>,;.:!?]*(?![^&\s"\\<])`;
/**
 * What is left of an encoded value behind a `'` that more of the value follows,
 * also when the value starts with it. A `'` at the end or in front of
 * {@link CLOSING_PUNCTUATION} stays: it closes a quoted URL.
 */
const ENCODED_QUOTED_REST_RE = new RegExp(
  `(${ASSIGNMENT_NAME}%3D)(?:${REDACTED})?(?:'+(?!${CLOSING_PUNCTUATION})${ENCODED_VALUE})+`,
  'gi'
);
/** The words that announce a credential behind whitespace only. */
const KEY_ANNOUNCER = String.raw`(?:${API_KEY_NAME}|basic)`;
/**
 * `apikey x`, `Basic x`. A value that ends in an announcing word is not one, so
 * that the word can announce what follows it.
 */
const ANNOUNCED_KEY_RE = new RegExp(
  String.raw`(${KEY_ANNOUNCER}\s+)(?!${BEARER_VALUE_CHAR}*${KEY_ANNOUNCER}\s)(${BEARER_VALUE})`,
  'gi'
);
/** A word that heads a value behind a separator: a header or assignment name, `Bearer`. */
const HEAD_WORD = String.raw`(?:authorization|cookie|bearer|${ASSIGNMENT_NAME})`;
/** `Bearer` up to a value that {@link BEARER_RE} does not see, as in `Bearer: x`, `Bearer "x"`. */
const PUNCTUATED_BEARER = String.raw`Bearer(?::[ \t]*(?:\\*["'])?|[ \t]+\\*["'])`;
/**
 * An announced value that ends in the `Bearer` of a punctuated value, as in
 * `apikey xBearer: y`: {@link ANNOUNCED_KEY_RE} takes the head of `y` with it.
 */
const ANNOUNCED_BEARER_HEAD_RE = new RegExp(
  String.raw`(${KEY_ANNOUNCER}\s+)(${BEARER_VALUE_CHAR}*(?=${PUNCTUATED_BEARER}${BEARER_VALUE_CHAR})Bearer)`,
  'gi'
);
/**
 * {@link PUNCTUATED_BEARER} with a space or quote in front of the value; a
 * glued value belongs to whatever takes the word.
 */
const SEPARATED_BEARER = String.raw`Bearer(?::(?:[ \t]+(?:\\*["'])?|\\*["'])|[ \t]+\\*["'])`;
/**
 * The word that announces a value and that value, if the value is a whole word
 * and not the head of what follows it. A `=` behind an API key name is a
 * separator, not a value. {@link redactAssignedValues} takes these in front of
 * {@link ASSIGNMENT_RE}. The `=` is tested in front of its lookbehind: the
 * other way round the lookbehind reads the white space back at every position
 * the announcer gives up, which is quadratic on Node 22.
 */
const ASSIGNED_VALUE_RE = new RegExp(
  String.raw`(${KEY_ANNOUNCER}\s+|${SEPARATED_BEARER})` +
    String.raw`(?!=(?<=${API_KEY_NAME}\s+=)|${BEARER_VALUE_CHAR}*(?:${KEY_ANNOUNCER}\s|bearer\s|${ASSIGNMENT_HEAD}))` +
    String.raw`(${BEARER_VALUE})(?!${BEARER_VALUE_CHAR})` +
    String.raw`(?!(?<=${HEAD_WORD})(?:\\*["'])?\s*(?:[=:]|%3D)(?=[\s=]*[^\s=]))`,
  'gi'
);
/** Text that ends in the value of an assignment, or in announcing words behind that value. */
const ASSIGNED_WORD_RE = new RegExp(
  String.raw`${QUOTED_NAME}\s*(?:[=:]|%3D)\s*\S*(?:(?<=${KEY_ANNOUNCER})\s+\S*${KEY_ANNOUNCER})*$`,
  'i'
);
/** More than a name, a separator and an announcing word take. */
const ASSIGNED_WORD_WINDOW = 100;
/** {@link PUNCTUATED_BEARER} and its value. */
const PUNCTUATED_BEARER_RE = new RegExp(`(${PUNCTUATED_BEARER})${BEARER_VALUE}`, 'gi');
/** The part of a URL in front of the `@` of its authority; scheme and host stay. */
const URL_CREDENTIALS_RE = /:\/\/[^\s/?#"]+@/g;

/**
 * An environment variable that holds a credential, by its upper-case name, or
 * the header `x-api-key`. Narrow on purpose: `token` or `TOKEN_URL` is none.
 */
const PAIR_CREDENTIAL_NAME = String.raw`(?:[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|SECRET_KEY|ACCESS_KEY|PRIVATE_KEY|PASSWORD)|${anyCase('x-api-key')})`;
/** White space, also as written in an escaped string. */
const PAIR_SPACE = String.raw`(?:\s|\\+[nrt])*`;
/**
 * The head of a textual name/value pair with a {@link PAIR_CREDENTIAL_NAME},
 * whose `value` follows directly. The groups are what stands between name and
 * value, and the backslashes and quote that open the value, if it is quoted.
 * The `value` may be glued to the name: an error record drops line breaks.
 */
const NAMED_VALUE_HEAD_RE = new RegExp(
  `(?:${anyCase('name')}|${anyCase('key')}|${anyCase('header')})` +
    String.raw`(?:\\*["'])?\s*:\s*(?:\\*["'])?${PAIR_CREDENTIAL_NAME}(?:(?![\w-])|(?=[Vv]alue))` +
    String.raw`(?:\\*["'])?(${PAIR_SPACE}(?:,${PAIR_SPACE})?)(?:\\*["'])?${anyCase('value')}` +
    String.raw`(?:\\*["'])?\s*:(?:\s*(\\*)(["'])|[ \t]*)`,
  'g'
);
/** An unquoted value up to the end of its line. */
const LINE_REST_RE = /[^\r\n]*/y;
/** The same in an escaped string, where the line also ends at a written `\n` or `\r`. */
const ESCAPED_LINE_REST_RE = /(?:(?!\\[nr])[^\r\n])*/y;

/** The words a credential pattern starts with. */
const CREDENTIAL_HEAD_WORDS = [
  'authorization',
  'cookie',
  'bearer',
  'token',
  'secret',
  'password',
  'api[_-]?key',
  'access[_-]?key',
  'private[_-]?key',
  'sk-',
  'name',
  'key',
  'header',
];
/** {@link CREDENTIAL_HEAD_WORDS} in any case; the `i` flag would widen the final characters. */
const CREDENTIAL_HEAD = anyCase(CREDENTIAL_HEAD_WORDS.join('|'));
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

/**
 * Where the quoted value that starts at `start` ends: behind its closing quote,
 * or at the end of the line if there is none. The closing quote has as many
 * backslashes in front of it as the opening one (`escapes`), and any number of
 * escaped pairs of them.
 */
function quotedValueEnd(text: string, start: number, quote: string, escapes: number): number {
  let backslashes = 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (char === '\n' || char === '\r') return index;
    if (char === quote && backslashes % (2 * escapes + 2) === escapes) return index + 1;
    backslashes = char === '\\' ? backslashes + 1 : 0;
  }
  return text.length;
}

/**
 * Where the run of characters that match `char` and end at `end` starts, not in
 * front of `start`. Walked back by hand: a pattern anchored at the end only is
 * quadratic.
 */
function runStart(text: string, start: number, end: number, char: RegExp): number {
  let index = end;
  while (index > start && char.test(text.charAt(index - 1))) index--;
  return index;
}

/**
 * Whether the text from `start` up to the quote at `end` ends in an assignment
 * head: a name, optionally closed by a quote behind backslashes, `:` or `=`,
 * then white space and backslashes, all padding of any length. The quote at
 * `end` then opens a nested value, it does not close the enclosing one.
 */
function endsWithAssignmentHead(text: string, start: number, end: number): boolean {
  const padding = runStart(text, start, end, BACKSLASH_RE);
  const separator = runStart(text, start, padding, SPACE_RE) - 1;
  if (separator < start || !':='.includes(text.charAt(separator))) return false;
  let nameEnd = runStart(text, start, separator, SPACE_RE);
  if (nameEnd > start && `"'`.includes(text.charAt(nameEnd - 1)))
    nameEnd = runStart(text, start, nameEnd - 1, BACKSLASH_RE);
  const inFront = text.slice(Math.max(start, nameEnd - ASSIGNMENT_NAME_WINDOW), nameEnd);
  return ENDS_WITH_ASSIGNMENT_NAME_RE.test(inFront);
}

/**
 * The text with the spaces of every quoted assignment value replaced by
 * {@link JOINED_SPACE}, so that {@link ASSIGNMENT_RE} takes the value as a whole.
 * Where the closing quote of a value opens a nested one, the end of the value is
 * unknown: everything from the value on is redacted.
 */
function joinQuotedValues(text: string): string {
  let joined = '';
  let copied = 0;
  QUOTED_VALUE_HEAD_RE.lastIndex = 0;
  for (let head = QUOTED_VALUE_HEAD_RE.exec(text); head; head = QUOTED_VALUE_HEAD_RE.exec(text)) {
    const [, escapes = '', quote = ''] = head;
    const start = QUOTED_VALUE_HEAD_RE.lastIndex;
    const end = quotedValueEnd(text, start, quote, escapes.length);
    if (text[end - 1] === quote && endsWithAssignmentHead(text, start, end - 1))
      return joined + text.slice(copied, start) + REDACTED;
    joined += text.slice(copied, start) + text.slice(start, end).replaceAll(' ', JOINED_SPACE);
    copied = end;
    // no character is scanned twice
    QUOTED_VALUE_HEAD_RE.lastIndex = end;
  }
  return joined + text.slice(copied);
}

/** `token=…` and its relatives, a quoted value with spaces included. */
function redactAssignments(text: string): string {
  return joinQuotedValues(text)
    .replace(ASSIGNMENT_RE, `$1$2${REDACTED}`)
    .replaceAll(JOINED_SPACE, ' ');
}

/** At least 8 characters and more than a plain word: a digit, `+`, `/`, `=` or camel case. */
function looksLikeKey(value: string): boolean {
  return value.length >= 8 && /[0-9+/=]|[a-z][A-Z]/.test(value);
}

/**
 * The text with every private key block replaced, up to its END line or to
 * the end of the text if there is none. It runs in front of every other shape:
 * they would take the words of a BEGIN line for a value. A block that holds a
 * header or assignment name has no END line to trust, because what the name
 * redacts may lie behind it.
 */
function redactKeyBlocks(text: string): string {
  // a header pair hides the whole string; a replaced block could break it up
  if (HEADER_PAIR_TEXT_RE.test(text)) return REDACTED;
  let clean = '';
  let copied = 0;
  KEY_BLOCK_BEGIN_RE.lastIndex = 0;
  for (let begin = KEY_BLOCK_BEGIN_RE.exec(text); begin; begin = KEY_BLOCK_BEGIN_RE.exec(text)) {
    const endLine = `-----END ${begin[1] ?? ''}PRIVATE KEY${begin[2] ?? ''}-----`;
    const bodyStart = KEY_BLOCK_BEGIN_RE.lastIndex;
    const end = text.indexOf(endLine, bodyStart);
    const ends = end >= 0 && !KEY_BLOCK_NAME_RE.test(text.slice(bodyStart, end));
    clean += text.slice(copied, begin.index) + REDACTED;
    copied = ends ? end + endLine.length : text.length;
    KEY_BLOCK_BEGIN_RE.lastIndex = copied;
  }
  return clean + text.slice(copied);
}

/**
 * A value announced by a word that is itself the value of an assignment, as in
 * `private_key: apikey x` or `private_key: Bearer: x`: the assignment would
 * take the word and leave `x`. An announced key still has to look like one.
 */
function redactAssignedValues(text: string): string {
  return text.replace(
    ASSIGNED_VALUE_RE,
    (match, announcer: string, value: string, offset: number) => {
      const isBearer = /^bearer/i.test(announcer);
      const wordLength = isBearer ? 'bearer'.length : announcer.trimEnd().length;
      const start = Math.max(0, offset - ASSIGNED_WORD_WINDOW);
      const upToWord = text.slice(start, offset + wordLength);
      return (isBearer || looksLikeKey(value)) && ASSIGNED_WORD_RE.test(upToWord)
        ? `${announcer}${REDACTED}`
        : match;
    }
  );
}

/** Headers, `Bearer` values, assignments, `sk-` keys and header pairs. */
function redactEstablishedShapes(text: string): string {
  if (HEADER_PAIR_TEXT_RE.test(text)) return REDACTED;
  // headers first, so that no pattern below can consume a header name and
  // leave the credential behind it
  const withoutBearer = redactHeaderValues(text)
    .replace(LABELLED_BEARER_RE, (match, value: string | undefined) =>
      value === undefined ? match : `Bearer ${REDACTED}`
    )
    .replace(BEARER_RE, `Bearer ${REDACTED}`);
  return redactAssignments(redactAssignedValues(withoutBearer)).replace(SK_KEY_RE, REDACTED);
}

/**
 * Where an announced key would take the head of a `Bearer` value, everything
 * from the announced key on is redacted.
 */
function redactSwallowedBearerHead(text: string): string {
  for (const match of text.matchAll(ANNOUNCED_BEARER_HEAD_RE)) {
    const [, announcer = '', value = ''] = match;
    if (looksLikeKey(value)) return text.slice(0, match.index + announcer.length) + REDACTED;
  }
  return text;
}

/**
 * Encoded assignments, announced keys, punctuated `Bearer` values and URL
 * credentials. It runs on the result of {@link redactEstablishedShapes} and only
 * redacts more of it. The quoted rest of an encoded value comes last, so that
 * it cannot take the word that announces a key.
 */
function redactFurtherShapes(text: string): string {
  return (
    redactSwallowedBearerHead(text.replace(ENCODED_ASSIGNMENT_RE, `$1${REDACTED}`))
      .replace(ANNOUNCED_KEY_RE, (match, announcer: string, value: string) =>
        looksLikeKey(value) ? `${announcer}${REDACTED}` : match
      )
      // behind the announced keys, so that `Bearer: apikey x` keeps its `apikey`
      .replace(PUNCTUATED_BEARER_RE, `$1${REDACTED}`)
      .replace(URL_CREDENTIALS_RE, `://${REDACTED}@`)
      .replace(ENCODED_QUOTED_REST_RE, `$1${REDACTED}`)
  );
}

/** Where the value of a {@link NAMED_VALUE_HEAD_RE} match ends, its closing quote left out. */
function namedValueEnd(text: string, start: number, head: RegExpExecArray): number {
  const [, between = '', escapes = '', quote] = head;
  if (quote === undefined) {
    const lineRest = between.includes('\\') ? ESCAPED_LINE_REST_RE : LINE_REST_RE;
    lineRest.lastIndex = start;
    return start + (lineRest.exec(text)?.[0].length ?? 0);
  }
  const end = quotedValueEnd(text, start, quote, escapes.length);
  const closing = escapes + quote;
  return text.slice(end - closing.length, end) === closing ? end - closing.length : end;
}

/**
 * The value of every textual name/value pair with a credential name. It runs
 * last and only redacts more of what the other shapes leave.
 */
function redactNamedValues(text: string): string {
  let clean = '';
  let copied = 0;
  NAMED_VALUE_HEAD_RE.lastIndex = 0;
  for (let head = NAMED_VALUE_HEAD_RE.exec(text); head; head = NAMED_VALUE_HEAD_RE.exec(text)) {
    const start = NAMED_VALUE_HEAD_RE.lastIndex;
    const end = namedValueEnd(text, start, head);
    // an empty value stays empty
    if (end <= start) continue;
    clean += text.slice(copied, start) + REDACTED;
    copied = end;
    NAMED_VALUE_HEAD_RE.lastIndex = end;
  }
  return clean + text.slice(copied);
}

/** The credential patterns shared by the screen, the error record and the debug log. */
function redactCredentials(text: string): string {
  return redactNamedValues(redactFurtherShapes(redactEstablishedShapes(redactKeyBlocks(text))));
}

/** `text` without {@link JOINED_SPACE}, which would come out of the redaction as a space. */
function withoutJoinedSpace(text: string): string {
  return text.replaceAll(JOINED_SPACE, '\ufffd');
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
  return redactCredentials(withoutTerminalControls(withoutJoinedSpace(text), control));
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
 * redacted as it is, as a title or link sequence can hold a credential. The
 * established shapes decide that before the further ones, so that the latter
 * cannot bring up a string in which the removal has cut the head of another
 * credential. Secrets are looked for before that removal, which can take the
 * start of a secret for part of an ANSI sequence, and after it, which joins a
 * secret that a sequence splits. Key blocks are looked for twice for the same
 * reason; one that is whole does not decide about the removal.
 *
 * The whole string becomes `<redacted>` if it holds a textual header pair
 * ({@link HEADER_PAIR_TEXT_RE}), or if neither text hides all: it holds a split
 * pair and, pairs aside, something is redacted only in the text as it is.
 */
function redactText(text: string, secrets: ReadonlySet<string>): string {
  const hidden = redactKeyBlocks(withoutJoinedSpace(withoutSecrets(text, secrets)));
  const readable = withoutTerminalControls(hidden, droppedExceptWhitespace);
  const clean = redactEstablishedShapes(redactKeyBlocks(withoutSecrets(readable, secrets)));
  if (clean !== readable) return redactNamedValues(redactFurtherShapes(clean));
  const kept = redactEstablishedShapes(hidden);
  // a title sequence can hold the shape; a split pair is not seen as it is
  if (kept !== hidden)
    return holdsSplitPair(hidden) ? REDACTED : redactNamedValues(redactFurtherShapes(kept));
  const further = redactFurtherShapes(readable);
  if (further !== readable) return redactNamedValues(further);
  const asItIs = redactFurtherShapes(hidden);
  const pairsBehindControls = redactNamedValues(readable);
  const asItIsPairs = redactNamedValues(asItIs);
  // no pair shows without the controls
  if (pairsBehindControls === readable) return asItIsPairs;
  // only pairs are redacted: what is left without the controls hides all of them
  if (asItIs === hidden) return pairsBehindControls;
  // something else is redacted too (a title URL), which only the as-it-is text
  // hides; with a pair that controls split, neither text hides all
  return holdsSplitPair(hidden) ? REDACTED : asItIsPairs;
}

/**
 * Whether `text` holds a name/value pair that shows only without its terminal
 * controls. It is asked of the text as it was: the redaction of another shape
 * can take the head of such a pair.
 */
function holdsSplitPair(text: string): boolean {
  const readable = withoutTerminalControls(redactNamedValues(text), droppedExceptWhitespace);
  return redactNamedValues(readable) !== readable;
}

/** Whether `name` is one whose string value is a credential. */
function isSecretName(name: string): boolean {
  return ENDS_WITH_ASSIGNMENT_NAME_RE.test(name) && !MARKER_TOKEN_NAMES.has(name);
}

/**
 * Whether `holder` is a name/value pair (a header, an environment variable)
 * with a credential name, and `key` holds its value.
 */
function isCredentialPairValue(holder: object, key: string, value: unknown): boolean {
  if (!PAIR_VALUE_KEY_RE.test(key)) return false;
  const isText = typeof value === 'string' || Array.isArray(value);
  return Object.entries(holder).some(
    ([property, name]) =>
      PAIR_NAME_KEY_RE.test(property) &&
      typeof name === 'string' &&
      (CREDENTIAL_NAME_RE.test(name) || (isText && isSecretName(name)))
  );
}

/** Whether the property's own name says that its value is a credential. */
function isCredentialProperty(name: string, value: unknown): boolean {
  if (CREDENTIAL_NAME_RE.test(name)) return true;
  return typeof value === 'string' && isSecretName(name);
}

/**
 * `JSON.stringify` of a debug-log record with credentials redacted on a best
 * effort basis (AGENTS.md §15): registered `secrets`, the value of every
 * property or name/value pair named `…authorization` or `…cookie`, the string
 * value of every property or pair whose name ends in an assignment name
 * ({@link MARKER_TOKEN_NAMES} excepted), and in any string what
 * {@link redactCredentials} finds. It works on the record, not on
 * the serialised line, where escaping hides these forms. It prefers redacting
 * too much; the record itself is not changed.
 */
export function stringifyRedactedRecord(record: object, secrets: ReadonlySet<string>): string {
  return JSON.stringify(record, function (this: object, key: string, value: unknown): unknown {
    // an omitted property stays omitted
    if (value === undefined) return value;
    if (isCredentialProperty(key, value) || isCredentialPairValue(this, key, value))
      return REDACTED;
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
 * no longer end as a credential name does.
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
      const hidden = entry !== undefined && isCredentialProperty(name, entry);
      return [unique, hidden ? REDACTED : entry];
    })
  );
}
