import { request as httpRequest } from 'node:http';
// Unit tests for src/mcp-bridge.ts (T4). The MCP side is exercised with a REAL
// MCP client from @modelcontextprotocol/sdk over loopback HTTP only (AGENTS.md
// §4): the bridge under test is a real 127.0.0.1 server, the client is the
// SDK's own StreamableHTTPClientTransport. No real vibe-acp, no network
// beyond 127.0.0.1. Time-sensitive behaviour uses short REAL timeouts
// (batchWindowMs / toolPreTimeoutMs are constructor knobs) instead of fake
// timers, because the HTTP client and server need real event-loop time.
import { connect as netConnect, Server as NetServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMcpBridge,
  isAuthorizedToken,
  MAX_BODY_BYTES,
  type BridgeTool,
  type CreateMcpBridgeOptions,
  type McpBridge,
  type ParkedCall,
} from '../src/mcp-bridge.ts';

const TOOLS: readonly BridgeTool[] = [
  {
    name: 'read',
    description: 'Read a file',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'echo',
    description: 'Echo text back',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
];

const bridges: McpBridge[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const bridge of bridges.splice(0)) await bridge.close().catch(() => {});
});

async function makeBridge(
  options: Partial<CreateMcpBridgeOptions> = {},
  logLines?: string[]
): Promise<McpBridge> {
  const bridge = await createMcpBridge({
    tools: TOOLS,
    batchWindowMs: 40,
    toolPreTimeoutMs: 1_000,
    ...options,
    logger: logLines ? (line) => logLines.push(line) : undefined,
  });
  bridges.push(bridge);
  return bridge;
}

/** Connects a real MCP client (fresh session) with the bridge's bearer token. */
async function connect(target: { url: string; token: string }): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(target.url), {
    requestInit: { headers: { Authorization: `Bearer ${target.token}` } },
  });
  const client = new Client({ name: 'mcp-bridge-test', version: '0.0.0' }, { capabilities: {} });
  await client.connect(transport);
  clients.push(client);
  return client;
}

/** Records every emitted batch; returns the live array. */
function recordBatches(bridge: McpBridge): ParkedCall[][] {
  const batches: ParkedCall[][] = [];
  bridge.onBatch((calls) => batches.push([...calls]));
  return batches;
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await sleep(5);
  }
}

async function rawPost(
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/**
 * Proves a closed port refuses connections at the TCP level: only
 * ECONNREFUSED counts. A successful connect means the listener is still
 * there, and any other error code (e.g. ECONNRESET/EPIPE on a socket the
 * dying listener accepted first) proves nothing - both fail the helper.
 */
async function expectConnectionRefused(url: string): Promise<void> {
  const port = Number(new URL(url).port);
  const failure = await new Promise<string | null>((resolve) => {
    const socket = netConnect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(`connect succeeded, a listener is still accepting on ${url}`);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      resolve(
        error.code === 'ECONNREFUSED'
          ? null
          : `${error.code ?? 'error'} connecting to ${url}: only ECONNREFUSED proves the listener is gone`
      );
    });
  });
  if (failure !== null) throw new Error(`port not refused: ${failure}`);
}

const textOf = (result: unknown): string => {
  if (typeof result !== 'object' || result === null || !('content' in result)) return '';
  const content: unknown = result.content;
  if (!Array.isArray(content) || content.length === 0) return '';
  const first: unknown = content[0];
  if (typeof first !== 'object' || first === null || !('text' in first)) return '';
  return String(first.text);
};

describe('isAuthorizedToken', () => {
  it('accepts only the exact bearer token, never throws on length mismatch or multibyte input', () => {
    const token = 'a'.repeat(64);
    expect(isAuthorizedToken(`Bearer ${token}`, token)).toBe(true);
    expect(isAuthorizedToken('Bearer wrong-token', token)).toBe(false);
    expect(isAuthorizedToken(`Bearer ${'a'.repeat(63)}`, token)).toBe(false); // shorter
    expect(isAuthorizedToken(`Bearer ${'a'.repeat(65)}`, token)).toBe(false); // longer
    expect(isAuthorizedToken(`Bearer ${token}x`, token)).toBe(false); // prefix+extra
    expect(isAuthorizedToken(`Bearer ${token.slice(0, 63)}b`, token)).toBe(false); // same length, wrong byte
    expect(isAuthorizedToken(undefined, token)).toBe(false);
    expect(isAuthorizedToken('', token)).toBe(false);
    expect(isAuthorizedToken(`bearer ${token}`, token)).toBe(false); // scheme is case-sensitive
    // multibyte header: byte lengths differ, must not throw
    expect(isAuthorizedToken(`Bearer ${'ä'.repeat(32)}`, token)).toBe(false);
  });
});

