// Unit tests for src/tool-guide.ts (ADR-0023): the section the rebuild prompt
// carries so the model calls Pi's tools at their Vibe 3.2.0 path without a
// discovery round trip and without trying Vibe's denied builtins first.
import { describe, expect, it } from 'vitest';
import type { Tool } from '@earendil-works/pi-ai';
import { renderToolGuide, toolSignature } from '../src/tool-guide.ts';

const BASH: Tool = {
  name: 'bash',
  description: 'Run a command',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string' }, timeout: { type: 'number' } },
    required: ['command'],
  },
} as unknown as Tool;

const EDIT: Tool = {
  name: 'edit',
  description: 'Edit a file',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      edits: {
        type: 'array',
        items: {
          type: 'object',
          properties: { oldText: { type: 'string' }, newText: { type: 'string' } },
          required: ['oldText', 'newText'],
        },
      },
      mode: { enum: ['strict', 'loose'] },
      dryRun: { type: 'boolean' },
      count: { type: 'integer' },
    },
    required: ['path', 'edits'],
  },
} as unknown as Tool;

describe('toolSignature', () => {
  it('renders required and optional parameters as a TypeScript-like object literal', () => {
    expect(toolSignature(BASH, 'pi')).toBe(
      'tools.mcp_pi.pi__bash({ command: string, timeout?: number })'
    );
  });

  it('renders arrays of objects, enums, booleans and integers', () => {
    expect(toolSignature(EDIT, 'pi')).toBe(
      'tools.mcp_pi.pi__edit({ path: string, edits: { oldText: string, newText: string }[], mode?: "strict" | "loose", dryRun?: boolean, count?: number })'
    );
  });

  it('normalizes the MCP server name the way Vibe names the group', () => {
    expect(toolSignature(BASH, 'my server')).toMatch(/^tools\.mcp_my_server\.pi__bash\(/);
  });

  it('renders a tool without parameters as an empty call', () => {
    const tool = {
      name: 'now',
      description: '',
      parameters: { type: 'object' },
    } as unknown as Tool;
    expect(toolSignature(tool, 'pi')).toBe('tools.mcp_pi.pi__now({})');
  });
});

describe('renderToolGuide', () => {
  it('lists every tool with its signature and says how to call them', () => {
    const guide = renderToolGuide([BASH, EDIT], 'pi');
    expect(guide).toContain('- `tools.mcp_pi.pi__bash({ command: string, timeout?: number })`');
    expect(guide).toContain('`tools.mcp_pi.pi__edit(');
    expect(guide).toContain('run_typescript');
    expect(guide).toContain('search_tool_functions');
    // names Vibe's switched-off builtins so the model does not try them first
    expect(guide).toMatch(/`bash`.*denied/s);
  });

  it('says no search is needed when every served tool is listed', () => {
    expect(renderToolGuide([BASH], 'pi')).toContain(
      '\n\nThese signatures are complete, so `search_tool_functions` is not needed for them. ' +
        "Vibe's own `bash`, `write_file` and `edit` are switched off in this session: " +
        'every call to them is denied.'
    );
  });

  it('says the session serves no Pi tools when it has none (keeps the history pointer valid)', () => {
    const guide = renderToolGuide([], 'pi');
    expect(guide).toContain("## Calling this session's tools");
    expect(guide).toContain('serves no Pi tools');
  });
});

describe('tool guide renders only what it can write as a call', () => {
  const tool = (name: string, parameters: Record<string, unknown>): Tool =>
    ({ name, description: '', parameters }) as unknown as Tool;

  it('writes a function name that is not an identifier with bracket access', () => {
    expect(toolSignature(tool('file-path', { type: 'object', properties: {} }), 'pi')).toBe(
      'tools.mcp_pi["pi__file-path"]({})'
    );
  });

  it('does not list a tool whose name could break the markdown code span', () => {
    const guide = renderToolGuide(
      [BASH, tool('bad`name', { type: 'object', properties: {} })],
      'pi'
    );
    expect(guide).not.toContain('bad`name');
    expect(guide).toContain('tools.mcp_pi.pi__bash(');
    expect(guide).toMatch(/1 served tool is not listed/);
  });

  it('sends the model to search_tool_functions for the tools it does not list', () => {
    const guide = renderToolGuide(
      [BASH, tool('bad`name', { type: 'object', properties: {} })],
      'pi'
    );
    expect(guide).toContain(
      'The listed signatures are complete; use `search_tool_functions` for the served tools not listed here. '
    );
    expect(guide).not.toContain('is not needed');
  });

  it('sends the model to search_tool_functions when it can list no tool at all', () => {
    const guide = renderToolGuide([tool('bad`name', { type: 'object', properties: {} })], 'pi');
    expect(guide).toMatch(/1 served tool is not listed/);
    expect(guide).toContain(
      'Find it with `search_tool_functions` and call it only from `run_typescript`.'
    );
  });

  it('uses the plural when several tools cannot be listed', () => {
    const guide = renderToolGuide(
      [
        tool('bad`name', { type: 'object', properties: {} }),
        tool('worse`name', { type: 'object', properties: {} }),
      ],
      'pi'
    );
    expect(guide).toContain(
      'Find them with `search_tool_functions` and call them only from `run_typescript`.'
    );
  });

  it('quotes a property key that is not an identifier', () => {
    expect(
      toolSignature(
        tool('x', {
          type: 'object',
          properties: { 'my-key': { type: 'string' } },
          required: ['my-key'],
        }),
        'pi'
      )
    ).toBe('tools.mcp_pi.pi__x({ "my-key": string })');
  });

  it('renders const, type unions, allOf and additionalProperties', () => {
    const signature = toolSignature(
      tool('wide', {
        type: 'object',
        properties: {
          mode: { const: 'fast' },
          label: { type: ['string', 'null'] },
          both: {
            allOf: [
              { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
              { type: 'object', properties: { b: { type: 'boolean' } } },
            ],
          },
          extra: { type: 'object', additionalProperties: { type: 'number' } },
        },
        required: ['mode'],
      }),
      'pi'
    );
    expect(signature).toContain('mode: "fast"');
    expect(signature).toContain('label?: string | null');
    expect(signature).toContain('both?: { a: number } & { b?: boolean }');
    expect(signature).toContain('extra?: { [key: string]: number }');
  });

  it('escapes a backtick inside an enum value so the code span stays intact', () => {
    const signature = toolSignature(
      tool('e', { type: 'object', properties: { v: { enum: ['a`b'] } } }),
      'pi'
    );
    expect(signature).not.toContain('a`b');
    expect(signature).toContain('\\u0060');
  });

  it('gives the example a placeholder for every required argument', () => {
    const guide = renderToolGuide(
      [
        tool('edit', {
          type: 'object',
          properties: {
            path: { type: 'string' },
            edits: { type: 'array', items: { type: 'object', properties: {} } },
          },
          required: ['path', 'edits'],
        }),
      ],
      'pi'
    );
    expect(guide).toContain(
      'Example: `return await tools.mcp_pi.pi__edit({ path: "", edits: [] });`'
    );
  });
});
