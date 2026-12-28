// Globals that src/server.ts's agent-browser code references for the console
// gate and the navigation policy. vm harnesses that slice that code to test
// other behaviour (tab ownership, relay targets) get these so they keep
// exercising their own concern. The URL policy is the real module; only DNS
// and live tab inventory are left out.
import { classifyBridgeSurfaceUrl, validateBrowserNavigationUrl } from '../../src/browser-navigation-policy.mjs';

export const TEST_POLICY_PORTS = Object.freeze({ allowedLocalPorts: [3006], protectedLocalPorts: [9867, 9222] });

export async function policyOnlySafeBrowserNavigationUrl(raw) {
  const checked = validateBrowserNavigationUrl(raw, TEST_POLICY_PORTS);
  if (!checked.ok) throw Object.assign(new Error(checked.error), { code: checked.code || 'navigation_blocked' });
  return checked.url;
}

export function agentBrowserGateStubs(overrides = {}) {
  return {
    OWNER_CONSOLE_SOURCES: new Set(['local-ui', 'ws:overlay']),
    isBridgeConsoleUrl: url => classifyBridgeSurfaceUrl(String(url || ''), { harnessPorts: [3006], protectedPorts: [9867, 9222] }) === 'console',
    bridgeConsoleRefusal: () => ({ success: false, verified: false, code: 'bridge_console_protected', inputMayHaveOccurred: false, error: 'bridge_console_protected: owner-only' }),
    agentPageAccessRefusal: async () => null,
    agentPageGate: async () => null,
    armAgentTabGuard: async () => null,
    agentTakeoverGuard: async () => null,
    rememberAgentGuardedTab: () => {},
    ensureAgentWorkTab: async () => {},
    navigationGuardBody: () => ({ allowedOrigins: [], allowBridgeConsole: false }),
    safeBrowserNavigationUrl: policyOnlySafeBrowserNavigationUrl,
    enforceCommandPolicy: () => null,
    ...overrides,
  };
}
