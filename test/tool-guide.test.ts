// Unit tests for src/tool-guide.ts (ADR-0016): the section the rebuild prompt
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

  it('is empty when the session has no tools', () => {
    expect(renderToolGuide([], 'pi')).toBe('');
  });
});
