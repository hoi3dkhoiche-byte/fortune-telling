'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../../tuvi-core');
const {
  BENCHMARK_CASES,
  ModelLayerError,
  computeSexagenaryFingerprint,
  computeStructuralChartHash,
  pickRelevantQuotes,
  sampleStratifiedCharts,
  buildExcludedEvalSet,
  buildTrainingBundle,
  verifyDatasetRecord,
  buildResponseJsonSchema,
  loadCorpus,
  foldVietnamese,
  probeModelEndpoint,
  createOpenAICompatibleAdapter,
  interpretNatal,
} = require('../src');
const { verifyJsonlFile } = require('../scripts/verify-dataset');
const { distillFromPrompts } = require('../scripts/distill-teacher');

test('sampleStratifiedCharts cân bằng đều cả train lẫn val, structuralHash đồng nhất trên lá số cách 60 năm (1990-08-15 vs 2050-08-12) và 0% trùng tập eval', () => {
  const profile = core.getProfile('thienky-candidate');
  const n1990 = core.normalizeBirth({ calendar: 'solar', date: '1990-08-15', time: '06:00', tz: 'Asia/Ho_Chi_Minh', gender: 'female' }, profile);
  const n2050 = core.normalizeBirth({ calendar: 'solar', date: '2050-08-12', time: '06:00', tz: 'Asia/Ho_Chi_Minh', gender: 'female' }, profile);
  assert.equal(n1990.status, 'ok');
  assert.equal(n2050.status, 'ok');
  const c1990 = core.computeNatal(n1990.chart, profile);
  const c2050 = core.computeNatal(n2050.chart, profile);
  assert.notEqual(c1990.hash, c2050.hash);
  assert.equal(
    computeStructuralChartHash(c1990.natal, c1990.profile),
    computeStructuralChartHash(c2050.natal, c2050.profile),
    'Hai lá số cách nhau 60 năm có cùng cung/Mệnh/Cục/can chi phải có cùng structuralHash',
  );
  assert.equal(computeSexagenaryFingerprint(c1990.natal), computeSexagenaryFingerprint(c2050.natal));

  const { excludedHashes, excludedStructuralHashes, excludedFingerprints, excludedDates } = buildExcludedEvalSet();
  assert.ok(excludedHashes.size >= BENCHMARK_CASES.length);
  // 2050-08-12 06:00 female (60-year twin of BENCHMARK_CASES co-luong-1990-female) MUST be blocked by excludedStructuralHashes & excludedFingerprints!
  assert.equal(excludedStructuralHashes.has(computeStructuralChartHash(c2050.natal, c2050.profile)), true);
  assert.equal(excludedFingerprints.has(computeSexagenaryFingerprint(c2050.natal)), true);

  const { items, coverage } = sampleStratifiedCharts({ count: 200, valRatio: 0.2 });
  assert.equal(items.length, 200);
  assert.equal(coverage.trainCharts, 160);
  assert.equal(coverage.valCharts, 40);
  assert.equal(coverage.majorStarsCovered, 14);
  assert.equal(coverage.stemsCovered, 10);
  assert.equal(coverage.wuxingJuCovered, 5);

  // Overall 4 YinYangGenders balanced (~50 each) AND Val 4 YinYangGenders EXACTLY balanced (10 each on 40 val samples!)
  for (const [yyg, cnt] of Object.entries(coverage.yinYangGenderDistribution)) {
    assert.ok(cnt >= 47 && cnt <= 53, `Overall YinYangGender ${yyg} out of range: ${cnt}`);
  }
  for (const [yyg, cnt] of Object.entries(coverage.valYinYangGenderDistribution)) {
    assert.equal(cnt, 10, `Val YinYangGender ${yyg} must be 10 (no periodic skew!), got ${cnt}`);
  }
  // Val 12 Mệnh branches all represented (3 or 4 each across 40 val samples — never 0!)
  for (const [branch, cnt] of Object.entries(coverage.valMingBranchDistribution)) {
    assert.ok(cnt >= 3 && cnt <= 4, `Val Ming branch ${branch} out of balanced range [3..4]: ${cnt}`);
  }

  // Verify splitIndex produces all 5 DPO modes evenly in BOTH train (160/5 = 32 each) and val (40/5 = 8 each)
  const trainModes = new Map();
  const valModes = new Map();
  for (const entry of items) {
    const bucket = entry.split === 'val' ? valModes : trainModes;
    const m = entry.splitIndex % 5;
    bucket.set(m, (bucket.get(m) ?? 0) + 1);

    assert.equal(excludedHashes.has(entry.natalResult.hash), false);
    assert.equal(excludedStructuralHashes.has(entry.natalResult.structuralHash), false);
    const c = entry.natalResult.normalization.chart;
    const solIso = `${c.year}-${String(c.month).padStart(2, '0')}-${String(c.day).padStart(2, '0')}`;
    assert.equal(excludedDates.has(solIso), false);
  }
  for (let m = 0; m < 5; m++) {
    assert.equal(trainModes.get(m), 32, `Train DPO mode ${m} must have 32 samples`);
    assert.equal(valModes.get(m), 8, `Val DPO mode ${m} must have 8 samples`);
  }
});

