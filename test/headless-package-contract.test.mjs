import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const installer = readFileSync(new URL('../headless-package/assets/install.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('headless systemd host executes immutable code from a writable service-home working directory', () => {
  assert.match(installer, /^WorkingDirectory=\$SERVICE_HOME$/m);
  assert.match(installer, /^ExecStart=\$NODE_BIN \$PREFIX\/current\/src\/headless-entry\.js$/m);
  assert.match(installer, /^User=\$SERVICE_USER$/m);
  assert.match(installer, /^StartLimitIntervalSec=60$/m);
  assert.match(installer, /^StartLimitBurst=5$/m);
  assert.match(installer, /^ProtectSystem=full$/m);
  assert.match(installer, /^ReadWritePaths=\$SERVICE_HOME$/m);
});

test('the installer lets runtime display discovery classify agent boxes', () => {
  assert.doesNotMatch(installer, /^EMPIR3_HEADLESS=/m);
  assert.doesNotMatch(installer, /^BRIDGE_HEADLESS=/m);
  assert.doesNotMatch(installer, /^EMPIR3_CHROME_AUTOLAUNCH=/m);
  assert.match(installer, /^BindReadOnlyPaths=-\/tmp\/\.X11-unix$/m);
});

test('headless install has bounded health, restart detection, and signed update timer contracts', () => {
  assert.match(installer, /for _ in \$\(seq 1 60\)/);
  assert.match(installer, /systemctl show -p NRestarts/);
  assert.match(installer, /new release failed its health gate; restoring the previous release/);
  assert.match(installer, /^ExecStart=\$NODE_BIN \$PREFIX\/current\/src\/headless-update\.cjs run$/m);
  assert.match(installer, /^OnUnitActiveSec=30min$/m);
  assert.match(installer, /^PathChanged=\$SERVICE_HOME\/\.empir3-bridge\/update-request$/m);
  assert.match(installer, /systemctl enable --now empir3-bridge-update\.timer empir3-bridge-update\.path/);
});

test('the console routes managed Linux updates through the systemd request path', () => {
  assert.match(server, /url\.pathname === '\/api\/updates\/apply'/);
  assert.match(server, /process\.platform === 'linux' && existsSync\(HEADLESS_INSTALL_CONFIG\)/);
  assert.match(server, /writeFileSync\(HEADLESS_UPDATE_REQUEST_FILE/);
  assert.match(server, /method: 'systemd-path'/);
  assert.match(server, /postJson\('\/api\/updates\/apply', \{\}\)/);
});

test('unattended pairing runs as the service user before the first service start', () => {
  // --pair <code> / EMPIR3_PAIR_CODE redeem a pre-authorized session.
  assert.match(installer, /^PAIR_CODE="\$\{EMPIR3_PAIR_CODE:-\}"$/m);
  assert.match(installer, /--pair\) \[ "\$#" -ge 2 \] \|\| fail "--pair needs a value"; PAIR_CODE="\$2"; shift 2 ;;/);
  // Codes are validated with the same shape pair-claim.ts accepts.
  assert.match(installer, /\[\[ "\$PAIR_CODE" =~ \^\[A-Za-z0-9._-\]\{6,128\}\$ \]\] \|\| fail "--pair code is malformed"/);
  // The claim drops privileges to the service user (auth file ownership) and
  // completes BEFORE systemd starts the unit, so the daemon boots paired.
  assert.match(installer, /runuser -u "\$SERVICE_USER" --[\s\S]*?--pair "\$PAIR_CODE" --pair-only[\s\S]*systemctl enable --now "\$UNIT"/);
  // Best-effort: a failed claim degrades to interactive pairing, not a failed install.
  assert.match(installer, /WARNING: pairing did not complete; the service will fall back to interactive pairing/);
});

