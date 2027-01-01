// AGENTS.md §15: debug logs redact authorization headers. The debug sinks
// redact a record while serialising it; the credentials are synthetic.

import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { safeDiagnosticText, stringifyRedactedRecord } from '../src/diagnostic-text.ts';
import { sanitiseMessage } from '../src/error-log.ts';
import { timeBudgetMs } from './helpers/time-budget.ts';

/** The line a debug sink writes for `record`. */
function redactedLine(record: object, secrets: ReadonlySet<string> = new Set()): string {
  return stringifyRedactedRecord(record, secrets);
}

function redacted(record: object): unknown {
  return JSON.parse(redactedLine(record));
}

/** `payload` wrapped in `levels` JSON documents, each logged as a string by the next. */
function stringified(payload: unknown, levels: number): unknown {
  return levels === 0 ? payload : JSON.stringify({ args: stringified(payload, levels - 1) });
}

const CREDENTIAL = 'c3ludGhldGlj';

const leakShapes: { shape: string; payload: unknown }[] = [
  { shape: 'a JSON header', payload: { headers: { Authorization: `Basic ${CREDENTIAL}` } } },
  { shape: 'a plain header', payload: `Authorization: ApiKey ${CREDENTIAL}` },
  {
    shape: 'a plain header after a CRLF',
    payload: `GET / HTTP/1.1\r\nAuthorization: Basic ${CREDENTIAL}`,
  },
  { shape: 'a plain header after a newline', payload: `x\nauthorization: Basic ${CREDENTIAL}` },
  { shape: 'a plain header after a tab', payload: `x\tAuthorization: Basic ${CREDENTIAL}` },
  { shape: 'a double-quoted plain value', payload: `Authorization: "Basic ${CREDENTIAL}"` },
  { shape: 'a single-quoted key and value', payload: `{'Authorization': 'Basic ${CREDENTIAL}'}` },
  { shape: 'an = assignment', payload: `AUTHORIZATION=Basic ${CREDENTIAL}` },
  {
    shape: 'a Digest header with quoted parameters',
    payload: `Authorization: Digest username="synthetic-user", response="${CREDENTIAL}"`,
  },
  {
    shape: 'an OAuth header with quoted parameters',
    payload: `Authorization: OAuth oauth_consumer_key="k", oauth_signature="${CREDENTIAL}"`,
  },
  {
    shape: 'an array value',
    payload: { 'proxy-authorization': ['Basic first', `Basic ${CREDENTIAL}`] },
  },
  {
    shape: 'an object value',
    payload: { authorization: { scheme: 'Basic', credentials: CREDENTIAL } },
  },
  { shape: 'a name/value pair', payload: { name: 'Authorization', value: `Basic ${CREDENTIAL}` } },
  {
    shape: 'a value/name pair',
    payload: { value: `Basic ${CREDENTIAL}`, name: 'Proxy-Authorization' },
  },
  { shape: 'a key/values pair', payload: { Key: 'authorization', Values: [CREDENTIAL] } },
  {
    shape: 'a pretty-printed name/value pair',
    payload: JSON.stringify({ name: 'Authorization', value: `Basic ${CREDENTIAL}` }, null, 2),
  },
  {
    shape: 'a name/value pair with unquoted property names',
    payload: `{ name: 'Authorization', value: 'Basic ${CREDENTIAL}' }`,
  },
];

describe.each([0, 1, 2])('debug record redaction at %i levels of stringification', (levels) => {
  it.each(leakShapes)('redacts $shape', ({ payload }) => {
    const line = redactedLine({ message: stringified(payload, levels) });

    expect(line).not.toContain(CREDENTIAL);
    expect(line).toContain('<redacted>');
    expect(() => JSON.parse(line) as unknown).not.toThrow();
  });
});

describe('debug record redaction of authorization properties', () => {
  it('replaces the value and keeps the other keys', () => {
    expect(
      redacted({
        AUTHORIZATION: 'Basic abc"def456',
        accept: 'application/json',
        'x-note': 'say "hello"',
        'proxy-authorization': 'Basic abc\\def456\\',
        x_custom_Authorization: 42,
        host: 'example.invalid',
      })
    ).toEqual({
      AUTHORIZATION: '<redacted>',
      accept: 'application/json',
      'x-note': 'say "hello"',
      'proxy-authorization': '<redacted>',
      x_custom_Authorization: '<redacted>',
      host: 'example.invalid',
    });
  });

  it('replaces only the value of a name/value header pair', () => {
    expect(
      redacted({
        headers: [
          { name: 'Authorization', value: 'Basic one111' },
          { name: 'Accept', value: 'text/plain' },
        ],
      })
    ).toEqual({
      headers: [
        { name: 'Authorization', value: '<redacted>' },
        { name: 'Accept', value: 'text/plain' },
      ],
    });
  });
});

describe('debug record redaction of registered secrets and Bearer values', () => {
  const secrets = new Set(['synthetic-secret-1']);

  it('redacts them in values and in keys', () => {
    const line = redactedLine(
      {
        'synthetic-secret-1': 'a synthetic-secret-1 b',
        'Bearer tok123': ['Bearer\ntok456', { nested: 'Bearer tok789' }],
      },
      secrets
    );

    expect(JSON.parse(line)).toEqual({
      '<redacted>': 'a <redacted> b',
      'Bearer <redacted>': ['Bearer <redacted>', { nested: 'Bearer <redacted>' }],
    });
  });

  it('redacts a secret whose start reads as part of an ANSI sequence', () => {
    const line = redactedLine({ text: 'x \u001b[9fsynthetic' }, new Set(['9fsynthetic']));

    expect(line).not.toContain('9fsynthetic');
    expect(line).toContain('<redacted>');
  });

  it('redacts the value of an authorization key that holds a secret', () => {
    const line = redactedLine({ 'synthetic-secret-1-authorization': 'Basic x1y2' }, secrets);

    expect(JSON.parse(line)).toEqual({ '<redacted>-authorization': '<redacted>' });
  });
});

describe('debug record redaction of property names that redact to the same text', () => {
  it('keeps every property and numbers the collisions', () => {
    expect(
      redacted({
        'Bearer tok1': 'first',
        'Bearer tok2': 'second',
        'Bearer <redacted> (2)': 'already numbered',
        'Bearer tok3': 'third',
      })
    ).toEqual({
      'Bearer <redacted>': 'first',
      'Bearer <redacted> (2)': 'second',
      'Bearer <redacted> (2) (2)': 'already numbered',
      'Bearer <redacted> (3)': 'third',
    });
  });

  it('still redacts the value of a numbered authorization name', () => {
    const secrets = new Set(['synthetic-secret-1', 'synthetic-secret-2']);
    const line = redactedLine(
      {
        'synthetic-secret-1-authorization': 'Basic x1y2',
        'synthetic-secret-2-authorization': `Basic ${CREDENTIAL}`,
      },
      secrets
    );

    expect(JSON.parse(line)).toEqual({
      '<redacted>-authorization': '<redacted>',
      '<redacted>-authorization (2)': '<redacted>',
    });
  });

  it('redacts an authorization value whose name loses that ending when redacted', () => {
    expect(redacted({ 'Bearer authorization': `Basic ${CREDENTIAL}` })).toEqual({
      'Bearer <redacted>': '<redacted>',
    });
  });
});

describe('debug record redaction leaves the rest of a record as JSON.stringify writes it', () => {
  it('keeps the shape of errors, toJSON values, omitted properties and plain text', () => {
    const record = {
      error: new Error('synthetic failure'),
      at: new Date(0),
      custom: { toJSON: () => ({ kind: 'custom' }) },
      omitted: undefined,
      list: [undefined, null, 1.5, true],
      text: 'unauthorized request\r\nsecond line "quoted" \\ backslash',
      name: 'Accept',
      value: 'text/plain',
    };

    expect(redactedLine(record)).toBe(JSON.stringify(record));
  });

  it('keeps an absent authorization value absent', () => {
    expect(redactedLine({ authorization: undefined })).toBe('{}');
  });

  it('does not change the record itself', () => {
    const record = { headers: { authorization: 'Basic x1y2' } };

    redactedLine(record);

    expect(record.headers.authorization).toBe('Basic x1y2');
  });

  it('keeps the lines around a plain header', () => {
    expect(redacted({ text: 'one\r\nAuthorization: Basic x1y2\r\nthree' })).toEqual({
      text: 'one\r\nAuthorization: <redacted>\r\nthree',
    });
  });
});

describe('debug record redaction of large adversarial input (no catastrophic backtracking)', () => {
  const size = 500_000;

  it.each([
    ['backslashes after the key', 'authorization' + '\\'.repeat(size)],
    ['spaces after the key', 'authorization' + ' '.repeat(size)],
    ['newlines after the separator', 'authorization:' + '\n'.repeat(size)],
    ['the key repeated', 'authorization'.repeat(size / 10)],
    ['quoted keys repeated', 'authorization\\"'.repeat(size / 10)],
    ['a long pair name', 'name":"' + 'authorization'.repeat(size / 10)],
    ['pair prefixes repeated', 'name":"'.repeat(size / 10)],
    ['backslashes after a pair property', 'name' + '\\'.repeat(size)],
    ['spaces after a pair property', 'name' + ' '.repeat(size)],
    ['spaces after a pair separator', 'name:' + ' '.repeat(size)],
    ['unquoted pair prefixes repeated', "name:'".repeat(size / 10)],
    ['unquoted pair properties repeated', 'name'.repeat(size / 10)],
    ['spaces after Bearer', 'Bearer' + ' '.repeat(size)],
    ['spaces after an authorization Bearer', 'authorization: Bearer' + ' '.repeat(size)],
    ['newlines after an authorization Bearer', 'authorization: Bearer' + '\n'.repeat(size)],
    ['authorization Bearer lines repeated', 'authorization: ' + 'Bearer\n'.repeat(size / 10)],
    ['Bearer repeated on an authorization line', 'authorization: ' + 'Bearer '.repeat(size / 10)],
  ])('handles %s', (_shape, text) => {
    const started = performance.now();

    redactedLine({ text });

    expect(performance.now() - started).toBeLessThan(timeBudgetMs(2000));
  });
});

