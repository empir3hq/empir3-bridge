/**
 * Shape checks for relay-supplied values that become CLI arguments.
 *
 * Prompts never ride argv on relay paths (stdin or a prompt file), but a model
 * id and MCP tool names still do: `--model <id>`, Claude's
 * `--allowedTools mcp__empir3__<name>,...`. Both are identifiers with a known
 * shape, so anything outside it is refused at intake with stage
 * 'invalid_payload' instead of reaching a command line. A comma in a tool name,
 * for example, would add an extra entry to Claude's allow-list.
 */

/** Model ids seen in the wild: claude-sonnet-4-5, gpt-5.4, gemini-3.6-flash-high,
 *  opus[1m], vendor/model, model@2026-01-01, grok-4.20. */
const CLI_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]+-]{0,127}$/;

/** MCP tool names (Anthropic/MCP naming rule). */
const CLI_TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Normalise a relay model id. Empty / missing means "CLI default" and returns
 * ''. Returns null when the value is present but not a plain model identifier.
 */
export function safeCliModelId(value: unknown): string | null {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id) return '';
  return CLI_MODEL_ID.test(id) ? id : null;
}

export function isSafeCliToolName(value: unknown): boolean {
  return typeof value === 'string' && CLI_TOOL_NAME.test(value);
}

/** First tool whose name would not be a safe CLI identifier, or null. */
export function firstUnsafeCliToolName(tools: unknown): string | null {
  if (!Array.isArray(tools)) return null;
  for (const tool of tools) {
    const name = (tool as any)?.name;
    if (!isSafeCliToolName(name)) return String(name ?? '').slice(0, 80) || '(missing name)';
  }
  return null;
}
