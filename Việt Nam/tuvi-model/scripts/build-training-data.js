#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadCorpus } = require('../src/rag');
const {
  computeSexagenaryFingerprint,
  buildExcludedEvalSet,
  sampleStratifiedCharts,
  buildTrainingBundle,
} = require('../src/training');

function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const arg of argv) {
    const m = /^--([a-z0-9-]+)=(.+)$/i.exec(arg);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
    : sorted[mid];
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const count = Math.max(20, Math.min(5000, Number(args.count) || 120));
  const profileId = args.profile || 'thienky-candidate';
  const valRatio = args['val-ratio'] !== undefined ? Number(args['val-ratio']) : 0.1;
  const outDir = path.resolve(args['out-dir'] || path.join(__dirname, '../dataset-out'));

  fs.mkdirSync(outDir, { recursive: true });
  const corpus = loadCorpus();
  const { excludedHashes, excludedStructuralHashes, excludedFingerprints, excludedDates } = buildExcludedEvalSet();
  const { items, coverage } = sampleStratifiedCharts({ count, profileId, valRatio });

  const files = {
    sftTrain: path.join(outDir, 'sft_train.jsonl'),
    sftVal: path.join(outDir, 'sft_val.jsonl'),
    dpoTrain: path.join(outDir, 'dpo_train.jsonl'),
    dpoVal: path.join(outDir, 'dpo_val.jsonl'),
    distillTrain: path.join(outDir, 'distill_prompts_train.jsonl'),
    distillVal: path.join(outDir, 'distill_prompts_val.jsonl'),
  };

  const fds = Object.fromEntries(
    Object.entries(files).map(([k, p]) => [k, fs.openSync(p, 'w')]),
  );

  const assistantCharLengths = [];
  const assistantTokenEstimates = [];
  /** @type {Record<string, number>} */
  const trainDpoModeDistribution = {};
  /** @type {Record<string, number>} */
  const valDpoModeDistribution = {};
  let totalClaimsGenerated = 0;
  let totalQuotesCited = 0;

  // Dynamic verification counters (no hardcoded booleans in manifest!)
  let evalLeakCount = 0;
  let pureJsonCount = 0;
  let chosenValidCount = 0;
  let rejectedInvalidCount = 0;
  let piiCleanCount = 0;

  try {
    items.forEach(entry => {
      const isVal = entry.split === 'val';
      const c = entry.natalResult.normalization.chart;
      const solIso = `${c.year}-${String(c.month).padStart(2, '0')}-${String(c.day).padStart(2, '0')}`;
      const sexagenaryFp = computeSexagenaryFingerprint(entry.natalResult.natal);
      if (
        excludedHashes.has(entry.natalResult.hash)
        || excludedStructuralHashes.has(entry.natalResult.structuralHash)
        || excludedFingerprints.has(sexagenaryFp)
        || excludedDates.has(solIso)
      ) {
        evalLeakCount++;
      }

      // Use per-split `entry.splitIndex` so DPO rejection modes (0..4) are balanced independently in train and val!
      const bundle = buildTrainingBundle(entry.natalResult, {
        corpus,
        question: entry.topic.question,
        focusPalace: entry.topic.focusPalace,
        variantIndex: entry.splitIndex,
        recomputeFromNatal: false,
      });

      const sampleId = `TUVI.${entry.split.toUpperCase()}.${String(entry.splitIndex + 1).padStart(5, '0')}`;
      const rawAssistant = bundle.sft.messages[2].content;
      try {
        const parsed = JSON.parse(rawAssistant);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !rawAssistant.includes('<think>')) {
          pureJsonCount++;
        }
      } catch {
        // Leave pureJsonCount unincremented if invalid JSON
      }

      if (bundle.diagnostics.chosenValid) chosenValidCount++;
      if (!bundle.diagnostics.rejectedValid) rejectedInvalidCount++;
      if (bundle.diagnostics.piiClean) piiCleanCount++;

      assistantCharLengths.push(Number(bundle.sft.metadata.assistantChars));
      assistantTokenEstimates.push(Number(bundle.sft.metadata.assistantTokensEstimate));
      totalQuotesCited += Number(bundle.sft.metadata.citedQuoteCount || 0);
      totalClaimsGenerated += bundle.diagnostics.claimCount;

      const modeMap = isVal ? valDpoModeDistribution : trainDpoModeDistribution;
      modeMap[bundle.dpo.rejectionCode] = (modeMap[bundle.dpo.rejectionCode] ?? 0) + 1;

      fs.writeSync(fds[isVal ? 'sftVal' : 'sftTrain'], `${JSON.stringify({ id: sampleId, ...bundle.sft })}\n`);
      fs.writeSync(fds[isVal ? 'dpoVal' : 'dpoTrain'], `${JSON.stringify({ id: sampleId, ...bundle.dpo })}\n`);
      fs.writeSync(fds[isVal ? 'distillVal' : 'distillTrain'], `${JSON.stringify({ id: sampleId, ...bundle.distillPrompt })}\n`);
    });
  } finally {
    for (const fd of Object.values(fds)) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  const total = items.length;
  const manifest = {
    generatedAt: new Date().toISOString(),
    schemaVersion: 'tuvi.dataset.v1',
    labelSource: 'bootstrap-structural (use distill_prompts_*.jsonl + distill:dataset for Teacher LLM prose)',
    profileId,
    corpusQuotes: corpus.quotes.length,
    coverage,
    stats: {
      medianAssistantChars: median(assistantCharLengths),
      medianAssistantTokensEstimate: median(assistantTokenEstimates),
      avgCitedQuotesPerChart: total ? Number((totalQuotesCited / total).toFixed(2)) : 0,
      totalClaimsGenerated,
      trainDpoModeDistribution,
      valDpoModeDistribution,
    },
    files: Object.fromEntries(Object.entries(files).map(([k, p]) => [k, path.basename(p)])),
    guarantees: {
      zeroOverlapWithEvalBenchmarks: total > 0 && evalLeakCount === 0,
      pureJsonStructuredOutputCompatible: total > 0 && pureJsonCount === total,
      allChosenPassValidator: total > 0 && chosenValidCount === total,
      allRejectedFailValidator: total > 0 && rejectedInvalidCount === total,
      zeroDirectBirthPii: total > 0 && piiCleanCount === total,
    },
  };
  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(manifest, null, 2));
}

if (require.main === module) {
  main();
}

module.exports = { main };
