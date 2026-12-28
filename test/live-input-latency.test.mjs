import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {windowTargetProgram} from '../src/control-services.js';
import {ACTIVATE_WINDOW_TYPES_PS} from '../src/windows-control-activate.js';
import {WINDOWS_DESKTOP_WAKE_TYPES_PS} from '../src/windows-desktop-awake.js';
import {createWindowsControlWorker} from '../src/windows-control-worker.js';

const src=readFileSync(new URL('../src/server.ts',import.meta.url),'utf8');

test('local vetoes read current switches without invoking CLI detection', () => {
  // Import config in a fresh process to isolate its module-level paths.
  execFileSync(process.execPath, ['--import', 'tsx', '-e', `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'live-config-'));
    process.env.EMPIR3_BRIDGE_CONFIG_DIR = dir;
    let probes = 0;
    require('node:child_process').execSync = () => { probes++; return 'test-cli'; };
    require('node:module').syncBuiltinESMExports();
    const { loadConfig, CONFIG_FILE } = require('./src/config.ts');
    assert.equal(CONFIG_FILE, path.join(dir, 'config.json'));
    try {
      const tools = () => loadConfig('tools').enabledTools;
      assert.equal(tools().desktop_click, false);
      for (const allowed of [true, false]) {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify({ enabledTools: { desktop_click: allowed, openai_chat: true } }));
        assert.equal(tools().desktop_click, allowed);
        assert.equal(tools().custom_llm, true);
      }
      assert.equal(probes, 0);
      const full = loadConfig();
      assert.deepEqual(tools(), full.enabledTools);
      assert.equal(full.claudeCliPath, 'test-cli');
      assert.equal(probes, 1);
    } finally {
      for (const file of [CONFIG_FILE, CONFIG_FILE + '.bak']) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      }
      fs.rmdirSync(dir);
    }
  `], { cwd: new URL('../', import.meta.url) });
});

test('startup cannot send a wake event, click, read a field or dispatch input',()=>{
  assert.doesNotMatch(ACTIVATE_WINDOW_TYPES_PS,/\[Empir3(?:NativeInput|ActivateWindow)\]::/);
  assert.match(ACTIVATE_WINDOW_TYPES_PS,/class Empir3ActivateWindow/);
  assert.doesNotMatch(WINDOWS_DESKTOP_WAKE_TYPES_PS,/\[Empir3DesktopWake\]::/);
  for(const name of ['liveEditorProgram','liveButtonProgram']){
    const body=src.split('function '+name+'() {')[1].split('\n`;')[0];
    const check=body.indexOf('if ($control.prepareOnly)');
    assert.ok(check>0 && check<body.indexOf('::GetForegroundWindow()'));
    assert.match(body.slice(check),/^if \(\$control\.prepareOnly\) \{ .*return \}/);
    assert.equal(body.split('::Click(').length,2);
    assert.ok(body.split('${NATIVE_TARGET_GUARD_PS}').length>=3);
  }
  assert.match(src,/runDesktopPowerShellJson\(program, getControlLimits\(\).nativeTimeoutMs, \{prepareOnly:true\}\)/);
});
test('the target probe uses a private warm flag and still validates a normal window',()=>{
  const s=windowTargetProgram('',true);
  assert.ok(s.indexOf('if ($control.prepareOnly)')>0);
  assert.ok(s.indexOf('::FromHandle($h)')>s.indexOf('if ($control.prepareOnly)'));
  assert.ok(s.includes('[Empir3NativeInput]::Check($h)'));
  const services=readFileSync(new URL('../src/control-services.js',import.meta.url),'utf8');
  assert.match(services,/nativeTargetTimeoutMs, \{windowHandle:t\.windowHandle\}\)/);
});
test('the actual worker can compile without a target and reuses it without carrying over the warm flag',{skip:process.platform!=='win32'},async()=>{
  const worker=createWindowsControlWorker();
  try{
    const script=windowTargetProgram('');
    const ready=await worker.run(script,10000,{prepareOnly:true});
    assert.equal(ready.ready,true);
    await assert.rejects(worker.run(script,10000,{windowHandle:0}),/target_closed|handle|argument|FromHandle|parameter/i);
  }finally{worker.stop();}
});
test('cursor timing only shortens the local movement ceiling on physical single clicks',()=>{
  assert.match(src,/!prepareOnly && !double && button === 'left' && !monitor && skipCal/);
  assert.match(src,/Number.isSafeInteger\(cap\) && cap >= 50 && cap <= 250/);
  assert.ok(src.includes('::MoveMaxMs = [Math]::Min([Empir3NativeInput]::MoveMaxMs,[int]$control.liveTravelMs)'));
});
