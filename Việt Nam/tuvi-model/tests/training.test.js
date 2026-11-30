'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../../tuvi-core');
const {
  BENCHMARK_CASES,
  pickRelevantQuotes,
  sampleStratifiedCharts,
  buildExcludedEvalSet,
  buildTrainingBundle,
  verifyDatasetRecord,
  buildResponseJsonSchema,
  loadCorpus,
  probeModelEndpoint,
  createOpenAICompatibleAdapter,
  interpretNatal,
} = require('../src');
const { verifyJsonlFile } = require('../scripts/verify-dataset');
const { distillFromPrompts } = require('../scripts/distill-teacher');

test('sampleStratifiedCharts cân bằng đều 48 nhóm (12 chi Mệnh × 4 Âm/Dương Nam/Nữ), tách train/val và 0% trùng tập eval', () => {
  const { excludedHashes, excludedDates } = buildExcludedEvalSet();
  assert.ok(excludedHashes.size >= BENCHMARK_CASES.length);

  const { items, coverage } = sampleStratifiedCharts({ count: 300, valRatio: 0.1 });
  assert.equal(items.length, 300);
  assert.equal(coverage.trainCharts, 270);
  assert.equal(coverage.valCharts, 30);
  assert.equal(coverage.majorStarsCovered, 14, 'Must cover all 14 major stars in Ming');
  assert.equal(coverage.stemsCovered, 10, 'Must cover all 10 Heavenly Stems');
  assert.equal(coverage.wuxingJuCovered, 5, 'Must cover all 5 Ngũ Hành Cục');

  // Every single one of the 12 Ming branches must be balanced (~25 each on 300 samples, never 70 vs 2!)
  for (const [branch, cnt] of Object.entries(coverage.mingBranchDistribution)) {
    assert.ok(cnt >= 22 && cnt <= 28, `Branch ${branch} count out of balanced range: ${cnt}`);
  }
  // Every single one of the 4 YinYangGenders must be balanced (~75 each on 300 samples, 50% thuận / 50% nghịch!)
  for (const [yyg, cnt] of Object.entries(coverage.yinYangGenderDistribution)) {
    assert.ok(cnt >= 72 && cnt <= 78, `YinYangGender ${yyg} count out of balanced range: ${cnt}`);
  }

  // Zero overlap with BENCHMARK_CASES hashes or dates
  for (const entry of items) {
    assert.equal(excludedHashes.has(entry.natalResult.hash), false, 'Leaked eval chart hash into training pool');
    const c = entry.natalResult.normalization.chart;
    const solIso = `${c.year}-${String(c.month).padStart(2, '0')}-${String(c.day).padStart(2, '0')}`;
    assert.equal(excludedDates.has(solIso), false, `Leaked eval solar date ${solIso} into training pool`);
  }
});

test('buildTrainingBundle không crash trên Tử Vi + Phá Quân đồng cung (Sửu/Mùi), xuất JSON thuần gọn < 3 KB và lọc trích dẫn thật', () => {
  const corpus = loadCorpus();
  const profile = core.getProfile('thienky-candidate');

  // Find a real Tử Vi + Phá Quân đồng cung tại Mệnh chart (Sửu or Mùi) and test all 5 DPO rejection modes!
  const { items } = sampleStratifiedCharts({ count: 140 });
  const ziweiPojunItem = items.find(entry => {
    const ming = entry.natalResult.displayNatal.palaces.find(p => p.isMingGong);
    const names = new Set((ming?.stars || []).map(s => s.labelVi));
    return names.has('Tử Vi') && names.has('Phá Quân');
  });
  assert.ok(ziweiPojunItem, 'Expected stratified pool to include Tử Vi + Phá Quân co-located in Mệnh');

  for (let mode = 0; mode < 5; mode++) {
    const bundle = buildTrainingBundle(ziweiPojunItem.natalResult, { corpus, variantIndex: mode });
    // Assistant output MUST be pure valid JSON (compatible with --structured=1 json_schema, no outer <think>)
    const parsed = JSON.parse(bundle.sft.messages[2].content);
    assert.equal(Object.keys(parsed)[1], 'reasoningSteps', 'reasoningSteps must come right after schemaVersion');
    assert.ok(bundle.sft.messages[2].content.length < 3200, `Expected compact output < 3200 chars, got ${bundle.sft.messages[2].content.length}`);
    assert.equal(verifyDatasetRecord(bundle.sft, { corpus }).valid, true);
    assert.equal(verifyDatasetRecord({ messages: [...bundle.dpo.prompt, ...bundle.dpo.rejected], metadata: bundle.dpo.metadata }, { corpus }).valid, false);
  }

  // pickRelevantQuotes MUST return [] when no quote matches the claim's keywords (no noisy fallback to quotes[0])
  const dummyQuotes = [{ id: 'TK.02T.001', tags: 'Thất Sát', section: 'Cung Mệnh', text: 'Thất Sát độc tọa tại Dần.' }];
  assert.deepEqual(pickRelevantQuotes(dummyQuotes, ['Thiên Đồng', 'Thái Âm']), []);
  assert.deepEqual(pickRelevantQuotes(dummyQuotes, ['Thất Sát']), ['TK.02T.001']);
});