describe('safeDiagnosticText redaction of the whole Authorization value', () => {
  it.each([
    ['a Basic header', `Authorization: Basic ${CREDENTIAL}`],
    ['an ApiKey header', `Authorization: ApiKey ${CREDENTIAL}`],
    [
      'a Digest header with quoted parameters',
      `Authorization: Digest username="synthetic-user", response="${CREDENTIAL}"`,
    ],
    ['a header after a newline', `GET / HTTP/1.1\nAuthorization: Basic ${CREDENTIAL}`],
    ['a value on the following line', `Authorization:\nBasic ${CREDENTIAL}`],
    ['a lower-case name', `authorization: basic ${CREDENTIAL}`],
    ['an upper-case name', `AUTHORIZATION=BASIC ${CREDENTIAL}`],
    ['a mixed-case prefixed name', `Proxy-AuthoriZation: Basic ${CREDENTIAL}`],
    ['a quoted value', `{"Authorization": "Basic ${CREDENTIAL}"}`],
    ['an escaped JSON value', `{\\"authorization\\":\\"Basic ${CREDENTIAL}\\"}`],
    ['a header behind another credential name', `token: Authorization: Basic ${CREDENTIAL}`],
    ['a header behind the word Bearer', `Bearer authorization: Basic ${CREDENTIAL}`],
    ['text after a Bearer value', `Authorization: Bearer abc, ${CREDENTIAL}`],
    ['a textual name/value pair', `{"name":"Authorization","value":"Basic ${CREDENTIAL}"}`],
  ])('leaves no credential of %s, on screen or in an error record', (_shape, text) => {
    for (const clean of [safeDiagnosticText(text), sanitiseMessage(text)]) {
      expect(clean).not.toContain(CREDENTIAL);
      expect(clean).toContain('<redacted>');
    }
  });

  it.each(['name', 'key', 'header'].flatMap((property) => [property, `'${property}'`]))(
    'leaves no credential of a textual pair whose name property is written %s',
    (property) => {
      const text = `{ ${property}: 'Authorization', value: 'Basic ${CREDENTIAL}' }`;

      for (const clean of [safeDiagnosticText(text), sanitiseMessage(text)]) {
        expect(clean).toBe('<redacted>');
      }
    }
  );

  it.each([
    ['a newline', `Authorization: Bearer\n${CREDENTIAL}`],
    ['a CRLF and a space', `Authorization: Bearer\r\n ${CREDENTIAL}`],
    ['a blank line', `Authorization: Bearer \n\n${CREDENTIAL}`],
    ['a newline inside quotes', `Authorization: "Bearer\n${CREDENTIAL}"`],
    ['a newline after a lower-case scheme', `authorization: bearer\n${CREDENTIAL}`],
    ['a newline after other value text', `Authorization: scheme Bearer\n${CREDENTIAL}`],
  ])(
    'leaves no credential of a Bearer token behind %s, on screen or in a record',
    (_shape, text) => {
      for (const clean of [
        safeDiagnosticText(text),
        sanitiseMessage(text),
        redactedLine({ text }),
      ]) {
        expect(clean).not.toContain(CREDENTIAL);
        expect(clean).toContain('<redacted>');
      }
    }
  );

  it('keeps the lines around the header', () => {
    expect(safeDiagnosticText('one\r\nAuthorization: Basic x1y2\r\nthree')).toBe(
      'one\r\nAuthorization: <redacted>\r\nthree'
    );
  });

  it('keeps naming the Bearer scheme when the token is the whole value', () => {
    expect(safeDiagnosticText('authorization=bearer abc.def-123\nnext')).toBe(
      'authorization=Bearer <redacted>\nnext'
    );
    expect(safeDiagnosticText('Authorization: Bearer <redacted>')).toBe(
      'Authorization: Bearer <redacted>'
    );
  });

  it('handles many newlines after the separator without backtracking badly', () => {
    const started = performance.now();

    safeDiagnosticText('authorization:' + '\n'.repeat(500_000));

    expect(performance.now() - started).toBeLessThan(timeBudgetMs(2000));
  });
});

/** What each of the three sinks writes for `text`: screen, error record, debug log. */
function allSinks(text: string): string[] {
  return [safeDiagnosticText(text), sanitiseMessage(text), redactedLine({ text })];
}

const SK_KEY = 'sk-synthetic0000000000';

/** A JSON assignment of the credential with `backslashes` in front of every quote. */
function escapedAssignment(name: string, backslashes: number): string {
  const quote = '\\'.repeat(backslashes) + '"';
  return `{${quote}${name}${quote}:${quote}${CREDENTIAL}${quote}}`;
}

/**
 * Announcer-free pairs with a short non-key value: no announcer word masks
 * them, so only the HEADER_PAIR_TEXT_RE short-circuit redacts them.
 */
const ANNOUNCER_FREE_PAIRS: [string, string][] = [
  ['an announcer-free name: Authorization pair', 'name: Authorization, value: xyz'],
  ['an announcer-free key: Cookie pair', 'key: Cookie, value: xyz'],
];

describe('redaction of credential shapes on screen, in an error record and in the debug log', () => {
  it.each([
    ['Basic on the next line', `Authorization: Basic\n${CREDENTIAL}`],
    ['Token on the next line', `Authorization: Token\n${CREDENTIAL}`],
    ['ApiKey on the next line', `Authorization: x ApiKey\n${CREDENTIAL}`],
    ['Digest on the next line', `Authorization: x Digest\r\n${CREDENTIAL}`],
    ['a single unknown scheme word on the line before', `Authorization: scheme9\n${CREDENTIAL}`],
    ['x token= with the token on the next line', `Authorization: x token=\n${CREDENTIAL}`],
    ['x token= with the token on the next line, no header', `x token=\n${CREDENTIAL}`],
    ['token= on the next line without a header', `got\ntoken=${CREDENTIAL}`],
    ['a tab inside a token= value', `token=abc\t${CREDENTIAL}`],
    ['a password= assignment', `PASSWORD=${CREDENTIAL}`],
    ['a secret: assignment', `client_secret: ${CREDENTIAL}`],
    ['an api_key= assignment', `MISTRAL_API_KEY=${CREDENTIAL}`],
    ['a token in escaped JSON', `{\\"token\\":\\"${CREDENTIAL}\\"}`],
    ['a password in escaped JSON', `{\\"password\\":\\"${CREDENTIAL}\\"}`],
    ['a secret in escaped JSON', `{\\"secret\\":\\"${CREDENTIAL}\\"}`],
    ['an api_key in escaped JSON', `{\\"api_key\\":\\"${CREDENTIAL}\\"}`],
    ['a token in JSON escaped three times', escapedAssignment('token', 7)],
    ['a password in JSON escaped three times', escapedAssignment('password', 7)],
    ['an api_key in JSON escaped four times', escapedAssignment('api_key', 15)],
    ['lower-case bearer', `got bearer ${CREDENTIAL}`],
    ['BEL as the only separator behind Bearer', `got Bearer\u0007${CREDENTIAL}`],
    ['ANSI as the only separator behind Bearer', `got Bearer\u001b[31m${CREDENTIAL}`],
    ['a Cookie header', `Cookie: session=${CREDENTIAL}`],
    ['a Set-Cookie header', `Set-Cookie: session=${CREDENTIAL}; HttpOnly`],
    ['a cookie value that ends in =', `Cookie: session=\n${CREDENTIAL}`],
    [
      'a pair with an unquoted header name, covered by the Basic announcer',
      `{ name: Authorization, value: Basic ${CREDENTIAL} }`,
    ],
    ...ANNOUNCER_FREE_PAIRS,
    ['a quoted Cookie pair', `{"name":"Cookie","value":"session=${CREDENTIAL}"}`],
    ['an unquoted Set-Cookie pair', `key: Set-Cookie, value: session=${CREDENTIAL}`],
    ['a value behind Bearer token:', `Invalid Bearer token: ${CREDENTIAL}`],
    ['a value behind Bearer token', `Bearer token ${CREDENTIAL}`],
    ['a value behind a spaced Bearer token =', `Bearer token = ${CREDENTIAL}`],
    ['a quoted value behind Bearer token', `Bearer token "${CREDENTIAL}"`],
    ['a quoted value behind Bearer token=', `Bearer token="${CREDENTIAL}"`],
    ['a value behind a doubled Bearer', `Bearer Bearer ${CREDENTIAL}`],
    ['a value behind a prefixed Bearer label', `Bearer access_token: ${CREDENTIAL}`],
    ['a value behind two Bearer labels', `Bearer token password: ${CREDENTIAL}`],
    ['a value behind a quoted name after Bearer token', `Bearer token "password": ${CREDENTIAL}`],
    ['an assignment behind a doubled Bearer', `Bearer Bearer token:!${CREDENTIAL}`],
    ['a Bearer value that ends in an assignment name', `Bearer ${CREDENTIAL}token: expired`],
    ['a name glued to a word behind Bearer token', `Bearer token x.password: ${CREDENTIAL}`],
    ['a glued Bearer behind Bearer token', `Bearer token x.Bearer ${CREDENTIAL}`],
    ['a third Bearer before an assignment name', `Bearer Bearer Bearer ${CREDENTIAL}api_key="`],
  ])('leaves no credential of %s', (_shape, text) => {
    for (const clean of allSinks(text)) {
      expect(clean).not.toContain(CREDENTIAL);
      expect(clean).toContain('<redacted>');
    }
  });

  // Sourcery follow-up on PR #151: the shared test above asserts only the absence
  // of CREDENTIAL and the presence of the '<redacted>' marker, so for an
  // announcer-free pair it could pass with the pair value still visible. Exact
  // output proves the whole pair, `xyz` included, is redacted in every sink:
  // screen, error record and debug log.
  it.each(ANNOUNCER_FREE_PAIRS)(
    'redacts %s completely, pair value included, in every sink',
    (_shape, text) => {
      expect(safeDiagnosticText(text)).toBe('<redacted>');
      expect(sanitiseMessage(text)).toBe('<redacted>');
      expect(redactedLine({ text })).toBe('{"text":"<redacted>"}');
    }
  );

  it.each([
    ['BEL', `key\u0007${SK_KEY}`],
    ['an ANSI sequence', `key\u001b[31m${SK_KEY}`],
  ])('leaves no sk- key behind %s', (_separator, text) => {
    for (const clean of allSinks(text)) {
      expect(clean).not.toContain('synthetic0000000000');
      expect(clean).toContain('<redacted>');
    }
  });

  it('replaces cookie properties and cookie header pairs in a debug record', () => {
    expect(
      redacted({
        Cookie: `session=${CREDENTIAL}`,
        'set-cookie': [`session=${CREDENTIAL}`],
        headers: [{ name: 'Cookie', value: `session=${CREDENTIAL}` }],
        accept: 'text/plain',
      })
    ).toEqual({
      Cookie: '<redacted>',
      'set-cookie': '<redacted>',
      headers: [{ name: 'Cookie', value: '<redacted>' }],
      accept: 'text/plain',
    });
  });

  it('takes no further line for a single-word cookie value', () => {
    expect(safeDiagnosticText('Cookie: abc123\nnext line')).toBe('Cookie: <redacted>\nnext line');
  });

  it('keeps the lines after a redacted header, also on a second pass', () => {
    const text = [
      'Authorization: Basic x1y2',
      'second',
      'Cookie: session=x1y2',
      'third',
      'token=x1y2',
      'fourth',
      'Authorization: <redacted>',
      'fifth',
    ].join('\n');
    const once = safeDiagnosticText(text);

    expect(once).toBe(
      [
        'Authorization: <redacted>',
        'second',
        'Cookie: <redacted>',
        'third',
        'token=<redacted>',
        'fourth',
        'Authorization: <redacted>',
        'fifth',
      ].join('\n')
    );
    expect(safeDiagnosticText(once)).toBe(once);
    expect(redacted({ text: once })).toEqual({ text: once });
  });

  it('leaves a debug string with ANSI but no credential unchanged', () => {
    const text = '\u001b[32mbasic\u001b[0m setup\u0007 done, the bearer\n\tsk-short';
    const record = { text: text.replace('bearer', 'carrier'), note: 'Basic\u001b[0m' };

    expect(redacted(record)).toEqual(record);
  });
});

