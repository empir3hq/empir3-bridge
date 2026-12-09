// Load named top-level declarations from src/server.ts into a vm context, so a
// contract test runs the shipping functions rather than a copy of them.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../../src/server.ts', import.meta.url), 'utf8');
const tree = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);

export const serverSource = source;

function declarationName(node) {
  if (ts.isFunctionDeclaration(node)) return [node.name?.text];
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.map(d => d.name.getText(tree));
  return [];
}

/** Transpiled JS for the named top-level functions / variable statements, in
 *  file order. Throws when a name is missing so a rename fails loudly. */
export function serverSlice(names) {
  const wanted = new Set(names);
  const found = new Set();
  const nodes = tree.statements.filter(node => {
    const hit = declarationName(node).filter(name => wanted.has(name));
    hit.forEach(name => found.add(name));
    return hit.length > 0;
  });
  const missing = names.filter(name => !found.has(name));
  if (missing.length) throw new Error(`server.ts no longer declares: ${missing.join(', ')}`);
  // `const` at the top of a vm script is not a property of the context; turn the
  // selected declarations into `var` so tests can read them back.
  const text = nodes.map(node => node.getText(tree)).join('\n');
  return ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
    .replace(/^(const|let) /gm, 'var ');
}

export function loadServer(names, globals = {}) {
  const context = vm.createContext({ ...globals });
  vm.runInContext(serverSlice(names), context);
  return context;
}

/** The source text of one top-level function, for source-level guards. */
export function serverFunctionText(name) {
  const node = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!node) throw new Error(`server.ts no longer declares function ${name}`);
  return node.getText(tree);
}

export const POLICY_NAMES = [
  'COMMAND_TOOL_MAP', 'TOOL_PERMISSION_REQUIREMENTS', 'BROWSER_READ_ACTIONS', 'BROWSER_WRITE_ACTIONS', 'DESKTOP_READ_ACTIONS',
  'DEFAULT_CATEGORY_PERMISSIONS', 'DEFAULT_BRIDGE_SAFETY', 'CATEGORY_LABELS', 'BROWSER_CATEGORY_TYPES', 'BROWSE_ACTIONS_OUTSIDE_CATEGORY',
  'normalizeRwe', 'bridgeGlobalSafety', 'bridgeEmpir3Permissions', 'hasBridgePermission', 'permissionDenied',
  'hasEmpir3Permission', 'empir3PermissionDenied', 'commandToolName', 'requiredBridgePermission',
  'parseRelayStyleDesktopCommand', 'bridgeCategoryPermissions', 'categoryForCommand', 'enforceCategoryPolicy',
  'sourceUsesLocalMcpPolicy', 'enforceCommandPolicy', 'enforceHandlerFamilyGate',
];

/** The real permission stack with in-memory settings and config. Mutate
 *  `settings` / `enabledTools` between assertions. */
export function policyFixture({ globalSafety, empir3Permissions, categoryPermissions, enabledTools = {}, handlers = {} } = {}) {
  const settings = {
    globalSafety: { read: true, write: true, execute: true, ...(globalSafety || {}) },
    empir3Permissions: { read: true, write: true, execute: true, ...(empir3Permissions || {}) },
    ...(categoryPermissions ? { categoryPermissions } : {}),
    handlers,
  };
  const config = { enabledTools };
  const context = loadServer(POLICY_NAMES, {
    readBridgeSettings: () => settings,
    loadConfig: () => config,
    TOOL_FAMILY: {},
  });
  return { context, settings, config, policy: (cmd, source) => context.enforceCommandPolicy(cmd, source) };
}
