import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Cross-platform zero-WMI hardware probe (Windows / macOS / Linux).
 * Detects CPU threads, total/free RAM, discrete GPU VRAM or Apple Silicon unified memory,
 * and recommends the best inference backend and starter preset.
 */

function classifyVendor(name = '') {
  const s = String(name).toLowerCase();
  if (s.includes('nvidia') || s.includes('geforce') || s.includes('rtx') || s.includes('gtx') || s.includes('quadro')) {
    return 'nvidia';
  }
  if (s.includes('intel') || s.includes('arc') || s.includes('iris') || s.includes('uhd')) {
    return 'intel';
  }
  if (s.includes('amd') || s.includes('radeon') || s.includes('rx ')) {
    return 'amd';
  }
  if (s.includes('apple') || s.includes('m1') || s.includes('m2') || s.includes('m3') || s.includes('m4')) {
    return 'apple';
  }
  return 'unknown';
}

export function parseLlamaListDevices(output) {
  const devices = [];
  const lines = String(output || '').split(/\r?\n/);
  // Example: "  SYCL0: Intel(R) Arc(TM) B580 Graphics (12118 MiB, 9433 MiB free)"
  // Example: "  Vulkan0: NVIDIA GeForce RTX 4070 (12288 MiB, 11000 MiB free)"
  const re = /^\s*([A-Za-z]+\d+):\s*(.+?)\s*\((\d+)\s*MiB(?:,\s*(\d+)\s*MiB\s*free)?\)/i;
  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const id = m[1];
    const name = m[2].trim();
    const totalMiB = Number(m[3]) || 0;
    const freeMiB = m[4] ? Number(m[4]) : Math.round(totalMiB * 0.85);
    const idLower = id.toLowerCase();
    const backend = idLower.startsWith('cuda')
      ? 'cuda'
      : idLower.startsWith('sycl')
        ? 'sycl'
        : idLower.startsWith('vulkan')
          ? 'vulkan'
          : idLower.startsWith('mtl') || idLower.startsWith('metal')
            ? 'metal'
            : idLower.startsWith('rocm') || idLower.startsWith('hip')
              ? 'rocm'
              : 'vulkan';

    devices.push({
      id,
      name,
      vendor: classifyVendor(name),
      backend,
      totalVramGB: Number((totalMiB / 1024).toFixed(2)),
      freeVramGB: Number((freeMiB / 1024).toFixed(2)),
      unifiedMemory: backend === 'metal',
      source: 'llama-server',
    });
  }
  return devices;
}

async function probeNvidiaSmi() {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=index,name,memory.total,memory.free', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 4000 }
    );
    const devices = [];
    for (const line of stdout.split(/\r?\n/)) {
      const parts = line.split(',').map((s) => s.trim());
      if (parts.length < 4) continue;
      const totalMiB = Number(parts[2]) || 0;
      const freeMiB = Number(parts[3]) || 0;
      devices.push({
        id: `CUDA${parts[0]}`,
        name: parts[1],
        vendor: 'nvidia',
        backend: 'cuda',
        totalVramGB: Number((totalMiB / 1024).toFixed(2)),
        freeVramGB: Number((freeMiB / 1024).toFixed(2)),
        unifiedMemory: false,
        source: 'nvidia-smi',
      });
    }
    return devices;
  } catch {
    return [];
  }
}

