/**
 * The tool guide of the rebuild prompt (ADR-0023).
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
 * bridge already serves, so it never names a tool the session lacks. Names
 * and keys come from extensions and servers, not from this repo: anything the
 * guide cannot write safely inside a code span is not listed (the guide says
 * how many were left out and sends the model to Vibe's discovery tool for them).
 */
import { createHash } from 'node:crypto';
import type { Tool } from '@earendil-works/pi-ai';
import { canonicalJson } from './transcript.ts';
import {
  buildMcpDisplayNamePrefix,
  PI_TOOL_PREFIX,
  UNIFIED_HARNESS_CODE_TOOL,
  UNIFIED_HARNESS_DISCOVERY_TOOL,
} from './vibe-protocol.ts';

type Schema = Record<string, unknown>;

/** A tool name the guide writes into a code span (letters, digits, `_`, `-`). */
const LISTABLE_TOOL_NAME = /^[A-Za-z0-9_-]+$/;
/** A TypeScript identifier: written bare as a key, or after a dot in a path. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A property key the guide writes bare or quoted without breaking the code span. */
const WRITABLE_KEY = /^[A-Za-z0-9_ .-]+$/;

const NO_TOOLS_HEADER = "## Calling this session's tools";

function isSchema(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A JSON literal that cannot close the code span: a backtick is written as \u0060. */
function literal(value: unknown): string {
  return (JSON.stringify(value) ?? 'null').replace(/`/g, '\\u0060');
}

/** A property key as TypeScript writes it: bare when it is an identifier, quoted otherwise. */
function keyText(name: string): string {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name);
}

/** A compact TypeScript-like type for one JSON-schema node. */
function typeOf(schema: unknown): string {
  if (!isSchema(schema)) return 'unknown';
  if ('const' in schema) return literal(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((value) => literal(value)).join(' | ');
  }
  if (Array.isArray(schema.type)) {
    return (schema.type as unknown[]).map((type) => typeOf({ ...schema, type })).join(' | ');
  }
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const variants = (schema.anyOf ?? schema.oneOf) as unknown[];
    return variants.map(typeOf).join(' | ');
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf
      .map((part) => {
        const text = typeOf(part);
        return text.includes(' | ') ? `(${text})` : text;
      })
      .join(' & ');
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

/**
 * `{ a: string, b?: number }` for an object schema. An `additionalProperties`
 * schema adds `[key: string]: T`; `true` adds `[key: string]: unknown` when
 * there are no properties. `{}` when neither gives a field.
 */
function objectType(schema: Schema): string {
  const properties = isSchema(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((name): name is string => typeof name === 'string')
      : []
  );
  const fields = Object.entries(properties).map(
    ([name, child]) => `${keyText(name)}${required.has(name) ? '' : '?'}: ${typeOf(child)}`
  );
  const extra = schema.additionalProperties;
  if (isSchema(extra)) fields.push(`[key: string]: ${typeOf(extra)}`);
  else if (extra === true && fields.length === 0) fields.push('[key: string]: unknown');
  return fields.length === 0 ? '{}' : `{ ${fields.join(', ')} }`;
}

/** A placeholder value of the right kind for an example call. */
function placeholder(schema: unknown): string {
  if (!isSchema(schema)) return 'null';
  if ('const' in schema) return literal(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return literal(schema.enum[0]);
  const type: unknown = Array.isArray(schema.type) ? (schema.type as unknown[])[0] : schema.type;
  switch (type) {
    case 'string':
      return '""';
    case 'number':
    case 'integer':
      return '0';
    case 'boolean':
      return 'false';
    case 'array':
      return '[]';
    case 'object':
      return '{}';
    default:
      return 'null';
  }
}

/** The required arguments of a tool, each with a placeholder value, e.g. `{ path: "" }`. */
function exampleArguments(tool: Tool): string {
  const schema = isSchema(tool.parameters) ? tool.parameters : {};
  const properties = isSchema(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((name): name is string => typeof name === 'string')
    : [];
  const fields = required.map((name) => `${keyText(name)}: ${placeholder(properties[name])}`);
  return fields.length === 0 ? '{}' : `{ ${fields.join(', ')} }`;
}

/** True when some property key cannot be written without breaking the guide's code span. */
function hasUnwritableKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUnwritableKey);
  if (!isSchema(value)) return false;
  return Object.entries(value).some(([key, child]) => {
    if (
      key === 'properties' &&
      isSchema(child) &&
      Object.keys(child).some((name) => !WRITABLE_KEY.test(name))
    ) {
      return true;
    }
    return hasUnwritableKey(child);
  });
}

/** Whether the guide can list the tool as a call signature at all. */
function isListable(tool: Tool): boolean {
  return LISTABLE_TOOL_NAME.test(tool.name) && !hasUnwritableKey(tool.parameters);
}

/**
 * The programmatic path of one Pi tool: `tools.mcp_<server>.pi__<name>`, or
 * bracket access when the function name is not an identifier.
 */
export function toolPath(toolName: string, mcpServerName: string): string {
  const group = buildMcpDisplayNamePrefix(mcpServerName).replace(/\.$/, '');
  const fn = `${PI_TOOL_PREFIX}${toolName}`;
  return IDENTIFIER.test(fn) ? `tools.${group}.${fn}` : `tools.${group}[${JSON.stringify(fn)}]`;
}

/** One tool as a call signature, e.g. `tools.mcp_pi.pi__bash({ command: string })`. */
export function toolSignature(tool: Tool, mcpServerName: string): string {
  return `${toolPath(tool.name, mcpServerName)}(${objectType(tool.parameters as Schema)})`;
}

/**
 * Digest of the served tool set (names and parameter schemas, order-free).
 * A change makes the rendered guide stale, so decideFlow rebuilds (ADR-0023).
 */
export function toolSetDigest(tools: readonly Tool[]): string {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const canonical = canonicalJson(
    sorted.map((tool) => ({ name: tool.name, parameters: tool.parameters }))
  );
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * The section that tells the model how to call this session's tools. A
 * session without tools still gets the section, so the history preamble's
 * pointer to it stays valid.
 */
export function renderToolGuide(tools: readonly Tool[], mcpServerName: string): string {
  if (tools.length === 0)
    return [NO_TOOLS_HEADER, '', 'This session serves no Pi tools.'].join('\n');
  const listed = tools.filter(isListable);
  const unlisted = tools.length - listed.length;
  const note =
    unlisted === 0
      ? []
      : [
          `${unlisted} served tool${unlisted === 1 ? ' is' : 's are'} not listed here: ` +
            `${unlisted === 1 ? 'its' : 'their'} name or a property name cannot be written as a code span.`,
        ];
  if (listed.length === 0) {
    const them = unlisted === 1 ? 'it' : 'them';
    return [
      NO_TOOLS_HEADER,
      '',
      ...note,
      '',
      `Find ${them} with \`${UNIFIED_HARNESS_DISCOVERY_TOOL}\` and call ${them} only from \`${UNIFIED_HARNESS_CODE_TOOL}\`.`,
    ].join('\n');
  }
  const first = listed.find((tool) => tool.name === 'bash') ?? listed[0];
  const example =
    first.name === 'bash'
      ? `return await ${toolPath('bash', mcpServerName)}({ command: "ls -la" });`
      : `return await ${toolPath(first.name, mcpServerName)}(${exampleArguments(first)});`;
  const lookup =
    unlisted === 0
      ? `These signatures are complete, so \`${UNIFIED_HARNESS_DISCOVERY_TOOL}\` is not needed for them. `
      : `The listed signatures are complete; use \`${UNIFIED_HARNESS_DISCOVERY_TOOL}\` for the served tools not listed here. `;
  return [
    NO_TOOLS_HEADER,
    '',
    'The tools this conversation describes run in Pi and reach you through Mistral Vibe. ' +
      `Call them only from \`${UNIFIED_HARNESS_CODE_TOOL}\`, at these paths:`,
    '',
    ...listed.map((tool) => `- \`${toolSignature(tool, mcpServerName)}\``),
    ...(note.length > 0 ? ['', ...note] : []),
    '',
    `Example: \`${example}\``,
    '',
    lookup +
      "Vibe's own `bash`, `write_file` and `edit` are switched off in this session: " +
      'every call to them is denied.',
  ].join('\n');
}