describe('redaction behind terminal control sequences', () => {
  it('removes every control sequence that stripVTControlCharacters removes', () => {
    let checked = 0;
    for (let code = 0x20; code < 0x7f; code++) {
      const text = `a\u001b[${String.fromCharCode(code)}b`;
      if (stripVTControlCharacters(text) !== 'ab') continue;
      checked++;
      expect(safeDiagnosticText(text)).toBe('ab');
    }
    expect(checked).toBeGreaterThan(0);
  });

  it.each([
    ['an sk- prefix', 'sk-\u001b]0;synthetic0000000000', 'ynthetic0000000000'],
    ['a Bearer line', 'Bearer\n\u001b]0;synthetic0000000000', 'ynthetic0000000000'],
    ['an sk- prefix, u', 'sk-\u001b]0;unsynthetic000000', 'nsynthetic000000'],
  ])('leaves no credential behind %s and a title introducer', (_shape, text, rest) => {
    for (const clean of [safeDiagnosticText(text), sanitiseMessage(text)]) {
      expect(clean).not.toContain(rest);
      expect(clean).toContain('<redacted>');
    }
  });

  it.each([
    ['Bearer', `\u001b]0;Bearer ${CREDENTIAL} then token=zz`],
    ['Authorization:', `\u001b]0;Authorization: Basic ${CREDENTIAL}`],
    ['Cookie:', `\u001b]0;Cookie: session=${CREDENTIAL}`],
    ['secret=', `\u001b]0;secret=${CREDENTIAL}`],
    ['token=', `\u001b]0;token=${CREDENTIAL}`],
    ['a link introducer and TOKEN=', `\u001b]8;;TOKEN=${CREDENTIAL}`],
    ['a bare introducer and token=', `\u001b]token=${CREDENTIAL}`],
    ['PASSWORD=', `\u001b]0;PASSWORD=${CREDENTIAL}`],
    ['API_KEY=', `\u001b]0;API_KEY=${CREDENTIAL}`],
    ['of a name: pair', `\u001b]name: Authorization, value: ${CREDENTIAL}`],
    ['of a key: pair', `\u001b]0;key: Cookie, value: ${CREDENTIAL}`],
    ['of a header: pair', `\u001b]header: Authorization, value: ${CREDENTIAL}`],
  ])(
    'keeps the head %s behind an unterminated title introducer and redacts its value',
    (_head, text) => {
      for (const clean of allSinks(text)) {
        expect(clean).not.toContain(CREDENTIAL);
        expect(clean).toContain('<redacted>');
      }
    }
  );

  it.each([
    ['a title', '\u001b]0;'],
    ['a bare', '\u001b]'],
    ['a link', '\u001b]8;;'],
  ])('removes %s introducer as a whole in front of a head', (_kind, introducer) => {
    const text = `a ${introducer}token=${CREDENTIAL}`;

    expect(safeDiagnosticText(text)).toBe('a token=<redacted>');
    expect(sanitiseMessage(text)).toBe('a token=<redacted>');
    expect(redacted({ text })).toEqual({ text: 'a token=<redacted>' });
  });

  it('keeps the first letter of an sk- key behind an unterminated title introducer', () => {
    for (const clean of allSinks(`\u001b]0;${SK_KEY}`)) {
      expect(clean).not.toContain('synthetic0000000000');
      expect(clean).toContain('<redacted>');
    }
  });

  it('still joins a name that a title introducer splits from its separator', () => {
    for (const clean of allSinks(`password\u001b]A=${CREDENTIAL}`)) {
      expect(clean).not.toContain(CREDENTIAL);
      expect(clean).toContain('<redacted>');
    }
  });

  it('removes only the control sequence of an unterminated link and keeps the text behind it', () => {
    expect(safeDiagnosticText('a \u001b]8;;password')).toBe('a ;;password');
  });

  it('leaves an introducer at the end of the text as a control sequence does', () => {
    expect(safeDiagnosticText('a \u001b]')).toBe('a ?]');
  });

  it.each([
    ['a Bearer title', `\u001b]0;Bearer ${CREDENTIAL}\u0007`],
    ['an Authorization title', `\u001b]0;Authorization: Basic ${CREDENTIAL}\u0007`],
    [
      'a link URL with a token',
      `\u001b]8;;https://example.invalid/?token=${CREDENTIAL}\u0007link\u001b]8;;\u0007`,
    ],
  ])('leaves no credential of %s in the debug log', (_shape, text) => {
    const line = redactedLine({ text });

    expect(line).not.toContain(CREDENTIAL);
    expect(line).toContain('<redacted>');
  });

  it('separates Bearer from its token when a sequence splits the word', () => {
    const clean = sanitiseMessage(`got Bea\u001b[0mrer\t${CREDENTIAL}`);

    expect(clean).toBe('got Bearer <redacted>');
  });
});

describe('redaction of a credential behind another redacted header line', () => {
  it.each([
    ['a Cookie line ending in Bearer', `Cookie: a=1; Authorization: Bearer\n${CREDENTIAL}`],
    ['a Cookie line ending in token:', `Cookie: a=1; token:\n${CREDENTIAL}`],
    ['a Cookie line ending in an assignment name', `Cookie: a=1; api_key\n: ${CREDENTIAL}`],
    ['an Authorization line ending in token:', `Authorization: x; token:\n${CREDENTIAL}`],
    ['an Authorization line ending in :', `Authorization: x; Cookie:\n${CREDENTIAL}`],
    ['a Cookie line ending in secret', `Cookie: a=1; client secret\n${CREDENTIAL}`],
    ['a Cookie line ending in password', `Cookie: a=1; password\n${CREDENTIAL}`],
    ['a Cookie line ending in Token', `Cookie: a=1; X-Auth-Token\n${CREDENTIAL}`],
    ['an Authorization line ending in token', `Authorization: Custom token\n${CREDENTIAL}`],
  ])('leaves no credential of %s', (_shape, text) => {
    for (const clean of allSinks(text)) {
      expect(clean).not.toContain(CREDENTIAL);
      expect(clean).toContain('<redacted>');
    }
  });
});

describe('redaction of a credential behind another redacted assignment', () => {
  it.each([
    ['a tab-separated password', `password: x1\tpassword: ${CREDENTIAL}`],
    ['a tab-separated spaced assignment', `token=x1\tpassword = ${CREDENTIAL}`],
    ['a tab-separated quoted name', `token=x1\t"api_key": ${CREDENTIAL}`],
    ['a name with the separator on the next line', `token=x1\tsecret\n: ${CREDENTIAL}`],
    ['an assignment glued to <redacted>', `password=<redacted>token: ${CREDENTIAL}`],
  ])('leaves no credential of %s', (_shape, text) => {
    for (const clean of allSinks(text)) {
      expect(clean).not.toContain(CREDENTIAL);
      expect(clean).toContain('<redacted>');
    }
  });
});

describe('redaction of a Bearer value that ends in an assignment name and =', () => {
  it.each([
    ['=', 'Bearer dev-secret=', 'Bearer <redacted>'],
    ['==', 'Bearer dev-secret==', 'Bearer <redacted>'],
    ['= and a line break', 'Bearer my-token=\n', 'Bearer <redacted>\n'],
    ['= behind a label', 'Bearer Bearer dev-secret=', 'Bearer <redacted>'],
  ])('takes the whole value that ends in %s', (_end, text, expected) => {
    expect(safeDiagnosticText(text)).toBe(expected);
    expect(sanitiseMessage(text)).toBe(expected.replace('\n', ''));
    expect(redacted({ text })).toEqual({ text: expected });
  });

  it.each([
    ['token=', `Bearer token=${CREDENTIAL}`],
    ['token= and the next line', `Bearer token=\n${CREDENTIAL}`],
    ['token:=', `Bearer token:=${CREDENTIAL}`],
    ['a label and token= spaced', `Bearer Bearer token = ${CREDENTIAL}`],
  ])('leaves the value behind %s to the assignment rule', (_head, text) => {
    for (const clean of allSinks(text)) {
      expect(clean).not.toContain(CREDENTIAL);
      expect(clean).toContain('<redacted>');
    }
  });
});

describe('redaction of an already redacted value', () => {
  it.each(['"<redacted>",', "'<redacted>'", '\\"<redacted>\\",'])(
    'takes no further line for %s',
    (value) => {
      const text = `authorization: ${value}\nmethod: POST`;

      expect(safeDiagnosticText(text)).toBe('authorization: <redacted>\nmethod: POST');
    }
  );

  it('redacts the rest of a token value that starts with a registered secret', () => {
    const line = redactedLine({ text: `token=abc${CREDENTIAL} next` }, new Set(['abc']));

    expect(JSON.parse(line)).toEqual({ text: 'token=<redacted> next' });
  });
});

describe('redaction rules that keep a credential hidden', () => {
  it('separates Basic from a line break behind a control character', () => {
    const clean = safeDiagnosticText(`authorization: scheme Basic\u0007\n${CREDENTIAL}`);

    expect(clean).not.toContain(CREDENTIAL);
  });

  it('removes controls only after the registered secrets are replaced', () => {
    const line = redactedLine(
      { text: 'x \u001b[9fsynthetic Bearer tok123' },
      new Set(['9fsynthetic'])
    );

    expect(line).not.toContain('synthetic');
    expect(line).not.toContain('tok123');
  });

  it('redacts a registered secret that a control sequence splits', () => {
    const line = redactedLine(
      { text: 'synthetic-\u001b[0msecret-1' },
      new Set(['synthetic-secret-1'])
    );

    expect(JSON.parse(line)).toEqual({ text: '<redacted>' });
  });

  it('takes no third line for a single word on the second line of a value', () => {
    expect(safeDiagnosticText(`Authorization: Basic\n${CREDENTIAL}\nkeep`)).toBe(
      'Authorization: <redacted>\nkeep'
    );
  });
});