async function probeWindowsRegistryGpus() {
  if (process.platform !== 'win32') return [];
  const key = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';
  try {
    const { stdout } = await execFileAsync('reg', ['query', key, '/s'], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const blocks = stdout.split(/\r?\n\r?\n/);
    const devices = [];
    for (const blk of blocks) {
      if (!/\\00\d\d\b/.test(blk)) continue;
      const descM = blk.match(/DriverDesc\s+REG_SZ\s+(.+)/i);
      if (!descM) continue;
      const name = descM[1].trim();
      if (/virtual|remote|basic display|idd|oray|todesk|mumu|parsec|sunshine/i.test(name)) {
        continue;
      }
      let vramBytes = 0;
      const qwM = blk.match(/HardwareInformation\.qwMemorySize\s+REG_(?:QWORD|BINARY)\s+0x([0-9a-f]+)/i);
      if (qwM) {
        vramBytes = parseInt(qwM[1], 16);
      } else {
        const dwM = blk.match(/HardwareInformation\.MemorySize\s+REG_DWORD\s+0x([0-9a-f]+)/i);
        if (dwM) vramBytes = parseInt(dwM[1], 16);
      }
      const totalVramGB = Number((vramBytes / (1024 ** 3)).toFixed(2));
      const vendor = classifyVendor(name);
      devices.push({
        id: `Vulkan${devices.length}`,
        name,
        vendor,
        backend: vendor === 'nvidia' ? 'cuda' : 'vulkan',
        totalVramGB,
        freeVramGB: Number((totalVramGB * 0.82).toFixed(2)),
        unifiedMemory: false,
        source: 'win-registry',
      });
    }
    return devices.sort((a, b) => b.totalVramGB - a.totalVramGB);
  } catch {
    return [];
  }
}

async function probeMacOsMetal(totalRamGB) {
  if (process.platform !== 'darwin') return [];
  let brand = 'Apple Silicon GPU';
  try {
    const { stdout } = await execFileAsync('sysctl', ['-n', 'machdep.cpu.brand_string'], { timeout: 3000 });
    brand = stdout.trim() || brand;
  } catch { /* ignore */ }

  if (process.arch === 'arm64') {
    const budgetGB = Number((totalRamGB * 0.72).toFixed(2));
    return [
      {
        id: 'MTL0',
        name: `${brand} (Unified Memory)`,
        vendor: 'apple',
        backend: 'metal',
        totalVramGB: budgetGB,
        freeVramGB: Number((budgetGB * 0.88).toFixed(2)),
        unifiedMemory: true,
        source: 'macos-metal',
      },
    ];
  }
  return [];
}

async function probeLinuxDrm() {
  if (process.platform !== 'linux') return [];
  const devices = [];
  try {
    const entries = fs.readdirSync('/sys/class/drm').filter((d) => /^card\d+$/.test(d));
    for (const card of entries) {
      const devDir = `/sys/class/drm/${card}/device`;
      const vendorPath = `${devDir}/vendor`;
      if (!fs.existsSync(vendorPath)) continue;
      const vendorHex = fs.readFileSync(vendorPath, 'utf8').trim().toLowerCase();
      const vendor =
        vendorHex === '0x10de' ? 'nvidia' : vendorHex === '0x1002' ? 'amd' : vendorHex === '0x8086' ? 'intel' : 'unknown';
      const vramPath = `${devDir}/mem_info_vram_total`;
      let totalVramGB = 0;
      if (fs.existsSync(vramPath)) {
        totalVramGB = Number((Number(fs.readFileSync(vramPath, 'utf8').trim()) / (1024 ** 3)).toFixed(2));
      }
      devices.push({
        id: `Vulkan${devices.length}`,
        name: `${vendor.toUpperCase()} GPU (${card})`,
        vendor,
        backend: vendor === 'nvidia' ? 'cuda' : 'vulkan',
        totalVramGB,
        freeVramGB: Number((totalVramGB * 0.85).toFixed(2)),
        unifiedMemory: false,
        source: 'linux-drm',
      });
    }
  } catch { /* ignore */ }
  return devices.sort((a, b) => b.totalVramGB - a.totalVramGB);
}

export function recommendPresetForHardware(hw) {
  const topGpu = hw.gpus?.[0] || null;
  const vram = topGpu?.totalVramGB || 0;
  const ram = hw.totalRamGB || 0;

  if (vram >= 8 && (ram >= 28 || topGpu?.unifiedMemory && vram >= 20)) {
    return 'pro-narrative';
  }
  if (vram >= 7.5 && ram >= 14) {
    return 'balanced-8g';
  }
  return 'fast-low-vram';
}

export function recommendEngineBackend(hw) {
  if (hw.platform === 'darwin' && hw.arch === 'arm64') return 'metal';
  const topGpu = hw.gpus?.[0];
  if (!topGpu || topGpu.totalVramGB < 2) return 'cpu';
  if (topGpu.backend === 'sycl') return 'sycl';
  if (topGpu.vendor === 'nvidia') return 'cuda';
  return 'vulkan';
}

export async function probeHardware(opts = {}) {
  const cpus = os.cpus() || [];
  const totalRamGB = Number((os.totalmem() / (1024 ** 3)).toFixed(1));
  const freeRamGB = Number((os.freemem() / (1024 ** 3)).toFixed(1));

  let gpus = [];

  if (opts.llamaServerExe && fs.existsSync(opts.llamaServerExe)) {
    try {
      const { stdout, stderr } = await execFileAsync(opts.llamaServerExe, ['--list-devices'], {
        windowsHide: true,
        timeout: 6000,
      });
      gpus = parseLlamaListDevices(`${stdout}\n${stderr}`);
    } catch { /* fallback below */ }
  }

  if (gpus.length === 0) {
    gpus = await probeNvidiaSmi();
  }
  if (gpus.length === 0 && process.platform === 'darwin') {
    gpus = await probeMacOsMetal(totalRamGB);
  }
  if (gpus.length === 0 && process.platform === 'win32') {
    gpus = await probeWindowsRegistryGpus();
  }
  if (gpus.length === 0 && process.platform === 'linux') {
    gpus = await probeLinuxDrm();
  }

  // Sort discrete GPUs with highest VRAM first
  gpus.sort((a, b) => b.totalVramGB - a.totalVramGB);

  const hw = {
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpus[0]?.model?.trim() || 'Unknown CPU',
    cpuThreads: cpus.length || 4,
    totalRamGB,
    freeRamGB,
    gpus,
    primaryGpu: gpus[0] || null,
  };

  hw.recommendedBackend = recommendEngineBackend(hw);
  hw.recommendedPreset = recommendPresetForHardware(hw);
  return hw;
}
