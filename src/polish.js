/**
 * Targeted Polysemy & Spoken-CLI Semantic Polisher (`subforge polish`)
 *
 * Scans completed subtitle episodes for spoken CLI dictations, literal 1.8B/2B MT
 * mistranslations of technical polysemes (`free`, `image`, `port`, `traffic`, `library`,
 * `volume`, `pool`, `token`, `A record`, etc.), and QC-flagged cues, then re-translates
 * ONLY those cues in contextual windows via an OpenAI-compatible LLM.
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildEpisodeStem, loadJson, atomicWriteFileSync } from './config.js';
import { evaluateCueTranslation } from './qc.js';
import { parseSrt, buildSrtFiles } from './srt.js';
import { buildSubtitleFilenames } from './languages/index.js';
import {
  loadEpisodeTopicContext,
  resolveActiveLlmEndpoint,
  translateTargetWindowWithLlm,
} from './context-translator.js';

const SPOKEN_CLI_PATTERNS = [
  { reason: 'spoken-cli-flag', re: /\b(?:dash|hyphen|minus)\s+[a-z0-9]\b/i },
  { reason: 'spoken-cli-dash', re: /\b[a-z]{2,}-\s+[a-z0-9]\b/i },
  { reason: 'spoken-vim-cmd', re: /\b(?:escape\s+)?colon\s*[wq!x]+\b/i },
  { reason: 'spoken-unix-path', re: /\bslash\s+(?:etc|var|usr|home|opt|tmp|dev|bin|sbin|root|proc|sys|mnt)\b/i },
  { reason: 'spoken-file-ext', re: /\bdot\s+(?:py|js|ts|sh|json|yaml|yml|conf|cfg|ini|env|service|timer|socket|sql|xml|jar|war)\b/i },
  {
    reason: 'spoken-shell-cmd',
    re: /\b(?:do|run|type|execute|use|using)\s+(?:free|top|head|tail|cat|man|touch|less|more|kill|find|mount|umount|watch|alias|grep|awk|sed|cut|tr|wc|du|df|ps|cp|mv|rm|ln|su|id|who|last|ss|nc|dig|curl|wget|vi|vim|nano|tar|gzip|chmod|chown|fdisk|lsblk|mkswap|swapon)\b/i,
  },
  {
    reason: 'named-shell-cmd',
    re: /\b(?:free|top|head|tail|cat|man|touch|less|more|kill|find|mount|watch|alias|cp|mv|rm|ln|tar|ps|du|df)\s+(?:command|utility|tool|-[a-z0-9]|\b[mhgla]\b)/i,
  },
  { reason: 'spoken-python-import', re: /\b(?:from\s+[a-z_]+\s+)?import\s+[a-z_]+(?:\s+[a-z_]+)?\b/i },
  { reason: 'dockerfile-directive', re: /\bdirective\s+(?:from|run|cmd|copy|add|env|arg|expose|workdir|entrypoint|volume|user)\b/i },
];

export function detectCuePolishReasons(srcRaw, tgtRaw, qcStatus, episodeTitle = '', glossary = {}, langOpts = {}) {
  const reasons = [];
  const en = String(srcRaw || '').trim();
  const zh = String(tgtRaw || '').trim();
  const titleLower = String(episodeTitle || '').toLowerCase();
  const sourceLang = langOpts.sourceLang || 'en';
  const targetLang = langOpts.targetLang || 'zh-CN';

  const qcCheck = evaluateCueTranslation(zh, en, glossary, { sourceLang, targetLang });
  if (qcStatus !== 'valid' || qcCheck.status !== 'valid') {
    reasons.push(`qc-${qcStatus !== 'valid' ? qcStatus : qcCheck.status}`);
  }

  for (const rule of SPOKEN_CLI_PATTERNS) {
    if (rule.re.test(en)) {
      reasons.push(rule.reason);
      break;
    }
  }

  if (targetLang !== 'zh-CN' && targetLang !== 'zh-TW') {
    return reasons;
  }

  if (/\bfree\b/i.test(en) && !/\bfeel\s+free\b/i.test(en) && /自由/.test(zh)) {
    reasons.push('polysemy:free->自由');
  }
  if (/\bfree\b/i.test(en) && /免费/.test(zh) && /(?:swap|partition|memory|ram|space|disk|sector|block|fdisk|inode)/i.test(`${titleLower} ${en}`)) {
    reasons.push('polysemy:free(memory/disk)->免费');
  }
  if (/\bimages?\b/i.test(en) && /图片|图像|影像/.test(zh) && /(?:docker|container|kubernetes|k8s|pod|virtualbox|vm|iso|centos|ubuntu|linux|ami|ecr|dockerfile|base\s+image|custom\s+image)/i.test(`${titleLower} ${en}`)) {
    reasons.push('polysemy:image(container/os)->图片');
  }
  if (/\bports?\b/i.test(en) && /港口/.test(zh)) {
    reasons.push('polysemy:port->港口');
  }
  if (/\btraffic\b/i.test(en) && /交通/.test(zh) && !/\b(?:vehicle|car|road|highway|street|driving|flight)\b/i.test(en)) {
    reasons.push('polysemy:traffic->交通');
  }
  if (/\blibrar(?:y|ies)\b/i.test(en) && /图书馆/.test(zh)) {
    reasons.push('polysemy:library->图书馆');
  }
  if (/\bvolumes?\b/i.test(en) && /音量|体积|册/.test(zh)) {
    reasons.push('polysemy:volume->音量');
  }
  if (/\bpools?\b/i.test(en) && /泳池|水池/.test(zh)) {
    reasons.push('polysemy:pool->泳池');
  }
  if (/\bbuckets?\b/i.test(en) && /水桶|铁桶/.test(zh)) {
    reasons.push('polysemy:bucket->水桶');
  }
  if (/\bbranch(?:es)?\b/i.test(en) && /树枝/.test(zh)) {
    reasons.push('polysemy:branch->树枝');
  }
  if (/\bshell\b/i.test(en) && /贝壳|外壳/.test(zh)) {
    reasons.push('polysemy:shell->贝壳/外壳');
  }
  if (/\bpipes?\b/i.test(en) && /水管|烟斗/.test(zh)) {
    reasons.push('polysemy:pipe->水管');
  }
  if (/\bdrivers?\b/i.test(en) && /司机|驾驶员/.test(zh) && !/\b(?:bus|car|taxi|uber|rider|vehicle|truck)\b/i.test(en)) {
    reasons.push('polysemy:driver->司机');
  }
  if (/\bdaemons?\b/i.test(en) && /恶魔|魔鬼/.test(zh)) reasons.push('polysemy:daemon->恶魔');
  if (/\bpods?\b/i.test(en) && /豆荚/.test(zh)) reasons.push('polysemy:pod->豆荚');
  if (/\bscrap(?:e|ing|es)\b/i.test(en) && /刮|擦/.test(zh)) reasons.push('polysemy:scrape->刮擦');
  if (/\bkeys?\b/i.test(en) && /钥匙/.test(zh) && !/\b(?:house|car|door|lock)\b/i.test(en)) reasons.push('polysemy:key->钥匙');
  if (/\btables?\b/i.test(en) && /桌子|餐桌/.test(zh) && /(?:database|sql|dynamodb|route|routing|partition|iptables)/i.test(`${titleLower} ${en}`)) {
    reasons.push('polysemy:table->桌子');
  }
  if (/\btokens?\b/i.test(en) && /令牌/.test(zh) && !/\b(?:access|auth|bearer|jwt|session|security|login|github|gitlab|api\s+token)\b/i.test(en) && /(?:llm|gpt|claude|openai|anthropic|ai|model|context|prompt|million)/i.test(`${titleLower} ${en}`)) {
    reasons.push('polysemy:llm-token->令牌');
  }
  if (/\ba\s+records?\b/i.test(en) && /cname|dns|domain|route\s*53/i.test(`${titleLower} ${en}`) && /[一1][个条]记录/.test(zh)) {
    reasons.push('polysemy:dns-A-record');
  }
  if (/\bman\b/i.test(en) && /男人|男士|男子/.test(zh) && /linux|man\s+page|command|manual/i.test(`${titleLower} ${en}`)) {
    reasons.push('polysemy:man->男人');
  }
  if (/\b(?:out\s+of\s+the\s+box|under\s+the\s+hood|on\s+the\s+fly)\b/i.test(en) && /盒子|引擎盖|飞行/.test(zh)) {
    reasons.push('idiom-literal');
  }

  return reasons;
}

export function groupIndicesIntoBatches(sortedIndices, maxTargetsPerBatch = 14, maxSpanGap = 8) {
  if (!sortedIndices.length) return [];
  const groups = [];
  let cur = [sortedIndices[0]];

  for (let i = 1; i < sortedIndices.length; i++) {
    const idx = sortedIndices[i];
    const prev = cur[cur.length - 1];
    if (cur.length < maxTargetsPerBatch && idx - prev <= maxSpanGap) {
      cur.push(idx);
    } else {
      groups.push(cur);
      cur = [idx];
    }
  }
  groups.push(cur);
  return groups;
}

export async function polishLibraryWithLlm(cfg, opts = {}) {
  const {
    dryRun = false,
    force = false,
    limit = 0,
    episodeFilter = '',
    logger = console,
  } = opts;

  const polishVer = cfg.polish?.polishVersion || '1.0-llm';
  const maxPerBatch = cfg.polish?.maxTargetsPerBatch || 14;

  const dirs = fs
    .readdirSync(cfg.mediaRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
    .map((d) => d.name)
    .sort();

  const plan = [];
  let totalTargetCues = 0;
  const reasonCounts = {};

  const sourceLang = cfg.sourceLang || 'en';
  const targetLang = cfg.targetLang || 'zh-CN';

  for (const name of dirs) {
    if (episodeFilter && !name.toLowerCase().includes(episodeFilter.toLowerCase())) continue;

    const epDir = path.join(cfg.mediaRoot, name);
    const files = buildSubtitleFilenames(epDir, name, sourceLang, targetLang, false);
    const qcPath = files.qcPath;
    if (!fs.existsSync(qcPath)) continue;

    const qcObj = loadJson(qcPath);
    if (!force && qcObj.polishedVersion === polishVer) continue;

    const epSourceLang = qcObj.sourceLang || sourceLang;
    const epTargetLang = qcObj.targetLang || targetLang;
    const topic = loadEpisodeTopicContext(epDir, name);
    const details = qcObj.segments_detail || [];
    const hitIndices = [];
    const hitReasons = [];

    for (let i = 0; i < details.length; i++) {
      const seg = details[i];
      const srcTxt = seg.src ?? seg.en ?? '';
      const tgtTxt = seg.tgt ?? seg.zh ?? '';
      const reasons = detectCuePolishReasons(srcTxt, tgtTxt, seg.status, topic.title, cfg.glossary, {
        sourceLang: epSourceLang,
        targetLang: epTargetLang,
      });
      if (reasons.length > 0) {
        hitIndices.push(i);
        hitReasons.push({ index: i, reasons, src: srcTxt, oldTgt: tgtTxt, en: srcTxt, oldZh: tgtTxt });
        for (const r of reasons) reasonCounts[r] = (reasonCounts[r] || 0) + 1;
      }
    }

    if (hitIndices.length > 0) {
      const batches = groupIndicesIntoBatches(hitIndices, maxPerBatch);
      plan.push({ name, epDir, files, qcPath, qcObj, epSourceLang, epTargetLang, topic, hitIndices, hitReasons, batches });
      totalTargetCues += hitIndices.length;
    }
  }

  const targetEpisodes = limit > 0 ? plan.slice(0, limit) : plan;
  const totalBatches = targetEpisodes.reduce((s, e) => s + e.batches.length, 0);

  logger.log(
    `[polish] Matched ${totalTargetCues} cues across ${plan.length} episodes (${totalBatches} LLM batch requests scheduled).`
  );
  logger.log(`[polish] Trigger breakdown: ${JSON.stringify(reasonCounts)}`);

  if (dryRun || targetEpisodes.length === 0) {
    for (const ep of targetEpisodes.slice(0, 25)) {
      const sampleReason = ep.hitReasons[0];
      logger.log(
        `  - ${ep.name}: ${ep.hitIndices.length} cue(s) in ${ep.batches.length} batch(es) | e.g. #${sampleReason.index} [${sampleReason.reasons.join(',')}] "${sampleReason.oldZh}"`
      );
    }
    if (targetEpisodes.length > 25) {
      logger.log(`  ... and ${targetEpisodes.length - 25} more episodes.`);
    }
    return { dryRun: true, episodes: targetEpisodes.length, totalTargetCues, totalBatches, reasonCounts };
  }

  const endpoint = await resolveActiveLlmEndpoint(cfg.translation.llm);
  if (!endpoint) {
    const tried = (cfg.translation.llm.api ? [cfg.translation.llm.api] : cfg.translation.llm.candidateApis || []).join(', ');
    throw new Error(
      `No OpenAI-compatible LLM server reachable at [${tried}]. Start your local LLM server or pass --llm-api <url>.`
    );
  }
  logger.log(`[polish] Connected to ${endpoint.serverModelId} @ ${endpoint.api}`);

  const t0 = Date.now();
  let episodesUpdated = 0;
  let cuesUpdated = 0;

  for (let ei = 0; ei < targetEpisodes.length; ei++) {
    const ep = targetEpisodes[ei];
    const stem = buildEpisodeStem(ep.name);
    const workCuesPath = path.join(cfg.workDir, `${stem}.cues.json`);
    const asrSrcSrtPath = ep.files.asrSourceSrtPath;
    const targetSrtPath = ep.files.targetSrtPath;

    let cues = null;
    if (fs.existsSync(workCuesPath)) {
      cues = loadJson(workCuesPath).cues;
    } else if (fs.existsSync(asrSrcSrtPath)) {
      cues = parseSrt(fs.readFileSync(asrSrcSrtPath, 'utf8'));
    } else if (fs.existsSync(targetSrtPath)) {
      const tgtCues = parseSrt(fs.readFileSync(targetSrtPath, 'utf8'));
      if (tgtCues.length === ep.qcObj.segments_detail.length) {
        cues = tgtCues.map((c, idx) => ({
          ...c,
          text: ep.qcObj.segments_detail[idx].src ?? ep.qcObj.segments_detail[idx].en,
        }));
      }
    }

    const details = ep.qcObj.segments_detail || [];
    if (!cues || cues.length !== details.length) {
      logger.warn(
        `[polish] [${ei + 1}/${targetEpisodes.length}] Skipping ${ep.name}: cue count mismatch, run \`run --episode "${ep.name}" --retranslate\` instead.`
      );
      continue;
    }

    const existingTgt = details.map((d) => d.tgt ?? d.zh ?? '');
    let epChanged = 0;

    for (const batchIndices of ep.batches) {
      const resultMap = await translateTargetWindowWithLlm({
        cues,
        targetIndices: batchIndices,
        existingTarget: existingTgt,
        topic: ep.topic,
        endpoint,
        llmCfg: cfg.translation.llm,
        glossary: cfg.glossary,
        sourceLang: ep.epSourceLang,
        targetLang: ep.epTargetLang,
      });

      for (const idx of batchIndices) {
        const newTgt = resultMap.get(idx);
        if (!newTgt) continue;
        const check = evaluateCueTranslation(newTgt, cues[idx].text, cfg.glossary, {
          sourceLang: ep.epSourceLang,
          targetLang: ep.epTargetLang,
        });
        if (check.status === 'valid') {
          existingTgt[idx] = newTgt;
          details[idx] = {
            index: idx,
            status: 'valid',
            note: `polished (${endpoint.model})`,
            tier: 'llm-polish',
            src: cues[idx].text,
            tgt: newTgt,
            en: cues[idx].text,
            zh: newTgt,
          };
          epChanged++;
        }
      }
    }

    const finalTgtList = details.map((d, i) => (d.status === 'rejected' ? cues[i].text : d.tgt ?? d.zh));
    const rejectedSet = new Set(details.filter((d) => d.status === 'rejected').map((d) => d.index));
    const { targetSrt, biSrt, fallbackCount } = buildSrtFiles(cues, finalTgtList, {
      maxCharsPerLine: cfg.formatting.maxCharsPerLine,
      bilingual: cfg.bilingual,
      rejectedSet,
      sourceLang: ep.epSourceLang,
      targetLang: ep.epTargetLang,
    });

    atomicWriteFileSync(targetSrtPath, targetSrt);
    if (cfg.bilingual && biSrt !== null) {
      atomicWriteFileSync(ep.files.bilingualSrtPath, biSrt);
    }

    const counts = { valid: 0, suspect: 0, rejected: 0 };
    for (const d of details) counts[d.status] = (counts[d.status] || 0) + 1;
    ep.qcObj.fallbackCues = fallbackCount;
    ep.qcObj.enFallbackCues = fallbackCount;
    ep.qcObj.qcSummary = Object.entries(counts)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k}=${n}`)
      .join(', ');
    ep.qcObj.polishedVersion = polishVer;
    ep.qcObj.polishedAt = new Date().toISOString();
    atomicWriteFileSync(ep.qcPath, '\uFEFF' + JSON.stringify(ep.qcObj, null, 2));

    episodesUpdated++;
    cuesUpdated += epChanged;
    const elapsedMin = ((Date.now() - t0) / 60000).toFixed(1);
    logger.log(
      `[polished ${ei + 1}/${targetEpisodes.length}] ${ep.name}: updated ${epChanged}/${ep.hitIndices.length} cue(s) | ${ep.qcObj.qcSummary} (${elapsedMin}m)`
    );
  }

  return {
    dryRun: false,
    episodes: episodesUpdated,
    cuesUpdated,
    totalTargetCues,
    elapsedSec: Math.round((Date.now() - t0) / 1000),
  };
}