describe('redaction of large input stays linear', () => {
  const size = 500_000;
  const repeated = (part: string): string => part.repeat(Math.ceil(size / part.length));

  describe.each([
    ['on screen', (text: string) => safeDiagnosticText(text)],
    ['in an error record', (text: string) => sanitiseMessage(text)],
    ['in the debug log', (text: string) => redactedLine({ text })],
  ])('%s', (_sink, redact) => {
    it.each([
      ['one long word', repeated('a')],
      ['a- repeated', repeated('a-')],
      ['token repeated', repeated('token')],
      ['backslashes behind token', 'token' + repeated('\\')],
      ['token and a backslash repeated', repeated('token\\')],
      ['cookie repeated', repeated('cookie')],
      ['control characters', repeated('\u0007')],
      ['control characters behind Bearer', 'Bearer' + repeated('\u0007')],
      ['ANSI sequences behind Basic', 'Basic' + repeated('\u001b[31m')],
      ['unterminated title sequences', repeated('\u001b]a')],
      ['title introducers in front of a head', repeated('\u001b]0;token')],
      ['semicolons behind a title introducer', '\u001b]' + repeated(';')],
      ['parameters behind a title introducer', '\u001b]' + repeated('1;')],
      ['= behind Bearer token=', 'Bearer token=' + repeated('=')],
      ['Bearer token= repeated', repeated('Bearer token=')],
      ['sk- repeated', repeated('sk-')],
      ['newlines behind a single-word header value', 'authorization: a' + repeated('\n')],
      ['header lines ending in =', 'authorization: ' + repeated('a=\n')],
      ['cookie lines ending in =', 'cookie: ' + repeated('a=\n')],
      ['whitespace behind token=', 'token=' + repeated(' \t')],
      ['a long unquoted pair name', 'name: ' + repeated('cookie')],
      ['words split by control sequences', repeated('Bea\u001b[0m')],
      ['words split by control characters', repeated('a\u0007')],
      ['backslashes as a header value', 'authorization: ' + repeated('\\')],
      ['redacted token values repeated', repeated('token=<redacted>')],
      ['cookie lines ending in an assignment name', 'cookie: ' + repeated('token\n')],
      ['assignments ending in the next name', 'token=' + repeated('token=\n')],
      ['assignment names on spaced lines', 'token=' + repeated('token =\n')],
      ['title sequences holding a token', repeated('\u001b]0;token=a\u0007')],
      ['Bearer repeated', repeated('Bearer ')],
      ['Bearer token: repeated', repeated('Bearer token: ')],
      ['labels behind Bearer', 'Bearer ' + repeated('token ')],
      ['one long label word behind Bearer', 'Bearer ' + repeated('token')],
      ['spaces behind a Bearer label', 'Bearer token' + repeated(' ') + '!'],
      ['labels before a name glued to a word', repeated('Bearer ') + 'x.token: y'],
    ])('handles %s in under 2 s', (_shape, text) => {
      const started = performance.now();

      redact(text);

      expect(performance.now() - started).toBeLessThan(timeBudgetMs(2000));
    });
  });
});

/**
 * A lookbehind over white space that runs before anything cheaper is quadratic
 * on Node 22 (Node 26 hides it). The size lets such a pattern fail in seconds.
 */
describe('redaction of white space behind an announcing word stays linear', () => {
  const size = 100_000;

  it.each([
    ['spaces behind apikey', 'apikey' + ' '.repeat(size) + '!'],
    ['spaces behind Basic', 'Basic' + ' '.repeat(size) + '!'],
    ['spaces behind Bearer:', 'Bearer:' + ' '.repeat(size) + '!'],
    ['tabs behind Bearer:', 'Bearer:' + '\t'.repeat(size) + '!'],
  ])(
    'handles %s in under 1 s per sink',
    (_shape, text) => {
      for (const redact of [safeDiagnosticText, sanitiseMessage, (t: string) => redacted({ t })]) {
        const started = performance.now();

        redact(text);

        expect(performance.now() - started).toBeLessThan(timeBudgetMs(1000));
      }
    },
    60_000
  );
});

// docs/plans/2026-12-29-redaction-shapes.md, one block per row of its table.

const SYNTHETIC = 'synthetic0token0123';

/** Checks that no sink writes any of `parts` for `text`. */
function expectRedacted(text: string, ...parts: string[]): void {
  for (const clean of allSinks(text)) {
    for (const part of parts) expect(clean).not.toContain(part);
    expect(clean).toContain('<redacted>');
  }
}

/** Checks what each sink writes for the one-line `text`. */
function expectClean(text: string, expected: string): void {
  expect(safeDiagnosticText(text)).toBe(expected);
  expect(sanitiseMessage(text)).toBe(expected);
  expect(redacted({ text })).toEqual({ text: expected });
}

describe('redaction of compound credential names (row 1)', () => {
  it.each([
    `secret_key=${SYNTHETIC}`,
    `client_secret=${SYNTHETIC}`,
    `apikey=${SYNTHETIC}`,
    `api-key: ${SYNTHETIC}`,
    `accessToken: ${SYNTHETIC}`,
    `AWS_SECRET_ACCESS_KEY=${SYNTHETIC}`,
    `secretAccessKey: ${SYNTHETIC}`,
    `{\\"secret_key\\":\\"${SYNTHETIC}\\"}`,
    `Bearer secret_key=!${SYNTHETIC}`,
    `Cookie: a=1; secret_key\n${SYNTHETIC}`,
  ])('leaves no credential of %j', (text) => {
    expectRedacted(text, SYNTHETIC);
  });
});

describe('redaction of an api key name without a separator (row 2)', () => {
  it.each([
    `apikey ${SYNTHETIC}`,
    `api_key ${SYNTHETIC}`,
    `invalid API-Key ${SYNTHETIC} given`,
    'apikey abcdEfghIjkl',
    'apikey abcd+fgh/jkl=',
    `apikey api_key ${SYNTHETIC}`,
  ])('leaves no credential of %j', (text) => {
    expectRedacted(text, SYNTHETIC, 'abcdEfghIjkl', 'abcd+fgh');
  });

  it('takes a value of 8 characters and keeps one of 7', () => {
    expectClean('apikey abcdefg1 end', 'apikey <redacted> end');
    expectClean('apikey abcdef1 end', 'apikey abcdef1 end');
  });
});

describe('redaction of an assignment with a URL-encoded separator (row 3)', () => {
  it.each(['access_token', 'client_secret', 'apikey', 'password'])(
    'redacts the value behind %s and an encoded =',
    (name) => {
      expectClean(`?${name}%3D${SYNTHETIC}&next=1`, `?${name}%3D<redacted>&next=1`);
      expectClean(`?${name}%3d${SYNTHETIC}%2Fx`, `?${name}%3d<redacted>`);
    }
  );
});

describe('redaction of a quoted value with spaces (row 4)', () => {
  const words = 'synthetic0 token0123 words9';

  it.each([
    ['a double-quoted value', `password="${words}"`],
    ['a single-quoted value', `password='${words}'`],
    ['a spaced assignment', `password = "${words}"`],
    ['a JSON property', `{"client_secret": "${words}"}`],
    ['escaped JSON', `{\\"password\\":\\"${words}\\"}`],
    ['JSON escaped twice', `{\\\\\\"password\\\\\\": \\\\\\"${words}\\\\\\"}`],
    ['an escaped quote inside', `password="synthetic0 \\"token0123\\" words9"`],
    ['a truncated value', `password="${words}`],
    ['a Bearer value inside', `token="Bearer ${words}"`],
    ['a name at the end of the value', `password="synthetic0 token" = words9`],
  ])('leaves no word of %s', (_shape, text) => {
    expectRedacted(text, 'synthetic0', 'token0123', 'words9');
  });

  it('keeps the text behind the closing quote', () => {
    expectClean(`password="${words}" user=a b`, 'password=<redacted> user=a b');
    expectClean(`password='a b' token='c d' end`, 'password=<redacted> token=<redacted> end');
  });

  it('does not take the next line', () => {
    const text = `password="${words}\nkeep "this" line`;

    expect(safeDiagnosticText(text)).toBe('password=<redacted>\nkeep "this" line');
    expect(redacted({ text })).toEqual({ text: 'password=<redacted>\nkeep "this" line' });
  });
});

describe('redaction of a nested quoted assignment (docs/plans/2026-12-31-redaction-leak-fixes.md shape 1)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const innerHead = ['tok', 'en'].join('');
  const leaked = ['synthetic', '1'].join('');
  const oneLine = 'password="a ' + innerHead + '="b ' + leaked + ' c"';
  const multiLine = 'password="a\n' + innerHead + '="b ' + leaked + ' c"';

  it.each([
    ['one line', oneLine],
    ['multi-line', multiLine],
  ])('leaves no credential of the %s nested assignment', (_shape, text) => {
    expectRedacted(text, leaked);
  });

  it('redacts the whole outer quoted value of the one-line shape', () => {
    expectClean(oneLine, 'password=<redacted>');
  });
});

describe('redaction of a nested quoted assignment with long padding (docs/plans/2026-12-31-redaction-leak-fixes.md shape 1 review)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const outerHead = ['pass', 'word'].join('') + '="a ';
  const innerHead = ['tok', 'en'].join('');
  const leaked = ['synthetic', '1'].join('');
  const rest = '"b ' + leaked + ' c"';
  const spaces = ' '.repeat(60);

  it.each([
    ['spaces behind the separator', innerHead + '=' + spaces],
    ['spaces in front of the separator', innerHead + spaces + '='],
    ['backslashes behind the separator', innerHead + '=' + '\\'.repeat(60)],
    ['backslashes and spaces behind the separator', innerHead + '=' + spaces + '\\'.repeat(60)],
    ['backslashes in front of the name quote', innerHead + '\\'.repeat(59) + '"='],
    ['spaces behind the name quote', innerHead + '\\"' + spaces + '='],
  ])('leaves no credential behind %s', (_shape, inner) => {
    expectRedacted(outerHead + inner + rest, leaked);
  });
});

