/**
 * Relay CLI isolation: the one rule every CLI turn that arrives over the
 * Empir3 relay passes through before a vendor CLI is spawned.
 *
 * A relay turn is either the device owner's OWN prompt running on their own
 * machine, or a LENT turn: another customer's prompt (or text hidden in their
 * image, page, or conversation) running on this machine through the owner's
 * "lend my CLI" opt-in. A lent turn may use the per-turn Empir3 MCP shim and
 * nothing else: no native shell, file, web, memory, or sub-agent tools, no
 * Bridge secrets in its environment, and no lender credentials in its working
 * directory. A CLI that cannot be confined that way is refused for lent turns
 * with stage `lent_unsupported`; the server routes around the refusal.
 *
 * FAIL CLOSED: the server marks an owner's own turn with `lent: false`. A turn
 * without that exact marker (older server, malformed payload, any other value)
 * is treated as lent, which is the most restrictive shape.
 *
 * The functions here are pure so they can be tested without spawning a CLI.
 */

import { safeCliModelId } from './cli-argv-guards.js';

export type RelayCliProvider = 'claude' | 'codex' | 'gemini' | 'grok' | 'agy';

/** True unless the payload says, exactly, `lent: false`. */
export function relayTurnIsLent(payload: unknown): boolean {
  return !(payload && typeof payload === 'object' && (payload as { lent?: unknown }).lent === false);
}

/**
 * Which CLIs this Bridge confines to Empir3 MCP tools on a lent turn. Sent to
 * the server as `lent_isolation` in every `<cli>:cli:probe:result`, so the
 * server routes a lent turn only to a Bridge that enforces it.
 *
 * - claude: --disallowedTools covering every built-in, --permission-mode default,
 *   no settings sources, only the per-turn MCP config.
 * - gemini: no yolo approval, built-in shell/write/web/memory/agent tools
 *   excluded, only the per-turn MCP server trusted, credentials outside the
 *   workspace.
 * - grok: `--tools ""` removes every built-in (grok-turn-isolation.ts).
 * - codex: refused. `--sandbox read-only` still lets the built-in shell read any
 *   file the Bridge user can read (lender auth, other turns' transcripts), and
 *   the installed Codex adds native tools (browser, computer use, sub-agents)
 *   faster than a feature denylist can be verified.
 * - agy: refused. Antigravity has no headless mode without
 *   --dangerously-skip-permissions and no flag that removes its native tools.
 */
export const LENT_ISOLATION_BY_PROVIDER: Readonly<Record<RelayCliProvider, boolean>> = Object.freeze({
  claude: true,
  gemini: true,
  grok: true,
  codex: false,
  agy: false,
});

const LENT_UNSUPPORTED_ERROR: Readonly<Record<RelayCliProvider, string>> = Object.freeze({
  claude: '',
  gemini: '',
  grok: '',
  codex: 'Codex cannot run a lent turn on this Bridge: its built-in shell can read files outside the turn even in the read-only sandbox. Only the device owner\'s own Codex turns run here.',
  agy: 'Antigravity cannot run a lent turn on this Bridge: it has no headless mode without auto-approving its own shell and file tools. Only the device owner\'s own Antigravity turns run here.',
});

/** Refusal for a lent turn on a CLI this Bridge cannot confine, else null. */
export function lentTurnRefusal(provider: RelayCliProvider, payload: unknown): { stage: 'lent_unsupported'; error: string } | null {
  if (!relayTurnIsLent(payload)) return null;
  if (LENT_ISOLATION_BY_PROVIDER[provider]) return null;
  return { stage: 'lent_unsupported', error: LENT_UNSUPPORTED_ERROR[provider] || `${provider} cannot run a lent turn on this Bridge.` };
}

/**
 * Claude Code built-in tools denied on every lent turn (tool turns, text-only
 * turns, and vision). Deliberately over-broad: naming a tool that this CLI
 * version lacks is harmless, omitting one it has is a hole. Empir3's own tools
 * arrive as `mcp__<bridge>__<tool>` and are unaffected by these entries.
 */
