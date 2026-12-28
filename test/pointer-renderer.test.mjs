import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { createInterface as readPointerLines } from 'node:readline';
import {join} from 'node:path';
import ts from 'typescript';

// Use the actual pointer functions without a Windows desktop or a real overlay.
const source = fs.readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
const file = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
const methods = ['warmPointerOverlay','calibratedXY','pointerFilePath','writePointerFile','spawnPointerOverlay','clearDesktopPointer',
  'desktopPointerHide','desktopPointerShow','desktopPointerStatus'];
const code = methods.map(name => file.statements.find(n => ts.isFunctionDeclaration(n) &&
  n.name?.text === name).getText(file)).join('\n');
const js = ts.transpileModule(code, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;

function fixture() {
  const files = new Map(), children = [];
  const ctx = vm.createContext({
    join, files, randomUUID, readPointerLines, setTimeout, clearTimeout, process:{platform:'win32',pid:5}, FEEDBACK_DIR:'test', DESKTOP_POINTER_PS:'stub',
    desktopPointer:null,desktopPointerProc:null, resolveSpaceXY:(x,y)=>({x,y}), getControlLimits:()=>({}),
    mkdirSync:()=>{},writeFileSync:(k,v)=>files.set(k,v),unlinkSync:k=>files.delete(k),
    renameSync:(a,b)=>{files.set(b,files.get(a)); files.delete(a);},
    spawn:()=>{const p=Object.assign(new EventEmitter(),{exitCode:null,stdout:new PassThrough(),kill(){this.exitCode=1;this.emit('exit');}}); children.push(p);return p;},
  });
  vm.runInContext(js, ctx);
  return {ctx,children,show:()=>ctx.desktopPointerShow({x:178,y:54,noCalibration:true,label:'sample'})};
}

test('a guide hide clears the target and reuses the renderer, release still tears down', async () => {
  const {ctx, children, show}=fixture();
  await show();
  let done=false;
  const hiding=ctx.desktopPointerHide().then(result=>{done=true;return result;});
  const id=JSON.parse(ctx.files.get(ctx.pointerFilePath())).hideId;
  assert.ok(id);
  children[0].stdout.write('hidden:'+randomUUID()+'\r\nhidden:'+id.slice(0,8));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(done,false);
  children[0].stdout.write(id.slice(8)+'\r\n');
  assert.equal((await hiding).hidden,true);
  assert.equal(children[0].listenerCount('hidden:'+id),0);
  assert.equal(ctx.desktopPointerStatus().active,false);
  assert.equal(ctx.desktopPointerStatus().pointer,null);
  const hidden=JSON.parse(ctx.files.get(ctx.pointerFilePath()));
  assert.deepEqual([hidden.x,hidden.y,hidden.label,hidden.visible,hidden.pulseAt],[0,0,'',false,0]);
  assert.equal((await ctx.desktopPointerHide()).hidden,false);
  await show();
  assert.equal(children.length,1);
  assert.equal(ctx.desktopPointerStatus().active,true);
  ctx.clearDesktopPointer();
  assert.equal(children[0].exitCode,1);
  assert.equal(ctx.files.has(ctx.pointerFilePath()),false);
});

test('a missing paint acknowledgment is bounded and releases listeners', async () => {
  const {ctx,children,show}=fixture();
  await show();
  const hiding=ctx.desktopPointerHide();
  const id=JSON.parse(ctx.files.get(ctx.pointerFilePath())).hideId;
  assert.equal(children[0].listenerCount('hidden:'+id),1);
  await hiding;
  assert.equal(children[0].listenerCount('hidden:'+id),0);
  assert.equal(children[0].listenerCount('exit'),1);
});

test('unexpected exits rewarm once without replaying a marker, intentional release stays stopped', async () => {
  const {ctx,children,show}=fixture();
  await show();
  children[0].kill();
  assert.equal(children.length,2);
  assert.equal(ctx.desktopPointerStatus().active,false);
  assert.equal(JSON.parse(ctx.files.get(ctx.pointerFilePath())).label,'');
  children[1].kill();
  assert.equal(children.length,2);
  ctx.warmPointerOverlay();
  await show();
  assert.equal(children.length,3);
  ctx.clearDesktopPointer();
  assert.equal(children.length,3);
  assert.equal(ctx.desktopPointerStatus().overlayRunning,false);
});

test('a failed atomic hide terminates the renderer instead of leaving an old pointer', async () => {
  const {ctx,children,show}=fixture();
  await show();
  ctx.renameSync=()=>{throw Error('file locked');};
  await ctx.desktopPointerHide();
  assert.equal(children[0].exitCode,1);
  assert.equal(ctx.files.has(ctx.pointerFilePath()),false);
  assert.equal(ctx.desktopPointerStatus().active,false);
});