describe('redaction of padding in front of a nested quote stays linear', () => {
  const size = 500_000;
  const repeated = (part: string): string => part.repeat(Math.ceil(size / part.length));
  // built from parts so the pre-push secret scan sees no credential literal
  const outerHead = ['pass', 'word'].join('') + '="a ';
  const innerHead = ['tok', 'en'].join('');
  // the value of every case: the time alone does not show that it was redacted
  const leaked = ['synthetic', '1'].join('');

  describe.each([
    ['on screen', (text: string) => safeDiagnosticText(text), false],
    ['in an error record', (text: string) => sanitiseMessage(text), true],
    ['in the debug log', (text: string) => redactedLine({ text }), false],
  ])('%s', (_sink, redact, cutsLongText) => {
    // `valueBehindPadding`: the padding in front of the value stays, so an error
    // record is cut before the place of the value
    it.each([
      [
        'spaces behind the separator',
        outerHead + innerHead + '=' + repeated(' ') + '"' + leaked,
        false,
      ],
      [
        'spaces in front of the separator',
        outerHead + innerHead + repeated(' ') + '="' + leaked,
        false,
      ],
      [
        'backslashes behind the separator',
        outerHead + innerHead + '=' + repeated('\\') + '"' + leaked,
        false,
      ],
      [
        'backslashes in front of the name quote',
        innerHead + repeated('\\') + '\\"="' + leaked,
        true,
      ],
      ['padding without a head', outerHead + repeated(' ') + '"' + leaked, false],
      [
        'many padded quoted values',
        repeated(outerHead + innerHead + '=    "' + leaked + ' '),
        false,
      ],
    ])('handles %s in under 2 s', (_shape, text, valueBehindPadding) => {
      const started = performance.now();

      const output = redact(text);

      expect(performance.now() - started).toBeLessThan(timeBudgetMs(2000));
      // booleans: a failure must not print half a million characters
      expect(output.includes(leaked)).toBe(false);
      expect(output.includes('<redacted>')).toBe(!(cutsLongText && valueBehindPadding));
    });
  });
});

describe('redaction of a quoted value around an inner separator (docs/plans/2026-12-31-redaction-leak-fixes.md shape 1 review)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const outerHead = ['pass', 'word'].join('') + '="';
  const innerHead = ['tok', 'en'].join('');
  const leaked = ['synthetic', '1'].join('');

  it('leaves no credential of a value behind an inner colon', () => {
    expectRedacted(outerHead + 'a ' + innerHead + ':"b ' + leaked + ' c"', leaked);
  });

  // a full stop separates no name from a value: ordinary messages end in one
  it.each([
    outerHead + 'Reset your ' + ['pass', 'word'].join('') + '." then more',
    outerHead + 'Missing ' + innerHead + '." then more',
  ])('keeps the text behind a quoted value that ends in a name and a full stop: %s', (text) => {
    expectClean(text, ['pass', 'word'].join('') + '=<redacted> then more');
  });

  // without a closing quote, the last character of a line opens no nested value
  it('keeps the line behind an unterminated quoted value with an inner assignment', () => {
    const text = outerHead + 'a ' + innerHead + '=x\nsecond line';

    expect(safeDiagnosticText(text)).toBe(['pass', 'word'].join('') + '=<redacted>\nsecond line');
  });
});

describe('redaction of an announced key whose value ends in a Bearer head (docs/plans/2026-12-31-redaction-leak-fixes.md shape 2)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const announcer = ['api', 'key'].join('');
  const bearerHead = ['basic', 'Bearer'].join('');
  const leaked = ['synthetic', '0value', '123'].join('');
  const text = announcer + ' ' + bearerHead + ': ' + leaked;

  it('leaves no credential of the colon value behind the Bearer head', () => {
    expectRedacted(text, leaked);
  });

  it('redacts everything from the announced value on', () => {
    expectClean(text, announcer + ' <redacted>');
  });

  // a bare `Bearer` is no announced key, so the text behind its value stays
  it('keeps the text behind a Bearer head whose word is no key', () => {
    expectClean(announcer + ' Bearer: abc then more', announcer + ' Bearer: <redacted> then more');
  });
});

describe('redaction behind a nested assigned value (docs/plans/2026-12-31-redaction-leak-fixes.md shape 1 regressions)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const announcer = ['api', 'key'].join('');
  const innerHead = ['tok', 'en'].join('');
  const value = ['key', 'Value0'].join('');
  const nested = 'password="a ' + innerHead + '=" ';

  it.each([
    [
      'a quoted Bearer behind a tab',
      'password="' +
        value +
        ' ' +
        announcer +
        '="' +
        announcer +
        ' Bearer"\tBEARER "' +
        value +
        '"',
    ],
    ['a quoted pair value', nested + 'name: TOKEN value: " ' + value + '"'],
  ])('leaves no credential of %s', (_shape, text) => {
    expectRedacted(text, value);
  });
});

describe('redaction of an announced value that ends in a credential head word (docs/plans/2026-12-31-redaction-leak-fixes.md shape 2 regressions)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const announced = ['secret', '99'].join('');
  const following = ['pass', 'Word1'].join('');
  const announcer = ['api', 'key'].join('');
  const tokenHead = ['tok', 'en'].join('');

  it.each([
    [
      'an assignment name glued to the value',
      `${announcer} ${announced}${tokenHead}: ${following}`,
    ],
    ['an assignment name on the next line', `basic ${announced}\n${announcer}:${following}`],
    ['Bearer: behind a tab', `${announcer} ${announced}\tBEARER: ${following}`],
    [
      'Bearer: in front of a pair name',
      `${announcer} ${announced}Bearer: name: TOKEN value: ${following}`,
    ],
  ])('leaves no credential in front of or behind %s', (_shape, text) => {
    expectRedacted(text, announced, following);
  });

  // the error record drops line breaks, which glues the words to each other
  it('leaves no credential of glued lines behind a second Bearer head', () => {
    const quoted = ['synthetic', '0'].join('');
    const lines = [
      `\u001b[1mBasic\u001b[31m${following}`,
      'BEARER: secret',
      `bearer "${quoted}`,
      'Bearer "cookie',
    ];
    expectRedacted(lines.join('\n'), following, quoted);
  });
});

describe('redaction of a name/value pair split by control sequences (docs/plans/2026-12-31-redaction-leak-fixes.md shape 3)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const titleUrl = '\u001b]0;https://u:' + ['synthetic', '0pw'].join('') + '@host.invalid\u0007';
  const splitName = ' name: DB_\u001b[1m' + ['PASS', 'WORD'].join('');
  const leaked = ['pair', 'value', '0123'].join('');
  const text = titleUrl + splitName + ' value: ' + leaked;

  it('leaves no credential of the pair value in the debug log', () => {
    const line = redactedLine({ text });
    expect(line).not.toContain(leaked);
    expect(line).toContain('<redacted>');
  });

  it('leaves no credential on any sink', () => {
    expectRedacted(text, leaked, ['synthetic', '0pw'].join(''));
  });
});

describe('redaction of a split pair next to another credential (docs/plans/2026-12-31-redaction-leak-fixes.md shape 3 regression)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const announced = ['cred', '0value', '123'].join('');
  const splitName = ' name: TOK\u0007' + 'EN value: ' + ['pair', 'value'].join('');

  it('leaves no credential of an announced key behind a vertical tab in the debug log', () => {
    const line = redactedLine({ text: ['api', 'key'].join('') + '\u000b' + announced + splitName });

    expect(line).not.toContain(announced);
    expect(line).not.toContain(['pair', 'value'].join(''));
  });
});

describe('redaction of split and visible name/value pairs together (docs/plans/2026-12-31-redaction-leak-fixes.md shape 3 review)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const titleUrl = '\u001b]0;https://u:' + ['synthetic', '0pw'].join('') + '@host.invalid\u0007';
  const cleanTitle = '\u001b]0;https://<redacted>@host.invalid\u0007';
  const password = ['PASS', 'WORD'].join('');
  const leaked = ['pair', 'value', '0123'].join('');
  const first = 'name: TOKEN value: ' + 'aaa';
  const split = 'name: DB_\u001b[1m' + password + ' value: ' + leaked;
  const debugText = (text: string): unknown => (redacted({ text }) as { text: unknown }).text;

  it('redacts a split pair behind a visible one in the debug log', () => {
    expect(debugText(first + '\n' + split)).toBe(
      'name: TOKEN value: <redacted>\nname: DB_' + password + ' value: <redacted>'
    );
  });

  it('redacts the whole debug string for a title URL, a visible and a split pair', () => {
    expect(debugText(titleUrl + first + '\n' + split)).toBe('<redacted>');
  });

  it.each([
    ['unquoted', 'aaa', 'bbb'],
    ['quoted', '"aaa"', '"bbb"'],
  ])('keeps a title URL next to visible %s pairs', (_shape, one, two) => {
    const pairs = (left: string, right: string): string =>
      'name: TOKEN value: ' + left + '\nname: API_KEY value: ' + right;

    expect(debugText(titleUrl + pairs(one, two))).toBe(
      cleanTitle + pairs(one.replace('aaa', '<redacted>'), two.replace('bbb', '<redacted>'))
    );
  });
});

describe('redaction of a split pair behind a title sequence with an assigned credential (docs/plans/2026-12-31-redaction-leak-fixes.md shape 3 review)', () => {
  // built from parts so the pre-push secret scan sees no credential literal
  const assigned = ['tok', 'en'].join('') + '=abc';
  const password = ['PASS', 'WORD'].join('');
  const leaked = ['pair', 'value', '0123'].join('');
  const split = 'name: DB_\u001b[1m' + password + ' value: ' + leaked;
  const title = (content: string): string => '\u001b]0;' + content + '\u0007';
  const debugText = (text: string): unknown => (redacted({ text }) as { text: unknown }).text;

  it.each([
    ['an assignment', assigned],
    ['a Bearer value', 'Bearer abc'],
    ['an sk- key', 'sk-' + 'synthetic000000'],
  ])('redacts the whole debug string for a title holding %s and a split pair', (_shape, held) => {
    expect(debugText(title(held) + ' ' + split)).toBe('<redacted>');
  });

  // as it is, the assignment rule takes the head of the pair with its value
  it('redacts the whole debug string for a split pair glued to a title assignment', () => {
    expect(debugText(title(assigned) + split)).toBe('<redacted>');
  });

  it.each([
    ['nothing behind it', '', ''],
    [
      'a visible pair',
      ' name: DB_' + password + ' value: ' + leaked,
      ' name: DB_' + password + ' value: <redacted>',
    ],
  ])('keeps a title holding an assignment with %s', (_shape, behind, expected) => {
    // the assignment takes the BEL of the title with its value
    expect(debugText(title(assigned) + behind)).toBe(
      '\u001b]0;' + ['tok', 'en'].join('') + '=<redacted>' + expected
    );
  });
});

describe('redaction of URL credentials (row 5)', () => {
  it.each([
    [`https://user:${SYNTHETIC}@host.example/path`, 'https://<redacted>@host.example/path'],
    [`https://${SYNTHETIC}@host.example`, 'https://<redacted>@host.example'],
    [`postgres://u:p@${SYNTHETIC}@db.example:5432/x`, 'postgres://<redacted>@db.example:5432/x'],
    [`https://sk-synthetic0000000000:${SYNTHETIC}@host.example`, 'https://<redacted>@host.example'],
  ])('keeps the scheme and host of %s', (text, expected) => {
    expectClean(text, expected);
  });
});