test('buildTrainingBundle không crash trên Tử Vi + Phá Quân đồng cung, và 100% trích dẫn đều chứa thực thể thật của claim', () => {
  const corpus = loadCorpus();
  const { items } = sampleStratifiedCharts({ count: 140 });
  const ziweiPojunItem = items.find(entry => {
    const ming = entry.natalResult.displayNatal.palaces.find(p => p.isMingGong);
    const names = new Set((ming?.stars || []).map(s => s.labelVi));
    return names.has('Tử Vi') && names.has('Phá Quân');
  });
  assert.ok(ziweiPojunItem, 'Expected stratified pool to include Tử Vi + Phá Quân co-located in Mệnh');

  for (let mode = 0; mode < 5; mode++) {
    const bundle = buildTrainingBundle(ziweiPojunItem.natalResult, { corpus, variantIndex: mode });
    const parsed = JSON.parse(bundle.sft.messages[2].content);
    assert.equal(Object.keys(parsed)[1], 'reasoningSteps');
    assert.ok(bundle.sft.messages[2].content.length < 3500);
    assert.equal(verifyDatasetRecord(bundle.sft, { corpus, requireEngine: true }).valid, true);
    assert.equal(
      verifyDatasetRecord({ messages: [...bundle.dpo.prompt, ...bundle.dpo.rejected], metadata: bundle.dpo.metadata }, { corpus, requireEngine: true }).valid,
      false,
    );
  }

  // Verify across 40 diverse bundles that EVERY cited quoteId matches an astrological entity directly inside userPrompt.retrievedQuotes[*].text!
  let totalCited = 0;
  let visibleEntityMatched = 0;
  const seenDisclaimerSet = new Set();
  for (let i = 0; i < 40; i++) {
    const bundle = buildTrainingBundle(items[i].natalResult, {
      corpus,
      question: items[i].topic.question,
      focusPalace: items[i].topic.focusPalace,
      variantIndex: i,
    });
    const promptObj = JSON.parse(bundle.sft.messages[1].content.slice(bundle.sft.messages[1].content.indexOf('{')));
    const visibleQuoteMap = new Map(promptObj.retrievedQuotes.map(q => [q.id, foldVietnamese(q.text)]));
    const parsed = JSON.parse(bundle.sft.messages[2].content);
    seenDisclaimerSet.add(parsed.disclaimer);
    for (const claim of parsed.claims) {
      const foldedStmt = foldVietnamese(claim.statement);
      for (const qid of claim.quoteIds || []) {
        totalCited++;
        assert.ok(corpus.getById(qid), `Quote ${qid} must exist in corpus`);
        const foldedVisibleText = visibleQuoteMap.get(qid) || '';
        const entities = [
          'tu vi', 'thien co', 'thai duong', 'vu khuc', 'thien dong', 'liem trinh', 'thien phu',
          'thai am', 'tham lang', 'cu mon', 'thien tuong', 'thien luong', 'that sat', 'pha quan',
          'vo chinh dieu', 'loc phung ky', 'khoa phung ky', 'thuy nhi cuc', 'moc tam cuc',
          'kim tu cuc', 'tho ngu cuc', 'hoa luc cuc', 'hoa loc', 'hoa quyen', 'hoa khoa', 'hoa ky',
        ];
        if (entities.some(ent => foldedStmt.includes(ent) && foldedVisibleText.includes(ent))) {
          visibleEntityMatched++;
        }
      }
    }
  }
  assert.ok(totalCited > 0, 'Expected at least some relevant quotes to be cited across 40 charts');
  assert.equal(visibleEntityMatched, totalCited, `Expected 100% visible-text entity-matched citations, got ${visibleEntityMatched}/${totalCited}`);
  assert.ok(seenDisclaimerSet.size >= 25, `Expected diverse compositional disclaimers across 40 samples, got ${seenDisclaimerSet.size}`);

  const dummyQuotes = [
    { id: 'TK.02T.001', tags: 'Thất Sát', section: 'Cung Mệnh', text: 'Thất Sát độc tọa tại Dần.' },
    { id: 'TK.04T.011', tags: 'Lục Sát', section: 'Thất Sát, Phá Quân, Tham Lang', text: 'Xong ba ngôi sao này là nhóm Lục Sát.' },
  ];
  assert.deepEqual(pickRelevantQuotes(dummyQuotes, ['Thiên Đồng', ['Vũ Khúc', 'Hóa Kỵ']]), []);
  // Must match TK.02T.001 (entity in text) and REJECT TK.04T.011 (entity only in chapter section header!)
  assert.deepEqual(pickRelevantQuotes(dummyQuotes, ['Thất Sát']), ['TK.02T.001']);
});

