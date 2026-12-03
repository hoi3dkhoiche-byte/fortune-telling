#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const core = require('../../tuvi-core');
const { validateInterpretationSchema } = require('../src/schema');
const { loadCorpus } = require('../src/rag');
const { createOpenAICompatibleAdapter } = require('../src/adapters/openai-compatible');
const { formatAssistantWithCoT, verifyDatasetRecord } = require('../src/training');

function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const arg of argv) {
    const m = /^--([a-z0-9-]+)=(.+)$/i.exec(arg);
    if (m) out[m[1]] = m[2];
    else if (arg.startsWith('--')) out[arg.slice(2)] = '1';
  }
  return out;
}

/**
 * Builds a deterministic deduplication/resume key for an input prompt record.
 * Uses explicit `id` when present, falling back to a canonical hash of `(systemPrompt, userPrompt)`.
 * @param {any} item
 * @returns {string}
 */
function promptResumeKey(item) {
  if (item?.id !== undefined && item?.id !== null && String(item.id).trim() !== '') {
    return `id:${String(item.id).trim()}`;
  }
  return `hash:${core.canonicalHash({
    systemPrompt: String(item?.systemPrompt ?? ''),
    userPrompt: String(item?.userPrompt ?? ''),
  })}`;
}

/**
 * Extracts the matching resume key from a previously written SFT or DPO output record.
 * @param {any} rec
 * @returns {string}
 */
function outputResumeKey(rec) {
  if (rec?.id !== undefined && rec?.id !== null && String(rec.id).trim() !== '') {
    return `id:${String(rec.id).trim()}`;
  }
  const msgs = Array.isArray(rec?.messages) ? rec.messages : (Array.isArray(rec?.prompt) ? rec.prompt : []);
  const sys = msgs.find(m => m?.role === 'system')?.content ?? '';
  const usr = msgs.find(m => m?.role === 'user')?.content ?? '';
  return `hash:${core.canonicalHash({ systemPrompt: String(sys), userPrompt: String(usr) })}`;
}

/**
 * Opens an output JSONL file safely:
 * - Default (`resume = false`): truncates/creates with `'w'`.
 * - Resume (`resume = true`): reads existing complete JSON lines, repairs any crash-truncated
 *   trailing fragment before appending, and opens in `'a'` mode.
 *
 * @param {string} filePath
 * @param {boolean} resume
 * @returns {{ fd: number, existingRecords: any[] }}
 */
function openJsonlOutput(filePath, resume) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!resume || !fs.existsSync(filePath)) {
    return {
      fd: fs.openSync(filePath, resume ? 'a' : 'w'),
      existingRecords: [],
    };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const rawLines = raw.split(/\r?\n/);
  const validLines = [];
  const existingRecords = [];
  let hadCorruptOrUnterminatedTail = raw.length > 0 && !raw.endsWith('\n');

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      existingRecords.push(parsed);
      validLines.push(trimmed);
    } catch {
      hadCorruptOrUnterminatedTail = true;
    }
  }

  if (hadCorruptOrUnterminatedTail) {
    fs.writeFileSync(filePath, validLines.length > 0 ? `${validLines.join('\n')}\n` : '', 'utf8');
  }

  return {
    fd: fs.openSync(filePath, 'a'),
    existingRecords,
  };
}

const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 422]);

/**
 * Returns true if an adapter error is a permanent security/auth/configuration error that must
 * abort immediately rather than burning retries across thousands of prompts:
 * - `PRIVACY_VIOLATION` or `REMOTE_ENDPOINT_BLOCKED`
 * - `ENDPOINT_HTTP_ERROR` with HTTP 400 / 401 / 403 / 404 / 422 (bad API key, unknown model, bad URL, or rejected payload after fallback)
 *
 * @param {any} err
 * @returns {boolean}
 */
function isFatalConfigError(err) {
  const code = err?.code;
  if (code === 'PRIVACY_VIOLATION' || code === 'REMOTE_ENDPOINT_BLOCKED') {
    return true;
  }
  if (code === 'ENDPOINT_HTTP_ERROR' && PERMANENT_HTTP_STATUSES.has(Number(err?.details?.httpStatus))) {
    return true;
  }
  return false;
}

/**
 * Distills rich, non-templated natural-language SFT (and optional on-policy DPO pairs)
 * from `distill_prompts_*.jsonl` using an explicitly specified Teacher LLM, validating
 * every output against the recomputed `@tuvi/core` chart (`requireEngine: true`) before accepting it!
 * Supports per-prompt exponential backoff on network/HTTP/timeout errors and `--resume` checkpointing.
 */