export const LENT_CLAUDE_DISALLOWED_TOOLS: readonly string[] = Object.freeze([
  // Shell / process / code execution
  'Bash', 'BashOutput', 'KillShell', 'KillBash', 'PowerShell', 'REPL', 'Monitor', 'TaskStop', 'TaskOutput',
  // Filesystem
  'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'LS', 'Glob', 'Grep',
  'EnterWorktree', 'ExitWorktree',
  // Network
  'WebFetch', 'WebSearch',
  // Sub-agents / orchestration (each would re-enter with a fresh toolset)
  'Task', 'Agent', 'SendMessage', 'ListAgents', 'Skill', 'ToolSearch', 'Workflow',
  // Scheduling / remote surfaces
  'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger', 'PushNotification', 'SendUserFile',
  // MCP resource helpers reach beyond the per-turn shim's tools
  'ListMcpResourcesTool', 'ReadMcpResourceTool',
  // Misc local surface
  'TodoWrite', 'SlashCommand', 'ExitPlanMode', 'EnterPlanMode',
]);

/**
 * Lender files a lent Claude call can never pull into the model's context.
 *
 * Claude Code expands `@<path>` in a prompt into that file's contents BEFORE
 * the model runs (its @-reference preprocessor). That read is not a Read tool
 * call: the bare `Read` deny above does not stop it (Claude Code exempts
 * command-line deny rules without a path from the @-mention check), and it
 * accepts absolute and `~` paths outside the working directory. Path-scoped
 * Read deny rules ARE checked for @-mentions. These name the lender's
 * credential and Bridge-state locations; none of them holds a turn's own
 * files (turn images and MCP configs live in the OS temp dir, vision files in
 * ~/.empir3-bridge/cli-see), so the Bridge's own image refs still attach.
 * Verified on Claude Code 2.1.295 (Windows, .cmd shim spawn): a lent call with
 * `@<file under a denied path>` gets no file content, and a lent image still
 * captions.
 *
 * This is the backstop. The primary control is neutralizeClaudeAtMentions:
 * caller-supplied text never carries a mention at all.
 */
export const LENT_CLAUDE_READ_DENY_PATHS: readonly string[] = Object.freeze([
  // Vendor CLI logins and their transcripts
  'Read(~/.claude/**)', 'Read(~/.codex/**)', 'Read(~/.gemini/**)', 'Read(~/.grok/**)',
  // Common credential stores
  'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.azure/**)', 'Read(~/.config/**)', 'Read(~/.docker/**)',
  'Read(~/.kube/**)', 'Read(~/.git-credentials)', 'Read(~/.npmrc)', 'Read(~/.netrc)',
  // Bridge device credential and settings (%APPDATA%\Empir3 on Windows, ~/.empir3/Empir3 elsewhere)
  'Read(~/AppData/Roaming/**)', 'Read(~/.empir3/**)',
  // Bridge state: nonce, account files, other customers' run transcripts,
  // the Grok home, browser profiles, runtime and job state
  'Read(~/.empir3-bridge/nonce)', 'Read(~/.empir3-bridge/*.json)', 'Read(~/.empir3-bridge/cli-runs/**)',
  'Read(~/.empir3-bridge/grok-home/**)', 'Read(~/.empir3-bridge/profile*/**)', 'Read(~/.empir3-bridge/runtime*/**)',
  'Read(~/.empir3-bridge/jobs/**)', 'Read(~/.empir3-bridge/recordings/**)',
]);

/** U+FF20 FULLWIDTH COMMERCIAL AT: what a mention-capable `@` in caller text
 * becomes on a lent Claude call. The model reads it as an at sign; Claude
 * Code's @-reference preprocessor does not. */
export const NEUTRALIZED_AT = '\uFF20';

/** An `@` that can start a Claude Code @-mention: not inside a word. Claude
 * Code 2.1.295 starts a mention at an `@` that begins a whitespace-separated
 * word or follows CJK punctuation (and `@"..."` after whitespace); older
 * builds used `(^|\s)@`. Anything not preceded by a letter, digit or
 * underscore is treated as mention-capable, which covers all of those. An
 * `@` inside a word (an email address) is never a mention and is kept. */
const MENTION_CAPABLE_AT = /(?<![\p{L}\p{N}_])@/gu;

