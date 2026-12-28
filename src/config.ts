/**
 * Bridge config — BYO-key (Anthropic API) or BYO-CLI (claude binary).
 *
 * Persisted at ~/.empir3-bridge/config.json. Created on first read with
 * sensible defaults so a fresh user never sees a "config missing" error.
 *
 * Default mode = 'cli' if `claude` is on PATH, else 'api'. Either mode is
 * fine; the chat loop branches on `mode` and the unused field stays empty.
 *
 * Secrets (anthropicApiKey) live in this file. chmod 600 on write best-effort
 * — Windows ignores POSIX modes, but per-user data dir already gates access.
 */

import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { homedir } from 'os';
import { execSync } from 'child_process';
import { defaultEnabledTools, ALL_TOOL_NAMES } from './tool-defaults.js';
import { API_PROVIDER_SLUGS } from './api-provider-catalog.js';
import { readPersistentJson, writePersistentJson } from './persistent-json.js';

export type ChatMode = 'api' | 'cli';

export interface BridgeConfig {
  mode: ChatMode;
  anthropicApiKey: string;       // empty when not set — legacy field, mirrored into apiKeys.anthropic
  claudeCliPath: string;          // empty = let cli-runner auto-detect
  model: string;                  // claude-opus-4-7 | claude-sonnet-4-6 | claude-haiku-4-5
  maxTokens: number;
  systemPrompt: string;           // empty = use built-in
  enabledTools: Record<string, boolean>;
  maxLoopIterations: number;      // safety cap on tool-use loop
  // Provider API keys. Each empty when unset. The legacy `anthropicApiKey`
  // field stays for backward-compat with older configs + the API-mode chat
  // path; new providers (openai, google, xai) only flow through here.
  apiKeys: Record<string, string>;
  // Per-provider permission to advertise the provider/model list to Empir3
  // and execute its calls locally. Keys never leave this device.
  apiProviderSharing: Record<string, boolean>;
}

// Explicit isolation for acceptance runs and separately configured instances.
// An override must never import keys from the user's normal or legacy config.
const CONFIG_DIR = process.env.EMPIR3_BRIDGE_CONFIG_DIR ? resolve(process.env.EMPIR3_BRIDGE_CONFIG_DIR) : join(homedir(), '.empir3-bridge');
export const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const CONFIG_BACKUP_FILE = `${CONFIG_FILE}.bak`;
const LEGACY_CONFIG_FILE = join(homedir(), '.claude-bridge', 'config.json');

// Sonnet by default — it's the right cost/quality tradeoff for browser
// automation chat. Users pick Opus in /settings when they want it.
const DEFAULT_MODEL = 'claude-sonnet-4-6';
const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_LOOP_CAP = 20;

function detectClaudeOnPath(): string | null {
  try {
    const cmd = process.platform === 'win32' ? 'where claude' : 'which claude';
    const out = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf-8' });
    const lines = out.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return null;
    // On Windows, `where` returns both the unix shim (`claude`) and the
    // batch shim (`claude.cmd`). Node's spawn can only run `.cmd` directly
    // — the bare unix file is a shell script and ENOENTs. Prefer `.cmd`.
    if (process.platform === 'win32') {
      const cmdShim = lines.find(l => l.toLowerCase().endsWith('.cmd'));
      if (cmdShim) return cmdShim;
    }
    return lines[0];
  } catch {
    return null;
  }
}

function defaultConfig(): BridgeConfig {
  const cliPath = detectClaudeOnPath();
  return {
    mode: cliPath ? 'cli' : 'api',
    anthropicApiKey: '',
    claudeCliPath: cliPath || '',
    model: DEFAULT_MODEL,
    maxTokens: DEFAULT_MAX_TOKENS,
    systemPrompt: '',
    enabledTools: defaultEnabledTools(),
    maxLoopIterations: DEFAULT_LOOP_CAP,
    apiKeys: Object.fromEntries(API_PROVIDER_SLUGS.map(slug => [slug, ''])),
    apiProviderSharing: Object.fromEntries(API_PROVIDER_SLUGS.map(slug => [slug, false])),
  };
}

/**
 * Merge persisted config over defaults so fields added in newer versions
 * always have a value, and per-tool toggles for tools the user has never
 * seen pick up the default (rather than being silently disabled because
 * the JSON is missing the key).
 */
function hydrateTools(raw: Partial<BridgeConfig>, enabled = defaultEnabledTools()) {
  if (raw.enabledTools && typeof raw.enabledTools === 'object') {
    // Migration: openai_chat → custom_llm (renamed pre-public-launch to
    // avoid collision with OpenAI Codex CLI, which is unrelated). If the
    // old key is present and the new key has not been explicitly set,
    // carry the user's prior choice forward. The old key falls out
    // automatically — it's not in ALL_TOOL_NAMES anymore.
    const legacy: any = raw.enabledTools;
    if (typeof legacy.openai_chat === 'boolean' && typeof legacy.custom_llm !== 'boolean') {
      legacy.custom_llm = legacy.openai_chat;
    }
    for (const k of ALL_TOOL_NAMES) {
      if (typeof raw.enabledTools[k] === 'boolean') enabled[k] = raw.enabledTools[k];
    }
  }
  return enabled;
}

