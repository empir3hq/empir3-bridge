/**
 * What a shell command left running (Work Board 3b1748c1).
 *
 * A command can return while programs it started carry on: 31 copies of one
 * helper script kept working on a customer's Mac after the tool had answered
 * "success". The Bridge does not stop them, because a server the user asked
 * for looks exactly the same; it names them, so nobody has to guess.
 */
import { execFile } from 'child_process';
import { readdirSync, readFileSync } from 'fs';

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid?: number;
  /** Carries this job's marker in its environment (Linux). */
  marked?: boolean;
  command: string;
}
export interface Survivor { pid: number; command: string }
export interface SurvivorReport { count: number; processes: Survivor[] }

/** Set on every shell job; children inherit it, even ones that leave the group. */
export const SHELL_JOB_ENV = 'EMPIR3_SHELL_JOB';
const MAX_LISTED = 10;
const RECHECK_MS = 400;

/** Everything the job's shell started, directly or through another process. */
export function selectSurvivors(rows: ProcessRow[], rootPid: number): ProcessRow[] {
  const found = new Map<number, ProcessRow>();
  const parents = new Set([rootPid]);
  const add = (row: ProcessRow) => { found.set(row.pid, row); parents.add(row.pid); };
  for (const row of rows) if (row.pid !== rootPid && (row.marked || row.pgid === rootPid)) add(row);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (row.pid === rootPid || found.has(row.pid) || !parents.has(row.ppid)) continue;
      add(row); grew = true;
    }
  }
  // Windows gives every console program one of these; it is not the user's.
  return [...found.values()].filter(row => row.pid !== process.pid && !/^("?[^"]*[\\/])?conhost\.exe\b/i.test(row.command));
}

/** Command lines can carry credentials the agent was given. */
export function displayCommand(command: string): string {
  const clean = command.replace(/\s+/g, ' ').trim()
    .replace(/((?:token|secret|password|passwd|api[-_]?key|authorization)["']?\s*[=: ]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1***');
  return clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
}

const ps = (args: string[]): Promise<string> => new Promise((resolve, reject) => {
  execFile('ps', args, { encoding: 'utf8', timeout: 3000, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** Mac and Linux. Windows supplies its own list: see windowsProcessQuery. */
export async function listPosixProcesses(jobId: string): Promise<ProcessRow[]> {
  if (process.platform === 'linux') {
    const rows: ProcessRow[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        const [state, ppid, pgid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (state === 'Z') continue;
        const command = readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
        let marked = false;
        try { marked = readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').includes(`${SHELL_JOB_ENV}=${jobId}`); } catch { /* another user's */ }
        rows.push({ pid: Number(name), ppid: Number(ppid), pgid: Number(pgid), marked, command });
      } catch { /* it ended while we were looking */ }
    }
    return rows;
  }
  const out = await ps(['-A', '-o', 'pid=,ppid=,pgid=,stat=,command=']);
  return out.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return !match || match[4].startsWith('Z') ? [] : [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), command: match[5] }];
  });
}

/** PowerShell for the Bridge's warm worker. A native look for any child comes
 *  first and answers in milliseconds, which is nearly every command. Only then
 *  is Windows asked for command lines, and only for programs that started after
 *  the job did, so a recycled process id can never bring in an unrelated one. */
export function windowsProcessQuery(startedAt: number, rootPid: number): string {
  return `Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Empir3ProcessTree {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Entry { public uint size; public uint usage; public uint pid; public IntPtr heap; public uint module; public uint threads; public uint parent; public int priority; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string exe; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static bool HasChild(uint parent) {
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) throw new Exception("process_list_unavailable");
    try {
      Entry entry = new Entry(); entry.size = (uint)Marshal.SizeOf(typeof(Entry));
      for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry))
        if (entry.parent == parent && !String.Equals(entry.exe, "conhost.exe", StringComparison.OrdinalIgnoreCase)) return true;
      return false;
    } finally { CloseHandle(snapshot); }
  }
}
"@
$rows=@()
if ([Empir3ProcessTree]::HasChild(${Math.floor(rootPid)})) {
  $since=[Management.ManagementDateTimeConverter]::ToDmtfDateTime([DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(startedAt) - 50}).LocalDateTime)
  $rows=@(Get-CimInstance Win32_Process -Filter "CreationDate >= '$since'" | ForEach-Object { @{pid=[int]$_.ProcessId;ppid=[int]$_.ParentProcessId;command=[string]$(if($_.CommandLine){$_.CommandLine}else{$_.Name})} })
}
@{rows=$rows} | ConvertTo-Json -Depth 3 -Compress`;
}

/**
 * Look twice. A program that is just closing is not a survivor, and nothing
 * more is asked when the first look finds nothing, which is almost always.
 * Returns null when the check itself could not be made.
 */
export async function findSurvivors(
  rootPid: number,
  list: () => Promise<ProcessRow[]>,
  wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<SurvivorReport | null> {
  try {
    const first = selectSurvivors(await list(), rootPid);
    if (!first.length) return { count: 0, processes: [] };
    await wait(RECHECK_MS);
    const now = new Set((await list()).map(row => row.pid));
    const left = first.filter(row => now.has(row.pid));
    return { count: left.length, processes: left.slice(0, MAX_LISTED).map(row => ({ pid: row.pid, command: displayCommand(row.command) })) };
  } catch { return null; }
}

export function survivorNote(report: SurvivorReport): string {
  const listed = report.processes.map(p => `  pid ${p.pid}: ${p.command}`).join('\n');
  const more = report.count > report.processes.length ? `\n  and ${report.count - report.processes.length} more` : '';
  const one = report.count === 1;
  return `The command returned, but ${one ? 'a program it started is' : `${report.count} programs it started are`} still running on this computer:\n${listed}${more}\n`
    + `The Bridge did NOT stop ${one ? 'it' : 'them'}. Do not report the work as finished until you know why. If ${one ? 'it was' : 'they were'} meant to keep running, tell the user; if not, stop ${one ? 'it' : 'them'} by pid.`;
}