test('headless runtime ships the pair-claim bundle the --pair flow requires', () => {
  const stager = readFileSync(new URL('../scripts/stage-bridge-runtime.cjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(stager, /\['src\/pair-claim\.ts', 'dist\/bundle-pair-claim\.js'\]/);
});

test('same-version repair replaces runtime bytes and restores the prior copy on failure', () => {
  assert.doesNotMatch(installer, /already installed; refreshing its service contract/);
  assert.match(installer, /if \[ -e "\$RELEASE" \]; then mv -- "\$RELEASE" "\$BACKUP"; fi\s+mv -- "\$STAGING" "\$RELEASE"/);
  assert.match(installer, /systemctl stop "\$UNIT"[\s\S]*if \[ -e "\$BACKUP" \]; then\s+rm -rf -- "\$RELEASE"\s+mv -- "\$BACKUP" "\$RELEASE"/);
  assert.match(installer, /mv -Tf "\$PREFIX\/current\.next" "\$PREFIX\/current"\s+systemctl reset-failed "\$UNIT"[\s\S]*systemctl restart "\$UNIT"/);
});

test('root installer never changes ownership or mode through a service-user-controlled path', () => {
  // install.sh runs as root (also from the root update timer). GNU install -d
  // on an existing path chowns/chmods through a symlink the service user
  // planted, handing root-owned directories (for example the releases tree the
  // update timer executes) to that account.
  assert.doesNotMatch(installer, /install -d[^\n]*\$SERVICE_HOME\/\.empir3-bridge/);
  assert.doesNotMatch(installer, /install -d[^\n]*\$STATE_DIR/);
  assert.match(installer, /^STATE_DIR="\$SERVICE_HOME\/\.empir3-bridge"$/m);
  assert.match(installer, /\[ -L "\$STATE_DIR" \][^\n]*fail "refusing to use \$STATE_DIR: it is a symbolic link; remove it and rerun"/);
  assert.match(installer, /runuser -u "\$SERVICE_USER" -- mkdir -p -m 0700 -- "\$STATE_DIR"/);
  assert.match(installer, /runuser -u "\$SERVICE_USER" -- chmod 0700 -- "\$STATE_DIR"/);
  for (const line of installer.split('\n')) {
    if (!/\$STATE_DIR|\$SERVICE_HOME\/\.empir3-bridge/.test(line)) continue;
    if (/\bchown\b/.test(line)) assert.match(line, /chown -h |^\s*runuser /, `unsafe chown: ${line}`);
    if (/\bchmod\b/.test(line)) assert.match(line, /^\s*runuser -u "\$SERVICE_USER" -- chmod /, `root chmod through a user path: ${line}`);
  }
  // The home itself is touched by root only when it is not a link and its parent is root-controlled.
  assert.match(installer, /if \[ -L "\$SERVICE_HOME" \]; then fail/);
  assert.match(installer, /require_root_owned_chain "\$\(dirname -- "\$SERVICE_HOME"\)"/);
  for (const line of installer.split('\n')) {
    if (!/"\$SERVICE_HOME"\s*$/.test(line) || !/\b(chown|chmod)\b/.test(line)) continue;
    assert.match(line, /chown -h |^\s*runuser /, `unsafe home ownership change: ${line}`);
  }
  const homeCheck = installer.indexOf('require_root_owned_chain "$(dirname -- "$SERVICE_HOME")"');
  const homeCreate = installer.indexOf('install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$SERVICE_HOME"');
  assert.ok(homeCheck > 0 && homeCreate > homeCheck, 'home parent is checked before root creates the home');
});

test('root update unit only runs a root-owned Node interpreter', () => {
  assert.doesNotMatch(installer, /\$\(command -v node\)/);
  assert.doesNotMatch(installer, /^ExecStart=\$\(command -v node\)/m);
  assert.match(installer, /require_root_owned_chain "\$NODE_BIN"/);
  assert.match(installer, /require_root_owned_chain "\$NODE_REAL"/);
  assert.match(installer, /require_root_owned_chain "\$NODE_HOP"/);
  assert.match(installer, /Node\.js at \$NODE_BIN is writable by a non-root account; install Node\.js 22\+ system-wide \(root-owned, e\.g\. \/usr\/bin\/node\) or pass --node/);
  // The chain check requires uid 0 and no group/other write bit on every component.
  assert.match(installer, /stat -c '%u %a' -- "\$path"/);
  assert.match(installer, /\[ "\$owner" = 0 \] \|\| return 1/);
  assert.match(installer, /8#\$mode & 8#022/);
  // The verified interpreter is the one written into both units and used for pairing.
  assert.match(installer, /"\$NODE_BIN" "\$PREFIX\/current\/src\/headless-entry\.js" --pair/);
  // Checks run before any unit file is written.
  const check = installer.indexOf('require_root_owned_chain "$NODE_REAL"');
  const firstUnit = installer.indexOf('cat > "/etc/systemd/system/$UNIT"');
  assert.ok(check > 0 && firstUnit > check, 'node ownership is checked before units are written');
  // Updates spawned under systemd's PATH keep the interpreter chosen at install time.
  assert.match(installer, /"node":"\$NODE_BIN"/);
});