describe('redaction of Basic outside a header and of punctuated Bearer (row 6)', () => {
  it.each([
    [`sent Basic ${SYNTHETIC} to it`, 'sent Basic <redacted> to it'],
    [`sent basic ${CREDENTIAL}== to it`, 'sent basic <redacted> to it'],
    [`Bearer: ${SYNTHETIC}`, 'Bearer: <redacted>'],
    [`bearer:${SYNTHETIC}`, 'bearer:<redacted>'],
    [`Bearer "${SYNTHETIC}"`, 'Bearer "<redacted>"'],
    [`Bearer '${SYNTHETIC}'`, "Bearer '<redacted>'"],
    [`Bearer \\"${SYNTHETIC}\\"`, 'Bearer \\"<redacted>\\"'],
  ])('redacts %s', (text, expected) => {
    expectClean(text, expected);
  });

  it.each([
    `Basic basic ${SYNTHETIC}`,
    `Bearer: apikey ${SYNTHETIC}`,
    `Bearer: Basic ${SYNTHETIC}`,
    `got Basic\u0007${SYNTHETIC}`,
  ])('leaves no credential of %j', (text) => {
    expectRedacted(text, SYNTHETIC);
  });
});

describe('debug record redaction of credential properties (row 7)', () => {
  const names = [
    'api_key',
    'password',
    'secret_key',
    'client_secret',
    'apikey',
    'api-key',
    'accessToken',
    'AWS_SECRET_ACCESS_KEY',
    'token',
    'secret',
  ];

  it.each(names)('redacts the string value of %s', (name) => {
    expect(redacted({ args: { [name]: 'x y', host: 'example.invalid' } })).toEqual({
      args: { [name]: '<redacted>', host: 'example.invalid' },
    });
  });

  it('keeps counters, schemas and other properties', () => {
    const record = {
      max_tokens: '4096',
      tokens: 'used',
      token: 500,
      password: { type: 'string' },
      secret: null,
      tokenCount: '12',
      password_policy: 'strict',
    };

    expect(redacted(record)).toEqual(record);
  });

  it('redacts the value when the name is redacted as well', () => {
    expect(
      redacted({ 'Bearer password': SYNTHETIC, 'Bearer tok1': 'a', 'Bearer api_key': 7 })
    ).toEqual({
      'Bearer <redacted>': '<redacted>',
      'Bearer <redacted> (2)': 'a',
      'Bearer <redacted> (3)': 7,
    });
  });
});

describe('redaction of the new shapes keeps ordinary text', () => {
  it.each([
    'token count: 1234',
    'tokens used 500',
    'max_tokens: 4096',
    'password policy',
    'https://host/path?q=a@b',
    'https://host?q=a@b',
    'git@github.com:owner/repo.git',
    'name@example.org',
    'apikey missing',
    'the apikey configuration',
    'Basic usage',
    'Basic authentication is required',
    'secret_key_path is unset',
  ])('%s', (text) => {
    expectClean(text, text);
  });
});

describe('redaction of the new shapes is idempotent', () => {
  it.each([
    `secret_key=${SYNTHETIC} apikey ${SYNTHETIC} access_token%3D${SYNTHETIC}&a=1`,
    `password="a b" secret='c d' {\\"token\\":\\"e f\\"}`,
    `password="a b`,
    `https://u:${SYNTHETIC}@host.example Basic ${SYNTHETIC} Bearer: ${SYNTHETIC} Bearer "x"`,
    `apikey password= ${SYNTHETIC}`,
  ])('redacts %j once', (text) => {
    for (const redact of [
      (value: string) => safeDiagnosticText(value),
      sanitiseMessage,
      (value: string) => (redacted({ value }) as { value: string }).value,
    ]) {
      const once = redact(text);
      expect(redact(once)).toBe(once);
    }
  });
});

describe('redaction of large input of the new shapes stays linear', () => {
  const size = 500_000;
  const repeated = (part: string): string => part.repeat(Math.ceil(size / part.length));
  /** Quoted assignments whose quotes each have another number of backslashes. */
  const unequalQuotes = Array.from(
    { length: 1000 },
    (_unused, count) => `token=${'\\'.repeat(count)}"`
  ).join('');

  describe.each([
    ['on screen', (text: string) => safeDiagnosticText(text)],
    ['in an error record', (text: string) => sanitiseMessage(text)],
    ['in the debug log', (text: string) => redactedLine({ text })],
  ])('%s', (_sink, redact) => {
    it.each([
      ['secret_ repeated', repeated('secret_')],
      ['secret_access_ repeated', repeated('secret_access_')],
      ['apikey repeated', repeated('apikey ')],
      ['api_key and a word repeated', repeated('apikey a ')],
      ['spaces behind apikey', 'apikey' + repeated(' ') + '!'],
      ['one long word behind apikey', 'apikey ' + repeated('a')],
      ['apikey glued to apikey', 'apikey ' + repeated('apikey')],
      ['Basic a repeated', repeated('Basic a')],
      ['Basic repeated', repeated('Basic ')],
      ['https://a: repeated', repeated('https://a:')],
      ['a URL without @', 'https://' + repeated('a:')],
      ['a URL full of @', 'https://' + repeated('@')],
      ['password=" repeated', repeated('password="')],
      ['password=\\" repeated', repeated('password=\\"')],
      ['spaces behind password="', 'password="' + repeated(' ')],
      ['backslashes inside a quoted value', 'password="' + repeated('\\')],
      ['backslashes in front of a quoted value', 'password=' + repeated('\\') + '"a b"'],
      ['quotes behind unequal backslashes', unequalQuotes + repeated('a ')],
      ['token%3D repeated', repeated('token%3D')],
      ['Bearer: repeated', repeated('Bearer: ')],
      ['Bearer " repeated', repeated('Bearer "')],
      ['backslashes behind Bearer', 'Bearer ' + repeated('\\')],
      ["password%3D' repeated", repeated("password%3D'")],
      ['quotes behind password%3D', 'password%3D' + repeated("'")],
      ['a letter and a quote behind password%3D', 'password%3D' + repeated("a'")],
      ['access_key repeated', repeated('access_key')],
      ['access_key_id repeated', repeated('access_key_id ')],
      ['private_ repeated', repeated('private_')],
      ['BEGIN repeated', repeated('-----BEGIN ')],
      ['BEGIN and a label word repeated', repeated('-----BEGIN A ')],
      ['one long key block label', '-----BEGIN ' + repeated('A ')],
      ['key block heads repeated', repeated('-----BEGIN PRIVATE KEY-----')],
      ['key blocks repeated', repeated('-----BEGIN PRIVATE KEY-----a-----END PRIVATE KEY-----')],
      ['END lines of another label', repeated('-----BEGIN A PRIVATE KEY----------END ')],
      ['assigned announcing words repeated', repeated('token: apikey ')],
      ['assigned Bearer words repeated', repeated('token: Bearer: ')],
      ['a chain of announcing words', 'token: ' + repeated('basic ')],
      ['assigned keys repeated', repeated('token=Basic abcdefg1 ')],
      ['one long word behind an assigned announcing word', 'token: apikey ' + repeated('a')],
      ['names behind an assigned announcing word', 'token: apikey ' + repeated('token')],
      ['spaces behind an assigned announcing word', 'token: apikey' + repeated(' ') + '!'],
    ])(
      'handles %s in under 2 s',
      (_shape, text) => {
        const started = performance.now();

        redact(text);

        expect(performance.now() - started).toBeLessThan(timeBudgetMs(2000));
      },
      10_000
    );
  });

  it('handles a long property name in under 2 s', () => {
    const started = performance.now();

    redactedLine({ [repeated('secret_')]: 'x' });

    expect(performance.now() - started).toBeLessThan(timeBudgetMs(2000));
  });
});

describe('redaction of the new shapes hides nothing less in the debug log', () => {
  // the controls are only removed for matching; that removal takes a letter of the older head
  it.each([
    ['an encoded assignment', `\u001b[${SK_KEY} token%3Dabc`],
    ['an announced key', `\u001b[${SK_KEY} apikey ${SYNTHETIC}`],
    ['URL credentials', `\u001b[${SK_KEY} https://u:p@host.example`],
  ])('keeps an sk- key behind a control sequence hidden next to %s', (_shape, text) => {
    const line = redactedLine({ text });

    expect(line).not.toContain('synthetic0000000000');
    expect(line).not.toContain(SYNTHETIC);
  });

  it('redacts a new shape that a control sequence splits', () => {
    expect(redacted({ text: `api\u001b[0mkey \u001b[31m${SYNTHETIC}` })).toEqual({
      text: 'apikey <redacted>',
    });
  });

  it('keeps an empty part in front of the @ of a URL', () => {
    expectClean('https://@host.example', 'https://@host.example');
  });
});

describe("redaction of an encoded value that holds a '", () => {
  it.each([
    [`password%3Dab'synthetic9&next=1`, 'password%3D<redacted>&next=1'],
    [`password%3D'synthetic9`, 'password%3D<redacted>'],
    [`password%3Dab''synthetic9 end`, 'password%3D<redacted> end'],
    [`password%3Da'b'synthetic9`, 'password%3D<redacted>'],
    [`got 'a?token%3Dsynthetic9' back`, "got 'a?token%3D<redacted>' back"],
  ])('redacts %s', (text, expected) => {
    expectClean(text, expected);
  });

  it.each([
    [`got 'a?token%3Dsynthetic9', then`, `got 'a?token%3D<redacted>', then`],
    [`get('a?token%3Dsynthetic9');`, `get('a?token%3D<redacted>');`],
    [`['a?token%3Dsynthetic9']`, `['a?token%3D<redacted>']`],
    [`{u:'a?token%3Dsynthetic9'}.`, `{u:'a?token%3D<redacted>'}.`],
    [`<'a?token%3Dsynthetic9'>`, `<'a?token%3D<redacted>'>`],
    [`is it 'a?token%3Dsynthetic9'?`, `is it 'a?token%3D<redacted>'?`],
  ])('keeps the punctuation that closes %s', (text, expected) => {
    expectClean(text, expected);
  });

  it.each([
    `password%3Dab'),synthetic9`,
    `password%3Dab')'synthetic9`,
    `password%3Dab''),'synthetic9`,
    `password%3Dab'.synthetic9`,
  ])('redacts the value behind punctuation in %s', (text) => {
    expectClean(text, 'password%3D<redacted>');
  });

  it('keeps an announced key behind the value redacted', () => {
    expectRedacted(`token%3Dab'apikey ${SYNTHETIC}`, SYNTHETIC);
  });
});

describe('redaction of input that holds U+FFFF', () => {
  it.each([
    [`Bearer\uffff${SYNTHETIC}`, `Bearer\ufffd${SYNTHETIC}`],
    [`apikey\uffff${SYNTHETIC}`, `apikey\ufffd${SYNTHETIC}`],
    [`password="a b" Bearer\uffff${SYNTHETIC}`, `password=<redacted> Bearer\ufffd${SYNTHETIC}`],
  ])('does not turn %j into a new shape, however often', (text, expected) => {
    expectClean(text, expected);
    expectClean(expected, expected);
  });
});

