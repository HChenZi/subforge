/**
 * Automatic GPU layer & MoE expert offload calculator for llama-server.
 * Computes optimal `-ngl`, `--n-cpu-moe`, `-c`, `-t`, and compatibility tier
 * from model metadata and probed GPU VRAM (or Apple Silicon unified memory).
 */

export function evaluateModelCompatibility(modelEntry, hardware) {
  const req = modelEntry?.requirements || {};
  const gpu = hardware?.primaryGpu || null;
  const totalVram = gpu?.totalVramGB || 0;
  const freeVram = gpu?.freeVramGB || totalVram * 0.85;
  const ram = hardware?.totalRamGB || 8;
  const isUnified = Boolean(gpu?.unifiedMemory);

  const nonMoeGiB = req.nonMoeGiB || (modelEntry.sizeBytes || 0) / (1024 ** 3);
  const kvGiB = req.kv32kGiB || 1.0;
  const safetyMargin = isUnified ? 2.0 : 1.5;
  const computeOverhead = 0.65;
  const budgetVram = Math.max(0, freeVram - safetyMargin);

  if (req.moe) {
    const layers = req.layers || 48;
    const moePerLayer = req.moePerLayerGiB || 0.35;
    const fullVramNeed = nonMoeGiB + layers * moePerLayer + kvGiB + computeOverhead;

    if (budgetVram >= fullVramNeed) {
      return {
        tier: 'optimal',
        badge: 'green',
        ngl: 99,
        nCpuMoe: 0,
        ctx: modelEntry.runtime?.ctx || 32768,
        estimatedVramGiB: Number(fullVramNeed.toFixed(2)),
        reason: 'Fits fully in GPU memory',
      };
    }

    const baseNeed = nonMoeGiB + kvGiB + computeOverhead;
    const totalModelGiB = (modelEntry.sizeBytes || 0) / (1024 ** 3);
    if (budgetVram >= baseNeed && ram >= (req.minRamGB || totalModelGiB + 8)) {
      const gpuMoeLayers = Math.max(
        0,
        Math.min(layers, Math.floor((budgetVram - baseNeed) / moePerLayer))
      );
      const nCpuMoe = Math.max(0, layers - gpuMoeLayers);
      const estVram = baseNeed + gpuMoeLayers * moePerLayer;
      return {
        tier: 'hybrid',
        badge: 'yellow',
        ngl: 99,
        nCpuMoe,
        ctx: modelEntry.runtime?.ctx || 32768,
        estimatedVramGiB: Number(estVram.toFixed(2)),
        reason: `Hybrid GPU+RAM (${nCpuMoe}/${layers} MoE layers on CPU)`,
      };
    }

    return {
      tier: 'insufficient',
      badge: 'red',
      ngl: 0,
      nCpuMoe: layers,
      ctx: 8192,
      estimatedVramGiB: 0,
      reason: `Needs >=${req.minVramGB || 8} GB VRAM and >=${req.minRamGB || 32} GB RAM`,
    };
  }

  // Dense model
  const fullNeed = nonMoeGiB + kvGiB + computeOverhead;
  if (budgetVram >= fullNeed) {
    return {
      tier: 'optimal',
      badge: 'green',
      ngl: 99,
      nCpuMoe: 0,
      ctx: modelEntry.runtime?.ctx || 16384,
      estimatedVramGiB: Number(fullNeed.toFixed(2)),
      reason: 'Fits fully in GPU VRAM',
    };
  }

  if (budgetVram >= 1.5 && req.layers) {
    const perLayer = nonMoeGiB / req.layers;
    const ngl = Math.max(1, Math.min(req.layers, Math.floor((budgetVram - kvGiB - 0.5) / perLayer)));
    return {
      tier: 'hybrid',
      badge: 'yellow',
      ngl,
      nCpuMoe: 0,
      ctx: Math.min(8192, modelEntry.runtime?.ctx || 8192),
      estimatedVramGiB: Number((ngl * perLayer + kvGiB + 0.5).toFixed(2)),
      reason: `Partial GPU offload (${ngl}/${req.layers} layers)`,
    };
  }

  if (ram >= Math.max(8, nonMoeGiB + 4)) {
    return {
      tier: 'cpu',
      badge: 'yellow',
      ngl: 0,
      nCpuMoe: 0,
      ctx: Math.min(8192, modelEntry.runtime?.ctx || 8192),
      estimatedVramGiB: 0,
      reason: 'CPU inference mode',
    };
  }

  return {
    tier: 'insufficient',
    badge: 'red',
    ngl: 0,
    nCpuMoe: 0,
    ctx: 4096,
    estimatedVramGiB: 0,
    reason: `Insufficient memory (${ram} GB RAM)`,
  };
}

export function buildLlamaServerArgs(modelEntry, modelPath, hardware, opts = {}) {
  const compat = evaluateModelCompatibility(modelEntry, hardware);
  const port = opts.port || 8084;
  const host = opts.host || '127.0.0.1';
  const threads = opts.threads || Math.max(2, Math.min(8, Math.floor((hardware?.cpuThreads || 8) / 2)));
  const parallel = opts.parallel || modelEntry.runtime?.parallel || 1;
  const ctx = opts.ctx || compat.ctx || 16384;
  const alias = modelEntry.runtime?.alias || modelEntry.id;

  const args = [
    '-m', modelPath,
    '-ngl', String(compat.ngl),
    '-c', String(ctx),
    '-np', String(parallel),
    '-b', '1024',
    '-ub', '256',
    '-t', String(threads),
    '-tb', String(threads),
    '--flash-attn', 'on',
    '--cache-type-k', 'q8_0',
    '--cache-type-v', 'q8_0',
    '--no-context-shift',
    '--jinja',
    '--alias', alias,
    '--host', host,
    '--port', String(port),
    '--metrics',
  ];

  if (hardware?.primaryGpu?.id && hardware.primaryGpu.source === 'llama-server' && compat.ngl > 0) {
    args.push('-dev', hardware.primaryGpu.id);
  }
  if (modelEntry.requirements?.moe && compat.nCpuMoe > 0) {
    args.push('--n-cpu-moe', String(compat.nCpuMoe));
  }
  if (modelEntry.family === 'hy-mt3') {
    args.push('--temp', '0.2', '--top-p', '0.6', '--top-k', '20', '--min-p', '0', '--repeat-penalty', '1.05');
  }

  return { args, compat, alias };
}