/**
 * Caller-supplied text (system prompt, conversation history, the current
 * request, a vision prompt) on a LENT Claude call never reaches the CLI with a
 * live @-mention: `@~/.claude/.credentials.json` or
 * `@C:/Users/<lender>/AppData/Roaming/Empir3/bridge-auth.json` would otherwise
 * be expanded into the model's context and could be repeated back to the
 * borrower. Apply BEFORE the Bridge prepends its own `@<image>` refs.
 */
export function neutralizeClaudeAtMentions(text: unknown): string {
  return String(text ?? '').replace(MENTION_CAPABLE_AT, NEUTRALIZED_AT);
}

/** Appended once to a lent Claude message that contains a neutralized at
 * sign, so the model writes a normal one (e-mail, CSS, package names). It
 * contains no `@` itself. */
export const NEUTRALIZED_AT_NOTE = `Note: each "${NEUTRALIZED_AT}" above stands for the ordinary at sign (U+0040); write the ordinary at sign in anything you produce.`;

/**
 * The stream-json stdin line for a LENT Claude vision (`:see`) call. The image
 * ref leads the user message, where the @-reference preprocessor attaches it
 * even though the Read tool is denied; the caller's system and prompt text
 * follow with every mention neutralized. (The owner's own `:see` passes a
 * prompt FILE whose nested `@<image>` the model opens with the Read tool,
 * which a lent call denies, so the lent call cannot use that shape.)
 */
export function lentClaudeSeeStdin(imageRef: string, system: unknown, prompt: unknown): string {
  const sys = neutralizeClaudeAtMentions(system).trim();
  const ask = neutralizeClaudeAtMentions(prompt).trim();
  // A path with a space (a profile like C:/Users/Jane Doe) needs the quoted form.
  const ref = /\s/.test(imageRef) ? `@"${imageRef}"` : `@${imageRef}`;
  let text = `${ref}\n${sys ? `${sys}\n\n` : ''}${ask}`;
  if (`${sys}${ask}`.includes(NEUTRALIZED_AT)) text += `\n\n${NEUTRALIZED_AT_NOTE}`;
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n';
}

/** The reply text of a `claude --print --output-format stream-json` run: the
 * final `result` event, else the assistant text blocks. Throws when the CLI
 * reported an error result. */
export function claudeStreamJsonResultText(stdout: string): string {
  let result: { is_error?: boolean; result?: unknown; subtype?: unknown } | null = null;
  const assistantText: string[] = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event: any;
    try { event = JSON.parse(trimmed); } catch { continue; }
    if (event?.type === 'result') result = event;
    else if (event?.type === 'assistant' && Array.isArray(event?.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') assistantText.push(block.text);
      }
    }
  }
  if (result?.is_error === true) {
    throw new Error(typeof result.result === 'string' && result.result ? result.result : `claude reported ${String(result.subtype || 'an error')}`);
  }
  if (result && typeof result.result === 'string' && result.result.trim()) return result.result.trim();
  return assistantText.join('').trim();
}

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Bridge floor (every native tool, plus the lender's credential paths for
 * the @-reference check) plus any well-formed names the server asked to deny.
 * Merge, never replace: the server can add to the floor but never shrink it. */
export function lentClaudeDisallowedTools(fromPayload: unknown): string[] {
  const merged = new Set<string>([...LENT_CLAUDE_DISALLOWED_TOOLS, ...LENT_CLAUDE_READ_DENY_PATHS]);
  if (Array.isArray(fromPayload)) {
    for (const name of fromPayload) {
      if (typeof name === 'string' && TOOL_NAME.test(name)) merged.add(name);
    }
  }
  return [...merged];
}

/**
 * Claude argv for a lent turn. `--permission-mode default` is the strictest
 * mode that still runs a headless turn: a tool that would need a prompt is
 * denied under --print, and `--disallowedTools` wins over any allow rule. The
 * server's `permission_mode` is never trusted to loosen this.
 *
 * Order matters: `--disallowedTools` is variadic, so `--permission-mode`
 * follows it to stop the list before any positional argument.
 */
export function lentClaudeToolArgs(fromPayload: unknown): string[] {
  return ['--disallowedTools', lentClaudeDisallowedTools(fromPayload).join(','), '--permission-mode', 'default'];
}

