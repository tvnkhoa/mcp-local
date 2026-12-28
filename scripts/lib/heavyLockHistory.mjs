/**
 * What heavy runs cost (row H-6a, 2026-11-05). The machine went to 38.8 GB and the owner chose a RAM
 * budget over one-at-a-time ("Khoá theo ngân sách RAM"); a budget needs numbers. So each run that takes
 * the lock through `heavy-lock.mjs` is measured and appended to `<lock>.history.jsonl`:
 * `{at, startedAt, repo, session, class, cost, ramMb, cmd, cwd, pid, durationMs, exit, peakMb, peakAt,
 * peakFrom, treePeakMb, containerMb, containerBaseMb, containerShared, peakTop, sampling}`. `heavy-lock.mjs history [--class x] [--repo r] [--json]` prints p50/p95/max per class.
 *
 * Tree peak = the largest sum of working sets of the run's WHOLE process tree seen in one sample (the
 * container share below is added on top for `peakMb`). The tree is
 * every descendant of the heavy-lock process, and it stays the tree after a process detaches: a process
 * joins when its parent is the root or any process already seen in the tree (alive or not), so a
 * VBCSCompiler / csc / dotnet build server that outlives the `dotnet` that spawned it (3 Nov: a detached
 * VBCSCompiler reached 17.7–19 GB) is still sampled until the run ends. A seen pid whose creation time
 * changes was reused and leaves the tree; a process created before the run began never joins it. The
 * sampler's own processes are excluded. A process that starts and exits between two samples, under a
 * parent that also did, is missed — the interval bounds that.
 *
 * Containers (row 10, 2026-11-10): Docker Desktop / Testcontainers on WSL2 run inside the VM process
 * vmmemWSL, outside every tree, so a .NET integration suite's tree undercounts it. Each sample also
 * reads vmmemWSL's working set; `containerMb` is its largest growth over the run's first sample
 * (`containerBaseMb`; a VM not running then counts from 0, shrinkage as 0) and is recorded for every
 * run. Attribution (owner, 10 Nov: "Chỉ tính khi chạy một mình (Recommended)"): the growth is folded
 * into `peakMb` — what the class p50/p95/max and the p95 declaration read — as the largest tree + growth
 * in one sample ONLY when no other holder was seen at any sample (`containerShared: false`); a run that
 * overlapped another holder keeps `peakMb` = its tree peak (`containerShared: true`), since the growth
 * cannot be told apart. `peakFrom` says which (`tree` / `tree+container`), `treePeakMb` is the tree
 * alone, and a folded `peakTop` lists a `vmmemWSL growth` entry. Limits: a VM that kept memory from an
 * earlier run (WSL returns freed guest memory slowly) can reuse it without growing, so growth can
 * under-read; a container started outside the lock during a solo run is charged to it; a holder that
 * came and went between two samples, or one of a heavy-lock version without slots, is not seen.
 * Admission's measured `currentMb` stays the tree alone, so H-6b's budget is unchanged. A VM the
 * sampler cannot read counts 0 (`sampling.vmUnreadable` samples).
 *
 * Sampling runs in a separate process (the CLI sits in spawnSync): a node sampler drives one
 * PowerShell that loads a small C# helper (one SystemProcessInformation snapshot for parents, names and
 * the VM, toolhelp if that fails; then OpenProcess +
 * GetProcessTimes + K32GetProcessMemoryInfo for tree members only). The helper is compiled once per
 * machine to a cached DLL in the temp dir (~1 s, one csc); a sample then costs a few ms of CPU. Default
 * interval 1000 ms (`MCP_HEAVY_LOCK_SAMPLE_MS`, ≥ 100); `MCP_HEAVY_LOCK_SAMPLE=off` disables it. The
 * first sample lands ~1–2 s after the run starts (PowerShell start-up), so a shorter run records
 * `samples: 0` and `peakMb: null`. Windows only; elsewhere `peakMb` is null with the reason in `sampling`.
 *
 * The file is capped: past `MCP_HEAVY_LOCK_HISTORY_MAX_BYTES` (default 2 MiB) it is renamed to
 * `<lock>.history.1.jsonl` (replacing the older one) and a new one starts; readers read both. Appends
 * are one `appendFileSync` of one line each, and a rename never loses a line. Recording never fails a
 * run. Measured only when the call holds the lock itself (not nested, not `--no-lock`, not CI).
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { heavyLockHoldersDir, heavyLockPath, isPidAlive } from "./heavyLock.mjs";
import { declaredMb, defaultClass, isContainerClass, isUnshared, percentile, readCurrentMb, readHistoryRows } from "./heavyLockBudget.mjs";

export { defaultClass, readCurrentMb };

export const DEFAULT_SAMPLE_MS = 1_000;
export const DEFAULT_HISTORY_MAX_BYTES = 2 * 1024 * 1024;
const SELF = fileURLToPath(import.meta.url);

export function historyPath(env = process.env) {
  return `${heavyLockPath(env)}.history.jsonl`;
}

export function sampleIntervalMs(env = process.env) {
  const value = Number(env.MCP_HEAVY_LOCK_SAMPLE_MS);
  return Number.isFinite(value) && value >= 100 ? Math.round(value) : DEFAULT_SAMPLE_MS;
}

function historyMaxBytes(env) {
  const value = Number(env.MCP_HEAVY_LOCK_HISTORY_MAX_BYTES);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_HISTORY_MAX_BYTES;
}

/** Append one run to the history, rotating at the cap. Never throws: a run never fails for its record. */
export function recordRun(row, { env = process.env } = {}) {
  const file = historyPath(env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      // first row
    }
    if (size > historyMaxBytes(env)) {
      try {
        fs.renameSync(file, file.replace(/\.jsonl$/, ".1.jsonl"));
      } catch {
        // another writer rotated it first, or Windows refused: append anyway
      }
    }
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Every parseable row of the history (the rotated file first), oldest first. */
export function readHistory({ env = process.env } = {}) {
  return readHistoryRows(historyPath(env));
}

/**
 * Per class: `{class, runs, measured, peakMb: {p50, p95, max}, durationS: {p50, p95, max}, failed, last,
 * declared: {mb, from}, container}`, the heaviest p95 first. `declared` is what the class declares now
 * without --ram-mb / --container-mb (heavyLockBudget.mjs P2, over ALL rows of the class, not the filtered
 * ones); `container` is null for a class that never grew the WSL2 VM, else `{unshared, shared, growthMb:
 * {p50, p95, max}}` over its unshared measured runs.
 */
export function summarizeHistory(rows, { klass, repo } = {}) {
  const groups = new Map();
  for (const row of rows) {
    if (klass !== undefined && row.class !== klass) continue;
    if (repo !== undefined && row.repo !== repo) continue;
    const key = String(row.class ?? "(none)");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const stats = (values) => {
    const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    return { p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1) ?? null };
  };
  const declaredOf = (name, list) => {
    const mine = name === "(none)" ? list : rows.filter((r) => r.class === name);
    const { mb, from } = declaredMb({ klass: name, cmd: list.at(-1)?.cmd ?? "", rows: mine });
    return { mb, from };
  };
  const containerOf = (list) => {
    const measured = list.filter((r) => Number.isFinite(r.peakMb));
    if (!isContainerClass(measured)) return null;
    const unshared = measured.filter(isUnshared);
    return { unshared: unshared.length, shared: measured.length - unshared.length, growthMb: stats(unshared.map((r) => Number(r.containerMb))) };
  };
  return [...groups.entries()]
    .map(([name, list]) => ({
      class: name,
      runs: list.length,
      measured: list.filter((r) => Number.isFinite(r.peakMb)).length,
      peakMb: stats(list.map((r) => r.peakMb)),
      durationS: stats(list.map((r) => (Number.isFinite(r.durationMs) ? Math.round(r.durationMs / 100) / 10 : NaN))),
      failed: list.filter((r) => r.exit !== 0).length,
      last: list.map((r) => String(r.at ?? "")).sort().at(-1) ?? null,
      declared: declaredOf(name, list),
      container: containerOf(list)
    }))
    .sort((a, b) => (b.peakMb.p95 ?? -1) - (a.peakMb.p95 ?? -1) || a.class.localeCompare(b.class));
}

export function formatHistory(summary, { file } = {}) {
  const n = (v) => (v === null ? "-" : String(v));
  const lines = [`history: ${String(file ?? "")}`];
  if (summary.length === 0) return [...lines, "no runs recorded"].join("\n");
  lines.push("peak MB p50/p95/max · duration s p50/p95/max · runs (measured, failed) · last");
  for (const s of summary) {
    lines.push(`${s.class}`);
    lines.push(
      `    ${n(s.peakMb.p50)}/${n(s.peakMb.p95)}/${n(s.peakMb.max)} MB · ${n(s.durationS.p50)}/${n(s.durationS.p95)}/${n(s.durationS.max)} s · ${String(s.runs)} (${String(s.measured)}, ${String(s.failed)} failed) · ${n(s.last)}`
    );
    if (s.declared !== undefined) {
      const c = s.container;
      lines.push(
        `    declares ${String(s.declared.mb)} MB (${s.declared.from})` +
          (c === null || c === undefined
            ? ""
            : ` · containers: VM growth p50/p95/max ${n(c.growthMb.p50)}/${n(c.growthMb.p95)}/${n(c.growthMb.max)} MB over ${String(c.unshared)} unshared runs, ${String(c.shared)} overlapped`)
      );
    }
  }
  return lines.join("\n");
}

// ---- the sampler ----

const HELPER_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class HeavyLockSampler {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PE { public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile; }
  [StructLayout(LayoutKind.Sequential)]
  struct PMC { public uint cb, PageFaultCount; public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage, QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PE e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PE e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool K32GetProcessMemoryInfo(IntPtr h, out PMC counters, uint cb);
  static int root, exclude;
  static long runStartFt;
  static readonly Dictionary<int, long> seen = new Dictionary<int, long>();
  // CPU (100 ns) of each member at its last sample, and the tree's total: per-process growth, so an exit never lowers it.
  static readonly Dictionary<int, long> cpuSeen = new Dictionary<int, long>();
  static long cpuTotal;
  public static void Init(int rootPid, int excludePid, long runStartMs) {
    root = rootPid; exclude = excludePid;
    runStartFt = (runStartMs - 3000 + 11644473600000L) * 10000L;
  }
  static bool Read(int pid, out long created, out long ws, out long cpu) {
    created = 0; ws = 0; cpu = 0;
    IntPtr h = OpenProcess(0x1000, false, (uint)pid);
    if (h == IntPtr.Zero) return false;
    long c, e, k, u;
    if (GetProcessTimes(h, out c, out e, out k, out u)) { created = c; cpu = k + u; }
    PMC m = new PMC(); m.cb = (uint)Marshal.SizeOf(typeof(PMC));
    if (K32GetProcessMemoryInfo(h, out m, m.cb)) ws = (long)m.WorkingSetSize.ToUInt64();
    CloseHandle(h);
    return true;
  }
  public delegate bool Reader(int pid, out long created, out long ws, out long cpu);
  public static string Sample() {
    var parent = new Dictionary<int, int>();
    var name = new Dictionary<int, string>();
    long vm = Snapshot(parent, name);
    if (vm == -2) {
      parent.Clear(); name.Clear();
      IntPtr snap = CreateToolhelp32Snapshot(2, 0);
      var pe = new PE(); pe.dwSize = (uint)Marshal.SizeOf(typeof(PE));
      if (Process32FirstW(snap, ref pe)) { do { parent[(int)pe.th32ProcessID] = (int)pe.th32ParentProcessID; name[(int)pe.th32ProcessID] = pe.szExeFile; } while (Process32NextW(snap, ref pe)); }
      CloseHandle(snap);
      vm = -1;
    }
    return Run(parent, name, Read, vm);
  }
  // Test hook: the snapshot against toolhelp on the live machine, as "C vm common snapOnly toolOnly
  // parentDiff nameDiff". The two are taken a moment apart, so a process may be in one only; a pid in
  // both must have the same parent and name (pid 0's name differs by design and is skipped).
  public static string SnapshotCheck() {
    var p1 = new Dictionary<int, int>(); var n1 = new Dictionary<int, string>();
    long vm = Snapshot(p1, n1);
    var p2 = new Dictionary<int, int>(); var n2 = new Dictionary<int, string>();
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    var pe = new PE(); pe.dwSize = (uint)Marshal.SizeOf(typeof(PE));
    if (Process32FirstW(snap, ref pe)) { do { p2[(int)pe.th32ProcessID] = (int)pe.th32ParentProcessID; n2[(int)pe.th32ProcessID] = pe.szExeFile; } while (Process32NextW(snap, ref pe)); }
    CloseHandle(snap);
    int common = 0, snapOnly = 0, parentDiff = 0, nameDiff = 0;
    var sb = new StringBuilder();
    foreach (var pid in p1.Keys) {
      if (!p2.ContainsKey(pid)) { snapOnly++; continue; }
      common++;
      if (p1[pid] != p2[pid]) { parentDiff++; sb.Append("P ").Append(pid).Append('\n'); }
      if (pid != 0 && !string.Equals(n1[pid], n2[pid], StringComparison.OrdinalIgnoreCase)) { nameDiff++; sb.Append("N ").Append(pid).Append(' ').Append(n1[pid]).Append('|').Append(n2[pid]).Append('\n'); }
    }
    return "C " + vm + " " + common + " " + snapOnly + " " + (p2.Count - common) + " " + parentDiff + " " + nameDiff + "\n" + sb.ToString();
  }
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, out int need);
  static IntPtr spi = IntPtr.Zero;
  static int spiLen = 0;
  // One SystemProcessInformation snapshot per sample (what the toolhelp snapshot reads underneath) gives
  // every process's pid, parent and name, and the WSL2 VM's working set: Docker Desktop / Testcontainers
  // memory is the vmmemWSL process (vmmem on older builds), outside every tree, and it refuses
  // OpenProcess to a normal user. x64 layout: ImageName 0x38 (buffer 0x40), UniqueProcessId 0x50,
  // InheritedFromUniqueProcessId 0x58, WorkingSetSize 0x90. Returns the VM's bytes (0: no VM running),
  // or -2 when the snapshot fails (32-bit host, a status error): the caller falls back to toolhelp, VM -1.
  static long Snapshot(Dictionary<int, int> parent, Dictionary<int, string> name) {
    try {
      if (IntPtr.Size != 8) return -2;
      int need, st;
      while (true) {
        if (spiLen == 0) { spi = Marshal.AllocHGlobal(1 << 20); spiLen = 1 << 20; }
        st = NtQuerySystemInformation(5, spi, spiLen, out need);
        if (st != unchecked((int)0xC0000004)) break; // STATUS_INFO_LENGTH_MISMATCH: grow and retry
        int grow = Math.Max(need + (1 << 16), spiLen * 2);
        // Forget the old buffer before allocating: a throw in AllocHGlobal leaves spiLen 0 (the next
        // sample allocates afresh), never a freed pointer.
        Marshal.FreeHGlobal(spi); spi = IntPtr.Zero; spiLen = 0;
        spi = Marshal.AllocHGlobal(grow); spiLen = grow;
      }
      if (st != 0) return -2;
      long vm = 0; int off = 0;
      while (true) {
        IntPtr e = IntPtr.Add(spi, off);
        int len = Marshal.ReadInt16(e, 0x38) & 0xFFFF;
        IntPtr buf = Marshal.ReadIntPtr(e, 0x40);
        string n = len > 0 && buf != IntPtr.Zero ? Marshal.PtrToStringUni(buf, len / 2) : "";
        int pid = (int)Marshal.ReadInt64(e, 0x50);
        parent[pid] = (int)Marshal.ReadInt64(e, 0x58);
        name[pid] = n;
        if (string.Equals(n, "vmmemWSL", StringComparison.OrdinalIgnoreCase) || string.Equals(n, "vmmem", StringComparison.OrdinalIgnoreCase))
          vm += Marshal.ReadInt64(e, 0x90);
        int next = Marshal.ReadInt32(e, 0);
        if (next == 0) break;
        off += next;
      }
      return vm;
    } catch { return -2; }
  }
  // Test hook: one sample over a scripted process table, one "pid ppid created ws name" per line, plus
  // an optional "V bytes" line for the VM's working set (absent: -1, unreadable).
  public static string SampleTable(string table) {
    var parent = new Dictionary<int, int>();
    var name = new Dictionary<int, string>();
    var info = new Dictionary<int, long[]>();
    long vm = -1;
    foreach (var line in table.Split('\n')) {
      var f = line.Trim().Split(new[] { ' ' }, 5);
      if (f.Length == 2 && f[0] == "V") { vm = long.Parse(f[1]); continue; }
      if (f.Length < 5) continue;
      int pid = int.Parse(f[0]);
      parent[pid] = int.Parse(f[1]); name[pid] = f[4];
      info[pid] = new[] { long.Parse(f[2]), long.Parse(f[3]) };
    }
    return Run(parent, name, delegate(int pid, out long created, out long ws, out long cpu) {
      long[] v; created = 0; ws = 0; cpu = 0;
      if (!info.TryGetValue(pid, out v)) return false;
      created = v[0]; ws = v[1]; return true;
    }, vm);
  }
  static string Run(Dictionary<int, int> parent, Dictionary<int, string> name, Reader read, long vm) {
    // A seen pid that is now another process (creation time changed) leaves the tree first; one whose
    // creation time is unchanged stays a member whatever its parent chain now says (its parent's pid
    // may have been reused by a stranger after the parent exited).
    foreach (var pid in new List<int>(seen.Keys)) {
      if (!parent.ContainsKey(pid)) continue;
      long c, w, u;
      if (read(pid, out c, out w, out u) && c != 0 && seen[pid] != 0 && c != seen[pid]) { seen.Remove(pid); cpuSeen.Remove(pid); }
    }
    var memo = new Dictionary<int, int>();
    var sb = new StringBuilder();
    long sum = 0; int count = 0;
    foreach (var pid in parent.Keys) {
      if (Member(pid, parent, memo, 0) != 1) continue;
      long created, ws, cpu;
      if (!read(pid, out created, out ws, out cpu)) continue;
      long known;
      if (!seen.TryGetValue(pid, out known)) {
        if (created != 0 && created < runStartFt) continue; // existed before the run: not its child
        seen[pid] = created;
      }
      sum += ws; count++;
      long before;
      cpuSeen.TryGetValue(pid, out before);
      if (cpu > before) { cpuTotal += cpu - before; cpuSeen[pid] = cpu; }
      sb.Append("M ").Append(pid).Append(' ').Append(ws).Append(' ').Append(name[pid]).Append('\n');
    }
    return "S " + count + " " + sum + "\n" + "V " + vm + "\n" + "U " + cpuTotal / 10000 + "\n" + sb.ToString();
  }
  // 1 in the run's tree, 0 not, -1 the sampler's own subtree.
  static int Member(int pid, Dictionary<int, int> parent, Dictionary<int, int> memo, int depth) {
    int r;
    if (memo.TryGetValue(pid, out r)) return r;
    if (pid == exclude) r = -1;
    else if (pid == root || depth > 64) r = 0;
    else if (seen.ContainsKey(pid)) r = 1; // already in the tree, verified unchanged above
    else {
      int pp;
      if (!parent.TryGetValue(pid, out pp) || pp == pid) r = 0;
      else if (pp == root) r = 1;
      else if (pp == exclude) r = -1;
      else if (seen.ContainsKey(pp) && !parent.ContainsKey(pp)) r = 1; // its parent was in the tree and is gone (detached)
      else if (parent.ContainsKey(pp)) r = Member(pp, parent, memo, depth + 1);
      else r = 0;
    }
    memo[pid] = r;
    return r;
  }
}
`;

const PS_LOOP = [
  "$ErrorActionPreference = 'Stop'",
  "$nl = [char]10",
  "$src = [IO.File]::ReadAllText($env:HL_CS)",
  "$dll = $env:HL_DLL",
  "$sum = \"$dll.sha256\"",
  // Compiled once per machine (one csc) beside a sha256 of the DLL. A racing compiler loses the move and
  // loads the winner's DLL; a DLL that does not match its sum (corrupt, half-written) is rebuilt once,
  // and one that still will not load is compiled in memory for this run: sampling never stays broken.
  "function Build {",
  "  $tmp = \"$dll.$PID.tmp.dll\"",
  "  Add-Type -TypeDefinition $src -OutputAssembly $tmp -OutputType Library",
  "  $h = (Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash",
  "  Remove-Item -LiteralPath $dll, $sum -ErrorAction SilentlyContinue",
  "  try { Move-Item -LiteralPath $tmp -Destination $dll -ErrorAction Stop; [IO.File]::WriteAllText($sum, $h) } catch { Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue }",
  "}",
  "$how = 'cached'",
  "$good = $false",
  "try { $good = (Test-Path -LiteralPath $sum) -and ((Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash -eq [IO.File]::ReadAllText($sum).Trim()) } catch { $good = $false }",
  "if (-not $good) { $how = 'built'; try { Build } catch { } }",
  "try { Add-Type -Path $dll } catch { $how = 'memory'; Add-Type -TypeDefinition $src }",
  "$out = [Console]::Out",
  "$out.Write('L ' + $how + $nl)",
  "[HeavyLockSampler]::Init([int]$env:HL_ROOT, [int]$env:HL_EXCLUDE, [long]$env:HL_START)",
  // Test mode: scripted process tables, one sample each, then exit.
  "if ($env:HL_CHECK) { $out.Write([HeavyLockSampler]::SnapshotCheck()); $out.Flush(); exit 0 }",
  "if ($env:HL_TABLES) {",
  "  foreach ($t in ([IO.File]::ReadAllText($env:HL_TABLES) -split '(?m)^---\\s*$')) { $out.Write('T 0' + $nl + [HeavyLockSampler]::SampleTable($t) + 'E' + $nl) }",
  "  $out.Flush()",
  "  exit 0",
  "}",
  "while ($true) {",
  "  $sw = [Diagnostics.Stopwatch]::StartNew()",
  "  $s = [HeavyLockSampler]::Sample()",
  "  $out.Write('T ' + $sw.ElapsedMilliseconds + $nl + $s + 'E' + $nl)",
  "  $out.Flush()",
  "  Start-Sleep -Milliseconds ([int]$env:HL_INTERVAL)",
  "}"
].join("\n");

/**
 * The cached helper DLL and the C# source beside it, named by the source's hash (so an edit recompiles),
 * in `MCP_HEAVY_LOCK_SAMPLER_CACHE` (a test's scratch dir) or the temp dir.
 */
function helperFiles(env = process.env) {
  const hash = createHash("sha256").update(HELPER_CS).digest("hex").slice(0, 12);
  const dir = env.MCP_HEAVY_LOCK_SAMPLER_CACHE || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, `heavy-lock-sampler-${hash}`);
  const cs = `${base}.cs`;
  if (!fs.existsSync(cs)) {
    const tmp = `${cs}.${String(process.pid)}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, HELPER_CS);
    try {
      fs.renameSync(tmp, cs);
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }
  return { cs, dll: `${base}.dll` };
}

