#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const core = require('../../tuvi-core');
const { loadCorpus } = require('../src/rag');
const { createOpenAICompatibleAdapter } = require('../src/adapters/openai-compatible');
const { formatAssistantWithCoT, verifyDatasetRecord } = require('../src/training');

function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const arg of argv) {
    const m = /^--([a-z0-9-]+)=(.+)$/i.exec(arg);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/**
 * Distills rich, non-templated natural-language SFT (and optional on-policy DPO pairs)
 * from `distill_prompts_*.jsonl` using a Teacher LLM, validating every output against
 * the recomputed `@tuvi/core` chart before accepting it!
 */
async function distillFromPrompts(options) {
  const inputPath = path.resolve(options.input);
  const outputPath = path.resolve(options.output);
  const dpoOutputPath = options.dpoOutput ? path.resolve(options.dpoOutput) : null;
  const maxRetries = Math.max(0, Math.min(4, Number(options.maxRetries ?? 2)));
  const limit = options.limit ? Math.max(1, Number(options.limit)) : Infinity;

  const corpus = loadCorpus();
  const adapter = options.adapter || createOpenAICompatibleAdapter({
    baseUrl: options.baseUrl,
    model: options.model,
    apiKey: options.apiKey,
    allowRemote: Boolean(options.allowRemote),
    structuredOutputs: options.structuredOutputs ?? true,
    temperature: options.temperature ?? 0.35,
  });

  const lines = fs.readFileSync(inputPath, 'utf8').split(/\r?\n/).filter(l => l.trim().length > 0);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const sftFd = fs.openSync(outputPath, 'w');
  const dpoFd = dpoOutputPath ? fs.openSync(dpoOutputPath, 'w') : null;

  let processed = 0;
  let accepted = 0;
  let rejected = 0;
  let dpoPairsCollected = 0;

  try {
    for (const line of lines) {
      if (processed >= limit) break;
      processed++;
      const item = JSON.parse(line);
      const chartSpec = item.metadata?.chartSpec;
      const profile = core.getProfile(chartSpec.profileId);
      const natalResult = core.computeNatal(chartSpec.chart, profile);
      const promptPayload = JSON.parse(item.userPrompt.slice(item.userPrompt.indexOf('{'), item.userPrompt.lastIndexOf('}') + 1));
      const contextStub = {
        promptFacts: promptPayload.facts || [],
        retrievedQuotes: promptPayload.retrievedQuotes || [],
      };

      let lastErrors;
      let lastRawOutput;
      let firstInvalidRaw = null;
      let firstInvalidCode = null;
      let finalValidContent = null;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const gen = await adapter.generate({
          context: contextStub,
          systemPrompt: item.systemPrompt,
          userPrompt: item.userPrompt,
          retryFeedback: attempt > 0 ? lastErrors : undefined,
          previousRawOutput: attempt > 0 ? lastRawOutput : undefined,
        });
        lastRawOutput = gen.rawOutput;

        if (gen.parseError || !gen.response) {
          lastErrors = [{ code: 'JSON_PARSE_ERROR', path: '$', message: gen.parseError || 'Empty JSON' }];
          if (!firstInvalidRaw && gen.rawOutput) {
            firstInvalidRaw = gen.rawOutput;
            firstInvalidCode = 'JSON_PARSE_ERROR';
          }
          continue;
        }

        const formatted = formatAssistantWithCoT(gen.response);
        const candidateRecord = {
          id: item.id,
          messages: [
            { role: 'system', content: item.systemPrompt },
            { role: 'user', content: item.userPrompt },
            { role: 'assistant', content: formatted },
          ],
          metadata: {
            ...item.metadata,
            labelSource: `teacher:${adapter.id}`,
            hash: natalResult.hash,
          },
        };

        const check = verifyDatasetRecord(candidateRecord, { corpus });
        if (check.valid) {
          finalValidContent = formatted;
          fs.writeSync(sftFd, `${JSON.stringify(candidateRecord)}\n`);
          accepted++;
          break;
        }

        lastErrors = check.errors;
        if (!firstInvalidRaw) {
          firstInvalidRaw = formatted;
          firstInvalidCode = check.errors[0]?.code || 'VALIDATION_FAILED';
        }
      }

      if (!finalValidContent) {
        rejected++;
      } else if (dpoFd !== null && firstInvalidRaw) {
        // Real on-policy DPO pair: Teacher's own failed Attempt 1 vs verified self-corrected output!
        const dpoRecord = {
          id: item.id,
          prompt: [
            { role: 'system', content: item.systemPrompt },
            { role: 'user', content: item.userPrompt },
          ],
          chosen: [{ role: 'assistant', content: finalValidContent }],
          rejected: [{ role: 'assistant', content: firstInvalidRaw }],
          rejectionCode: firstInvalidCode,
          metadata: { ...item.metadata, labelSource: `teacher-on-policy:${adapter.id}` },
        };
        fs.writeSync(dpoFd, `${JSON.stringify(dpoRecord)}\n`);
        dpoPairsCollected++;
      }
    }
  } finally {
    try { fs.closeSync(sftFd); } catch { /* ignore */ }
    if (dpoFd !== null) {
      try { fs.closeSync(dpoFd); } catch { /* ignore */ }
    }
  }

  return {
    adapter: adapter.id,
    processed,
    accepted,
    rejected,
    acceptRate: processed ? Number((accepted / processed).toFixed(4)) : 0,
    onPolicyDpoPairs: dpoPairsCollected,
  };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input || !args.output) {
    console.error('Cách dùng: node scripts/distill-teacher.js --input=<distill_prompts_train.jsonl> --output=<teacher_sft.jsonl> [--dpo-output=<teacher_dpo.jsonl>] [--model=...] [--base-url=...] [--allow-remote=1] [--limit=100]');
    process.exit(1);
  }
  distillFromPrompts({
    input: args.input,
    output: args.output,
    dpoOutput: args['dpo-output'],
    model: args.model,
    baseUrl: args['base-url'],
    apiKey: args['api-key'],
    allowRemote: args['allow-remote'] === '1' || args['allow-remote'] === 'true',
    structuredOutputs: args.structured !== '0',
    limit: args.limit ? Number(args.limit) : undefined,
  })
    .then(summary => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch(err => {
      console.error(err);
      process.exitCode = 1;
    });
}

module.exports = { distillFromPrompts };
