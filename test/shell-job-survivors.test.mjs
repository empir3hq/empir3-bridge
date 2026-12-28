/**
 * A finished command must not hide what it left running, and a stopped one
 * must not leave anything (Work Board 3b1748c1: 31 copies of one script kept
 * working on a customer's Mac behind a "success").
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runProcess } from '../src/run-process.ts';
import { SHELL_JOB_ENV, displayCommand, findSurvivors, listPosixProcesses, selectSurvivors, survivorNote, windowsProcessQuery } from '../src/shell-job.ts';
import workerModule from '../src/windows-control-worker.js';

const windows = process.platform === 'win32';
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const stop = pid => { try { process.kill(pid, 'SIGKILL'); } catch {} };
const gone = async pid => { for (let i = 0; i < 40 && alive(pid); i++) await new Promise(r => setTimeout(r, 50)); return !alive(pid); };

async function shellJob(args, options = {}) {
  const jobId = randomUUID(), started = Date.now();
  const result = await runProcess(process.execPath, args, { timeoutMs: 20_000, ownGroup: true, env: { [SHELL_JOB_ENV]: jobId }, ...options });
  const worker = windows ? workerModule.createWindowsControlWorker() : null;
  try {
    const report = await findSurvivors(result.pid, async () => worker ? (await worker.run(windowsProcessQuery(started, result.pid), 15_000)).rows || [] : listPosixProcesses(jobId));
    return { result, report };
  } finally { worker?.stop(); }
}

const CHILD = `setTimeout(()=>{},60000)//left-behind`;
const starts = (n, options) => `const {spawn}=require('child_process');for(let i=0;i<${n};i++){const c=spawn(process.execPath,['-e',${JSON.stringify(CHILD)}],${options});c.unref();console.log('CHILD='+c.pid);}`;
const pids = text => [...text.matchAll(/CHILD=(\d+)/g)].map(m => Number(m[1]));

test('programs left behind with no open pipe are named, counted and not stopped', { timeout: 60_000 }, async () => {
  const { result, report } = await shellJob(['-e', starts(3, `{stdio:'ignore',detached:${windows}}`)]);
  const children = pids(result.stdout);
  try {
    assert.equal(result.code, 0);
    assert.equal(result.shellHeldByChild, undefined, 'the old signal cannot see these');
    assert.equal(report.count, 3);
    assert.deepEqual(report.processes.map(p => p.pid).sort(), [...children].sort());
    assert.ok(report.processes.every(p => /left-behind/.test(p.command)));
    assert.ok(children.every(alive), 'reported, never stopped');
  } finally { children.forEach(stop); }
});

test('a program that leaves the process group is still found', { timeout: 60_000, skip: process.platform === 'darwin' && 'macOS hides another process\'s environment; the group is what we have there' }, async () => {
  const { result, report } = await shellJob(['-e', starts(1, `{stdio:'ignore',detached:true}`)]);
  const [child] = pids(result.stdout);
  try { assert.deepEqual(report.processes.map(p => p.pid), [child]); } finally { stop(child); }
});

test('an ordinary command reports nothing left', { timeout: 60_000 }, async () => {
  const { report } = await shellJob(['-e', 'console.log("done")']);
  assert.deepEqual(report, { count: 0, processes: [] });
});

test('a command stopped for taking too long takes everything it started with it', { timeout: 60_000 }, async () => {
  const { result, report } = await shellJob(['-e', `${starts(2, `{stdio:'ignore'}`)}setTimeout(()=>{},60000)`], { timeoutMs: 1500 });
  const children = pids(result.stdout);
  try {
    assert.equal(result.timedOut, true);
    assert.equal(children.length, 2);
    for (const pid of children) assert.equal(await gone(pid), true, `pid ${pid} must not outlive the stopped command`);
    assert.equal(report.count, 0);
  } finally { children.forEach(stop); }
});

test('only the job\'s own programs are chosen', () => {
  const row = (pid, ppid, command = 'x', extra = {}) => ({ pid, ppid, command, ...extra });
  const pick = rows => selectSurvivors(rows, 100).map(r => r.pid).sort((a, b) => a - b);
  assert.deepEqual(pick([row(100, 1), row(101, 100), row(102, 101), row(200, 1), row(201, 200)]), [101, 102]);
  assert.deepEqual(pick([row(300, 1, 'x', { pgid: 100 }), row(301, 300), row(302, 1, 'x', { marked: true }), row(303, 1, 'x', { pgid: 9 })]), [300, 301, 302]);
  assert.deepEqual(pick([row(400, 100, '\\??\\C:\\WINDOWS\\system32\\conhost.exe 0x4'), row(401, 100, 'C:\\tools\\myconhost.exe')]), [401]);
});

test('a program that is only just closing is not reported, and a failed look says so', async () => {
  const looks = [[{ pid: 5, ppid: 4, command: 'closing' }], []];
  assert.deepEqual(await findSurvivors(4, async () => looks.shift(), async () => {}), { count: 0, processes: [] });
  assert.equal(await findSurvivors(4, async () => { throw new Error('no list'); }), null);
});

test('the note is plain, bounded and carries no credentials', () => {
  assert.equal(displayCommand('run --token=s3cret  API_KEY="a b" x'), 'run --token=*** API_KEY=*** x');
  const note = survivorNote({ count: 31, processes: [{ pid: 7, command: 'sh convert.sh' }] });
  assert.match(note, /31 programs it started are still running/);
  assert.match(note, /pid 7: sh convert\.sh/);
  assert.match(note, /and 30 more/);
  assert.match(note, /did NOT stop them/);
  assert.match(survivorNote({ count: 1, processes: [{ pid: 7, command: 'x' }] }), /a program it started is still running/);
});

test('execute:run owns its group, checks, and keeps the note out of the trimmed output', () => {
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const run = server.slice(server.indexOf('async function handleExecuteCommand')).slice(0, 4000);
  assert.match(run, /ownGroup: true/);
  assert.match(run, /stillRunning: survivors \? \(survivors\.count \? survivors : undefined\) : null/);
  assert.match(run, /: result\.stderr\) \+ heldNote/);
});