test('verifyDatasetRecord (--require-engine, structuralHash) và distillFromPrompts không sập khi Teacher trả thiếu claims hoặc quên --model', async () => {
  const corpus = loadCorpus();
  const { items } = sampleStratifiedCharts({ count: 20 });
  const bundle = buildTrainingBundle(items[0].natalResult, { corpus, variantIndex: 0 });

  // 1. Missing chartSpec is rejected when requireEngine: true
  const { metadata: _omittedMeta, ...strippedSpec } = structuredClone(bundle.sft);
  assert.equal(verifyDatasetRecord(strippedSpec, { corpus, requireEngine: false }).valid, true);
  const reqEngineReport = verifyDatasetRecord(strippedSpec, { corpus, requireEngine: true });
  assert.equal(reqEngineReport.valid, false);
  assert.equal(reqEngineReport.errors[0].code, 'MISSING_CHART_SPEC');

  // 2. Tampering structuralHash is caught immediately with CHART_HASH_MISMATCH
  const badHash = structuredClone(bundle.sft);
  badHash.metadata.chartSpec.structuralHash = '0'.repeat(64);
  const badHashReport = verifyDatasetRecord(badHash, { corpus, requireEngine: true });
  assert.equal(badHashReport.valid, false);
  assert.equal(badHashReport.errors[0].code, 'CHART_HASH_MISMATCH');

  // 3. distillFromPrompts rejects missing --model when no custom adapter is supplied
  await assert.rejects(
    () => distillFromPrompts({ input: 'in.jsonl', output: 'out.jsonl' }),
    /--model/,
  );

  // 4. distillFromPrompts survives malformed Teacher output (missing claims / claims is a string) and retries cleanly!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuvi-distill-safe-'));
  try {
    const distillIn = path.join(tmpDir, 'prompts.jsonl');
    const sftOut = path.join(tmpDir, 'teacher_sft.jsonl');
    const dpoOut = path.join(tmpDir, 'teacher_dpo.jsonl');
    fs.writeFileSync(distillIn, `${JSON.stringify({ id: 'DISTILL.1', ...bundle.distillPrompt })}\n`, 'utf8');

    let calls = 0;
    const flakyTeacher = {
      id: 'mock-teacher-32b',
      kind: 'local',
      async generate() {
        calls++;
        if (calls === 1) {
          // Missing claims AND non-array reasoningSteps — previously threw TypeError in formatAssistantWithCoT!
          return { response: { schemaVersion: 'tuvi.interpretation.v0', claims: 'not-an-array' }, rawOutput: '{"claims":"not-an-array"}' };
        }
        const good = JSON.parse(bundle.sft.messages[2].content);
        return { response: good, rawOutput: JSON.stringify(good) };
      },
    };

    const report = await distillFromPrompts({
      input: distillIn,
      output: sftOut,
      dpoOutput: dpoOut,
      adapter: flakyTeacher,
    });
    assert.equal(calls, 2);
    assert.equal(report.accepted, 1);
    assert.equal(report.onPolicyDpoPairs, 1);

    const verifiedFile = verifyJsonlFile(sftOut, undefined, { requireEngine: true });
    assert.equal(verifiedFile.acceptedCount, 1);
    assert.equal(verifiedFile.engineVerifiedCount, 1);

    // 5. distillFromPrompts survives HTTP / timeout exceptions with exponential backoff AND supports --resume without overwriting!
    const bundle2 = buildTrainingBundle(items[1].natalResult, { corpus, variantIndex: 1 });
    const bundle3 = buildTrainingBundle(items[2].natalResult, { corpus, variantIndex: 2 });
    const resumePrompts = path.join(tmpDir, 'resume_prompts.jsonl');
    const resumeSftOut = path.join(tmpDir, 'resume_sft.jsonl');
    fs.writeFileSync(
      resumePrompts,
      [
        JSON.stringify({ id: 'DISTILL.R1', ...bundle.distillPrompt }),
        JSON.stringify({ id: 'DISTILL.R2', ...bundle2.distillPrompt }),
        JSON.stringify({ id: 'DISTILL.R3', ...bundle3.distillPrompt }),
      ].join('\n') + '\n',
      'utf8',
    );

    const recordedBackoffs = [];
    let r1Attempts = 0;
    const goodByPrompt = new Map([
      [bundle.distillPrompt.userPrompt, JSON.parse(bundle.sft.messages[2].content)],
      [bundle2.distillPrompt.userPrompt, JSON.parse(bundle2.sft.messages[2].content)],
      [bundle3.distillPrompt.userPrompt, JSON.parse(bundle3.sft.messages[2].content)],
    ]);

    // Run 1:
    // - R1 fails twice with HTTP 503 then succeeds on 3rd try (backoff 10ms, 20ms)
    // - R2 throws timeout on ALL tries -> must NOT crash the run! Counted as rejected, R3 still runs and succeeds!
    const networkFlakyAdapter = {
      id: 'mock-cloud-teacher',
      kind: 'remote',
      async generate({ userPrompt }) {
        if (userPrompt === bundle.distillPrompt.userPrompt) {
          r1Attempts++;
          if (r1Attempts <= 2) {
            throw new ModelLayerError('ENDPOINT_HTTP_ERROR', 'HTTP 503 Service Unavailable', { httpStatus: 503 });
          }
        }
        if (userPrompt === bundle2.distillPrompt.userPrompt) {
          throw new ModelLayerError('ENDPOINT_UNREACHABLE', 'Request timed out');
        }
        const ans = goodByPrompt.get(userPrompt);
        return { response: ans, rawOutput: JSON.stringify(ans) };
      },
    };

    const run1 = await distillFromPrompts({
      input: resumePrompts,
      output: resumeSftOut,
      adapter: networkFlakyAdapter,
      transportRetries: 2,
      retryDelayMs: 10,
      sleepImpl: async ms => { recordedBackoffs.push(ms); },
    });
    assert.equal(run1.processed, 3);
    assert.equal(run1.accepted, 2, 'R1 (after backoff) and R3 must succeed');
    assert.equal(run1.rejected, 1, 'R2 exhausted transport retries and is counted as rejected without crashing');
    assert.equal(run1.transportFailures, 1);
    assert.deepEqual(recordedBackoffs, [10, 20, 10, 20], 'Exponential backoff 10ms -> 20ms must trigger on R1 and R2');

    // Simulate a crash-truncated fragment at the end of resumeSftOut before running --resume
    fs.appendFileSync(resumeSftOut, '{"id":"CORRUPT_HALF_LINE', 'utf8');

    // Run 2 (--resume): R1 and R3 are already in resumeSftOut, so ONLY R2 should be called and appended!
    const promptsCalledInRun2 = [];
    const recoveredAdapter = {
      id: 'mock-cloud-teacher',
      kind: 'remote',
      async generate({ userPrompt }) {
        promptsCalledInRun2.push(userPrompt);
        const ans = goodByPrompt.get(userPrompt);
        return { response: ans, rawOutput: JSON.stringify(ans) };
      },
    };

    const run2 = await distillFromPrompts({
      input: resumePrompts,
      output: resumeSftOut,
      adapter: recoveredAdapter,
      resume: true,
    });
    assert.equal(run2.resumed, 2, 'R1 and R3 must be skipped on --resume');
    assert.equal(run2.processed, 1, 'Only R2 should be processed on --resume');
    assert.equal(run2.accepted, 1);
    assert.equal(promptsCalledInRun2.length, 1);
    assert.equal(promptsCalledInRun2[0], bundle2.distillPrompt.userPrompt);

    const finalLines = fs.readFileSync(resumeSftOut, 'utf8').trim().split(/\r?\n/);
    assert.equal(finalLines.length, 3, 'Output file must contain all 3 valid records with zero duplicates or corrupt fragments');
    assert.deepEqual(finalLines.map(l => JSON.parse(l).id), ['DISTILL.R1', 'DISTILL.R3', 'DISTILL.R2']);
    assert.equal(verifyJsonlFile(resumeSftOut, undefined, { requireEngine: true }).acceptedCount, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('probeModelEndpoint trả modelLoaded=false khi danh sách model rỗng và structuredOutputs fallback an toàn', async () => {
  const emptySchema = buildResponseJsonSchema({ promptFacts: [{ id: 'CHART.MING@BRANCH.WEI' }] }, []);
  const quoteProp = /** @type {any} */ (emptySchema.schema.properties).claims.items.properties.quoteIds;
  assert.equal(quoteProp.maxItems, 0);

  const emptyProbe = await probeModelEndpoint({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:3b-instruct',
    fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
  });
  assert.equal(emptyProbe.reachable, true);
  assert.equal(emptyProbe.modelLoaded, false);

  const loadedProbe = await probeModelEndpoint({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'tuvi-thienky:3b',
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'tuvi-thienky:3b' }] }), { status: 200 }),
  });
  assert.equal(loadedProbe.reachable, true);
  assert.equal(loadedProbe.modelLoaded, true);

  const formatsSeen = [];
  const sampleNatal = sampleStratifiedCharts({ count: 20 }).items[0].natalResult;
  const bundle = buildTrainingBundle(sampleNatal);
  const adapter = createOpenAICompatibleAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    structuredOutputs: true,
    fetchImpl: async (_url, init) => {
      const parsedBody = JSON.parse(String(init?.body || '{}'));
      formatsSeen.push(parsedBody.response_format?.type);
      if (parsedBody.response_format?.type === 'json_schema') {
        return new Response(JSON.stringify({ error: 'json_schema unsupported' }), { status: 400 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: bundle.sft.messages[2].content } }],
      }), { status: 200 });
    },
  });

  const out = await interpretNatal(sampleNatal, { adapter });
  assert.deepEqual(formatsSeen, ['json_schema', 'json_object']);
  assert.equal(out.validation.valid, true);
});