async function distillFromPrompts(options) {
  if (!options?.adapter && (!options?.model || !String(options.model).trim())) {
    throw new Error('Cần chỉ định rõ --model=<tên-model-teacher> (ví dụ --model=Qwen/Qwen2.5-32B-Instruct); không tự động dùng model nhỏ mặc định làm Teacher.');
  }

  const inputPath = path.resolve(options.input);
  const outputPath = path.resolve(options.output);
  const dpoOutputPath = options.dpoOutput ? path.resolve(options.dpoOutput) : null;
  const resume = Boolean(options.resume);
  const maxRetries = Math.max(0, Math.min(4, Number(options.maxRetries ?? 2)));
  const transportRetries = Math.max(0, Math.min(6, Number(options.transportRetries ?? 3)));
  const maxConsecutiveFailures = options.maxConsecutiveFailures !== undefined
    ? Math.max(0, Number(options.maxConsecutiveFailures))
    : 5;
  const retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? 500));
  const maxRetryDelayMs = Math.max(50, Number(options.maxRetryDelayMs ?? 8000));
  const sleep = typeof options.sleepImpl === 'function'
    ? options.sleepImpl
    : ms => new Promise(resolve => setTimeout(resolve, ms));
  const limit = options.limit ? Math.max(1, Number(options.limit)) : Infinity;

  const corpus = loadCorpus();
  const adapter = options.adapter || createOpenAICompatibleAdapter({
    baseUrl: options.baseUrl,
    model: options.model,
    apiKey: options.apiKey,
    allowRemote: Boolean(options.allowRemote),
    timeoutMs: options.timeoutMs ? Number(options.timeoutMs) : undefined,
    structuredOutputs: options.structuredOutputs ?? true,
    temperature: options.temperature ?? 0.35,
  });

  const lines = fs.readFileSync(inputPath, 'utf8').split(/\r?\n/).filter(l => l.trim().length > 0);
  const { fd: sftFd, existingRecords: existingSft } = openJsonlOutput(outputPath, resume);
  const dpoState = dpoOutputPath ? openJsonlOutput(dpoOutputPath, resume) : null;
  const dpoFd = dpoState ? dpoState.fd : null;

  const completedKeys = new Set(existingSft.map(outputResumeKey));
  const completedDpoKeys = new Set((dpoState?.existingRecords || []).map(outputResumeKey));

  let resumed = 0;
  let processed = 0;
  let accepted = 0;
  let rejected = 0;
  let dpoPairsCollected = 0;
  let transportRetriesUsed = 0;
  let transportFailures = 0;
  let consecutiveFailures = 0;
  let circuitBroken = false;

  try {
    for (const line of lines) {
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        if (processed >= limit) break;
        processed++;
        rejected++;
        continue;
      }

      const itemKey = promptResumeKey(item);
      if (resume && completedKeys.has(itemKey)) {
        resumed++;
        continue;
      }

      if (processed >= limit) break;
      processed++;

      const chartSpec = item.metadata?.chartSpec;
      if (!chartSpec?.chart || !chartSpec?.profileId) {
        rejected++;
        continue;
      }

      let contextStub;
      try {
        core.computeNatal(chartSpec.chart, core.getProfile(chartSpec.profileId));
        const promptPayload = JSON.parse(item.userPrompt.slice(item.userPrompt.indexOf('{'), item.userPrompt.lastIndexOf('}') + 1));
        contextStub = {
          promptFacts: promptPayload.facts || [],
          retrievedQuotes: promptPayload.retrievedQuotes || [],
        };
      } catch {
        rejected++;
        continue;
      }

      let lastErrors;
      let lastRawOutput;
      let firstInvalidRaw = null;
      let firstInvalidCode = null;
      let finalValidContent = null;
      let promptAbortedByNetwork = false;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let gen = null;
        for (let netAttempt = 0; netAttempt <= transportRetries; netAttempt++) {
          try {
            gen = await adapter.generate({
              context: contextStub,
              systemPrompt: item.systemPrompt,
              userPrompt: item.userPrompt,
              retryFeedback: attempt > 0 ? lastErrors : undefined,
              previousRawOutput: attempt > 0 ? lastRawOutput : undefined,
            });
            break;
          } catch (netErr) {
            if (isFatalConfigError(netErr)) {
              throw netErr;
            }
            if (netAttempt < transportRetries) {
              transportRetriesUsed++;
              const backoffMs = Math.min(maxRetryDelayMs, retryDelayMs * (2 ** netAttempt));
              if (backoffMs > 0) {
                await sleep(backoffMs);
              }
              continue;
            }
            transportFailures++;
            promptAbortedByNetwork = true;
          }
        }

        if (promptAbortedByNetwork || !gen) {
          break;
        }

        lastRawOutput = gen.rawOutput;

        if (gen.parseError || !gen.response) {
          lastErrors = [{ code: 'JSON_PARSE_ERROR', path: '$', message: gen.parseError || 'Empty JSON' }];
          if (!firstInvalidRaw && gen.rawOutput) {
            firstInvalidRaw = gen.rawOutput;
            firstInvalidCode = 'JSON_PARSE_ERROR';
          }
          continue;
        }

        // Validate schema BEFORE formatting, and wrap formatting + verification in try/catch
        // so malformed Teacher structures (e.g. missing claims or claims: "string") never crash the batch!
        try {
          const schemaErrors = validateInterpretationSchema(gen.response);
          if (schemaErrors.length > 0) {
            lastErrors = schemaErrors;
            if (!firstInvalidRaw) {
              firstInvalidRaw = (typeof gen.rawOutput === 'string' && gen.rawOutput.trim())
                ? gen.rawOutput
                : JSON.stringify(gen.response);
              firstInvalidCode = schemaErrors[0].code;
            }
            continue;
          }

          const formatted = formatAssistantWithCoT(gen.response);
          const candidateRecord = {
            ...(item.id !== undefined ? { id: item.id } : {}),
            messages: [
              { role: 'system', content: item.systemPrompt },
              { role: 'user', content: item.userPrompt },
              { role: 'assistant', content: formatted },
            ],
            metadata: {
              ...item.metadata,
              labelSource: `teacher:${adapter.id}`,
            },
          };

          const check = verifyDatasetRecord(candidateRecord, { corpus, requireEngine: true });
          if (check.valid) {
            finalValidContent = formatted;
            fs.writeSync(sftFd, `${JSON.stringify(candidateRecord)}\n`);
            completedKeys.add(itemKey);
            accepted++;
            break;
          }

          lastErrors = check.errors;
          if (!firstInvalidRaw) {
            firstInvalidRaw = formatted;
            firstInvalidCode = check.errors[0]?.code || 'VALIDATION_FAILED';
          }
        } catch (unexpectedErr) {
          const msg = unexpectedErr instanceof Error ? unexpectedErr.message : String(unexpectedErr);
          lastErrors = [{ code: 'SCHEMA_INVALID', path: '$', message: msg }];
          if (!firstInvalidRaw) {
            firstInvalidRaw = typeof gen.rawOutput === 'string' ? gen.rawOutput : '';
            firstInvalidCode = 'SCHEMA_INVALID';
          }
        }
      }

      if (!finalValidContent) {
        rejected++;
        consecutiveFailures++;
        if (maxConsecutiveFailures > 0 && consecutiveFailures >= maxConsecutiveFailures) {
          circuitBroken = true;
          break;
        }
      } else {
        consecutiveFailures = 0;
        if (dpoFd !== null && firstInvalidRaw && !completedDpoKeys.has(itemKey)) {
          const dpoRecord = {
            ...(item.id !== undefined ? { id: item.id } : {}),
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
          completedDpoKeys.add(itemKey);
          dpoPairsCollected++;
        }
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
    resumed,
    processed,
    accepted,
    rejected,
    acceptRate: processed ? Number((accepted / processed).toFixed(4)) : 0,
    onPolicyDpoPairs: dpoPairsCollected,
    transportRetries: transportRetriesUsed,
    transportFailures,
    consecutiveFailures,
    circuitBroken,
  };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input || !args.output || !args.model) {
    console.error('Cách dùng: node scripts/distill-teacher.js --input=<distill_prompts_train.jsonl> --output=<teacher_sft.jsonl> --model=<ten-model-teacher> [--resume] [--dpo-output=<teacher_dpo.jsonl>] [--base-url=...] [--allow-remote=1] [--transport-retries=3] [--max-consecutive-failures=5] [--retry-delay-ms=500] [--timeout-ms=180000] [--limit=100]');
    process.exit(1);
  }
  distillFromPrompts({
    input: args.input,
    output: args.output,
    dpoOutput: args['dpo-output'],
    resume: args.resume === '1' || args.resume === 'true',
    model: args.model,
    baseUrl: args['base-url'],
    apiKey: args['api-key'],
    allowRemote: args['allow-remote'] === '1' || args['allow-remote'] === 'true',
    structuredOutputs: args.structured !== '0',
    maxRetries: args['max-retries'] !== undefined ? Number(args['max-retries']) : undefined,
    transportRetries: args['transport-retries'] !== undefined ? Number(args['transport-retries']) : undefined,
    maxConsecutiveFailures: args['max-consecutive-failures'] !== undefined ? Number(args['max-consecutive-failures']) : undefined,
    retryDelayMs: args['retry-delay-ms'] !== undefined ? Number(args['retry-delay-ms']) : undefined,
    timeoutMs: args['timeout-ms'] !== undefined ? Number(args['timeout-ms']) : undefined,
    limit: args.limit ? Number(args.limit) : undefined,
  })
    .then(summary => {
      console.log(JSON.stringify(summary, null, 2));
      if ((summary.processed > 0 && summary.accepted === 0) || summary.circuitBroken) {
        process.exitCode = 1;
      }
    })
    .catch(err => {
      console.error(err);
      process.exitCode = 1;
    });
}

module.exports = { distillFromPrompts, isFatalConfigError };