/**
 * Gemini built-in tools removed from a lent turn. Written as `tools.exclude`
 * (current settings) and `excludeTools` (legacy settings). `read_file` and
 * `read_many_files` stay because older Gemini builds resolve `@<image>` refs
 * through them; Gemini confines both to the workspace, which on a lent turn is
 * an empty per-turn work directory that never holds credentials.
 *
 * Only snake_case built-in names are listed. Gemini also matches an MCP tool's
 * unqualified name against this list, and Empir3's MCP tools use different
 * names (Write, Read, Bash, dispatch_specialist, ...), so none is removed.
 */
export const GEMINI_LENT_EXCLUDED_TOOLS: readonly string[] = Object.freeze([
  'run_shell_command',
  'write_file',
  'replace',
  'edit',
  'smart_edit',
  'web_fetch',
  'google_web_search',
  'web_search',
  'save_memory',
  'write_todos',
  'glob',
  'grep_search',
  'search_file_content',
  'list_directory',
  'invoke_agent',
  'delegate_to_agent',
  'codebase_investigator',
  'cli_help',
  'activate_skill',
  'get_internal_docs',
  'ask_user',
  'enter_plan_mode',
  'exit_plan_mode',
  'update_topic',
  'complete_task',
  'tracker_create_task',
  'tracker_update_task',
  'tracker_get_task',
  'tracker_list_tasks',
  'tracker_add_dependency',
  'tracker_visualize',
  'list_background_processes',
  'read_background_output',
  'take_snapshot',
]);

/** Gemini argv before the model/MCP/prompt flags. A lent turn never runs yolo:
 * in headless default mode anything that is not explicitly allowed is denied,
 * and the trusted per-turn MCP server is the only thing allowed. */
export function geminiBaseArgs(lent: boolean): string[] {
  return lent
    ? ['--skip-trust', '--approval-mode', 'default']
    : ['--skip-trust', '--approval-mode', 'yolo'];
}

/** The per-turn Gemini user settings. Lent turns add the tool exclusions,
 * switch off sub-agents, and mark only the per-turn Empir3 MCP server trusted
 * so its tools run without a confirmation prompt that headless mode would
 * deny. */
export function geminiTurnSettings(opts: { bridgeName: string; shimUrl: string; lent: boolean; timeoutMs: number }): Record<string, unknown> {
  const server: Record<string, unknown> = {
    url: opts.shimUrl,
    httpUrl: opts.shimUrl,
    timeout: opts.timeoutMs,
  };
  if (opts.lent) server.trust = true;
  const settings: Record<string, unknown> = {
    security: { auth: { selectedType: 'oauth-personal' } },
    mcpServers: opts.shimUrl ? { [opts.bridgeName]: server } : {},
  };
  if (opts.lent) {
    settings.tools = { exclude: [...GEMINI_LENT_EXCLUDED_TOOLS] };
    settings.excludeTools = [...GEMINI_LENT_EXCLUDED_TOOLS];
    settings.experimental = { enableAgents: false };
  }
  return settings;
}

/**
 * Environment variables a lent CLI child may inherit from the Bridge. Anything
 * else (EMPIR3_BRIDGE_NONCE, EMPIR3_AUTH_TOKEN, GitHub/npm/cloud tokens, API
 * keys) is dropped. Matching is case-insensitive because Windows is.
 */
export const LENT_CLI_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  // Process launch and OS identity
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'OS',
  'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION', 'NUMBER_OF_PROCESSORS',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'ALLUSERSPROFILE', 'PUBLIC',
  // Account and home (turn runners override HOME/USERPROFILE for isolated CLIs)
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'USERNAME', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'COMPUTERNAME', 'USER', 'LOGNAME', 'SHELL',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  // Temp, locale, terminal
  'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ',
  'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR',
  // Network reachability (proxies and private CAs, never credentials)
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE',
]);

/** Per-CLI variables a lent turn needs to reach the lender's own subscription
 * login. None of them is a Bridge secret. */