/** Is sampling on for this run, and if not, why not. */
export function samplingOff(env = process.env, platform = process.platform) {
  if (env.MCP_HEAVY_LOCK_SAMPLE === "off") return "MCP_HEAVY_LOCK_SAMPLE=off";
  if (platform !== "win32") return `no sampler on ${platform}`;
  return null;
}

/**
 * Start sampling the tree under `rootPid` (default: this process) in a sampler process. Returns
 * `{ stop() }`; `stop()` ends it and returns the summary (`peakMb`, `peakAt`, `peakTop`, `sampling`).
 */
export function startSampler({ rootPid = process.pid, runStart = Date.now(), env = process.env, out = newSampleFile() } = {}) {
  const intervalMs = sampleIntervalMs(env);
  const off = samplingOff(env);
  if (off !== null) return { stop: () => settlePeak({ ...emptySummary(intervalMs), sampling: { intervalMs, samples: 0, off } }) };
  cleanStaleSamples();
  let child = null;
  try {
    child = spawn(process.execPath, [SELF, "--sample", String(rootPid), String(runStart), out, String(intervalMs)], { stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    child = null;
  }
  return {
    /** Never throws: the run's own exit code is what the caller reports. */
    stop() {
      if (child?.pid !== undefined && isPidAlive(child.pid)) {
        // The whole tree: the node sampler, its PowerShell helper and that one's conhost.
        try {
          if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
          else process.kill(child.pid);
        } catch {
          // already gone
        }
      }
      let summary = null;
      try {
        summary = JSON.parse(fs.readFileSync(out, "utf8"));
      } catch {
        // no sample written yet (a run shorter than the sampler's start-up)
      }
      try {
        fs.rmSync(out, { force: true });
      } catch {
        // left for cleanStaleSamples
      }
      return settlePeak(summary ?? { ...emptySummary(intervalMs), sampling: { intervalMs, samples: 0 } });
    }
  };
}

/**
 * Where this process's sampler writes its summary. Chosen before the lock is taken (H-6b) so the holder's
 * slot can name it: admission reads `currentMb` (the latest sample) from it as the holder's working set.
 */
export function newSampleFile() {
  return path.join(os.tmpdir(), `heavy-lock-sample-${String(process.pid)}-${randomUUID()}.json`);
}

const SAMPLE_FILE = /^heavy-lock-sample-(\d+)-[0-9a-f-]+\.json(\.[0-9a-f-]+\.tmp)?$/;

/** Remove summary files (and their temps) that a sampler of a process now gone left in the temp dir. */
export function cleanStaleSamples(dir = os.tmpdir()) {
  let removed = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = SAMPLE_FILE.exec(name);
      if (m === null || isPidAlive(Number(m[1]))) continue;
      try {
        fs.rmSync(path.join(dir, name), { force: true });
        removed++;
      } catch {
        // next time
      }
    }
  } catch {
    // no temp dir listing: nothing to clean
  }
  return removed;
}