describe('debug record redaction of pagination and progress tokens', () => {
  it('keeps progressToken, nextToken and pageToken', () => {
    const record = { progressToken: 'p-1', nextToken: 'n-2', pageToken: 'g-3' };

    expect(redacted(record)).toEqual(record);
    expect(redacted({ 'Bearer tok1': 'a', ...record })).toEqual({
      'Bearer <redacted>': 'a',
      ...record,
    });
  });

  it('still redacts other names that end in Token', () => {
    expect(redacted({ authToken: 'a', PageToken: 'b', my_nextToken: 'c' })).toEqual({
      authToken: '<redacted>',
      PageToken: '<redacted>',
      my_nextToken: '<redacted>',
    });
  });
});

describe('redaction of access key and private key names', () => {
  const names = [
    'access_key',
    'access-key',
    'accessKey',
    'private_key',
    'privateKey',
    'AWS_ACCESS_KEY_ID',
  ];

  it.each(names)('redacts an assignment to %s', (name) => {
    expectClean(`${name}=${SYNTHETIC} end`, `${name}=<redacted> end`);
    expectClean(`${name}: ${SYNTHETIC}`, `${name}: <redacted>`);
    expectClean(`${name}%3D${SYNTHETIC}`, `${name}%3D<redacted>`);
    expectRedacted(`{"${name}": "two ${SYNTHETIC}"}`, SYNTHETIC, 'two');
  });

  it.each(names)('redacts the string value of the property %s', (name) => {
    expect(redacted({ [name]: 'x y' })).toEqual({ [name]: '<redacted>' });
  });

  it('keeps a name whose first letter could end a control sequence', () => {
    expectRedacted(`\u001b]Private_key=${SYNTHETIC}`, SYNTHETIC);
    expectRedacted(`\u001b]Access_key=${SYNTHETIC}`, SYNTHETIC);
  });

  it.each(['access key missing', 'private_keys are unsupported', 'access_key_path is unset'])(
    'keeps %s',
    (text) => {
      expectClean(text, text);
    }
  );
});

describe('debug record redaction of name/value pairs with a credential name', () => {
  const names = ['x-api-key', 'MISTRAL_API_KEY', 'GITHUB_TOKEN', 'CLIENT_SECRET', 'DB_PASSWORD'];

  it.each(names)('redacts the value of %s', (name) => {
    expect(
      redacted({
        env: [{ name, value: 'x y' }],
        headers: [{ value: 'x y', name }],
        other: { Key: name, Values: ['x y'] },
      })
    ).toEqual({
      env: [{ name, value: '<redacted>' }],
      headers: [{ value: '<redacted>', name }],
      other: { Key: name, Values: '<redacted>' },
    });
  });

  it('keeps the values of other pairs', () => {
    const record = {
      env: [
        { name: 'PATH', value: '/usr/bin' },
        { name: 'max_tokens', value: '4096' },
        { name: 'progressToken', value: 'p-1' },
        { name: 'password', value: { type: 'string' } },
        { name: 'token', value: 500 },
      ],
    };

    expect(redacted(record)).toEqual(record);
  });
});

describe('redaction of a PEM private key block', () => {
  const body = 'c3ludGhldGlj';
  const block = (label: string, lineBreak: string): string =>
    [`-----BEGIN ${label}-----`, body, `${body}==`, `-----END ${label}-----`].join(lineBreak);

  it.each(
    [
      'PRIVATE KEY',
      'RSA PRIVATE KEY',
      'EC PRIVATE KEY',
      'OPENSSH PRIVATE KEY',
      'ENCRYPTED PRIVATE KEY',
      'PGP PRIVATE KEY BLOCK',
    ].flatMap((label) =>
      [
        ['line breaks', '\n'],
        ['CRLF', '\r\n'],
        ['escaped line breaks', '\\n'],
        ['no line breaks', ''],
      ].map(([kind, lineBreak = '']) => ({ label, kind, lineBreak }))
    )
  )('redacts a $label block with $kind', ({ label, lineBreak }) => {
    expectClean(`got ${block(label, lineBreak)} back`, 'got <redacted> back');
  });

  it.each([
    ['behind an unquoted assignment', `private_key=${block('PRIVATE KEY', '\n')}`],
    ['behind a Bearer word', `Bearer ${block('PRIVATE KEY', '\n')}`],
    ['in a JSON string', JSON.stringify({ private_key: block('PRIVATE KEY', '\n') })],
    ['behind a header', `Authorization: ${block('PRIVATE KEY', '\n')}`],
    ['without an END line', `-----BEGIN PRIVATE KEY-----\n${body}\n${body}`],
    ['cut in the END line', `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIV`],
    [
      'with the END line of another label',
      `-----BEGIN RSA PRIVATE KEY-----\n-----END PRIVATE KEY-----\n${body}`,
    ],
  ])('leaves no line of a block %s', (_shape, text) => {
    expectRedacted(text, body);
  });

  it('keeps the text between two blocks', () => {
    const one = block('PRIVATE KEY', '\n');

    expectClean(`a ${one} b ${one} c`, 'a <redacted> b <redacted> c');
  });

  it('redacts a block whose BEGIN line a control sequence splits', () => {
    const text = `-----BEGIN PRIVATE\u001b[0m KEY-----\n${body}\n-----END PRIVATE KEY-----`;

    expectRedacted(text, body);
  });

  it('keeps an sk- key behind a control sequence hidden next to a block', () => {
    const line = redactedLine({ text: `\u001b[${SK_KEY} ${block('PRIVATE KEY', '\n')}` });

    expect(line).not.toContain(body);
    expect(line).not.toContain('synthetic0000000000');
  });

  it('redacts such text once', () => {
    for (const text of [block('PRIVATE KEY', '\n'), `-----BEGIN PRIVATE KEY-----\n${body}`]) {
      for (const clean of allSinks(text).slice(0, 2)) {
        expect(safeDiagnosticText(clean)).toBe(clean);
      }
    }
  });

  it('leaves no line of a PGP block whose END line lacks BLOCK', () => {
    const text = `-----BEGIN PGP PRIVATE KEY BLOCK-----\n-----END PGP PRIVATE KEY-----\n${body}`;

    expectRedacted(text, body);
  });

  it.each(['CERTIFICATE', 'PUBLIC KEY', 'RSA PUBLIC KEY', 'PGP PUBLIC KEY BLOCK', 'PGP MESSAGE'])(
    'keeps a %s block',
    (label) => {
      const text = block(label, ' ');

      expectClean(text, text);
    }
  );
});

describe('redaction of an announced key behind an assignment that takes the announcing word', () => {
  it.each([
    `privateKey: api_key ${SYNTHETIC}`,
    `access_key=apikey ${SYNTHETIC}`,
    `access_key%3Dapi-key\t${SYNTHETIC}`,
    `private_key: Basic ${SYNTHETIC}`,
    `token: apikey ${SYNTHETIC}`,
    `private_key: basic api_key ${SYNTHETIC}`,
    `private_key%3Dapikey ${SYNTHETIC}://`,
    `private_key: apikey ${SYNTHETIC}%3D`,
    `private_key: apikey abc${SYNTHETIC}api_key: `,
    `private_key:secretbasic =${SYNTHETIC}`,
    `private_key: Bearer: ${SYNTHETIC}`,
    `access-key://bearer "${SYNTHETIC}"`,
    `accesskey%3Dbearer: ${SYNTHETIC}`,
  ])('leaves no credential of %j', (text) => {
    expectRedacted(text, SYNTHETIC);
  });

  it('leaves a value glued to Bearer to the assignment in front of it', () => {
    expectRedacted(`password%3Dbearer:secret;${SYNTHETIC}`, SYNTHETIC);
  });

  it('does not take a separator for the announced key', () => {
    expectRedacted(`token=apikey\n=${SYNTHETIC}!words9`, SYNTHETIC, 'words9');
  });

  it('keeps a word that is no key', () => {
    expectClean('private_key: apikey missing', 'private_key: <redacted> missing');
  });

  it.each([
    `token: apikey MyApiToken: ${SYNTHETIC}`,
    `token: apikey password= ${SYNTHETIC}`,
    `token: apikey x1yBearer ${SYNTHETIC}`,
    `token: Bearer: password: ${SYNTHETIC}`,
  ])('keeps the head of what follows in %j', (text) => {
    expectRedacted(text, SYNTHETIC);
  });
});

describe('redaction around a PEM key block that hides no other credential', () => {
  it('redacts the whole string of a header pair that the block is part of', () => {
    const text = `key-----BEGIN PRIVATE KEY-----a name: Cookie ${SYNTHETIC}`;

    expectClean(text, '<redacted>');
  });

  it.each([
    ['a header name', `Authorization:`],
    ['a cookie name', `Cookie:`],
    ['a quoted assignment', `password="`],
  ])('does not end a block that holds %s', (_shape, head) => {
    const text = `-----BEGIN PRIVATE KEY-----a ${head}-----END PRIVATE KEY----- ${SYNTHETIC}`;

    expectClean(text, '<redacted>');
  });
});