export const LENT_CLI_ENV_KEEP: Readonly<Record<RelayCliProvider, readonly string[]>> = Object.freeze({
  claude: Object.freeze(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH']),
  codex: Object.freeze(['CODEX_HOME']),
  gemini: Object.freeze(['GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT_ID', 'GOOGLE_CLOUD_LOCATION']),
  grok: Object.freeze([]),
  agy: Object.freeze(['GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT_ID', 'GOOGLE_CLOUD_LOCATION']),
});

const BRIDGE_SECRET_KEY = /^(EMPIR3_|BRIDGE_)/i;

/**
 * Minimal environment for a lent CLI child: the allowlist plus `keep` from
 * `base`, then the runner's own isolation variables (`set`, e.g. the turn HOME)
 * on top. Never `...process.env`. A key from `set` is trusted because the
 * Bridge wrote it; a key from `base` must be allowlisted.
 */
export function lentCliChildEnv(
  base: NodeJS.ProcessEnv,
  opts: { keep?: readonly string[]; set?: NodeJS.ProcessEnv } = {},
): NodeJS.ProcessEnv {
  const allowed = new Set([...LENT_CLI_ENV_ALLOWLIST, ...(opts.keep ?? [])].map(k => k.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base || {})) {
    if (value === undefined) continue;
    if (BRIDGE_SECRET_KEY.test(key)) continue;
    if (allowed.has(key.toUpperCase())) env[key] = value;
  }
  for (const [key, value] of Object.entries(opts.set || {})) {
    if (value === undefined) continue;
    // Replace any differently-cased copy (Windows keys are case-insensitive).
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === key.toUpperCase()) delete env[existing];
    }
    env[key] = value;
  }
  return env;
}

/** Environment for the device owner's OWN relay turn: today's environment,
 * minus every Bridge secret (nonce, auth tokens) the CLI never needs. */
export function ownCliChildEnv(base: NodeJS.ProcessEnv, set: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...set };
  for (const key of Object.keys(env)) {
    if (BRIDGE_SECRET_KEY.test(key) && !(key in set)) delete env[key];
  }
  return env;
}

/** Model ids reach argv (through cmd.exe on Windows), so only plain id
 * characters are accepted. The identifier shape itself lives in ONE place,
 * cli-argv-guards.ts (safeCliModelId), shared with cli_run and the CLI runner,
 * so the relay turn starters and every other argv path cannot drift apart. */
export interface RelayCliModelCheck {
  ok: boolean;
  /** The validated id ('' when the payload named none). */
  model: string;
  error?: string;
}

export function safeRelayCliModel(value: unknown): RelayCliModelCheck {
  const model = safeCliModelId(value);
  if (model === null) return { ok: false, model: '', error: 'invalid model id' };
  return { ok: true, model };
}

/** cli_run ids become file names under the cli-runs directory. One flat
 * segment of letters, digits, `-` and `_`, at most 96 characters. */
export function safeCliRunId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(id) ? id : null;
}

/** Relay actions that change the device owner's local consent. Consent is set
 * only on this PC (tray, Bridge console, local /api/command), never by the
 * cloud. */
export const RELAY_FORBIDDEN_CLI_ACTIONS: ReadonlySet<string> = new Set(['set_opted_in']);

/** Relay actions that only read state and run nothing. */
export const RELAY_READ_ONLY_CLI_ACTIONS: ReadonlySet<string> = new Set(['probe']);

/** Relay actions that must keep working after Execute is revoked, so Stop
 * always reaches an admitted turn. */
export const RELAY_STOP_CLI_ACTIONS: ReadonlySet<string> = new Set(['abort', 'execution:inspect', 'execution:fence', 'execution:stop']);

export interface RelayCliGateDecision {
  allow: boolean;
  /** Set when refused: the wire `stage` of the `<cli>:cli:error` reply. */
  stage?: string;
  error?: string;
}

/**
 * The single admission rule for `<cli>:cli:<action>` frames from the relay.
 * Consent changes are refused outright; everything that runs work needs the
 * website Execute permission; probes and Stop are always admitted.
 */
export function relayCliGate(action: string, hasEmpir3Execute: boolean, executeDeniedError: string): RelayCliGateDecision {
  if (RELAY_FORBIDDEN_CLI_ACTIONS.has(action)) {
    return {
      allow: false,
      stage: action,
      error: 'Lending can only be switched on or off on this PC (Bridge console or tray).',
    };
  }
  if (RELAY_STOP_CLI_ACTIONS.has(action) || RELAY_READ_ONLY_CLI_ACTIONS.has(action)) return { allow: true };
  if (!hasEmpir3Execute) return { allow: false, stage: action || 'unknown', error: executeDeniedError };
  return { allow: true };
}