describe('createMcpBridge', () => {
  it('serves on loopback with a random port and a per-session bearer token', async () => {
    const bridge = await makeBridge();
    expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(bridge.token).toMatch(/^[0-9a-f]{64}$/);
    expect(bridge.serverName).toBe('pi');
  });

  it('answers 401 without/with a wrong token, counts them, and never logs the token', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

    const noAuth = await rawPost(bridge.url, ping);
    expect(noAuth.status).toBe(401);
    await noAuth.text();

    const wrong = await rawPost(bridge.url, ping, { authorization: 'Bearer wrong-token' });
    expect(wrong.status).toBe(401);
    await wrong.text();

    // auth is checked before the method: even a GET without a token is a 401
    const get = await fetch(bridge.url);
    expect(get.status).toBe(401);
    await get.text();

    expect(bridge.stats.unauthorizedRequests).toBe(3);

    // the right token is accepted; a non-POST method with a valid token is a 405
    const ok = await rawPost(bridge.url, ping, { authorization: `Bearer ${bridge.token}` });
    expect(ok.status).toBe(200);
    await ok.text();
    const del = await fetch(bridge.url, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${bridge.token}` },
    });
    expect(del.status).toBe(405);
    await del.text();
    expect(bridge.stats.unauthorizedRequests).toBe(3);

    // exercise the full park/resume path, then check every log line
    const client = await connect(bridge);
    await client.listTools();
    const batches = recordBatches(bridge);
    const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'x' } });
    await waitFor(() => batches.length === 1, 'batch');
    bridge.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'ok' }] },
    ]);
    await pending;
    await bridge.close();

    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toContain(bridge.token);
    expect(lines.some((l) => l.includes('unauthorized'))).toBe(true);
  });

  it('checks Authorization BEFORE reading the body: an unauthorized request is answered 401 while its body is still incomplete', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    // Raw socket: the headers announce a body, but NOT ONE body byte is sent
    // until the answer arrived. A server that read the body (even only a first
    // chunk) before checking the token could never answer, so the wait below
    // times out; the test depends on the ordering, not on socket buffering.
    const socket = netConnect(Number(new URL(bridge.url).port), '127.0.0.1');
    socket.on('error', () => {});
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
    });
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    const bodyText = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
    socket.write(
      'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer wrong-token\r\n' +
        'Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n' +
        `Content-Length: ${bodyText.length}\r\n\r\n`
    );
    await vi.waitFor(() => expect(received).toContain('401'), { timeout: 2_000 }); // body still unsent
    socket.end(bodyText); // only now does the body source release its bytes
    socket.destroy();
    expect(bridge.stats.unauthorizedRequests).toBe(1);
    expect(lines.some((l) => l.includes('"ev":"unauthorized"'))).toBe(true);
    // the body was never handed to the MCP layer (no request event, no 413)
    expect(lines.some((l) => l.includes('"ev":"mcp_request"'))).toBe(false);
    expect(lines.some((l) => l.includes('"ev":"body_too_large"'))).toBe(false);
  });

  it('answers 413 for an authorized body over 4 MiB without buffering it, and accepts one just under the cap', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const postRaw = (payload: string): Promise<Response> =>
      fetch(bridge.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${bridge.token}`,
        },
        body: payload,
      });

    const oversized = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'pi__echo', arguments: { text: 'x'.repeat(5 * 1024 * 1024) } },
    });
    expect(oversized.length).toBeGreaterThan(MAX_BODY_BYTES);
    const big = await postRaw(oversized);
    expect(big.status).toBe(413);
    await big.text();
    expect(lines.some((l) => l.includes('"ev":"body_too_large"'))).toBe(true);

    // just under the cap reaches the MCP layer: the call parks and the
    // pre-timeout (1 s in makeBridge) answers it, so the request completes
    const under = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'pi__echo', arguments: { text: 'x'.repeat(MAX_BODY_BYTES - 8192) } },
    });
    expect(under.length).toBeLessThan(MAX_BODY_BYTES);
    const res = await postRaw(under);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('did not finish within'); // pre-timeout answered the parked call
  }, 15_000);

  it('cuts off an authorized client that keeps sending past the cap: 413, then the socket is destroyed after the grace instead of draining forever (F4)', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const socket = netConnect(Number(new URL(bridge.url).port), '127.0.0.1');
    socket.on('error', () => {}); // the bridge destroys the socket while we are still writing
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
    });
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    // promises 100 MiB, sends only a little over the cap and then stalls: the
    // body never completes, so only the bridge can end this exchange
    socket.write(
      'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n' +
        `Authorization: Bearer ${bridge.token}\r\n` +
        'Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n' +
        `Content-Length: ${100 * 1024 * 1024}\r\n\r\n`
    );
    socket.write(Buffer.alloc(MAX_BODY_BYTES + 1024 * 1024));
    await vi.waitFor(() => expect(received).toContain('413'), { timeout: 3_000 });
    // far below Node's requestTimeout (5 min); the bridge's own grace is
    // OVERSIZE_DRAIN_GRACE_MS (1 s), measured from the 413
    const outcome = await Promise.race([
      closed.then(() => 'closed'),
      sleep(4_000).then(() => 'still open'),
    ]);
    socket.destroy();
    expect(outcome).toBe('closed');
    expect(lines.some((l) => l.includes('"ev":"body_too_large"'))).toBe(true);
  }, 15_000);

  it('bounds a client-supplied tool name in the debug log and in the error answer (F2)', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const longName = `pi__${'n'.repeat(5_000)}`;
    const res = await rawPost(
      bridge.url,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: longName, arguments: {} },
      },
      { authorization: `Bearer ${bridge.token}` }
    );
    const answer = await res.text();
    expect(answer).toContain('Unknown tool');
    // exactly the 100-char prefix is echoed (JSON-quoted), never anything longer
    const dataLine = answer.split('\n').find((line) => line.startsWith('data: '));
    const echoed = (
      JSON.parse(String(dataLine).slice('data: '.length)) as {
        result: { content: { text: string }[] };
      }
    ).result.content[0].text;
    expect(echoed).toContain(`Unknown tool ${JSON.stringify(longName.slice(0, 100))} `);
    expect(echoed).not.toContain('n'.repeat(97));
    const entries = eventsOf(lines, 'unknown_tool');
    expect(entries).toHaveLength(1);
    expect(String(entries[0].name).length).toBeLessThanOrEqual(100);
    for (const line of lines) expect(line.length).toBeLessThan(2_000);
  });

  it('logs only a bounded, query-free request path for unauthorized and authorized requests (F2)', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const hostile = `${bridge.url}/${'p'.repeat(5_000)}?secret=hunter2`;
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    await (await rawPost(hostile, ping)).text(); // 401
    await (await rawPost(hostile, ping, { authorization: `Bearer ${bridge.token}` })).text();
    const urls = [...eventsOf(lines, 'unauthorized'), ...eventsOf(lines, 'authorized')].map(
      (entry) => String(entry.url)
    );
    expect(urls).toHaveLength(2);
    for (const url of urls) {
      expect(url.length).toBeLessThanOrEqual(100);
      expect(url.startsWith('/mcp/')).toBe(true);
    }
    for (const line of lines) expect(line).not.toContain('hunter2');
  });

  it('logs no userinfo or host of an absolute-form request target, only a bounded path (S2)', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const port = Number(new URL(bridge.url).port);
    const sendRaw = (target: string, authorized: boolean): Promise<string> =>
      new Promise((resolve, reject) => {
        const socket = netConnect(port, '127.0.0.1');
        let received = '';
        socket.on('data', (chunk: Buffer) => {
          received += chunk.toString('latin1');
        });
        socket.once('error', reject);
        socket.once('close', () => resolve(received));
        socket.once('connect', () => {
          socket.write(
            `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n` +
              (authorized ? `Authorization: Bearer ${bridge.token}\r\n` : '') +
              '\r\n'
          );
        });
      });
    const absolute = 'http://user:pw-s3cret@host.invalid:81/mcp/deep?x=hunter2#frag';
    expect(await sendRaw(absolute, false)).toContain('401');
    await sendRaw(absolute, true);
    const urls = [...eventsOf(lines, 'unauthorized'), ...eventsOf(lines, 'authorized')];
    expect(urls).toHaveLength(2);
    for (const entry of urls) {
      expect(entry.url).toBe('/mcp/deep');
    }
    for (const line of lines) {
      expect(line).not.toContain('pw-s3cret');
      expect(line).not.toContain('user');
      expect(line).not.toContain('host.invalid');
      expect(line).not.toContain('hunter2');
    }
  });

  it('bounds the Pi tool name in accepted-call events (S4)', async () => {
    const lines: string[] = [];
    const longTool = 'q'.repeat(150);
    const bridge = await makeBridge(
      {
        tools: [{ name: longTool, description: 'long name', parameters: { type: 'object' } }],
      },
      lines
    );
    const batches = recordBatches(bridge);
    const client = await connect(bridge);
    const pending = client.callTool({ name: `pi__${longTool}`, arguments: {} });
    await waitFor(() => batches.length === 1, 'batch');
    bridge.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'ok' }] },
    ]);
    await pending;
    const parked = eventsOf(lines, 'parked');
    expect(parked).toHaveLength(1);
    expect(String(parked[0].piToolName)).toBe(longTool.slice(0, 100));
    for (const line of lines) expect(line).not.toContain('q'.repeat(101));
  });

  it('lists the current Pi tools as pi__<name> with their JSON schemas and mirrors setTools', async () => {
    const bridge = await makeBridge();
    const client = await connect(bridge);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['pi__echo', 'pi__read']);
    const read = tools.find((t) => t.name === 'pi__read');
    expect(read?.description).toBe('Read a file');
    expect(read?.inputSchema).toEqual(TOOLS[0].parameters);

    bridge.setTools([
      {
        name: 'write',
        description: 'Write a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ]);
    const { tools: after } = await client.listTools();
    expect(after.map((t) => t.name)).toEqual(['pi__write']);
    expect(after[0]?.inputSchema).toEqual({
      type: 'object',
      properties: { path: { type: 'string' } },
    });
  });

  it('works with a fresh MCP session (new client) per tool call', async () => {
    const bridge = await makeBridge();
    const batches = recordBatches(bridge);
    let expected = 0;
    for (const text of ['a', 'b']) {
      expected += 1;
      const client = await connect(bridge); // fresh session per call, like Vibe
      const pending = client.callTool({ name: 'pi__echo', arguments: { text } });
      await waitFor(() => batches.length === expected, `batch ${expected}`);
      expect(batches[expected - 1]).toHaveLength(1);
      bridge.deliverResults([
        {
          callId: batches[expected - 1][0].callId,
          content: [{ type: 'text', text: `done-${text}` }],
        },
      ]);
      const result = await pending;
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toBe(`done-${text}`);
      await client.close();
    }
  });

  it('parks a tools/call, emits one batch entry, and resumes with text and image content', async () => {
    const bridge = await makeBridge();
    const client = await connect(bridge);
    const batches = recordBatches(bridge);

    const pending = client.callTool({ name: 'pi__read', arguments: { path: '/tmp/x' } });
    await waitFor(() => batches.length === 1, 'batch');
    const call = batches[0][0];
    expect(call.piToolName).toBe('read'); // pi__ prefix stripped
    expect(call.args).toEqual({ path: '/tmp/x' });
    expect(call.callId).toMatch(/^[0-9a-f]{64}$/);

    bridge.deliverResults([
      {
        callId: call.callId,
        content: [
          { type: 'text', text: 'file body' },
          { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
        ],
      },
    ]);
    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([
      { type: 'text', text: 'file body' },
      { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
    ]);
  });

  it('batches parallel calls within the window into exactly one batch', async () => {
    const bridge = await makeBridge({ batchWindowMs: 120 });
    const client = await connect(bridge);
    const batches = recordBatches(bridge);

    const pendings = ['a', 'b', 'c'].map((text) =>
      client.callTool({ name: 'pi__echo', arguments: { text } })
    );
    await waitFor(() => batches.length === 1, 'batch');
    await sleep(3 * 120); // the quiet window passed: no second batch
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(3);
    expect(batches[0].map((c) => (c.args as { text: string }).text).sort()).toEqual([
      'a',
      'b',
      'c',
    ]);

    for (const call of batches[0]) {
      bridge.deliverResults([
        {
          callId: call.callId,
          content: [{ type: 'text', text: `done-${(call.args as { text: string }).text}` }],
        },
      ]);
    }
    const results = await Promise.all(pendings);
    for (const result of results) expect(result.isError).toBeFalsy();
  });

  it('emits two batches when calls are separated by more than the window', async () => {
    const bridge = await makeBridge({ batchWindowMs: 40 });
    const client = await connect(bridge);
    const batches = recordBatches(bridge);

    const first = client.callTool({ name: 'pi__echo', arguments: { text: 'one' } });
    await waitFor(() => batches.length === 1, 'first batch');
    const second = client.callTool({ name: 'pi__echo', arguments: { text: 'two' } });
    await waitFor(() => batches.length === 2, 'second batch');

    expect(batches[0]).toHaveLength(1);
    expect(batches[1]).toHaveLength(1);
    bridge.deliverResults(
      batches.flat().map((c) => ({ callId: c.callId, content: [{ type: 'text', text: 'ok' }] }))
    );
    await Promise.all([first, second]);
  });

  it('answers an unknown tool with an isError result, never a crash', async () => {
    const bridge = await makeBridge();
    const client = await connect(bridge);

    const unknown = await client.callTool({ name: 'pi__nope', arguments: {} });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain('pi__nope');

    // a name without the pi__ prefix is unknown too (map by MCP request name only)
    const unprefixed = await client.callTool({ name: 'read', arguments: { path: 'x' } });
    expect(unprefixed.isError).toBe(true);

    // a tool removed via setTools is unknown as well
    bridge.setTools([]);
    const removed = await client.callTool({ name: 'pi__echo', arguments: { text: 'x' } });
    expect(removed.isError).toBe(true);

    // the server is still alive and serving afterwards
    bridge.setTools(TOOLS);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(2);
  });

  it('de-dups an identical call while parked: one batch entry, both requests get the same result', async () => {
    const bridge = await makeBridge({ batchWindowMs: 80 });
    const client = await connect(bridge);
    const batches = recordBatches(bridge);

    const args = { text: 'dup' };
    const p1 = client.callTool({ name: 'pi__echo', arguments: args });
    const p2 = client.callTool({ name: 'pi__echo', arguments: args });
    await waitFor(() => batches.length === 1, 'batch');
    await sleep(2 * 80);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(1);

    bridge.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'shared' }] },
    ]);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(textOf(r1)).toBe('shared');
    expect(textOf(r2)).toBe('shared');
  });

  it('returns the cached result for a repeat after resolution in the same turn, without a new batch', async () => {
    const bridge = await makeBridge({ batchWindowMs: 40 });
    const client = await connect(bridge);
    const batches = recordBatches(bridge);

    const args = { text: 'once' };
    const pending = client.callTool({ name: 'pi__echo', arguments: args });
    await waitFor(() => batches.length === 1, 'batch');
    bridge.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'cached' }] },
    ]);
    const first = await pending;
    expect(textOf(first)).toBe('cached');

    const second = await client.callTool({ name: 'pi__echo', arguments: args });
    expect(textOf(second)).toBe('cached');
    await sleep(3 * 40);
    expect(batches).toHaveLength(1); // the cached repeat emitted no new batch
  });

  it('parks the same call again after newTurn()', async () => {
    const bridge = await makeBridge({ batchWindowMs: 40 });
    const client = await connect(bridge);
    const batches = recordBatches(bridge);

    const args = { text: 'turn' };
    const pending = client.callTool({ name: 'pi__echo', arguments: args });
    await waitFor(() => batches.length === 1, 'first batch');
    bridge.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'turn-1' }] },
    ]);
    expect(textOf(await pending)).toBe('turn-1');

    bridge.newTurn();
    const pending2 = client.callTool({ name: 'pi__echo', arguments: args });
    await waitFor(() => batches.length === 2, 'second batch after newTurn');
    expect(batches[1][0].callId).not.toBe(batches[0][0].callId); // per-turn scope in the hash
    bridge.deliverResults([
      { callId: batches[1][0].callId, content: [{ type: 'text', text: 'turn-2' }] },
    ]);
    expect(textOf(await pending2)).toBe('turn-2');
  });

  it('answers a parked call with isError after toolPreTimeoutMs and ignores a late delivery', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({ toolPreTimeoutMs: 60, batchWindowMs: 30 }, lines);
    const client = await connect(bridge);
    const batches = recordBatches(bridge);

    const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'slow' } });
    await waitFor(() => batches.length === 1, 'batch');
    const result = await pending; // resolved by the pre-emptive timeout, not by Pi
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('did not finish within 60 ms');
    expect(textOf(result)).toContain('60 s');

    // a late deliverResults for the timed-out call is ignored and logged
    bridge.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'late' }] },
    ]);
    expect(lines.some((l) => l.includes('delivery_ignored'))).toBe(true);
  });

  it('a throwing batch handler is caught and logged, the bridge keeps working', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    bridge.onBatch(() => {
      throw new Error('handler bug');
    });
    const client = await connect(bridge);
    const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'x' } });
    // the timer callback must not crash: the call stays parked and can be answered
    await waitFor(
      () => lines.some((l) => l.includes('"ev":"batch_handler_error"')),
      'handler error logged'
    );
    // a later call still works end to end
    bridge.onBatch(() => {});
    const batches = recordBatches(bridge);
    const p2 = client.callTool({ name: 'pi__echo', arguments: { text: 'y' } });
    await waitFor(() => batches.length === 1, 'second batch');
    bridge.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'ok' }] },
    ]);
    const r2 = (await p2) as { content: Array<{ text?: string }> };
    expect(r2.content[0]?.text).toBe('ok');
    const r1 = (await pending) as { isError?: boolean };
    expect(r1.isError).toBe(true); // pre-timeout answered the first call
  });

  it('a throwing debug logger never breaks request handling', async () => {
    const bridge = await createMcpBridge({
      tools: TOOLS,
      batchWindowMs: 40,
      toolPreTimeoutMs: 1_000,
      logger: () => {
        throw new Error('disk full');
      },
    });
    bridges.push(bridge);
    const client = await connect(bridge);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['pi__echo', 'pi__read']);
    const batches = recordBatches(bridge);
    const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'x' } });
    await waitFor(() => batches.length === 1, 'batch');
    bridge.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'ok' }] },
    ]);
    const result = (await pending) as { content: Array<{ text?: string }> };
    expect(result.content[0]?.text).toBe('ok');
  });

  it('releaseParked answers all parked calls with isError and drops the unbatched queue', async () => {
    const lines: string[] = [];
    // long batch window: the calls stay queued (not yet batched) when released
    const bridge = await makeBridge({ batchWindowMs: 10_000 }, lines);
    const client = await connect(bridge);
    const batches = recordBatches(bridge);

    const p1 = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
    const p2 = client.callTool({ name: 'pi__read', arguments: { path: '/x' } });
    await waitFor(
      () => lines.filter((l) => l.includes('"ev":"parked"')).length === 2,
      'both calls parked'
    );
    await sleep(50); // still inside the window: queued, no batch yet
    expect(batches).toHaveLength(0);

    bridge.releaseParked('turn abandoned (steering/rebuild)');

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toBe('turn abandoned (steering/rebuild)');
    expect(r2.isError).toBe(true);
    expect(textOf(r2)).toBe('turn abandoned (steering/rebuild)');
    await sleep(50);
    expect(batches).toHaveLength(0); // released calls are not batched afterwards
    expect(lines.filter((l) => l.includes('released_parked')).length).toBe(2);

    // a late delivery for a released call is ignored + logged
    bridge.deliverResults([{ callId: 'unknown', content: [{ type: 'text', text: 'late' }] }]);
    expect(lines.some((l) => l.includes('delivery_ignored'))).toBe(true);
  });

  it('isPending is true only while a call is parked: false after deliverResults, timeout and releaseParked', async () => {
    const bridge = await makeBridge({ toolPreTimeoutMs: 400, batchWindowMs: 30 });
    const client = await connect(bridge);
    const batches = recordBatches(bridge);
    expect(bridge.isPending('unknown')).toBe(false);

    // answered by Pi
    const delivered = client.callTool({ name: 'pi__echo', arguments: { text: 'delivered' } });
    await waitFor(() => batches.length === 1, 'first batch');
    const deliveredId = batches[0][0].callId;
    expect(bridge.isPending(deliveredId)).toBe(true);
    bridge.deliverResults([{ callId: deliveredId, content: [{ type: 'text', text: 'ok' }] }]);
    expect(bridge.isPending(deliveredId)).toBe(false);
    await delivered;

    // answered by the pre-emptive timeout
    const timedOut = client.callTool({ name: 'pi__echo', arguments: { text: 'timed out' } });
    await waitFor(() => batches.length === 2, 'second batch');
    const timedOutId = batches[1][0].callId;
    expect(bridge.isPending(timedOutId)).toBe(true);
    expect((await timedOut).isError).toBe(true);
    expect(bridge.isPending(timedOutId)).toBe(false);

    // released when the turn is abandoned
    const released = client.callTool({ name: 'pi__echo', arguments: { text: 'released' } });
    await waitFor(() => batches.length === 3, 'third batch');
    const releasedId = batches[2][0].callId;
    expect(bridge.isPending(releasedId)).toBe(true);
    bridge.releaseParked('turn abandoned');
    expect(bridge.isPending(releasedId)).toBe(false);
    expect((await released).isError).toBe(true);
  });

  it('close() answers parked calls with an error result and frees the port', async () => {
    const bridge = await makeBridge();
    const client = await connect(bridge);
    const batches = recordBatches(bridge);

    const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'parked' } });
    await waitFor(() => batches.length === 1, 'batch');
    await bridge.close();

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('closed');

    // the port is freed: new connections are refused
    await expect(
      rawPost(
        bridge.url,
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { authorization: `Bearer ${bridge.token}` }
      )
    ).rejects.toThrow();
  });
});

