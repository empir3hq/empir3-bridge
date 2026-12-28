'use strict';

const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

if (process.platform !== 'win32') throw new Error('Windows installer smoke requires a native Windows host');
const shellRoot = resolve(__dirname, '..');

function walk(root, files = []) {
  if (!existsSync(root)) return files;
  for (const name of readdirSync(root)) {
    const full = join(root, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, files);
    else if (stat.isFile()) files.push(full);
  }
  return files;
}

function run(command, args, { env, timeout = 120_000, cwd = shellRoot } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${basename(command)} ${args.join(' ')} failed (${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
  }
  return result;
}

function stopProcessesUnderRoot(installRoot, env) {
  const script = [
    '$root=[IO.Path]::GetFullPath($env:EMPIR3_INSTALL_TEST_ROOT).TrimEnd([char]92,[char]47)',
    '$prefix=$root+[IO.Path]::DirectorySeparatorChar',
    'Get-CimInstance Win32_Process | Where-Object { if (-not $_.ExecutablePath) { return $false }; try { [IO.Path]::GetFullPath($_.ExecutablePath).StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) } catch { $false } } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
  ].join('; ');
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...env, EMPIR3_INSTALL_TEST_ROOT: installRoot },
    timeout: 30_000,
  });
}

function removeDeadInstallRoot(installRoot, env) {
  if (!existsSync(join(installRoot, '.dead'))) {
    throw new Error(`Squirrel did not mark the test install dead: ${installRoot}`);
  }
  // Squirrel may briefly leave an updater child alive after --uninstall exits.
  // Stop only processes whose executable is inside this known test install.
  stopProcessesUnderRoot(installRoot, env);
  rmSync(installRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  if (existsSync(installRoot)) throw new Error(`Dead Squirrel test root remained: ${installRoot}`);
}

function stopExactExecutable(executable, env) {
  const script = [
    '$target=[IO.Path]::GetFullPath($env:EMPIR3_INSTALL_TEST_EXE)',
    'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and [IO.Path]::GetFullPath($_.ExecutablePath) -eq $target } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }',
  ].join('; ');
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...env, EMPIR3_INSTALL_TEST_EXE: executable },
    timeout: 30_000,
  });
}

function waitForFile(find, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = find();
    if (found) return found;
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Milliseconds 250'], {
      windowsHide: true,
    });
  }
  return '';
}

function runSmoke(executable, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, ['--smoke'], {
      cwd: shellRoot,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Installed app smoke timed out after 90 seconds'));
    }, 90_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (signal || code !== 0) {
        reject(new Error(`Installed app smoke failed (${signal || code}): ${stderr || stdout}`));
        return;
      }
      const receiptLine = stdout.split(/\r?\n/).find((line) => line.startsWith('{"ok":true'));
      if (!receiptLine) {
        reject(new Error(`Installed app smoke produced no receipt: ${stderr || stdout}`));
        return;
      }
      resolvePromise(JSON.parse(receiptLine));
    });
  });
}

// Squirrel's Setup.exe returns while its own helper can still be finishing,
// and Windows can hold a freshly written executable for a moment (antivirus
// scan of the new file). A launch inside that window fails with `spawn EBUSY`.
// On a fast machine the window is too short to hit; on the offline VM fixture
// it failed every run on 2026-12-09. Wait for the helper, retry a busy launch
// for a bounded time, and report both waits in the receipt so a slow or stuck
// install is visible instead of hidden.
const LAUNCH_HELPER_WAIT_MS = 60_000;
const LAUNCH_BUSY_LIMIT_MS = 90_000;
const launchWaits = [];

