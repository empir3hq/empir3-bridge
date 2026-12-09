export const LOCAL_TOKEN_HEADER: string;
export const LOCAL_TOKEN_ENV: string;
export const LOCAL_TOKEN_FILE_NAME: string;
export const UI_SESSION_COOKIE: string;
export const UI_SESSION_HEADER: string;
export const UI_SESSION_STORAGE_KEY: string;
export const UI_SESSION_WS_PROTOCOL_PREFIX: string;
export const UI_SESSION_IDLE_MS: number;
export const UI_SESSION_MAX_MS: number;
export const UI_LAUNCH_TTL_MS: number;
export const UI_LAUNCH_STARTUP_TTL_MS: number;

export type IdentityService = 'wrapper' | 'cdp';
export interface IdentityBinding { service: IdentityService; host: string | undefined; port: number | string | undefined }
export interface EnsureLocalTokenResult { token: string; source: 'env' | 'file'; file: string | null; created: boolean }
export interface BridgeIdentityResult { ok: boolean; reachable: boolean; reason?: string; error?: string; status?: number; body?: any; base?: string }
export interface UiSessionStore {
  create(): { cookie: string; key: string };
  page(value: unknown): boolean;
  api(value: unknown): boolean;
  pageCookieForKey(value: unknown): string;
  size(): number;
  clear(): void;
}

export function localTokenDir(home?: string): string;
export function localTokenFile(home?: string): string;
export function isWellFormedLocalToken(value: unknown): boolean;
export function readLocalToken(options?: { env?: NodeJS.ProcessEnv | Record<string, string | undefined>; home?: string }): string;
export function ensureLocalToken(options?: { env?: NodeJS.ProcessEnv | Record<string, string | undefined>; home?: string; platform?: string; log?: (message: string) => void; hardenAcl?: boolean }): EnsureLocalTokenResult;
export function restrictWindowsAcl(file: string, options?: { log?: (message: string) => void }): boolean;
export function tokensEqual(presented: unknown, expected: unknown): boolean;
export function newChallenge(): string;
export function isValidChallenge(value: unknown): boolean;
export function normalizeListenerHost(host: unknown): string;
export function identityBinding(binding?: Partial<IdentityBinding>): string;
export function listenerBinding(service: IdentityService, socket: { localAddress?: string; localPort?: number } | null | undefined, fallback?: { host?: string; port?: number | string }): IdentityBinding;
export function identityProof(token: string, challenge: string, binding: IdentityBinding): string;
export function verifyIdentityProof(token: string, challenge: string, proof: unknown, binding: IdentityBinding): boolean;
export function canonicalBridgeBase(baseUrl: string): string;
export function bridgeEndpoint(baseUrl: string, service?: IdentityService): { base: string; binding: IdentityBinding };
export function mintUiLaunchToken(token: string, options?: { now?: number; ttlMs?: number }): string;
export function verifyUiLaunchToken(token: string, value: unknown, options?: { now?: number }): { id: string; exp: number } | null;
export function uiSessionCookieHeader(value: string, options?: { maxAgeMs?: number }): string;
export function createUiSessionStore(options?: { idleMs?: number; maxMs?: number; maxSessions?: number; now?: () => number }): UiSessionStore;
export function sessionKeyFromWebSocketProtocols(header: string | string[] | undefined): string;
export function readCookie(header: string | string[] | undefined, name: string): string;
export function impostorMessage(baseUrl: string): string;
export function verifyBridgeIdentity(baseUrl: string, options?: { token?: string; service?: IdentityService; fetchImpl?: typeof fetch; timeoutMs?: number; path?: string }): Promise<BridgeIdentityResult>;