describe('openScope: per-session scopes (ADR-0018)', () => {
  it('serves two scopes on their own listeners with independent tool lists; a call parks and resumes through its own scope', async () => {
    const bridge = await makeBridge();
    const scopeA = await bridge.openScope();
    const scopeB = await bridge.openScope();
    // one listener (own random port) and one token per scope, none equal to another
    const ports = [bridge.url, scopeA.url, scopeB.url].map((u) => new URL(u).port);
    expect(new Set(ports).size).toBe(3);
    expect(scopeA.token).not.toBe(scopeB.token);
    expect(scopeA.token).not.toBe(bridge.token);
    expect(scopeA.token).toMatch(/^[0-9a-f]{64}$/);

    scopeA.setTools([TOOLS[0]]); // read
    scopeB.setTools([]);

    const clientA = await connect(scopeA);
    const clientB = await connect(scopeB);
    const listedA = await clientA.listTools();
    expect(listedA.tools.map((t) => t.name)).toEqual(['pi__read']);
    const listedB = await clientB.listTools();
    expect(listedB.tools).toEqual([]);

    // scope B's empty list leaves scope A's tools/call of read working
    const batches: ParkedCall[][] = [];
    scopeA.onBatch((calls) => batches.push([...calls]));
    const pending = clientA.callTool({ name: 'pi__read', arguments: { path: '/tmp/x' } });
    await waitFor(() => batches.length === 1, 'scope A batch');
    scopeA.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'file body' }] },
    ]);
    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe('file body');
  });

  it('a parked call from scope A reaches only scope A: B never sees the batch and cannot deliver it', async () => {
    const bridge = await makeBridge();
    const scopeA = await bridge.openScope();
    const scopeB = await bridge.openScope();
    scopeA.setTools(TOOLS);
    scopeB.setTools(TOOLS);

    const batchesA: ParkedCall[][] = [];
    const batchesB: ParkedCall[][] = [];
    scopeA.onBatch((calls) => batchesA.push([...calls]));
    scopeB.onBatch((calls) => batchesB.push([...calls]));

    const clientA = await connect(scopeA);
    const pending = clientA.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
    await waitFor(() => batchesA.length === 1, 'scope A batch');
    expect(batchesA[0]).toHaveLength(1);
    expect(batchesA[0][0].piToolName).toBe('echo');
    await sleep(3 * 40); // the batch window (40 ms) passed: B stayed silent
    expect(batchesB).toHaveLength(0);

    // scope B cannot resolve A's parked call; only the owning scope can
    scopeB.deliverResults([
      { callId: batchesA[0][0].callId, content: [{ type: 'text', text: 'wrong scope' }] },
    ]);
    expect(scopeA.isPending(batchesA[0][0].callId)).toBe(true);
    scopeA.deliverResults([
      { callId: batchesA[0][0].callId, content: [{ type: 'text', text: 'right scope' }] },
    ]);
    expect(scopeA.isPending(batchesA[0][0].callId)).toBe(false);
    expect(textOf(await pending)).toBe('right scope');
  });

  it("answers 401 for an unknown token on a scope's listener, and a closed scope's port refuses connections, while other scopes keep working (cross-scope tokens: next test)", async () => {
    const bridge = await makeBridge();
    const scopeA = await bridge.openScope();
    const scopeB = await bridge.openScope();
    scopeA.setTools(TOOLS);
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

    const unknown = await rawPost(scopeA.url, ping, { authorization: 'Bearer no-such-token' });
    expect(unknown.status).toBe(401);
    await unknown.text();

    await scopeB.close();
    await expectConnectionRefused(scopeB.url);
    expect(bridge.stats.unauthorizedRequests).toBe(1);

    // scope A on its own listener is unaffected by B's close
    const clientA = await connect(scopeA);
    const { tools } = await clientA.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['pi__echo', 'pi__read']);
  });

  it("answers 401 for scope A's token on scope B's listener (counted) while each token works on its own url", async () => {
    const bridge = await makeBridge();
    const scopeA = await bridge.openScope();
    const scopeB = await bridge.openScope();
    scopeA.setTools(TOOLS);
    scopeB.setTools(TOOLS);
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

    const cross = await rawPost(scopeB.url, ping, { authorization: `Bearer ${scopeA.token}` });
    expect(cross.status).toBe(401);
    await cross.text();
    expect(bridge.stats.unauthorizedRequests).toBe(1);
    const crossDefault = await rawPost(bridge.url, ping, {
      authorization: `Bearer ${scopeA.token}`,
    });
    expect(crossDefault.status).toBe(401);
    await crossDefault.text();
    expect(bridge.stats.unauthorizedRequests).toBe(2);

    expect((await (await connect(scopeA)).listTools()).tools).toHaveLength(2);
    expect((await (await connect(scopeB)).listTools()).tools).toHaveLength(2);
    expect((await (await connect(bridge)).listTools()).tools).toHaveLength(2);
    expect(bridge.stats.unauthorizedRequests).toBe(2);
  });

  it('refuses new connections on a closed scope port while other scopes keep serving (idempotent close)', async () => {
    const bridge = await makeBridge();
    const scopeA = await bridge.openScope();
    const scopeB = await bridge.openScope();
    scopeA.setTools(TOOLS);
    scopeB.setTools(TOOLS);

    const closing = scopeA.close();
    expect(scopeA.close()).toBe(closing); // idempotent: same promise
    await closing;
    await expectConnectionRefused(scopeA.url);
    expect((await (await connect(scopeB)).listTools()).tools).toHaveLength(2);
    expect((await (await connect(bridge)).listTools()).tools).toHaveLength(2);
  });

  it('closeDefaultScope() closes only the default listener: its port refuses connections, other scopes keep serving, close() still resolves (F8)', async () => {
    const bridge = await makeBridge();
    const scope = await bridge.openScope();
    scope.setTools(TOOLS);

    await bridge.closeDefaultScope();
    await bridge.closeDefaultScope(); // idempotent
    await expectConnectionRefused(bridge.url);

    expect((await (await connect(scope)).listTools()).tools).toHaveLength(2);
    await bridge.close();
    await expectConnectionRefused(scope.url);
  });

  it('refuses connections on every port after bridge.close(), default scope included', async () => {
    const bridge = await makeBridge();
    const scopeA = await bridge.openScope();
    const scopeB = await bridge.openScope();
    await scopeB.close(); // an earlier scope shutdown is awaited too
    await bridge.close();
    for (const target of [bridge, scopeA, scopeB]) {
      await expectConnectionRefused(target.url);
    }
  });

  it('openScope() racing bridge.close() rejects and leaves no listener behind', async () => {
    const listening: NetServer[] = [];
    const originalListen = NetServer.prototype.listen;
    const spy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: unknown[]
    ) {
      listening.push(this);
      return (originalListen as (...a: unknown[]) => NetServer).apply(this, args);
    } as never);
    try {
      const bridge = await makeBridge();
      const opened = bridge.openScope();
      const rejection = expect(opened).rejects.toThrow('bridge closed: cannot open a new scope');
      await bridge.close();
      await rejection;
      // the default listener and the racing scope's listener were both created
      expect(listening.length).toBe(2);
      for (const server of listening) expect(server.listening).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('answers a tools/call that passed auth right before its scope closed instead of parking it (call_on_closed_scope)', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const batches = recordBatches(bridge);
    const scope = await bridge.openScope();
    scope.setTools(TOOLS);

    // auth is checked the moment the request arrives, but the body is only
    // completed after scope.close(): handleCallTool then runs on an already
    // closed scope and must answer immediately instead of parking the call
    let releaseBody!: () => void;
    const held = new ReadableStream<Uint8Array>({
      start(controller) {
        // the first chunk makes the request reach the bridge and pass auth
        // while the scope is still open; the rest is held back
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":7,'));
        releaseBody = () => {
          controller.enqueue(
            new TextEncoder().encode(
              '"method":"tools/call","params":{"name":"pi__echo","arguments":{"text":"late"}}}'
            )
          );
          controller.close();
        };
      },
    });
    const pending = fetch(scope.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${scope.token}`,
      },
      body: held,
      duplex: 'half',
    } as RequestInit);

    // observable signal that the request reached the bridge and passed
    // auth (content-free authorized debug event) instead of a fixed sleep
    await vi.waitFor(() => expect(lines.some((l) => l.includes('"ev":"authorized"'))).toBe(true));
    void scope.close();
    releaseBody();

    const res = await Promise.race([
      pending,
      sleep(2_000).then(() => {
        throw new Error('the in-flight call never resolved');
      }),
    ]);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('MCP scope closed before the Pi tool call could start');
    expect(lines.some((l) => l.includes('call_on_closed_scope'))).toBe(true);
    expect(batches).toEqual([]); // the call was never parked
  });

  it('answers a tools/list that passed auth right before its scope closed with no tools (list_on_closed_scope)', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const scope = await bridge.openScope();
    scope.setTools(TOOLS);

    // auth is checked the moment the request arrives, but the body is only
    // completed after scope.close(): the ListTools handler then runs on an
    // already closed scope and must not serve its tools anymore
    let releaseBody!: () => void;
    const held = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":8,'));
        releaseBody = () => {
          controller.enqueue(new TextEncoder().encode('"method":"tools/list","params":{}}'));
          controller.close();
        };
      },
    });
    const pending = fetch(scope.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${scope.token}`,
      },
      body: held,
      duplex: 'half',
    } as RequestInit);

    // observable signal that the request reached the bridge and passed
    // auth (content-free authorized debug event) instead of a fixed sleep
    await vi.waitFor(() => expect(lines.some((l) => l.includes('"ev":"authorized"'))).toBe(true));
    void scope.close();
    releaseBody();

    const res = await Promise.race([
      pending,
      sleep(2_000).then(() => {
        throw new Error('the in-flight list never resolved');
      }),
    ]);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('pi__echo');
    expect(text).toContain('"tools":[]');
    expect(lines.some((l) => l.includes('list_on_closed_scope'))).toBe(true);
  });

  it('openScope() throws after close(): no new scope on a closed bridge', async () => {
    const bridge = await makeBridge();
    await bridge.close();
    await expect(bridge.openScope()).rejects.toThrow(/closed/);
  });
});

