/**
 * What this machine has, reported when it pairs: CPU, memory, and any NVIDIA or Apple Silicon GPU.
 * Every tool is optional: a missing or slow nvidia-smi / sysctl / system_profiler is skipped, never an error.
 */
import { execFile } from 'node:child_process';
import { arch, cpus, platform as osPlatform, totalmem } from 'node:os';

export type Gpu = { vendor: 'nvidia' | 'apple'; name: string; memoryBytes?: number; cores?: number; unifiedMemory?: boolean };
export type Hardware = {
  platform: string;
  arch: string;
  cpu: { model: string; cores: number };
  memoryBytes: number;
  gpus: Gpu[];
};

/** Runs a program (never a shell) and returns its stdout, or null if it is missing, fails or is too slow. */
export type Exec = (cmd: string, args: string[], timeoutMs: number) => Promise<string | null>;

export const defaultExec: Exec = (cmd, args, timeoutMs) =>
  new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) =>
        resolve(err ? null : String(stdout)),
      );
    } catch {
      resolve(null);
    }
  });

const MIB = 1024 * 1024;

/** `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader` → "NVIDIA GeForce RTX 4090, 24564 MiB" per line. */
export function parseNvidiaSmi(out: string): Gpu[] {
  const gpus: Gpu[] = [];
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const i = t.lastIndexOf(',');
    const name = (i > 0 ? t.slice(0, i) : t).trim();
    const mem = i > 0 ? /([\d.]+)\s*MiB/i.exec(t.slice(i + 1)) : null;
    if (name) gpus.push({ vendor: 'nvidia', name, ...(mem ? { memoryBytes: Math.round(Number(mem[1]) * MIB) } : {}) });
  }
  return gpus;
}

/** `system_profiler SPDisplaysDataType -json`: keep Apple GPUs (Apple Silicon), with their core count. */
export function parseSystemProfiler(out: string): Gpu[] {
  try {
    const j = JSON.parse(out) as { SPDisplaysDataType?: { sppci_model?: string; sppci_cores?: string; spdisplays_vendor?: string }[] };
    return (j.SPDisplaysDataType ?? [])
      .filter((d) => typeof d.sppci_model === 'string' && /apple/i.test(`${d.sppci_model} ${d.spdisplays_vendor ?? ''}`))
      .map((d) => {
        const cores = Number.parseInt(String(d.sppci_cores ?? ''), 10);
        return { vendor: 'apple' as const, name: String(d.sppci_model), unifiedMemory: true, ...(Number.isFinite(cores) && cores > 0 ? { cores } : {}) };
      });
  } catch {
    return [];
  }
}

export async function detectHardware(exec: Exec = defaultExec, platform: string = osPlatform()): Promise<Hardware> {
  const cs = cpus();
  const hw: Hardware = {
    platform,
    arch: arch(),
    cpu: { model: (cs[0]?.model ?? 'unknown').trim(), cores: cs.length },
    memoryBytes: totalmem(),
    gpus: [],
  };
  if (platform === 'darwin') {
    const s = await exec('sysctl', ['-n', 'machdep.cpu.brand_string', 'hw.memsize'], 3000);
    if (s) {
      const [brand, mem] = s.split(/\r?\n/).map((l) => l.trim());
      if (brand) hw.cpu.model = brand;
      const m = Number(mem);
      if (Number.isSafeInteger(m) && m > 0) hw.memoryBytes = m;
    }
    const sp = await exec('system_profiler', ['SPDisplaysDataType', '-json'], 5000);
    if (sp) hw.gpus.push(...parseSystemProfiler(sp));
  } else {
    const n = await exec('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader'], 5000);
    if (n) hw.gpus.push(...parseNvidiaSmi(n));
  }
  return hw;
}

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(b >= 10 * 1024 ** 3 ? 0 : 1)} GB`;

export const describeHardware = (h: Hardware) =>
  [
    `${h.cpu.model}, ${h.cpu.cores} cores, ${gb(h.memoryBytes)} RAM`,
    ...h.gpus.map((g) => `GPU: ${g.name}${g.cores ? ` (${g.cores} cores)` : ''}${g.memoryBytes ? `, ${gb(g.memoryBytes)}` : g.unifiedMemory ? ', shares RAM' : ''}`),
  ].join('\n');