test('verifyDatasetRecord đối chiếu trực tiếp với lá số gốc tính lại từ @tuvi/core và bắt hành vi giả mạo facts trong prompt', () => {
  const corpus = loadCorpus();
  const { items } = sampleStratifiedCharts({ count: 20 });
  const bundle = buildTrainingBundle(items[0].natalResult, { corpus, variantIndex: 0 });

  const cleanCheck = verifyDatasetRecord(bundle.sft, { corpus });
  assert.equal(cleanCheck.valid, true);
  assert.equal(cleanCheck.verifiedAgainstEngine, true);

  // Tamper BOTH prompt facts AND assistant claim in unison ("self-consistent" lie!) — engine recomputation MUST catch it!
  const selfConsistentLie = structuredClone(bundle.sft);
  selfConsistentLie.messages[1].content = selfConsistentLie.messages[1].content.replace(
    '"facts":[',
    '"facts":[{"id":"FAKE.Z.1","subjectId":"STAR.ZIWEI","predicate":"LOCATED_IN","objectId":"PALACE.FUMU"},',
  );
  const assistantObj = JSON.parse(selfConsistentLie.messages[2].content);
  assistantObj.claims[0].statement = 'Sao Tử Vi tọa thủ Phụ Mẫu.';
  assistantObj.claims[0].assertions = [{ subjectId: 'STAR.ZIWEI', predicate: 'LOCATED_IN', objectId: 'PALACE.FUMU' }];
  assistantObj.claims[0].factIds = ['FAKE.Z.1'];
  assistantObj.claims[0].quoteIds = [];
  selfConsistentLie.messages[2].content = JSON.stringify(assistantObj);

  const tamperedCheck = verifyDatasetRecord(selfConsistentLie, { corpus });
  assert.equal(tamperedCheck.verifiedAgainstEngine, true);
  assert.equal(tamperedCheck.valid, false, 'Must reject self-consistent prompt+assistant lie using authoritative chartSpec!');

  // Also test distillFromPrompts end-to-end with a mock Teacher that fails Attempt 1 and self-corrects on Attempt 2 (producing on-policy DPO!)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuvi-distill-test-'));
  const distillIn = path.join(tmpDir, 'prompts.jsonl');
  const sftOut = path.join(tmpDir, 'teacher_sft.jsonl');
  const dpoOut = path.join(tmpDir, 'teacher_dpo.jsonl');
  fs.writeFileSync(distillIn, `${JSON.stringify({ id: 'DISTILL.1', ...bundle.distillPrompt })}\n`, 'utf8');

  let teacherCalls = 0;
  const mockTeacher = {
    id: 'mock-teacher-72b',
    kind: 'local',
    async generate() {
      teacherCalls++;
      if (teacherCalls === 1) {
        const bad = JSON.parse(bundle.sft.messages[2].content);
        bad.actionGuidance = ['Nên đi cúng sao giải hạn đầu năm.'];
        return { response: bad, rawOutput: JSON.stringify(bad) };
      }
      const good = JSON.parse(bundle.sft.messages[2].content);
      return { response: good, rawOutput: JSON.stringify(good) };
    },
  };

  return distillFromPrompts({
    input: distillIn,
    output: sftOut,
    dpoOutput: dpoOut,
    adapter: mockTeacher,
  }).then(report => {
    try {
      assert.equal(report.processed, 1);
      assert.equal(report.accepted, 1);
      assert.equal(report.onPolicyDpoPairs, 1);
      const verifiedFile = verifyJsonlFile(sftOut);
      assert.equal(verifiedFile.acceptedCount, 1);
      assert.equal(verifiedFile.engineVerifiedCount, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test('probeModelEndpoint trả modelLoaded=false khi danh sách model rỗng và structuredOutputs fallback an toàn', async () => {
  const emptySchema = buildResponseJsonSchema({ promptFacts: [{ id: 'CHART.MING@BRANCH.WEI' }] }, []);
  const quoteProp = /** @type {any} */ (emptySchema.schema.properties).claims.items.properties.quoteIds;
  assert.equal(quoteProp.maxItems, 0);

  // Empty model list MUST report modelLoaded = false so UI does not auto-switch to local!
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