/** Parses the JSON log lines of one event name. */
function eventsOf(lines: readonly string[], ev: string): Record<string, unknown>[] {
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.ev === ev);
}

describe('token redaction set of closed scopes', () => {
  it('retains only the newest 256 closed-scope tokens for redaction; open scopes keep theirs', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const probe = await bridge.openScope();
    const closedTokens: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      const scope = await bridge.openScope();
      closedTokens.push(scope.token);
      await scope.close();
    }
    // A request to the still-open probe scope whose method name IS a token
    // makes the bridge log that string: the log shows whether it is redacted.
    const echoed = async (token: string): Promise<unknown> => {
      lines.length = 0;
      await (
        await rawPost(
          probe.url,
          { jsonrpc: '2.0', id: 1, method: token },
          { authorization: `Bearer ${probe.token}` }
        )
      ).text();
      return eventsOf(lines, 'mcp_request')[0].rpc;
    };
    expect(await echoed(closedTokens[299])).toBe('<redacted>'); // newest closed
    expect(await echoed(closedTokens[44])).toBe('<redacted>'); // oldest of the newest 256
    expect(await echoed(closedTokens[43])).toBe(closedTokens[43]); // evicted
    expect(await echoed(closedTokens[0])).toBe(closedTokens[0]); // evicted
    expect(await echoed(probe.token)).toBe('<redacted>'); // open scope: never dropped
  });
});

