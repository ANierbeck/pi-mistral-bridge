/**
 * The tool guide of the rebuild prompt (ADR-0016).
 *
 * On vibe-acp 3.2.0 every MCP tool is a *programmatic* function: the model
 * reaches it only from code it runs with `run_typescript`, as
 * `tools.<group>.<function>` (the group is `mcp_<server>`). Nothing in the
 * prompt said so. Pi's own system prompt names the tools bare (`bash`,
 * `read`), and Vibe still lists its own `bash`, `write_file` and `edit`, which
 * the env allowlist denies (ADR-0006). Measured on 3.2.0: the model called the
 * denied `bash`, then ran `search_tool_functions` twice before it reached
 * `pi__bash` — four model calls for one command.
 *
 * This section names the exact path and signature of every Pi tool, so the
 * first call can be the right one. It is rendered from the tool schemas the
 * bridge already serves, so it never names a tool the session lacks.
 */
import type { Tool } from '@earendil-works/pi-ai';
import { buildMcpDisplayNamePrefix, PI_TOOL_PREFIX } from './vibe-protocol.ts';

type Schema = Record<string, unknown>;

function isSchema(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A compact TypeScript-like type for one JSON-schema node. */
function typeOf(schema: unknown): string {
  if (!isSchema(schema)) return 'unknown';
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
  }
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const variants = (schema.anyOf ?? schema.oneOf) as unknown[];
    return variants.map(typeOf).join(' | ');
  }
  switch (schema.type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array': {
      const item = typeOf(schema.items);
      return item.includes(' | ') ? `(${item})[]` : `${item}[]`;
    }
    case 'object':
      return objectType(schema);
    default:
      return isSchema(schema.properties) ? objectType(schema) : 'unknown';
  }
}

/** `{ a: string, b?: number }` for an object schema; `{}` without properties. */
function objectType(schema: Schema): string {
  const properties = isSchema(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((name): name is string => typeof name === 'string')
      : []
  );
  const fields = Object.entries(properties).map(
    ([name, child]) => `${name}${required.has(name) ? '' : '?'}: ${typeOf(child)}`
  );
  return fields.length === 0 ? '{}' : `{ ${fields.join(', ')} }`;
}

/** The programmatic path of one Pi tool: `tools.mcp_<server>.pi__<name>`. */
export function toolPath(toolName: string, mcpServerName: string): string {
  return `tools.${buildMcpDisplayNamePrefix(mcpServerName)}${PI_TOOL_PREFIX}${toolName}`;
}

/** One tool as a call signature, e.g. `tools.mcp_pi.pi__bash({ command: string })`. */
export function toolSignature(tool: Tool, mcpServerName: string): string {
  return `${toolPath(tool.name, mcpServerName)}(${objectType(tool.parameters as Schema)})`;
}

/**
 * The section that tells the model how to call this session's tools, or `''`
 * when the session has none.
 */
export function renderToolGuide(tools: readonly Tool[], mcpServerName: string): string {
  if (tools.length === 0) return '';
  const first = tools.find((tool) => tool.name === 'bash') ?? tools[0];
  const example =
    first.name === 'bash'
      ? `return await ${toolPath('bash', mcpServerName)}({ command: "ls -la" });`
      : `return await ${toolPath(first.name, mcpServerName)}({ /* arguments */ });`;
  return [
    "## Calling this session's tools",
    '',
    'The tools this conversation describes run in Pi and reach you through Mistral Vibe. ' +
      'Call them only from `run_typescript`, at these paths:',
    '',
    ...tools.map((tool) => `- \`${toolSignature(tool, mcpServerName)}\``),
    '',
    `Example: \`${example}\``,
    '',
    'These signatures are complete, so `search_tool_functions` is not needed for them. ' +
      "Vibe's own `bash`, `write_file` and `edit` are switched off in this session: " +
      'every call to them is denied.',
  ].join('\n');
}