/**
 * Test hook: run the helper over scripted process tables (`pid ppid created ws name` lines, created in
 * FILETIME units, plus an optional `V bytes` VM line), one sample each, its seen-set kept across them.
 * Returns `{ helper, samples: [{count, sumBytes, vmBytes, members}] }`. Windows only.
 */
export function sampleTables(tables, { root, exclude = 0, runStartMs = 0, env = process.env } = {}) {
  const { cs, dll } = helperFiles(env);
  const file = path.join(os.tmpdir(), `heavy-lock-tables-${String(process.pid)}-${randomUUID()}.txt`);
  fs.writeFileSync(file, tables.join("\n---\n"));
  try {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(PS_LOOP, "utf16le").toString("base64")], {
      env: { ...env, HL_CS: cs, HL_DLL: dll, HL_ROOT: String(root), HL_EXCLUDE: String(exclude), HL_START: String(runStartMs), HL_INTERVAL: "100", HL_TABLES: file },
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000
    });
    if (r.status !== 0) throw new Error(`helper exit ${String(r.status)}: ${String(r.stderr)}`);
    const text = r.stdout.replace(/\r/g, "");
    return {
      helper: /^L (\w+)/m.exec(text)?.[1] ?? null,
      samples: text
        .split("E\n")
        .filter((b) => /^S /m.test(b))
        .map((b) => {
          const head = /^S (\d+) (\d+)/m.exec(b);
          const vm = /^V (-?\d+)/m.exec(b);
          return { count: Number(head[1]), sumBytes: Number(head[2]), vmBytes: vm === null ? null : Number(vm[1]), members: [...b.matchAll(/^M (\d+) /gm)].map((m) => Number(m[1])).sort((x, y) => x - y) };
        })
    };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * Test hook: the helper's process snapshot against toolhelp on this machine. Returns `{ vmBytes, common,
 * snapOnly, toolOnly, parentDiff, nameDiff, diffs }`. Windows only.
 */
export function snapshotCheck({ env = process.env } = {}) {
  const { cs, dll } = helperFiles(env);
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(PS_LOOP, "utf16le").toString("base64")], {
    env: { ...env, HL_CS: cs, HL_DLL: dll, HL_ROOT: "0", HL_EXCLUDE: "0", HL_START: "0", HL_INTERVAL: "100", HL_CHECK: "1" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000
  });
  if (r.status !== 0) throw new Error(`helper exit ${String(r.status)}: ${String(r.stderr)}`);
  const text = r.stdout.replace(/\r/g, "");
  const c = /^C (-?\d+) (\d+) (\d+) (\d+) (\d+) (\d+)$/m.exec(text);
  if (c === null) throw new Error(`no check line: ${text.slice(0, 200)}`);
  const [vmBytes, common, snapOnly, toolOnly, parentDiff, nameDiff] = c.slice(1).map(Number);
  return { vmBytes, common, snapOnly, toolOnly, parentDiff, nameDiff, diffs: text.split("\n").filter((l) => /^[PN] /.test(l)) };
}

/** A sampler summary before its first sample. */
export function emptySummary(intervalMs) {
  return {
    peakMb: null,
    peakAt: null,
    peakTop: [],
    peakFrom: null,
    treePeakMb: null,
    containerMb: null,
    containerBaseMb: null,
    containerShared: false,
    soloPeak: null,
    currentMb: null,
    currentAt: null,
    busy: null,
    sampling: { intervalMs: Number(intervalMs), samples: 0, sampleMsAvg: null, sampleMsMax: null, firstSampleAfterMs: null }
  };
}

const MB = 1048576;

/** CPU the tree must use to count as working: less than this over SILENT_MINUTES (heavyLockBudget.mjs), 1 % of
 * a core, looks stuck. An idle tree uses ~1 s in that time (the lock name's keeper polls; measured 28 Dec). */
export const BUSY_CPU_MS = 6_000;

const topOf = (lines) =>
  lines
    .map((line) => /^M (\d+) (\d+) (.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), name: m[3], mb: Math.round(Number(m[2]) / MB) }))
    .sort((x, y) => y.mb - x.mb)
    .slice(0, 3);

/**
 * Fold one helper sample (its "S count bytes", "V bytes", "U cpuMs" and "M pid ws name" lines) into `summary`.
 * Tree = the run's process tree: `peakMb` / `peakAt` / `peakTop` (= `treePeakMb`) while the run lasts.
 * Container = the growth of the WSL2 VM's working set (vmmemWSL) since the run's first readable sample:
 * Docker / Testcontainers memory lives there, outside the tree. A VM that was not running then counts
 * from 0; shrinkage counts as 0. `containerMb` is the largest growth; `soloPeak` the largest tree +
 * growth in one sample, which `settlePeak` makes the run's peak only if no other holder was seen
 * (`others`, holders besides this run at this sample, sets `containerShared`). `currentMb` stays the tree
 * alone: H-6b admission adds it back to free RAM, and the growth is not provably this run's. `busy`
 * = the tree's CPU total and time when it last had used another BUSY_CPU_MS (status reads it). Returns
 * false when the block holds no sample.
 */
export function foldSample(summary, lines, at = new Date(), { others = 0 } = {}) {
  const head = lines.map((l) => /^S (\d+) (\d+)$/.exec(l)).find(Boolean);
  if (!head) return false;
  const vmLine = lines.map((l) => /^V (-?\d+)$/.exec(l)).find(Boolean);
  const vm = vmLine ? Number(vmLine[1]) : -1;
  const sampling = summary.sampling;
  sampling.samples++;
  sampling.treeMax = Math.max(sampling.treeMax ?? 0, Number(head[1]));
  if (others > 0) summary.containerShared = true;
  let growth = 0;
  if (vm >= 0) {
    summary.containerBaseMb ??= Math.round(vm / MB);
    growth = Math.max(0, Math.round(vm / MB) - summary.containerBaseMb);
    summary.containerMb = Math.max(summary.containerMb ?? 0, growth);
  } else {
    sampling.vmUnreadable = (sampling.vmUnreadable ?? 0) + 1;
  }
  const tree = Math.round(Number(head[2]) / MB);
  const iso = at.toISOString();
  // The latest sample: what the run's tree holds now (H-6b admission adds it back to free RAM).
  summary.currentMb = tree;
  summary.currentAt = iso;
  const cpuLine = lines.map((l) => /^U (\d+)$/.exec(l)).find(Boolean);
  if (cpuLine && (summary.busy === null || Number(cpuLine[1]) - summary.busy.cpuMs >= BUSY_CPU_MS)) summary.busy = { at: iso, cpuMs: Number(cpuLine[1]) };
  if (summary.peakMb === null || tree > summary.peakMb) {
    summary.peakMb = tree;
    summary.treePeakMb = tree;
    summary.peakAt = iso;
    summary.peakTop = topOf(lines);
    summary.peakFrom = "tree";
  }
  if (summary.soloPeak === null || tree + growth > summary.soloPeak.mb) summary.soloPeak = { mb: tree + growth, at: iso, growthMb: growth, top: topOf(lines) };
  return true;
}

/**
 * The run's record from its sampler summary (owner, 10 Nov: "Chỉ tính khi chạy một mình"): the VM growth
 * is folded into `peakMb` only when this run was the sole holder at every sample; with any other holder
 * seen, `peakMb` stays the tree's and the growth is only recorded (`containerMb`, `containerShared:
 * true`). When folded, `peakTop` carries a `{pid: null, name: "vmmemWSL growth", mb}` entry beside the
 * tree's top three, so a peak that is mostly VM growth says so. `peakFrom` names which peak it is.
 */
export function settlePeak(summary) {
  const { soloPeak, busy: _busy, ...rest } = summary;
  if (soloPeak === null || soloPeak === undefined || rest.containerShared === true || !(soloPeak.mb > (rest.peakMb ?? -1))) return rest;
  const vmEntry = { pid: null, name: "vmmemWSL growth", mb: soloPeak.growthMb };
  return { ...rest, peakMb: soloPeak.mb, peakAt: soloPeak.at, peakTop: [...soloPeak.top, vmEntry].sort((x, y) => y.mb - x.mb), peakFrom: "tree+container" };
}

/**
 * How many runs besides `rootPid` hold the lock now: slots (`<lock>.holders/*.json`) whose pid lives. A
 * holder of a version without slots is not seen; a slot left by a dead pid is not counted.
 */