function squirrelHelpersUnderRoot(installRoot, env) {
  const script = [
    '$root=[IO.Path]::GetFullPath($env:EMPIR3_INSTALL_TEST_ROOT).TrimEnd([char]92,[char]47)',
    '$prefix=$root+[IO.Path]::DirectorySeparatorChar',
    "@(Get-CimInstance Win32_Process | Where-Object { if (-not $_.ExecutablePath) { return $false }; if ($_.Name -notmatch '^(update|squirrel)[.]exe$') { return $false }; try { [IO.Path]::GetFullPath($_.ExecutablePath).StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) } catch { $false } }).Count",
  ].join('; ');
  const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...env, EMPIR3_INSTALL_TEST_ROOT: installRoot },
    timeout: 30_000,
  });
  return Number.parseInt(String(result.stdout).trim(), 10) || 0;
}

function sleep(ms) {
  return new Promise((resolvePromise) => { setTimeout(resolvePromise, ms); });
}

async function runSmokeWhenLaunchable(label, executable, env, installRoot) {
  const helperStarted = Date.now();
  let helpersLeft = squirrelHelpersUnderRoot(installRoot, env);
  while (helpersLeft > 0 && Date.now() - helperStarted < LAUNCH_HELPER_WAIT_MS) {
    await sleep(500);
    helpersLeft = squirrelHelpersUnderRoot(installRoot, env);
  }
  const helperWaitMs = Date.now() - helperStarted;
  const launchStarted = Date.now();
  let busyRetries = 0;
  let busyMs = 0;
  for (;;) {
    try {
      const receipt = await runSmoke(executable, env);
      launchWaits.push({ label, helperWaitMs, helpersLeft, busyRetries, busyMs });
      return receipt;
    } catch (error) {
      if (!error || error.code !== 'EBUSY') throw error;
      busyRetries += 1;
      busyMs = Date.now() - launchStarted;
      if (busyMs > LAUNCH_BUSY_LIMIT_MS) {
        launchWaits.push({ label, helperWaitMs, helpersLeft, busyRetries, busyMs, gaveUp: true });
        console.error(`[installer-smoke] launch waits: ${JSON.stringify(launchWaits)}`);
        throw new Error(`Installed app stayed locked for ${Math.round(busyMs / 1000)} s after ${label} (spawn EBUSY, ${busyRetries} attempts)`);
      }
      await sleep(500);
    }
  }
}

