// AGENTS.md §15: debug logs redact authorization headers. Every line here is
// built with JSON.stringify, the way the debug sinks build theirs; the
// credentials are synthetic.

import { describe, expect, it } from 'vitest';
import { redactAuthorizationHeaderValues } from '../src/diagnostic-text.ts';

/** A line as the sinks write it: the headers are objects inside the record. */
function logLine(headers: Record<string, string>): string {
  return JSON.stringify({ headers });
}

/** A line whose message is itself a JSON document logged as a string. */
function stringifiedLogLine(headers: Record<string, string>): string {
  return JSON.stringify({ message: logLine(headers) });
}

function redactedHeaders(line: string): unknown {
  return (JSON.parse(redactAuthorizationHeaderValues(line)) as { headers: unknown }).headers;
}

function redactedStringifiedHeaders(line: string): unknown {
  const outer = JSON.parse(redactAuthorizationHeaderValues(line)) as { message: string };
  return (JSON.parse(outer.message) as { headers: unknown }).headers;
}

const shapes = [
  { shape: 'JSON', build: logLine, read: redactedHeaders },
  { shape: 'stringified JSON', build: stringifiedLogLine, read: redactedStringifiedHeaders },
];

describe.each(shapes)('redactAuthorizationHeaderValues on a $shape line', ({ build, read }) => {
  it('redacts a prefixed authorization key', () => {
    const line = build({
      'proxy-authorization': 'ProxySecret99',
      x_custom_Authorization: 'CustomSecret77',
    });

    expect(read(line)).toEqual({
      'proxy-authorization': '<redacted>',
      x_custom_Authorization: '<redacted>',
    });
  });

  it('redacts the whole value when it contains an escaped quote', () => {
    const line = build({ authorization: 'Basic abc"def456' });

    expect(redactAuthorizationHeaderValues(line)).not.toContain('def456');
    expect(read(line)).toEqual({ authorization: '<redacted>' });
  });

  it('redacts the whole value when it contains backslashes', () => {
    const line = build({ authorization: 'Basic abc\\def456\\', accept: 'text/plain' });

    expect(read(line)).toEqual({ authorization: '<redacted>', accept: 'text/plain' });
  });

  it('matches the key in any letter case', () => {
    const line = build({ AUTHORIZATION: 'Basic one111', 'Proxy-Authorization': 'Basic two222' });

    expect(read(line)).toEqual({
      AUTHORIZATION: '<redacted>',
      'Proxy-Authorization': '<redacted>',
    });
  });

  it('keeps the keys after the header value intact', () => {
    const line = build({
      authorization: 'Basic abc"def456',
      accept: 'application/json',
      'x-note': 'say "hello"',
      'proxy-authorization': 'ProxySecret99',
      host: 'example.invalid',
    });

    expect(read(line)).toEqual({
      authorization: '<redacted>',
      accept: 'application/json',
      'x-note': 'say "hello"',
      'proxy-authorization': '<redacted>',
      host: 'example.invalid',
    });
  });

  it('redacts a long value made of escapes', () => {
    const line = build({ authorization: '"\\'.repeat(100_000), accept: 'text/plain' });

    expect(read(line)).toEqual({ authorization: '<redacted>', accept: 'text/plain' });
  });
});

describe('redactAuthorizationHeaderValues on the plain header form', () => {
  it('redacts the value up to the end of the line', () => {
    expect(redactAuthorizationHeaderValues('Authorization: ApiKey abc123XYZ')).toBe(
      'Authorization: <redacted>'
    );
    expect(redactAuthorizationHeaderValues('proxy-AUTHORIZATION: ProxySecret99')).toBe(
      'proxy-AUTHORIZATION: <redacted>'
    );
  });
});