export function otherHolders(holdersDir, rootPid) {
  let n = 0;
  try {
    for (const name of fs.readdirSync(holdersDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const pid = Number(JSON.parse(fs.readFileSync(path.join(holdersDir, name), "utf8")).pid);
        if (pid !== Number(rootPid) && isPidAlive(pid)) n++;
      } catch {
        // torn or being removed
      }
    }
  } catch {
    // no holders dir: nobody else
  }
  return n;
}

/** The sampler process: drive the PowerShell helper, keep the peak, rewrite the summary file after each sample. */
async function runSampler([rootPid, runStart, out, intervalMs]) {
  const { cs, dll } = helperFiles();
  const summary = emptySummary(intervalMs);
  const holdersDir = heavyLockHoldersDir(heavyLockPath(process.env));
  const write = () => {
    const tmp = `${out}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(summary));
    fs.renameSync(tmp, out);
  };
  const encoded = Buffer.from(PS_LOOP, "utf16le").toString("base64");
  const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
    env: { ...process.env, HL_CS: cs, HL_DLL: dll, HL_ROOT: rootPid, HL_EXCLUDE: String(process.pid), HL_START: runStart, HL_INTERVAL: intervalMs },
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true
  });
  summary.sampling.helperPid = ps.pid ?? null;
  let buffer = "";
  let totalMs = 0;
  ps.stdout.setEncoding("utf8");
  ps.stdout.on("data", (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("E\n")) !== -1) {
      const block = buffer.slice(0, end).replace(/\r/g, "").split("\n");
      buffer = buffer.slice(end + 2);
      // The helper says once how it loaded: cached DLL, rebuilt, or compiled in memory.
      if (/^L \w+/.test(block[0] ?? "")) summary.sampling.helper = block.shift().slice(2);
      const took = Number(/^T (\d+)/.exec(block[0] ?? "")?.[1]);
      if (!foldSample(summary, block.slice(1), new Date(), { others: otherHolders(holdersDir, rootPid) })) continue;
      const sampling = summary.sampling;
      if (Number.isFinite(took)) {
        totalMs += took;
        sampling.sampleMsAvg = Math.round((totalMs / sampling.samples) * 10) / 10;
        sampling.sampleMsMax = Math.max(sampling.sampleMsMax ?? 0, took);
      }
      sampling.firstSampleAfterMs ??= Date.now() - Number(runStart);
      try {
        write();
      } catch {
        // the next sample writes it again
      }
    }
  });
  // The run is over when its root is: stop with it (the CLI also ends this process).
  const timer = setInterval(() => {
    if (!isPidAlive(Number(rootPid))) {
      ps.kill();
      process.exit(0);
    }
  }, 500);
  ps.on("exit", () => {
    clearInterval(timer);
    process.exit(0);
  });
}

const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[2] === "--sample" && same(path.resolve(process.argv[1] ?? ""), SELF)) await runSampler(process.argv.slice(3));