async function main() {
  if (process.env.CI !== 'true' && process.env.EMPIR3_INSTALLER_TEST_ALLOW_REAL_PROFILE !== '1') {
    throw new Error('Installer lifecycle smoke uses the native Squirrel per-user profile and is restricted to an ephemeral CI runner unless EMPIR3_INSTALLER_TEST_ALLOW_REAL_PROFILE=1 is explicitly set');
  }
  const setups = walk(join(shellRoot, 'out', 'make')).filter((file) => / Setup\.exe$/i.test(file));
  if (setups.length !== 1) throw new Error(`Expected one Squirrel Setup.exe, found ${setups.length}`);
  const candidateVersion = JSON.parse(readFileSync(join(shellRoot, 'package.json'), 'utf8')).version;
  const lifecycleVersions = process.env.EMPIR3_WINDOWS_UPDATE_BASE
    ? require('./windows-update-fixture.cjs').windowsLifecycleVersions(
      candidateVersion, process.env.EMPIR3_WINDOWS_UPDATE_BASE_VERSION,
    ) : null;
  const scratch = mkdtempSync(join(tmpdir(), 'empir3-windows-installer-'));
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) throw new Error('LOCALAPPDATA is required for the native Squirrel install test');
  const installRoot = join(localAppData, 'empir3_bridge');
  if (existsSync(installRoot)) throw new Error(`Refusing to overwrite an existing Squirrel install: ${installRoot}`);
  const home = join(scratch, 'home');
  // Windows resolves known folders beneath USERPROFILE before Chrome enables CDP.
  const roamingAppData = join(home, 'AppData', 'Roaming');
  const temp = join(scratch, 'temp');
  for (const path of [roamingAppData, home, temp]) mkdirSync(path, { recursive: true });
  const stateSentinel = join(roamingAppData, 'empir3-installer-retention-sentinel.json');
  const ports = 45000 + (process.pid % 1000);
  const env = {
    ...process.env,
    // Scaled siblings must keep the same disposable home as the parent.
    // Restoring the operator's profile exposes credentials and control state.
    EMPIR3_SCALE_HOST_HOME: home,
    EMPIR3_SCALE_HOST_USERPROFILE: home,
    HOME: home,
    USERPROFILE: home,
    APPDATA: roamingAppData,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TEMP: temp,
    TMP: temp,
    EMPIR3_DESKTOP_USER_DATA: join(roamingAppData, 'electron-user-data'),
    EMPIR3_BRIDGE_PROFILE: join(roamingAppData, 'chrome-profile'),
    EMPIR3_BRIDGE_NO_RELAY: '1',
    EMPIR3_BRIDGE_RUNTIME_DATA_DIR: join(scratch, 'runtime'),
    EMPIR3_CHROME_AUTOLAUNCH: '0',
    EMPIR3_PW_PORT: String(ports),
    EMPIR3_BRIDGE_HTTP_PORT: String(ports + 1),
    EMPIR3_CDP_PORT: String(ports + 2),
    EMPIR3_DESKTOP_SMOKE_STATE_ROOT: roamingAppData,
    EMPIR3_DESKTOP_SMOKE_ISOLATION_ROOT: scratch,
  };
  // Squirrel resolves Windows known folders before the Electron app starts.
  // Keep its native profile environment intact; redirecting USERPROFILE makes
  // older Squirrel builds fall back to the current drive root. The explicit
  // flag prevents the automatically launched first-run app from touching the
  // real profile. The separately launched smoke below still uses `env` and is
  // fully isolated.
  const installerEnv = {
    ...process.env,
    EMPIR3_INSTALLER_TEST_FIRST_RUN: '1',
  };
  let installedExe = '';
  let updateExe = '';
  let versionLifecycle;
  let lifecycleError;
  try {
    run(setups[0], [], { env: installerEnv, cwd: dirname(setups[0]) });
    installedExe = waitForFile(() => walk(installRoot).find((file) => basename(file).toLowerCase() === 'empir3-bridge.exe'));
    if (!installedExe) throw new Error('Squirrel did not install Empir3 Bridge under its expected per-user root');
    updateExe = walk(installRoot).find((file) => basename(file).toLowerCase() === 'update.exe');
    if (!updateExe) throw new Error('Installed Squirrel Update.exe was not found');
    stopExactExecutable(installedExe, env);
    const firstSmoke = await runSmokeWhenLaunchable('install', installedExe, env, installRoot);
    if (firstSmoke.version !== candidateVersion || !firstSmoke.daemonHealthy || !firstSmoke.providerPaneActive || firstSmoke.browserRunning) {
      throw new Error(`Installed app receipt is incomplete: ${JSON.stringify(firstSmoke)}`);
    }
    writeFileSync(stateSentinel, '{"retained":true}\n');
    if (process.env.EMPIR3_WINDOWS_UPDATE_BASE) {
      const { verifiedInstaller } = require('./windows-update-fixture.cjs');
      const { previousVersion } = lifecycleVersions;
      const priorSetup = resolve(process.env.EMPIR3_WINDOWS_UPDATE_BASE);
      for (const [version, source, currentVersion, rollback] of [
        [previousVersion, priorSetup, firstSmoke.version, true],
        [firstSmoke.version, setups[0], previousVersion, false],
      ]) {
        const verified = await verifiedInstaller({ source, version, currentVersion, rollback, directory: scratch });
        stopProcessesUnderRoot(installRoot, env);
        run(verified, [], { env: installerEnv, cwd: dirname(verified) });
        installedExe = waitForFile(() => {
          const expected = join(installRoot, `app-${version}`, 'empir3-bridge.exe');
          return existsSync(expected) ? expected : '';
        });
        if (!installedExe) throw new Error(`Installer did not create version ${version}`);
        stopProcessesUnderRoot(installRoot, env);
        const receipt = await runSmokeWhenLaunchable(rollback ? 'rollback' : 'upgrade', installedExe, env, installRoot);
        if (receipt.version !== version || !receipt.daemonHealthy || !receipt.providerPaneActive || receipt.browserRunning) {
          throw new Error(`Installed version lifecycle failed: ${JSON.stringify(receipt)}`);
        }
        if (readFileSync(stateSentinel, 'utf8') !== '{"retained":true}\n') throw new Error('Version change lost retained state');
      }
      versionLifecycle = { from: firstSmoke.version, rollbackTo: previousVersion, upgradeTo: firstSmoke.version,
        rollback: true, upgrade: true, tamperedInstallersRejected: true, wrongVersionRollbackRejected: true,
        retainedState: true, policy: 'ephemeral test key; exact Authenticode-signed installers' };
    }
    stopExactExecutable(installedExe, env);
    run(updateExe, ['--uninstall', '-s'], { env: installerEnv, cwd: dirname(updateExe) });
    stopExactExecutable(installedExe, env);
    if (!waitForFile(() => existsSync(join(installRoot, '.dead')) && join(installRoot, '.dead'), 30_000)) {
      throw new Error('Squirrel uninstall did not mark the installation dead');
    }
    if (!existsSync(stateSentinel)) throw new Error('Squirrel uninstall deleted retained provider-state sentinel');
    removeDeadInstallRoot(installRoot, env);

    run(setups[0], [], { env: installerEnv, cwd: dirname(setups[0]) });
    installedExe = waitForFile(() => walk(installRoot).find((file) => basename(file).toLowerCase() === 'empir3-bridge.exe'));
    if (!installedExe) throw new Error('Squirrel reinstall did not restore the app executable');
    stopExactExecutable(installedExe, env);
    const secondSmoke = await runSmokeWhenLaunchable('reinstall', installedExe, env, installRoot);
    if (secondSmoke.version !== firstSmoke.version) throw new Error('Reinstalled app version changed unexpectedly');
    updateExe = walk(installRoot).find((file) => basename(file).toLowerCase() === 'update.exe');
    stopExactExecutable(installedExe, env);
    run(updateExe, ['--uninstall', '-s'], { env: installerEnv, cwd: dirname(updateExe) });
    stopExactExecutable(installedExe, env);
    if (!waitForFile(() => existsSync(join(installRoot, '.dead')) && join(installRoot, '.dead'), 30_000)) {
      throw new Error('Final Squirrel uninstall did not mark the installation dead');
    }
    removeDeadInstallRoot(installRoot, env);
    console.log(JSON.stringify({
      ok: true,
      version: secondSmoke.version,
      installer: basename(setups[0]),
      nativePerUserInstallRoot: true,
      isolatedApplicationState: true,
      install: true,
      launch: true,
      uninstallRetainedState: true,
      reinstall: true,
      finalUninstall: !existsSync(installRoot),
      launchWaits,
      ...(versionLifecycle ? { versionLifecycle } : {}),
    }));
  } catch (error) {
    lifecycleError = error;
    // Preserve the first failure and its diagnostic files. A locked Chrome
    // profile during cleanup must not replace the actual acceptance failure.
    console.error(`[installer-smoke] Failed fixture retained at ${scratch}`);
    throw error;
  } finally {
    if (installedExe) {
      try { stopExactExecutable(installedExe, env); } catch {}
    }
    if (updateExe && existsSync(updateExe)) {
      try { run(updateExe, ['--uninstall', '-s'], { env: installerEnv, timeout: 60_000, cwd: dirname(updateExe) }); } catch {}
    }
    if (existsSync(join(installRoot, '.dead'))) {
      try { removeDeadInstallRoot(installRoot, env); } catch {}
    }
    if (!lifecycleError) {
      const browserCleanup = await require('./windows-fixture-browser.cjs').closeFixtureBrowser({ scratch, port: ports + 102 });
      rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      console.log(JSON.stringify({ fixtureCleanup: true, browserCleanup, scratchRemoved: !existsSync(scratch) }));
    }
  }
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exit(1);
});