describe('Authorization header redaction in the MCP bridge debug log (AGENTS.md §15)', () => {
  it('redacts JSON and plain Authorization header values in logged lines', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    // A request whose method name carries the header form makes the bridge log
    // that string: the log line shows whether the value was redacted.
    const logged = async (method: string): Promise<string[]> => {
      lines.length = 0;
      await (
        await rawPost(
          bridge.url,
          { jsonrpc: '2.0', id: 1, method },
          { authorization: 'Bearer ' + bridge.token }
        )
      ).text();
      return [...lines];
    };
    const jsonForm = await logged('{"headers":{"Authorization":"Basic dXNlcjpwYXNz"}}');
    expect(jsonForm.some((l) => l.includes('<redacted>'))).toBe(true);
    expect(jsonForm.some((l) => l.includes('dXNlcjpwYXNz'))).toBe(false);
    const plainForm = await logged('Authorization: ApiKey abc123XYZ');
    expect(plainForm.some((l) => l.includes('<redacted>'))).toBe(true);
    expect(plainForm.some((l) => l.includes('abc123XYZ'))).toBe(false);
  });

  it('redacts a header that follows a line break in a logged string', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    await (
      await rawPost(
        bridge.url,
        { jsonrpc: '2.0', id: 1, method: 'x\r\nAuthorization: Basic dXNlcjpwYXNz' },
        { authorization: `Bearer ${bridge.token}` }
      )
    ).text();
    expect(eventsOf(lines, 'mcp_request')[0].rpc).toBe('x\r\nAuthorization: <redacted>');
    expect(lines.some((l) => l.includes('dXNlcjpwYXNz'))).toBe(false);
  });
});