function hydrate(raw: Partial<BridgeConfig>): BridgeConfig {
  const base = defaultConfig();
  const enabled = hydrateTools(raw, base.enabledTools);
  const rawKeys: any = (raw as any).apiKeys || {};
  const legacyAnthropic = typeof raw.anthropicApiKey === 'string' ? raw.anthropicApiKey : '';
  const apiKeys: Record<string, string> = {};
  const rawSharing: any = (raw as any).apiProviderSharing || {};
  const apiProviderSharing: Record<string, boolean> = {};
  for (const slug of API_PROVIDER_SLUGS) {
    const saved = typeof rawKeys[slug] === 'string' ? rawKeys[slug] : '';
    apiKeys[slug] = slug === 'anthropic' && !saved ? legacyAnthropic : saved;
    // Older Bridge builds described these keys as Empir3 routes but had no
    // working sharing toggle. Preserve that intent during migration.
    apiProviderSharing[slug] = typeof rawSharing[slug] === 'boolean'
      ? rawSharing[slug]
      : apiKeys[slug].length > 0;
  }
  return {
    mode: raw.mode === 'api' || raw.mode === 'cli' ? raw.mode : base.mode,
    anthropicApiKey: apiKeys.anthropic,
    claudeCliPath: typeof raw.claudeCliPath === 'string' && raw.claudeCliPath ? raw.claudeCliPath : base.claudeCliPath,
    model: typeof raw.model === 'string' && raw.model ? raw.model : base.model,
    maxTokens: typeof raw.maxTokens === 'number' && raw.maxTokens > 0 ? raw.maxTokens : base.maxTokens,
    systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : '',
    enabledTools: enabled,
    maxLoopIterations: typeof raw.maxLoopIterations === 'number' && raw.maxLoopIterations > 0
      ? raw.maxLoopIterations : base.maxLoopIterations,
    apiKeys,
    apiProviderSharing,
  };
}

// A local veto must see the latest file on every command. Reading just the
// tool switches avoids launching where/which for unrelated CLI defaults.
type ToolConfig = Pick<BridgeConfig, 'enabledTools'>;
export function loadConfig(): BridgeConfig;
export function loadConfig(scope: 'tools'): ToolConfig;
export function loadConfig(scope?: 'tools'): BridgeConfig | ToolConfig {
  const read = (raw?: Partial<BridgeConfig>) => scope === 'tools'
    ? { enabledTools: hydrateTools(raw ?? {}) }
    : raw ? hydrate(raw) : defaultConfig();
  if (existsSync(CONFIG_FILE) || existsSync(CONFIG_BACKUP_FILE)) {
    const raw = readPersistentJson(CONFIG_FILE, {
      backupPath: CONFIG_BACKUP_FILE,
      defaultValue: defaultConfig,
      mode: 0o600,
      onRecovery: (message) => console.warn(`[Bridge config] ${message}`),
      validate: (value): value is Partial<BridgeConfig> => !!value && typeof value === 'object' && !Array.isArray(value),
      writeDefault: true,
    });
    return read(raw);
  }
  if (process.env.EMPIR3_BRIDGE_CONFIG_DIR || !existsSync(LEGACY_CONFIG_FILE)) return read();
  try { return read(JSON.parse(readFileSync(LEGACY_CONFIG_FILE, 'utf-8'))); }
  catch { return read(); }
}

export function saveConfig(patch: Partial<BridgeConfig>): BridgeConfig {
  const current = loadConfig();
  const mergedKeys = { ...current.apiKeys, ...((patch as any).apiKeys || {}) };
  const mergedSharing = { ...current.apiProviderSharing, ...((patch as any).apiProviderSharing || {}) };
  const next: BridgeConfig = {
    ...current,
    ...patch,
    enabledTools: { ...current.enabledTools, ...(patch.enabledTools || {}) },
    apiKeys: mergedKeys,
    apiProviderSharing: mergedSharing,
    // Keep the legacy field in sync with the new one so any consumer still
    // reading anthropicApiKey directly continues to work.
    anthropicApiKey: mergedKeys.anthropic,
  };
  writePersistentJson(CONFIG_FILE, next, { backupPath: CONFIG_BACKUP_FILE, mode: 0o600 });
  return next;
}

/**
 * Sanitized config for the /api/config GET response — NEVER returns the raw
 * API key, just whether one is set. Settings UI uses this to render a
 * masked field that re-asks for the key only when the user wants to change it.
 */
export function publicConfig(c: BridgeConfig = loadConfig()) {
  return {
    mode: c.mode,
    anthropicApiKeySet: c.apiKeys.anthropic.length > 0,
    claudeCliPath: c.claudeCliPath,
    model: c.model,
    maxTokens: c.maxTokens,
    systemPrompt: c.systemPrompt,
    enabledTools: c.enabledTools,
    maxLoopIterations: c.maxLoopIterations,
    apiKeysSet: Object.fromEntries(API_PROVIDER_SLUGS.map(slug => [slug, (c.apiKeys[slug] || '').length > 0])),
    apiProviderSharing: Object.fromEntries(API_PROVIDER_SLUGS.map(slug => [slug, c.apiProviderSharing[slug] === true])),
  };
}

export function configReady(c: BridgeConfig = loadConfig()): { ready: boolean; reason?: string } {
  if (c.mode === 'api') {
    if (!c.anthropicApiKey) return { ready: false, reason: 'Anthropic API key not set. Open localhost:3006/console?pane=clis to configure.' };
    return { ready: true };
  }
  if (c.mode === 'cli') {
    if (!c.claudeCliPath) return { ready: false, reason: '`claude` CLI not found on PATH. Install Claude Code or switch to API mode at localhost:3006/console?pane=clis.' };
    return { ready: true };
  }
  return { ready: false, reason: `Unknown mode: ${c.mode}` };
}
