// AGENTS.md §15: debug logs redact authorization headers. The debug sinks
// redact a record while serialising it; the credentials are synthetic.

import { describe, expect, it } from 'vitest';
import { safeDiagnosticText, stringifyRedactedRecord } from '../src/diagnostic-text.ts';
import { sanitiseMessage } from '../src/error-log.ts';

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

    expect(performance.now() - started).toBeLessThan(2000);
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

    expect(performance.now() - started).toBeLessThan(2000);
  });
});