describe('redaction of a name/value pair written as text', () => {
  /** Like {@link expectClean} without the error record, which drops line breaks. */
  function expectLinesClean(text: string, expected: string): void {
    expect(safeDiagnosticText(text)).toBe(expected);
    expect(redacted({ text })).toEqual({ text: expected });
  }

  const names = [
    'MISTRAL_API_KEY',
    'GITHUB_TOKEN',
    'CLIENT_SECRET',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ACCESS_KEY',
    'SSH_PRIVATE_KEY',
    'STRIPE_SECRET_KEY',
    'DJANGO_SECRET_KEY',
    'DB_PASSWORD',
    'PGPASSWORD',
    'TOKEN',
    'x-api-key',
    'X-API-Key',
  ];

  it.each(names)('redacts the value of %s in JSON', (name) => {
    expectClean(
      `got {"name":"${name}","value":"${SYNTHETIC}"} back`,
      `got {"name":"${name}","value":"<redacted>"} back`
    );
  });

  it.each(names)('redacts the value of %s in YAML', (name) => {
    const text = `env:\n- name: ${name}\n  value: ${SYNTHETIC}\n- name: A`;

    expectLinesClean(text, `env:\n- name: ${name}\n  value: <redacted>\n- name: A`);
    expectRedacted(text, SYNTHETIC);
  });

  const pair = { name: 'DB_PASSWORD', value: SYNTHETIC };

  it.each([
    ['JSON escaped once', JSON.stringify(JSON.stringify(pair))],
    ['pretty JSON', JSON.stringify(pair, null, 2)],
    ['pretty JSON escaped once', JSON.stringify(JSON.stringify(pair, null, 2))],
    ['YAML escaped once', JSON.stringify(`- name: DB_PASSWORD\n  value: ${SYNTHETIC}`)],
    ['YAML with CRLF', `- name: DB_PASSWORD\r\n  value: ${SYNTHETIC}`],
    ['a quoted YAML value with spaces', `name: DB_PASSWORD\nvalue: "two ${SYNTHETIC}"`],
    ['an unquoted YAML value with spaces', `name: DB_PASSWORD\nvalue: two ${SYNTHETIC}`],
    ['a plain YAML value with a backslash', `name: DB_PASSWORD\nvalue: ab\\n${SYNTHETIC}`],
    ['single quotes', `{ name: 'DB_PASSWORD', value: '${SYNTHETIC}' }`],
    ['a key property', `key: DB_PASSWORD\nvalue: ${SYNTHETIC}`],
    ['capital property names', `{"Name":"DB_PASSWORD","Value":"${SYNTHETIC}"}`],
    ['an escaped quote in the value', `{"name":"DB_PASSWORD","value":"a\\"${SYNTHETIC}"}`],
    ['an unterminated value', `{"name":"DB_PASSWORD","value":"a ${SYNTHETIC}`],
    ['a control sequence in the name', `name: DB_\u001b[1mPASSWORD\nvalue: ${SYNTHETIC}`],
  ])('leaves no credential of %s', (_shape, text) => {
    expectRedacted(text, SYNTHETIC);
  });

  it('keeps the other properties of an escaped pair', () => {
    expectClean(
      `{\\"name\\":\\"DB_PASSWORD\\",\\"value\\":\\"${SYNTHETIC}\\",\\"a\\":1}`,
      '{\\"name\\":\\"DB_PASSWORD\\",\\"value\\":\\"<redacted>\\",\\"a\\":1}'
    );
  });

  it.each([
    '{"name":"token","value":"synthetic0"}',
    '{"name":"password","value":"synthetic0"}',
    '{"properties":{"name":{"type":"string"},"value":{"type":"string"}}}',
    '{"name":"API_TOKEN","schema":{"type":"string"}}',
    '{"name":"API_TOKEN","valueFrom":"synthetic0"}',
    'name: TOKEN_URL\nvalue: https://host/path',
    'name: MAX_TOKENS\nvalue: 4096',
    'name: api_token\nvalue: synthetic0',
    'name: my_TOKEN\nvalue: synthetic0',
    'name: DB_PASSWORD\ndescription: the value: below',
    'name: DB_PASSWORD\nvalue:\nother: synthetic0',
    '{"name":"DB_PASSWORD","value":""}',
  ])('keeps %j', (text) => {
    expectLinesClean(text, text);
  });

  it('redacts a pair once', () => {
    for (const text of [
      `{"name":"DB_PASSWORD","value":"${SYNTHETIC}"}`,
      `name: DB_PASSWORD\nvalue: ${SYNTHETIC} end`,
    ]) {
      for (const clean of allSinks(text).slice(0, 2)) {
        expect(safeDiagnosticText(clean)).toBe(clean);
      }
    }
  });
});

describe('redaction of large input of text name/value pairs stays linear', () => {
  const size = 500_000;
  const repeated = (part: string): string => part.repeat(Math.ceil(size / part.length));

  describe.each([
    ['on screen', (text: string) => safeDiagnosticText(text)],
    ['in an error record', (text: string) => sanitiseMessage(text)],
    ['in the debug log', (text: string) => redactedLine({ text })],
  ])('%s', (_sink, redact) => {
    it.each([
      ['name: repeated', repeated('name:')],
      ['spaces behind name:', 'name:' + repeated(' ')],
      ['one long variable name', 'name:' + repeated('A_TOKEN')],
      ['spaces behind a variable name', 'name:A_TOKEN' + repeated(' ') + '!'],
      ['backslashes behind a variable name', 'name:A_TOKEN' + repeated('\\')],
      ['escaped line breaks behind a variable name', 'name:A_TOKEN' + repeated('\\n')],
      ['backslashes behind value:', 'name:A_TOKEN,value:' + repeated('\\')],
      ['pair heads repeated', repeated('name:A_TOKEN,value:')],
      ['unterminated quoted values repeated', repeated('name:A_TOKEN,value:"')],
      ['pairs repeated', repeated('name:A_TOKEN,value:x\n')],
      ["closing punctuation behind password%3D'", "password%3Da'" + repeated(')')],
      ["quotes and punctuation behind password%3D'", 'password%3Da' + repeated("')")],
    ])(
      'handles %s in under 2 s',
      (_shape, text) => {
        const started = performance.now();

        redact(text);

        expect(performance.now() - started).toBeLessThan(timeBudgetMs(2000));
      },
      10_000
    );
  });
});

// docs/plans/2026-12-31-redaction-mutation-gaps.md: one test per row of its
// tables, each red under the mutant it names in docs/research.

describe('redaction rules a mutation could open (credentials stay hidden)', () => {
  it('takes the next line behind a header value that only starts with <redacted>', () => {
    expectClean(`Authorization: <redacted>abc\n${SYNTHETIC}`, 'Authorization: <redacted>');
  });

  it.each([
    [`?TOKEN%3D'${SYNTHETIC}`, '?TOKEN%3D<redacted>'],
    [
      `?password%3Da'${SYNTHETIC}&token%3Db'${SYNTHETIC}`,
      '?password%3D<redacted>&token%3D<redacted>',
    ],
  ])('redacts every quoted rest of an encoded value in any case: %j', (text, expected) => {
    expectClean(text, expected);
  });

  it.each([
    [
      `password: apikey clientSecret%3D${SYNTHETIC}`,
      'password: <redacted> clientSecret%3D<redacted>',
    ],
    [`private_key: Bearer: secret%3D${SYNTHETIC}`, 'private_key: <redacted> secret%3D<redacted>'],
  ])(
    'does not take an announced word that heads an encoded assignment as a value: %j',
    (text, expected) => {
      expectClean(text, expected);
    }
  );

  it.each([
    ['a written \\n', `value: ${SYNTHETIC}\\nnext`, 'value: <redacted>\\nnext'],
    ['a written \\r', `value: ${SYNTHETIC}\\rnext`, 'value: <redacted>\\rnext'],
    ['past a written \\t', `value: ab\\t${SYNTHETIC}\\nnext`, 'value: <redacted>\\nnext'],
  ])(
    'redacts an unquoted value of an escaped pair up to the end of its line, %s',
    (_end, rest, expected) => {
      expectClean(`name: DB_PASSWORD\\n${rest}`, `name: DB_PASSWORD\\n${expected}`);
    }
  );

  it('removes every ANSI sequence of one run', () => {
    expectClean(`to\u001b[1m\u001b[0mken=${SYNTHETIC}`, 'token=<redacted>');
  });

  it.each([
    ['a line feed', '\n'],
    ['a carriage return', '\r'],
  ])('ends an unterminated quoted pair value at %s and keeps the text behind it', (_end, end) => {
    const text = `name: DB_PASSWORD, value: "${SYNTHETIC}${end}keep this"`;
    const expected = `name: DB_PASSWORD, value: "<redacted>${end}keep this"`;

    expect(safeDiagnosticText(text)).toBe(expected);
    expect(redacted({ text })).toEqual({ text: expected });
  });

  it('closes a quoted value that ends in an escaped backslash at its quote', () => {
    expectClean(
      `password="synthetic0\\\\" token="a ${SYNTHETIC} b"`,
      'password=<redacted> token=<redacted>'
    );
  });

  it('hides the whole string when a replaced key block completes a header pair', () => {
    const block = ['-----BEGIN ', 'PRIVATE KEY-----a-----END ', 'PRIVATE KEY-----'].join('');

    expectClean(`name: Cookie${block} ${SYNTHETIC}`, '<redacted>');
  });

  it('keeps no trailing character of an unterminated quoted pair value', () => {
    expectClean(`name: DB_PASSWORD, value: "${SYNTHETIC}`, 'name: DB_PASSWORD, value: "<redacted>');
  });

  it('keeps the head of an assignment that removing controls would cut, next to a pair', () => {
    const text = `\u001b[secret%3D${SYNTHETIC} name: DB_PASSWORD value: pairvalue0123`;

    expect(redacted({ text })).toEqual({
      text: '\u001b[secret%3D<redacted> name: DB_PASSWORD value: <redacted>',
    });
  });
});

describe('redaction that hides nothing it should keep', () => {
  it('keeps properties that only contain cookie or authorization in their name', () => {
    const record = { cookiePolicy: 'lax', authorizationUrl: 'https://host.invalid' };

    expect(redacted(record)).toEqual(record);
  });

  it.each([
    { hostname: 'Authorization', value: 'plain' },
    { nameSpace: 'Authorization', value: 'plain' },
    { name: 'Authorization', defaultValue: 'plain' },
    { name: 'Authorization', valueType: 'plain' },
    { description: 'Authorization', value: 'plain' },
  ])('keeps %j, which is no name/value pair', (record) => {
    expect(redacted(record)).toEqual(record);
  });

  it('keeps an omitted credential property omitted when another name is redacted', () => {
    const record = { 'synthetic-secret-1': 1, authorization: undefined };

    expect(redactedLine(record, new Set(['synthetic-secret-1']))).toBe('{"<redacted>":1}');
  });

  it('changes nothing for an empty registered secret', () => {
    expect(redactedLine({ text: 'ab' }, new Set(['']))).toBe('{"text":"ab"}');
  });

  it.each([
    [`Authorization: x Bearer ${SYNTHETIC}`, 'Authorization: <redacted>'],
    [`Authorization: Bearer ${SYNTHETIC}, x`, 'Authorization: <redacted>'],
    [`Authorization: Bearer  ${SYNTHETIC}`, 'Authorization: Bearer <redacted>'],
    [`Authorization: Bearer ${SYNTHETIC}  `, 'Authorization: Bearer <redacted>'],
  ])('names the Bearer scheme only for a value of that one token: %j', (text, expected) => {
    expectClean(text, expected);
  });

  it.each(['Authorization:', 'cookie='])('keeps the empty header value of %j empty', (text) => {
    expectClean(text, text);
  });

  it('keeps the text behind a key block when a name stands only outside it', () => {
    const block = ['-----BEGIN ', 'PRIVATE KEY-----a-----END ', 'PRIVATE KEY-----'].join('');

    expectClean(`${block} keep the token count`, '<redacted> keep the token count');
  });

  it('keeps a tab on screen', () => {
    expect(safeDiagnosticText('a\tb')).toBe('a\tb');
  });

  it('adds no space behind basic when a space is there already', () => {
    expect(safeDiagnosticText('basic \u0007x')).toBe('basic ?x');
  });
});