describe('content-free MCP request logging per scope', () => {
  it('labels scopes with a per-bridge sequence number: default 0, then 1, 2', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const first = await bridge.openScope();
    const second = await bridge.openScope();
    expect(first.label).toBe(1);
    expect(second.label).toBe(2);
    const listening = eventsOf(lines, 'listening');
    expect(listening.map((entry) => entry.scope)).toEqual([0, 1, 2]);
  });

  it('logs mcp_request and tools_listed with the scope label and never the token or the call arguments', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const scope = await bridge.openScope();
    scope.setTools(TOOLS);
    const batches: ParkedCall[][] = [];
    scope.onBatch((calls) => batches.push([...calls]));

    const client = await connect(scope); // initialize + notifications/initialized
    await client.listTools();
    const pending = client.callTool({
      name: 'pi__echo',
      arguments: { text: 'SECRET-ARGUMENT-VALUE' },
    });
    await waitFor(() => batches.length === 1, 'batch');
    scope.deliverResults([
      { callId: batches[0][0].callId, content: [{ type: 'text', text: 'SECRET-RESULT-VALUE' }] },
    ]);
    await pending;

    const requests = eventsOf(lines, 'mcp_request');
    const forScope = requests.filter((entry) => entry.scope === scope.label);
    expect(forScope.map((entry) => entry.rpc)).toEqual(
      expect.arrayContaining(['initialize', 'tools/list', 'tools/call'])
    );
    expect(forScope.every((entry) => entry.http === 'POST')).toBe(true);
    expect(forScope.find((entry) => entry.rpc === 'tools/call')?.name).toBe('pi__echo');
    expect(requests.some((entry) => entry.scope === 0)).toBe(false);
    const listed = eventsOf(lines, 'tools_listed');
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ scope: scope.label, count: TOOLS.length });

    for (const line of lines) {
      expect(line).not.toContain(scope.token);
      expect(line).not.toContain('SECRET-ARGUMENT-VALUE');
      expect(line).not.toContain('SECRET-RESULT-VALUE');
    }
  });

  it('logs a content-free authorized event for a request that passed auth, before the body is read', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const ping = await rawPost(
      bridge.url,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { authorization: `Bearer ${bridge.token}` }
    );
    await ping.text();
    const entries = eventsOf(lines, 'authorized');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ scope: 0, method: 'POST' });
    for (const line of lines) expect(line).not.toContain(bridge.token);
  });

  it('logs the method list of a JSON-RPC batch and null for an unparsable body', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const headers = { authorization: `Bearer ${bridge.token}` };
    const batch = await rawPost(
      bridge.url,
      [
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
      ],
      headers
    );
    await batch.text();
    const garbage = await fetch(bridge.url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: 'not json',
    });
    await garbage.text();
    const rpcs = eventsOf(lines, 'mcp_request').map((entry) => entry.rpc);
    expect(rpcs).toEqual([['ping', 'ping'], null]);
  });

  it('bounds the logged method list of a huge JSON-RPC batch to 20 entries and logs the true count', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const batch = Array.from({ length: 1_000 }, (_, id) => ({
      jsonrpc: '2.0',
      id,
      method: 'ping',
    }));
    await (await rawPost(bridge.url, batch, { authorization: `Bearer ${bridge.token}` })).text();
    const [entry] = eventsOf(lines, 'mcp_request');
    expect(entry.rpc).toEqual(Array.from({ length: 20 }, () => 'ping'));
    expect(entry.rpcCount).toBe(1_000);
  });

  it('cuts a JSON-RPC method name in the mcp_request log line to 100 characters', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    await (
      await rawPost(
        bridge.url,
        { jsonrpc: '2.0', id: 1, method: 'm'.repeat(150) },
        { authorization: `Bearer ${bridge.token}` }
      )
    ).text();
    const [entry] = eventsOf(lines, 'mcp_request');
    expect(entry.rpc).toBe('m'.repeat(100));
  });

  it('logs the unauthorized reason: missing header vs wrong token, with the scope label', async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const scope = await bridge.openScope();
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    await (await rawPost(scope.url, ping)).text();
    await (await rawPost(scope.url, ping, { authorization: 'Bearer wrong-token' })).text();
    const entries = eventsOf(lines, 'unauthorized');
    expect(entries.map((entry) => [entry.scope, entry.reason])).toEqual([
      [scope.label, 'missing'],
      [scope.label, 'mismatch'],
    ]);
    for (const line of lines) expect(line).not.toContain('wrong-token');
  });

  it("logs the unauthorized reason 'closed' for a request that arrives at an already closed scope", async () => {
    const lines: string[] = [];
    const bridge = await makeBridge({}, lines);
    const scope = await bridge.openScope();
    const port = Number(new URL(scope.url).port);
    // a connection that is mid-request (headers incomplete) survives the
    // listener shutdown grace; its request completes after scope.close()
    const socket = netConnect(port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    await new Promise<void>((resolve) =>
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${scope.token}\r\n`,
        () => resolve()
      )
    );
    // Barrier: a complete authorized request on ANOTHER connection is
    // answered only after the server handled the bytes that arrived before
    // it, so the partial request above is registered as in flight. Observed
    // through the response and the authorized event, not a fixed sleep.
    const probe = await rawPost(
      scope.url,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { authorization: `Bearer ${scope.token}` }
    );
    await probe.text();
    expect(eventsOf(lines, 'authorized')).toHaveLength(1);

    const closing = scope.close();
    await vi.waitFor(() => expect(eventsOf(lines, 'scope_closed')).toHaveLength(1));
    socket.write('Content-Length: 0\r\n\r\n');
    await vi.waitFor(() =>
      expect(eventsOf(lines, 'unauthorized').map((entry) => entry.reason)).toEqual(['closed'])
    );
    socket.destroy();
    await closing;
  });
});

describe('release review: unauthorized requests do not keep the connection (AGENTS.md §15)', () => {
  it('a 401 tells the client to close the connection, so an unread body is not kept alive', async () => {
    const bridge = await makeBridge({}, []);
    try {
      const answer = await new Promise<{
        code: number | undefined;
        connection: string | undefined;
      }>((resolve, reject) => {
        const req = httpRequest(
          bridge.url,
          { method: 'POST', headers: { 'content-type': 'application/json' } },
          (res) => {
            res.resume();
            resolve({ code: res.statusCode, connection: res.headers.connection });
          }
        );
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
      });
      expect(answer.code).toBe(401);
      expect(answer.connection).toBe('close');
    } finally {
      await bridge.close();
    }
  });
});
