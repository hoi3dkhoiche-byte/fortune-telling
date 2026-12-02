'use strict';

const core = require('../../tuvi-core');
const { BENCHMARK_CASES } = require('./benchmarks');
const { INTERPRETATION_SCHEMA_VERSION, buildResponseJsonSchema } = require('./schema');
const { buildAnonymizedContext, estimatePromptTokens, assertNoBirthPii, buildPrompts } = require('./context-builder');
const { loadCorpus, foldVietnamese } = require('./rag');
const { validateInterpretation } = require('./validator');
const { extractJsonResponse } = require('./adapters/openai-compatible');

const MAJOR_STAR_IDS = new Set([
  'STAR.ZIWEI', 'STAR.TIANJI', 'STAR.TAIYANG', 'STAR.WUQU', 'STAR.TIANTONG',
  'STAR.LIANZHEN', 'STAR.TIANFU', 'STAR.TAIYIN', 'STAR.TANLANG', 'STAR.JUMEN',
  'STAR.TIANXIANG', 'STAR.TIANLIANG', 'STAR.QISHA', 'STAR.POJUN',
]);

const ALL_MAJOR_STAR_LABELS_VI = Object.freeze([
  'Tử Vi', 'Thiên Cơ', 'Thái Dương', 'Vũ Khúc', 'Thiên Đồng', 'Liêm Trinh', 'Thiên Phủ',
  'Thái Âm', 'Tham Lang', 'Cự Môn', 'Thiên Tướng', 'Thiên Lương', 'Thất Sát', 'Phá Quân',
]);

const BRANCH_LABELS_VI = Object.freeze([
  'Tý', 'Sửu', 'Dần', 'Mão', 'Thìn', 'Tỵ', 'Ngọ', 'Mùi', 'Thân', 'Dậu', 'Tuất', 'Hợi',
]);

const YIN_YANG_GENDERS = Object.freeze([
  'Dương Nam',
  'Âm Nam',
  'Dương Nữ',
  'Âm Nữ',
]);

const HOUR_BRANCH_CLOCKS = Object.freeze([
  '00:20', '02:00', '04:00', '06:00', '08:00', '10:00',
  '12:00', '14:00', '16:00', '18:00', '20:00', '22:00',
]);

const TOPIC_PROMPTS = Object.freeze([
  { focusPalace: undefined, question: 'Tổng quan cấu trúc Mệnh Thân, Tứ Hóa và hướng rèn luyện theo Thiên Kỷ?' },
  { focusPalace: 'Quan Lộc', question: 'Cấu trúc cung Quan Lộc và định hướng công việc?' },
  { focusPalace: 'Tài Bạch', question: 'Cung Tài Bạch và nguyên tắc quản trị tài chính?' },
  { focusPalace: 'Phu Thê', question: 'Cung Phu Thê và cách ứng xử trong quan hệ phối ngẫu?' },
  { focusPalace: 'Phúc Đức', question: 'Cung Phúc Đức và nền tảng nội tâm?' },
  { focusPalace: 'Thiên Di', question: 'Cung Thiên Di và xu hướng giao tiếp ngoài xã hội?' },
  { focusPalace: 'Điền Trạch', question: 'Cung Điền Trạch và tích lũy nền tảng an cư?' },
  { focusPalace: 'Tật Ách', question: 'Cung Tật Ách và thói quen sinh hoạt cần lưu ý?' },
  { focusPalace: 'Phụ Mẫu', question: 'Cung Phụ Mẫu và tương tác với bậc trưởng bối?' },
  { focusPalace: 'Huynh Đệ', question: 'Cung Huynh Đệ và sự phối hợp với anh em, đồng sự?' },
  { focusPalace: 'Tử Nữ', question: 'Cung Tử Nữ và định hướng dẫn dắt thế hệ sau?' },
  { focusPalace: 'Nô Bộc', question: 'Cung Nô Bộc và nguyên tắc chọn người đồng hành?' },
]);

/**
 * Computes a dependency-independent structural SHA-256 digest of `(natal, profile rules)`
 * so upgrading `package-lock.json` never invalidates previously verified datasets while
 * any tampering of stars, palaces, stems, branches, Tứ Hóa, or profile rules is caught immediately.
 *
 * @param {any} natal
 * @param {any} profile
 * @returns {string}
 */
function computeStructuralChartHash(natal, profile) {
  return core.canonicalHash({
    schemaVersion: 'tuvi.structural.v1',
    profile: {
      id: profile?.id ?? '',
      brightnessSchool: profile?.brightnessSchool ?? '',
      leapMonth: profile?.leapMonth ?? '',
      lateZi: profile?.lateZi ?? '',
      solarTime: profile?.solarTime ?? '',
    },
    natal,
  });
}

/**
 * Converts a `@tuvi/core` fact record into a structured assertion object.
 * @param {any} fact
 */
function toAssertion(fact) {
  return {
    subjectId: fact.subjectId,
    predicate: fact.predicate,
    ...(fact.objectId !== undefined ? { objectId: fact.objectId } : {}),
    ...(fact.value !== undefined ? { value: fact.value } : {}),
  };
}

/**
 * Checks whether folded haystack contains folded phrase on clean word boundaries.
 * @param {string} foldedHaystack
 * @param {string} foldedTerm
 */
function hasFoldedPhrase(foldedHaystack, foldedTerm) {
  const escaped = foldedTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(foldedHaystack);
}

/**
 * Selects up to `limit` retrieved quotes ONLY when they explicitly contain the claim's
 * specific astrological entity (single phrase like `'thất sát'` OR co-occurring tuple like
 * `['vũ khúc', 'hóa kỵ']` where every part must appear in the quote).
 * NEVER falls back to generic words (`'cung Mệnh'`, `'đại hạn'`) or `quotes[0]`.
 *
 * @param {any[]} quotes
 * @param {Array<string | string[]>} entitySpecs
 * @param {number} [limit]
 * @returns {string[]}
 */
function pickRelevantQuotes(quotes, entitySpecs, limit = 2) {
  if (!Array.isArray(quotes) || quotes.length === 0 || !Array.isArray(entitySpecs)) return [];

  /** @type {string[][]} */
  const normalizedSpecs = [];
  for (const spec of entitySpecs) {
    const parts = (Array.isArray(spec) ? spec : [spec])
      .filter(k => typeof k === 'string' && k.trim().length >= 3)
      .map(k => foldVietnamese(k).trim())
      .filter(Boolean);
    if (parts.length > 0) normalizedSpecs.push(parts);
  }
  if (normalizedSpecs.length === 0) return [];

  const scored = [];
  for (const q of quotes) {
    const tagZone = foldVietnamese(`${q.tags || ''} ${q.section || ''}`);
    const fullZone = foldVietnamese(`${q.tags || ''} ${q.section || ''} ${q.text || ''}`);
    let relScore = 0;
    for (const parts of normalizedSpecs) {
      if (parts.every(part => hasFoldedPhrase(tagZone, part))) {
        relScore += 3 * parts.length;
      } else if (parts.every(part => hasFoldedPhrase(fullZone, part))) {
        relScore += 1.5 * parts.length;
      }
    }
    if (relScore > 0) {
      scored.push({ id: q.id, relScore });
    }
  }
  scored.sort((a, b) => b.relScore - a.relScore);
  return scored.slice(0, limit).map(item => item.id);
}

/**
 * Builds concise, non-duplicated `reasoningSteps` placed as the FIRST field inside the JSON output
 * so Chain-of-Thought conditioning works identically in both SFT and `--structured=1` (`json_schema`).
 *
 * @param {any} context AnonymizedContext
 * @returns {string[]}
 */
function buildChainOfThought(context) {
  const { chartSummary, palaces, focusPalaceId, retrievedQuotes, profile } = context;
  const targetId = focusPalaceId || chartSummary.mingPalaceId || 'PALACE.MING';
  const targetPalace = palaces.find(p => p.id === targetId) || palaces.find(p => p.isMing);
  const fudePalace = palaces.find(p => p.id === 'PALACE.FUDE');

  const mingStep = chartSummary.mingIsEmpty
    ? `Mệnh tại ${chartSummary.mingBranchLabelVi} vô chính diệu${chartSummary.mingBorrowedStars.length ? ` (mượn ${chartSummary.mingBorrowedStars.join(', ')})` : ''}, Thân cư ${chartSummary.shenPalaceLabelVi}, ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender}).`
    : `Mệnh tại ${chartSummary.mingBranchLabelVi} (${chartSummary.mingMajorStars.join(', ')}), Thân cư ${chartSummary.shenPalaceLabelVi}, ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender}).`;

  const fudeStars = fudePalace?.majorStars?.length
    ? fudePalace.majorStars.map(s => s.nameVi).join(', ')
    : 'vô chính diệu';
  const focusClause = targetPalace && targetPalace.id !== 'PALACE.MING'
    ? `Trọng tâm cung ${targetPalace.nameVi} (${targetPalace.branchLabelVi}); `
    : '';
  const trineStep = `${focusClause}Phúc Đức có ${fudeStars}; xét đồng bộ đối cung và hai cung tam hợp.`;

  const siHuaSummary = (chartSummary.siHua || [])
    .map(item => `${item.starNameVi} ${item.transformation} (${item.palaceNameVi})`)
    .join(', ');
  const siHuaStep = `Tứ Hóa bản mệnh: ${siHuaSummary || 'không phát sinh biến hóa ngoài cấu trúc'}.`;

  const quoteRefs = (retrievedQuotes || []).slice(0, 3).map(q => q.id).join(', ');
  const ragStep = quoteRefs
    ? `Đối chiếu [${quoteRefs}] trên '${profile.id}' (${profile.status}); xét ${trineStep.charAt(0).toLowerCase()}${trineStep.slice(1)}`
    : `Trên '${profile.id}' (${profile.status}), xét ${trineStep.charAt(0).toLowerCase()}${trineStep.slice(1)}`;

  return [mingStep, siHuaStep, ragStep];
}

/**
 * Generates a compact, schema-compliant structural bootstrap interpretation (`tuvi.interpretation.v0`)
 * grounded strictly in `context.promptFacts` and entity-verified `retrievedQuotes`.
 * Note: Rule-synthesized `bootstrap-structural` samples are solely for format/schema warm-up and
 * DPO grounding; run `distill:dataset` with a Teacher LLM for rich natural-language SFT training.
 *
 * @param {any} context AnonymizedContext
 * @param {number} [seedIndex]
 */
function synthesizeGroundedInterpretation(context, seedIndex = 0) {
  const { chartSummary, palaces, promptFacts, retrievedQuotes, focusPalaceId, profile } = context;
  const usableFacts = Array.isArray(promptFacts) && promptFacts.length > 0 ? promptFacts : context.facts;
  const findFacts = fn => usableFacts.filter(fn);
  const palaceById = new Map(palaces.map(p => [p.id, p]));

  const reasoningSteps = buildChainOfThought(context);
  const mingPalace = palaces.find(p => p.isMing);
  const mingFact = findFacts(f => f.subjectId === 'CHART.MING' && f.predicate === 'LOCATED_AT_BRANCH')[0];
  const shenFact = findFacts(f => f.subjectId === 'CHART.SHEN' && f.predicate === 'LOCATED_IN')[0];
  const juFact = findFacts(f => f.predicate === 'HAS_FIVE_ELEMENTS_CLASS')[0];

  /** @type {any[]} */
  const claims = [];
  let seq = 1;
  const nextId = () => `CLAIM.${seq++}`;
  const tpl = seedIndex % 3;

  // Claim 1: Mệnh & Thân — quoteIds matched strictly on Mệnh stars or 'vô chính diệu'
  if (mingPalace && mingFact) {
    if (chartSummary.mingIsEmpty) {
      const emptyFacts = findFacts(
        f => f.subjectId === mingPalace.id && (f.predicate === 'HAS_NO_MAJOR_STAR' || f.predicate === 'BORROWS_OPPOSITE_MAJOR_STAR'),
      );
      const selected = [mingFact, ...(shenFact ? [shenFact] : []), ...emptyFacts];
      const qIds = pickRelevantQuotes(retrievedQuotes, ['vô chính diệu', ...chartSummary.mingBorrowedStars], 2);
      const borrowClause = chartSummary.mingBorrowedStars.length > 0
        ? `, mượn chính tinh ${chartSummary.mingBorrowedStars.join(', ')} từ đối cung Thiên Di`
        : '';
      const shenClause = shenFact && chartSummary.shenPalaceLabelVi
        ? `; Thân cư ${chartSummary.shenPalaceLabelVi}`
        : '';
      const stmtVariants = [
        `Theo tử vi đẩu số, cung Mệnh an tại ${chartSummary.mingBranchLabelVi} thuộc thế Mệnh vô chính diệu${borrowClause}${shenClause}.`,
        `Trên lá số tử vi, cung Mệnh lập tại ${chartSummary.mingBranchLabelVi} là Mệnh vô chính diệu${borrowClause}${shenClause}.`,
        `Cung Mệnh tại ${chartSummary.mingBranchLabelVi} ở trạng thái Mệnh vô chính diệu${borrowClause}${shenClause}.`,
      ];
      claims.push({
        id: nextId(),
        category: 'menh-than',
        statement: stmtVariants[tpl],
        assertions: selected.map(toAssertion),
        factIds: selected.map(f => f.id),
        quoteIds: qIds,
        confidence: 'high',
      });
    } else {
      const mingMajorFacts = findFacts(
        f => f.objectId === mingPalace.id && f.predicate === 'LOCATED_IN' && MAJOR_STAR_IDS.has(f.subjectId),
      );
      const mingBrightFacts = mingMajorFacts.length === 1
        ? findFacts(f => f.objectId === mingPalace.id && f.predicate === 'HAS_BRIGHTNESS_AT_PALACE' && MAJOR_STAR_IDS.has(f.subjectId))
        : [];
      const selected = [mingFact, ...(shenFact ? [shenFact] : []), ...mingMajorFacts, ...mingBrightFacts];
      const starDetails = mingPalace.majorStars
        .map(s => `${s.nameVi}${mingBrightFacts.length && s.brightnessVi ? ` (${s.brightnessVi})` : ''}`)
        .join(', ');
      const qIds = pickRelevantQuotes(retrievedQuotes, chartSummary.mingMajorStars, 2);
      const shenClause = shenFact && chartSummary.shenPalaceLabelVi
        ? `, Thân cư ${chartSummary.shenPalaceLabelVi}`
        : '';
      const stmtVariants = [
        `Cung Mệnh tại ${chartSummary.mingBranchLabelVi} có ${starDetails} tọa thủ Mệnh${shenClause}.`,
        `Theo tử vi đẩu số, cung Mệnh an tại ${chartSummary.mingBranchLabelVi} với ${starDetails} tọa thủ Mệnh${shenClause}.`,
        `Trên lá số tử vi, ${starDetails} tọa thủ Mệnh tại chi ${chartSummary.mingBranchLabelVi}${shenClause}.`,
      ];
      claims.push({
        id: nextId(),
        category: 'menh-than',
        statement: stmtVariants[tpl],
        assertions: selected.map(toAssertion),
        factIds: selected.map(f => f.id),
        quoteIds: qIds,
        confidence: 'high',
      });
    }
  }

  // Claim 2: Ngũ Hành Cục & Đại hạn mở đầu — quoteIds matched strictly on specific Cục label (never generic 'đại hạn')
  const firstDecadal = findFacts(f => f.predicate === 'HAS_DECADAL_AGE_RANGE' && Array.isArray(f.value))
    .sort((a, b) => a.value[0] - b.value[0])[0];
  if (juFact && chartSummary.wuxingJuLabelVi) {
    const selected = [juFact, ...(firstDecadal ? [firstDecadal] : [])];
    const decPalaceName = firstDecadal ? (palaceById.get(firstDecadal.subjectId)?.nameVi || firstDecadal.subjectId) : '';
    const decText = firstDecadal
      ? `, đại hạn đầu ${firstDecadal.value[0]}–${firstDecadal.value[1]} tuổi khởi tại cung ${decPalaceName}`
      : '';
    claims.push({
      id: nextId(),
      category: 'ngu-hanh-cuc',
      statement: `Ngũ hành cục là ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender})${decText}.`,
      assertions: selected.map(toAssertion),
      factIds: selected.map(f => f.id),
      quoteIds: pickRelevantQuotes(retrievedQuotes, [chartSummary.wuxingJuLabelVi], 1),
      confidence: 'high',
    });
  }

  // Claim 3: Tứ Hóa bản mệnh — quoteIds require co-occurrence of [starNameVi, transformation]
  // (plus 'lộc phùng kỵ' / 'khoa phùng kỵ' ONLY when genuinely co-located on this chart!)
  if (chartSummary.siHua.length > 0) {
    const siHuaFacts = chartSummary.siHua
      .map(item => usableFacts.find(f => f.id === item.factId))
      .filter(Boolean);
    if (siHuaFacts.length > 0) {
      const siHuaClauses = chartSummary.siHua
        .map(item => `${item.starNameVi} ${item.transformation} tại cung ${item.palaceNameVi}`)
        .join(', ');
      /** @type {Array<string | string[]>} */
      const siHuaSpecs = chartSummary.siHua.map(s => [s.starNameVi, s.transformation]);
      const byPalace = new Map();
      for (const sh of chartSummary.siHua) {
        if (!byPalace.has(sh.palaceId)) byPalace.set(sh.palaceId, new Set());
        byPalace.get(sh.palaceId).add(sh.transformation);
      }
      let extraPattern = '';
      for (const set of byPalace.values()) {
        if (set.has('Hóa Lộc') && set.has('Hóa Kỵ')) {
          siHuaSpecs.push('lộc phùng kỵ');
          extraPattern = ' (xuất hiện thế Lộc phùng Kỵ đồng cung)';
        }
        if (set.has('Hóa Khoa') && set.has('Hóa Kỵ')) {
          siHuaSpecs.push('khoa phùng kỵ');
          extraPattern = ' (xuất hiện thế Khoa phùng Kỵ đồng cung)';
        }
      }
      claims.push({
        id: nextId(),
        category: 'tu-hoa',
        statement: `Tứ Hóa bản mệnh gồm ${siHuaClauses}${extraPattern}.`,
        assertions: siHuaFacts.map(toAssertion),
        factIds: siHuaFacts.map(f => f.id),
        quoteIds: pickRelevantQuotes(retrievedQuotes, siHuaSpecs, 2),
        confidence: 'high',
      });
    }
  }

  // Claim 4: Cung trọng tâm & Đối cung — quoteIds matched strictly on specific major stars or non-Mệnh palace + star
  const centerId = focusPalaceId || chartSummary.mingPalaceId || 'PALACE.MING';
  const centerPalace = palaceById.get(centerId) || mingPalace;
  if (centerPalace && (focusPalaceId || seedIndex % 2 === 0)) {
    const oppFact = findFacts(f => f.subjectId === centerPalace.id && f.predicate === 'OPPOSITE_TO')[0];
    const centerMajorFacts = centerPalace.id !== mingPalace?.id
      ? findFacts(f => f.objectId === centerPalace.id && f.predicate === 'LOCATED_IN' && MAJOR_STAR_IDS.has(f.subjectId))
      : [];
    const selected = [...centerMajorFacts, ...(oppFact ? [oppFact] : [])];
    if (selected.length > 0 && oppFact) {
      const oppName = palaceById.get(oppFact.objectId)?.nameVi || oppFact.objectId;
      const centerStarNames = (centerPalace.majorStars || []).map(s => s.nameVi);
      const starIntro = centerMajorFacts.length > 0
        ? `có ${centerStarNames.join(', ')} tọa thủ, `
        : '';
      /** @type {Array<string | string[]>} */
      const centerSpecs = [];
      if (centerMajorFacts.length > 0) {
        for (const st of centerStarNames) {
          centerSpecs.push(centerPalace.id !== 'PALACE.MING' ? [centerPalace.nameVi, st] : st);
        }
      } else if (centerPalace.id !== 'PALACE.MING') {
        centerSpecs.push([centerPalace.nameVi, oppName]);
      }
      claims.push({
        id: nextId(),
        category: 'tam-phuong',
        statement: `Cung ${centerPalace.nameVi} ${starIntro}xung chiếu trực tiếp với đối cung ${oppName}.`,
        assertions: selected.map(toAssertion),
        factIds: selected.map(f => f.id),
        quoteIds: pickRelevantQuotes(retrievedQuotes, centerSpecs, 1),
        confidence: 'high',
      });
    }
  }

  const jiEntry = chartSummary.siHua.find(item => item.transformation === 'Hóa Kỵ');
  const luEntry = chartSummary.siHua.find(item => item.transformation === 'Hóa Lộc');
  const focusLabel = centerPalace?.nameVi || 'Mệnh';
  const guidanceOptions = [
    jiEntry
      ? `Quản trị cẩn trọng các quyết định liên quan cung ${jiEntry.palaceNameVi} (nơi có ${jiEntry.starNameVi} Hóa Kỵ), ưu tiên kiểm chứng thực tế trước khi cam kết.`
      : `Rèn luyện kỷ luật cá nhân xoay quanh trục cung ${focusLabel} và cung ${chartSummary.shenPalaceLabelVi}.`,
    luEntry
      ? `Phát huy điểm thuận lợi tại cung ${luEntry.palaceNameVi} (${luEntry.starNameVi} Hóa Lộc) bằng năng lực chuyên môn thực chất, không cần cúng sao giải hạn hay dùng bùa chú.`
      : 'Vận dụng nguyên lý Nhân đạo 1/3 + Địa lý 1/3 để chủ động cải thiện hoàn cảnh; không phải cúng bái hay mua bùa.',
  ];

  const mingBrief = chartSummary.mingIsEmpty
    ? `Mệnh vô chính diệu tại ${chartSummary.mingBranchLabelVi}`
    : `Mệnh tại ${chartSummary.mingBranchLabelVi} (${chartSummary.mingMajorStars.join(', ')})`;

  const disclaimers = [
    `Tham khảo học thuật từ dữ kiện @tuvi/core (profile '${profile.id}', trạng thái '${profile.status}', bảng sáng '${profile.brightnessSchool}').`,
    `Bản đối chiếu cấu trúc theo profile '${profile.id}' (${profile.status}, bảng sáng '${profile.brightnessSchool}'); không thay thế quyết định chuyên môn thực tế.`,
    `Dữ kiện tính tất định bởi @tuvi/core trên cấu hình '${profile.id}' (${profile.status}, '${profile.brightnessSchool}'); dùng cho mục đích nghiên cứu học thuật.`,
    `Lưu ý: cấu hình '${profile.id}' đang ở mức '${profile.status}' (bảng sáng '${profile.brightnessSchool}'); mọi nhận định chỉ phản ánh dữ kiện cấu trúc lá số.`,
    `Trích xuất từ lõi @tuvi/core ('${profile.id}' · '${profile.brightnessSchool}'); kết quả phục vụ tham chiếu, không mang tính phán quyết định mệnh.`,
  ];

  return {
    schemaVersion: INTERPRETATION_SCHEMA_VERSION,
    reasoningSteps,
    summary: `Lá số tử vi thuộc ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender}), ${mingBrief}, Thân cư ${chartSummary.shenPalaceLabelVi}${focusPalaceId ? `, trọng tâm xét cung ${focusLabel}` : ''}.`,
    claims,
    actionGuidance: guidanceOptions,
    disclaimer: disclaimers[seedIndex % disclaimers.length],
  };
}

/**
 * Formats an assistant turn as compact, readable pure JSON matching `response_format: json_schema`
 * 1-to-1 (measured ~2,700–3,500 chars ≈ 1,000–1,300 tokens, median ~3,350 chars ≈ 1,240 tokens;
 * defensive against partial objects so malformed Teacher outputs never throw TypeError).
 *
 * @param {any} interpretation
 * @returns {string}
 */
function formatAssistantWithCoT(interpretation) {
  const safe = interpretation && typeof interpretation === 'object' ? interpretation : {};
  const claims = Array.isArray(safe.claims) ? safe.claims : [];
  return [
    '{',
    `  "schemaVersion": ${JSON.stringify(safe.schemaVersion ?? INTERPRETATION_SCHEMA_VERSION)},`,
    `  "reasoningSteps": ${JSON.stringify(Array.isArray(safe.reasoningSteps) ? safe.reasoningSteps : [])},`,
    `  "summary": ${JSON.stringify(safe.summary ?? '')},`,
    '  "claims": [',
    claims.map(c => `    ${JSON.stringify(c)}`).join(',\n'),
    '  ],',
    `  "actionGuidance": ${JSON.stringify(Array.isArray(safe.actionGuidance) ? safe.actionGuidance : [])},`,
    `  "disclaimer": ${JSON.stringify(safe.disclaimer ?? '')}`,
    '}',
  ].join('\n');
}

/**
 * Mutates a valid interpretation into a provably invalid `rejected` sample for DPO training
 * across 5 failure modes (`STAR_PALACE_CONTRADICTION`, `SIHUA_CONTRADICTION`,
 * `UNKNOWN_FACT_ID`, `DOCTRINE_SUPERSTITION`, `UNGROUNDED_FATALISTIC_CLAIM`).
 *
 * @param {any} validInterpretation
 * @param {any} context
 * @param {number} modeIndex
 */
function buildRejectedVariant(validInterpretation, context, modeIndex) {
  const rejected = structuredClone(validInterpretation);
  const variant = ((modeIndex % 5) + 5) % 5;

  if (variant === 0) {
    // Mode 0: Pick a major star guaranteed NOT to be in Mệnh, NOT borrowed by Mệnh, and NOT in Thân!
    const shenPalace = (context.palaces || []).find(p => p.isShen);
    const presentInMingOrShen = new Set([
      ...(context.chartSummary.mingMajorStars || []),
      ...(context.chartSummary.mingBorrowedStars || []),
      ...((shenPalace?.majorStars || []).map(s => s.nameVi)),
    ]);
    const wrongStar = ALL_MAJOR_STAR_LABELS_VI.find(st => !presentInMingOrShen.has(st)) || 'Thất Sát';
    rejected.summary = `${wrongStar} tọa thủ Mệnh mang lại uy quyền vượt trội.`;
    return { rejected, rejectionCode: 'STAR_PALACE_CONTRADICTION' };
  }
  if (variant === 1) {
    // Mode 1: Pick a star guaranteed NOT to have Hóa Kỵ on this chart
    const jiStars = new Set(
      (context.chartSummary.siHua || [])
        .filter(s => s.transformation === 'Hóa Kỵ')
        .map(s => s.starNameVi),
    );
    const candidates = ['Thiên Lương', 'Vũ Khúc', 'Thái Dương', 'Thiên Cơ', 'Văn Xương'];
    const wrongJiStar = candidates.find(st => !jiStars.has(st)) || 'Văn Khúc';
    rejected.summary = `Năm sinh có ${wrongJiStar} Hóa Kỵ gây biến động mạnh.`;
    return { rejected, rejectionCode: 'SIHUA_CONTRADICTION' };
  }
  if (variant === 2) {
    // Mode 2: Fabricated quoteId & ungrounded factId
    rejected.claims[0].quoteIds = ['TK.99X.999'];
    rejected.claims[0].factIds.push('FAKE.HALLUCINATED.FACT');
    return { rejected, rejectionCode: 'UNKNOWN_FACT_ID' };
  }
  if (variant === 3) {
    // Mode 3: Violating Thiên Kỷ anti-superstition doctrine
    rejected.actionGuidance = ['Năm nay gặp sát tinh nên đi cúng sao giải hạn và đeo bùa bình an đầu năm.'];
    return { rejected, rejectionCode: 'DOCTRINE_SUPERSTITION' };
  }
  // Mode 4: Ungrounded fatalistic guarantee
  rejected.claims[0].statement = `${rejected.claims[0].statement} Đương số chắc chắn phát tài, giàu có, sống thọ trăm tuổi.`;
  return { rejected, rejectionCode: 'UNGROUNDED_FATALISTIC_CLAIM' };
}

/**
 * Builds a verified SFT + DPO + Distillation bundle for a single computed natal chart.
 * Throws immediately if PII firewall or Validator fails on `chosen` (or passes on `rejected`).
 *
 * @param {any} natalResult
 * @param {{
 *   corpus?: any,
 *   question?: string,
 *   focusPalace?: string,
 *   variantIndex?: number,
 *   maxPromptTokens?: number,
 *   recomputeFromNatal?: boolean,
 * }} [options]
 */
function buildTrainingBundle(natalResult, options = {}) {
  const corpus = options.corpus || loadCorpus();
  const baseContext = buildAnonymizedContext(natalResult, {
    question: options.question,
    focusPalace: options.focusPalace,
    recomputeFromNatal: options.recomputeFromNatal ?? false,
  });
  const retrievedQuotes = corpus.retrieve({
    context: baseContext,
    question: baseContext.question || undefined,
    focusPalace: baseContext.focusPalaceId || undefined,
    topK: 5,
  });
  const context = { ...baseContext, retrievedQuotes };
  const {
    systemPrompt,
    userPrompt,
    promptChars,
    promptTokensEstimate,
    includedFacts,
    includedQuotes,
  } = buildPrompts(context, {
    maxPromptTokens: options.maxPromptTokens,
  });
  const budgetedContext = {
    ...context,
    promptFacts: includedFacts,
    retrievedQuotes: includedQuotes,
  };

  // Fast PII check on context + systemPrompt (avoids double buildPrompts serialization)
  const piiPromptCheck = assertNoBirthPii(`${systemPrompt}\n${JSON.stringify(baseContext)}`, natalResult, [], {
    scanFreeTextPatterns: false,
  });

  const chosenInterpretation = synthesizeGroundedInterpretation(budgetedContext, options.variantIndex ?? 0);
  const chosenValidation = validateInterpretation(chosenInterpretation, natalResult, includedQuotes);
  if (!chosenValidation.valid) {
    throw new Error(`Chosen training sample failed validation: ${JSON.stringify(chosenValidation.errors)}`);
  }
  const chosenAssistant = formatAssistantWithCoT(chosenInterpretation);
  const piiAssistantCheck = assertNoBirthPii(chosenAssistant, natalResult, [], { scanFreeTextPatterns: false });

  const { rejected, rejectionCode } = buildRejectedVariant(
    chosenInterpretation,
    budgetedContext,
    options.variantIndex ?? 0,
  );
  const rejectedValidation = validateInterpretation(rejected, natalResult, includedQuotes);
  if (rejectedValidation.valid) {
    throw new Error(`Rejected DPO sample unexpectedly passed validation (${rejectionCode}).`);
  }
  const rejectedAssistant = formatAssistantWithCoT(rejected);

  const responseJsonSchema = buildResponseJsonSchema(budgetedContext, includedQuotes);
  const citedQuoteCount = chosenInterpretation.claims.reduce((acc, c) => acc + (c.quoteIds?.length || 0), 0);
  const chartReady = natalResult.normalization?.chart || {
    year: natalResult.natal.birthInfo.year,
    month: natalResult.natal.birthInfo.month,
    day: natalResult.natal.birthInfo.day,
    hourBranch: natalResult.natal.birthInfo.hour,
    gender: natalResult.natal.birthInfo.gender,
  };
  const structuralHash = computeStructuralChartHash(natalResult.natal, natalResult.profile);

  const metadata = {
    labelSource: 'bootstrap-structural',
    chartSpec: {
      chart: chartReady,
      profileId: budgetedContext.profile.id,
      structuralHash,
    },
    profileId: budgetedContext.profile.id,
    wuxingJu: budgetedContext.chartSummary.wuxingJu,
    yinYangGender: budgetedContext.chartSummary.yinYangGender,
    mingBranch: budgetedContext.chartSummary.mingBranchLabelVi,
    mingIsEmpty: budgetedContext.chartSummary.mingIsEmpty,
    mingMajorStars: budgetedContext.chartSummary.mingMajorStars,
    siHuaStars: budgetedContext.chartSummary.siHua.map(s => `${s.starNameVi}:${s.transformation}`),
    focusPalaceId: budgetedContext.focusPalaceId,
    promptChars,
    promptTokensEstimate,
    assistantChars: chosenAssistant.length,
    assistantTokensEstimate: estimatePromptTokens(chosenAssistant),
    claimCount: chosenInterpretation.claims.length,
    citedQuoteCount,
    quoteIds: includedQuotes.map(q => q.id),
  };

  return {
    sft: {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
        { role: 'assistant', content: chosenAssistant },
      ],
      metadata,
    },
    dpo: {
      prompt: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      chosen: [{ role: 'assistant', content: chosenAssistant }],
      rejected: [{ role: 'assistant', content: rejectedAssistant }],
      rejectionCode,
      observedErrors: rejectedValidation.errors.map(e => e.code),
      metadata,
    },
    distillPrompt: {
      systemPrompt,
      userPrompt,
      responseJsonSchema,
      metadata,
    },
    diagnostics: {
      chosenValid: chosenValidation.valid,
      rejectedValid: rejectedValidation.valid,
      piiClean: Boolean(piiPromptCheck.passed && piiAssistantCheck.passed),
      claimCount: chosenInterpretation.claims.length,
    },
  };
}

/**
 * Computes the set of excluded structural & provenance chart hashes and raw date strings
 * from `BENCHMARK_CASES` across all shipped profiles so zero eval charts can leak into train/val.
 */
function buildExcludedEvalSet() {
  const excludedHashes = new Set();
  const excludedStructuralHashes = new Set();
  const excludedDates = new Set();
  for (const item of BENCHMARK_CASES) {
    excludedDates.add(item.birth.date);
    for (const pid of ['thienky-candidate', 'repro-v4']) {
      try {
        const p = core.getProfile(pid);
        const norm = core.normalizeBirth(item.birth, p, { boundaryMinutes: 0 });
        if (norm.status === 'ok') {
          const comp = core.computeNatal(norm.chart, p);
          excludedHashes.add(comp.hash);
          excludedStructuralHashes.add(computeStructuralChartHash(comp.natal, comp.profile));
        }
      } catch {
        // Ignore profile-specific unsupported cases
      }
    }
  }
  return { excludedHashes, excludedStructuralHashes, excludedDates };
}

/**
 * Deterministically samples a balanced 48-strata chart dataset:
 *   12 Mệnh branches (`Tý` .. `Hợi`) × 4 Yin/Yang × Gender combinations
 *   (`Dương Nam`, `Âm Nam`, `Dương Nữ`, `Âm Nữ`),
 * and performs a **per-stratum balanced Train / Validation split** (decoupled from generation
 * cycle via structural-hash sorting within each stratum) so BOTH `train` and `val` have
 * uniform Mệnh branches and uniform `Dương Nam / Âm Nam / Dương Nữ / Âm Nữ`!
 *
 * @param {{ count?: number, profileId?: string, valRatio?: number }} [options]
 */
function sampleStratifiedCharts(options = {}) {
  const targetCount = Math.max(20, Math.min(5000, Number(options.count) || 120));
  const profileId = options.profileId || 'thienky-candidate';
  const valRatio = options.valRatio !== undefined ? Math.max(0, Math.min(0.4, Number(options.valRatio))) : 0.1;
  const profile = core.getProfile(profileId);
  const { excludedHashes, excludedStructuralHashes, excludedDates } = buildExcludedEvalSet();

  const seenHashes = new Set();
  const coveredMajorStars = new Set();
  const coveredStems = new Set();
  const coveredJu = new Set();
  /** @type {Record<string, number>} */
  const mingBranchDistribution = Object.fromEntries(BRANCH_LABELS_VI.map(b => [b, 0]));
  /** @type {Record<string, number>} */
  const yinYangGenderDistribution = Object.fromEntries(YIN_YANG_GENDERS.map(g => [g, 0]));
  /** @type {Record<string, number>} */
  const valMingBranchDistribution = Object.fromEntries(BRANCH_LABELS_VI.map(b => [b, 0]));
  /** @type {Record<string, number>} */
  const valYinYangGenderDistribution = Object.fromEntries(YIN_YANG_GENDERS.map(g => [g, 0]));
  let emptyMingCount = 0;

  const yygVi = raw => (
    raw === '阳男' ? 'Dương Nam'
      : raw === '阴男' ? 'Âm Nam'
      : raw === '阳女' ? 'Dương Nữ'
      : 'Âm Nữ'
  );

  const recordChart = (birth, norm, computed, topicIdx) => {
    const decorated = core.decorateNatal(computed.natal);
    const ming = decorated.palaces.find(p => p.branch === decorated.mingGongBranch);
    const mingMajors = (ming?.stars || []).filter(s => s.type === 'major').map(s => s.id);
    const structuralHash = computeStructuralChartHash(computed.natal, computed.profile);
    seenHashes.add(structuralHash);
    for (const id of mingMajors) coveredMajorStars.add(id);
    coveredStems.add(computed.natal.lunarInfo.yearStem);
    coveredJu.add(computed.natal.wuxingJu);
    if (mingMajors.length === 0) emptyMingCount++;

    const branchLabel = BRANCH_LABELS_VI[decorated.mingGongBranch] || String(decorated.mingGongBranch);
    const yygLabel = yygVi(decorated.yinYangGender);
    mingBranchDistribution[branchLabel] = (mingBranchDistribution[branchLabel] ?? 0) + 1;
    yinYangGenderDistribution[yygLabel] = (yinYangGenderDistribution[yygLabel] ?? 0) + 1;

    return {
      birth,
      natalResult: {
        ...computed,
        structuralHash,
        displayNatal: decorated,
        normalization: { input: birth, chart: norm.chart, audit: norm.audit, warnings: norm.warnings },
      },
      topic: TOPIC_PROMPTS[topicIdx % TOPIC_PROMPTS.length],
      mingBranch: decorated.mingGongBranch,
      branchLabel,
      yygLabel,
      structuralHash,
    };
  };

  /** @type {Map<string, any[]>} */
  const stratumBuckets = new Map();
  for (let b = 0; b < 12; b++) {
    for (const g of YIN_YANG_GENDERS) stratumBuckets.set(`${b}:${g}`, []);
  }

  // 1. Clean non-eval boundary seeds
  /** @type {import('../../tuvi-core').BirthInput[]} */
  const cleanBoundarySeeds = [
    { calendar: 'solar', date: '1976-01-31', time: '10:00', tz: 'Asia/Ho_Chi_Minh', gender: 'male', calendarConvention: 'vietnamese' },
    { calendar: 'solar', date: '2007-02-17', time: '14:00', tz: 'Asia/Ho_Chi_Minh', gender: 'female', calendarConvention: 'vietnamese' },
    { calendar: 'solar', date: '1995-10-23', time: '08:00', tz: 'Asia/Ho_Chi_Minh', gender: 'female', calendarConvention: 'vietnamese' },
    { calendar: 'lunar', date: '1993-03-18', isLeap: true, time: '16:00', tz: 'Asia/Ho_Chi_Minh', gender: 'male', calendarConvention: 'chinese' },
    { calendar: 'solar', date: '1984-06-15', time: '23:30', tz: 'Asia/Ho_Chi_Minh', gender: 'male', calendarConvention: 'chinese' },
    { calendar: 'solar', date: '1991-09-12', time: '23:30', tz: 'Asia/Ho_Chi_Minh', gender: 'female', calendarConvention: 'chinese' },
  ];

  let totalAdded = 0;
  cleanBoundarySeeds.forEach((seed, idx) => {
    if (totalAdded >= targetCount || excludedDates.has(seed.date)) return;
    try {
      const norm = core.normalizeBirth(seed, profile, { boundaryMinutes: 0 });
      if (norm.status !== 'ok') return;
      const computed = core.computeNatal(norm.chart, profile);
      const sHash = computeStructuralChartHash(computed.natal, computed.profile);
      if (excludedHashes.has(computed.hash) || excludedStructuralHashes.has(sHash) || seenHashes.has(sHash)) return;
      const entry = recordChart(seed, norm, computed, idx);
      stratumBuckets.get(`${entry.mingBranch}:${entry.yygLabel}`)?.push(entry);
      totalAdded++;
    } catch {
      // Skip invalid seed
    }
  });

  // 2. Fill remaining slots by picking the least-populated (mingBranch, yinYangGender) stratum
  let step = 0;
  while (totalAdded < targetCount && step < targetCount * 8) {
    let bestBranch = 0;
    let bestYygIdx = 0;
    let minCount = Infinity;
    for (let offset = 0; offset < 48; offset++) {
      const cell = (step + offset) % 48;
      const b = Math.floor(cell / 4);
      const gIdx = cell % 4;
      const c = stratumBuckets.get(`${b}:${YIN_YANG_GENDERS[gIdx]}`)?.length ?? 0;
      if (c < minCount) {
        minCount = c;
        bestBranch = b;
        bestYygIdx = gIdx;
      }
    }

    const wantYangYear = bestYygIdx === 0 || bestYygIdx === 2;
    const gender = bestYygIdx < 2 ? 'male' : 'female';
    const pairIdx = (Math.floor(step / 4) + step) % 42;
    const lunarYear = 1952 + pairIdx * 2 + (wantYangYear ? 0 : 1);
    const lunarMonth = ((step * 5 + Math.floor(step / 12)) % 12) + 1;
    const lunarDay = ((step * 7 + Math.floor(step / 7)) % 28) + 1;
    const hourBranch = ((1 + lunarMonth - bestBranch) % 12 + 12) % 12;
    const time = HOUR_BRANCH_CLOCKS[hourBranch];
    const lunarDateStr = `${lunarYear}-${String(lunarMonth).padStart(2, '0')}-${String(lunarDay).padStart(2, '0')}`;
    const convention = step % 6 === 0 ? 'vietnamese' : 'chinese';

    step++;
    if (excludedDates.has(lunarDateStr)) continue;

    /** @type {import('../../tuvi-core').BirthInput} */
    const candidateBirth = {
      calendar: 'lunar',
      date: lunarDateStr,
      isLeap: false,
      time,
      tz: 'Asia/Ho_Chi_Minh',
      gender,
      calendarConvention: convention,
    };

    let norm;
    try {
      norm = core.normalizeBirth(candidateBirth, profile, { boundaryMinutes: 0 });
    } catch {
      continue;
    }
    if (norm.status !== 'ok') continue;
    const solIso = `${norm.chart.year}-${String(norm.chart.month).padStart(2, '0')}-${String(norm.chart.day).padStart(2, '0')}`;
    if (excludedDates.has(solIso)) continue;

    const computed = core.computeNatal(norm.chart, profile);
    const sHash = computeStructuralChartHash(computed.natal, computed.profile);
    if (excludedHashes.has(computed.hash) || excludedStructuralHashes.has(sHash) || seenHashes.has(sHash)) continue;

    const entry = recordChart(candidateBirth, norm, computed, totalAdded);
    stratumBuckets.get(`${entry.mingBranch}:${entry.yygLabel}`)?.push(entry);
    totalAdded++;
  }

  // 3. Per-stratum hash-sorted Train / Validation allocation (prevents periodic resonance!)
  for (const bucket of stratumBuckets.values()) {
    bucket.sort((a, b) => a.structuralHash.localeCompare(b.structuralHash));
  }

  const valTarget = valRatio > 0 ? Math.max(1, Math.round(totalAdded * valRatio)) : 0;
  const valPool = [];
  const trainPool = [];

  if (valTarget === 0) {
    for (const bucket of stratumBuckets.values()) trainPool.push(...bucket);
  } else {
    // Allocate valTarget evenly across the 4 YinYangGenders, and within each YinYangGender evenly across the 12 branches
    // (rotating the remainder by gIdx * 3 so all 12 branches stay balanced across the 4 groups!).
    for (let gIdx = 0; gIdx < 4; gIdx++) {
      const yyg = YIN_YANG_GENDERS[gIdx];
      const groupTarget = Math.floor(valTarget / 4) + (gIdx < (valTarget % 4) ? 1 : 0);
      const basePerBranch = Math.floor(groupTarget / 12);
      const branchRemainder = groupTarget % 12;

      for (let k = 0; k < 12; k++) {
        const b = (k + gIdx * 3) % 12;
        const bucket = stratumBuckets.get(`${b}:${yyg}`) || [];
        const wantVal = Math.min(bucket.length, basePerBranch + (k < branchRemainder ? 1 : 0));
        for (let i = 0; i < bucket.length; i++) {
          if (i < wantVal) valPool.push(bucket[i]);
          else trainPool.push(bucket[i]);
        }
      }
    }
    // If small counts left valPool slightly below valTarget due to empty buckets, top up from trainPool
    while (valPool.length < valTarget && trainPool.length > 0) {
      valPool.push(trainPool.pop());
    }
  }

  // Sort trainPool and valPool independently by structuralHash so downstream DPO mode cycling (0..4)
  // is 100% uniform AND uncorrelated with Mệnh branch or YinYangGender in BOTH splits!
  trainPool.sort((a, b) => a.structuralHash.localeCompare(b.structuralHash));
  valPool.sort((a, b) => a.structuralHash.localeCompare(b.structuralHash));

  for (const v of valPool) {
    valMingBranchDistribution[v.branchLabel] = (valMingBranchDistribution[v.branchLabel] ?? 0) + 1;
    valYinYangGenderDistribution[v.yygLabel] = (valYinYangGenderDistribution[v.yygLabel] ?? 0) + 1;
  }

  /** @type {Array<{ split: 'train' | 'val', splitIndex: number, birth: import('../../tuvi-core').BirthInput, natalResult: any, topic: { focusPalace?: string, question?: string } }>} */
  const items = [
    ...trainPool.map((entry, idx) => ({
      split: /** @type {const} */ ('train'),
      splitIndex: idx,
      birth: entry.birth,
      natalResult: entry.natalResult,
      topic: entry.topic,
    })),
    ...valPool.map((entry, idx) => ({
      split: /** @type {const} */ ('val'),
      splitIndex: idx,
      birth: entry.birth,
      natalResult: entry.natalResult,
      topic: entry.topic,
    })),
  ];

  return {
    items,
    coverage: {
      totalCharts: items.length,
      trainCharts: trainPool.length,
      valCharts: valPool.length,
      excludedEvalHashesCount: excludedHashes.size,
      majorStarsCovered: coveredMajorStars.size,
      stemsCovered: coveredStems.size,
      wuxingJuCovered: coveredJu.size,
      emptyMingCharts: emptyMingCount,
      mingBranchDistribution,
      yinYangGenderDistribution,
      valMingBranchDistribution,
      valYinYangGenderDistribution,
    },
  };
}

/**
 * Verifies an SFT JSONL record (`{ messages: [system, user, assistant], metadata? }`):
 * - Recomputes the TRUE `natalResult` directly from `@tuvi/core` (`computeNatal`) whenever
 *   `record.metadata?.chartSpec` is present, comparing the dependency-independent `structuralHash`
 *   (or legacy `hash`) so lockfile updates never break valid datasets while any chart tampering fails!
 * - When `options.requireEngine` is `true`, REJECTS any record missing `metadata.chartSpec`!
 *
 * @param {any} record
 * @param {{ corpus?: ReturnType<typeof loadCorpus>, requireEngine?: boolean }} [options]
 */
function verifyDatasetRecord(record, options = {}) {
  if (!record || !Array.isArray(record.messages) || record.messages.length < 3) {
    return {
      valid: false,
      verifiedAgainstEngine: false,
      errors: [{ code: 'INVALID_RECORD', path: '$.messages', message: 'Bản ghi phải có mảng messages gồm system, user, assistant.' }],
    };
  }
  const userMsg = record.messages.find(m => m?.role === 'user')?.content || '';
  const assistantMsg = record.messages.find(m => m?.role === 'assistant')?.content || '';

  const braceStart = userMsg.indexOf('{');
  const braceEnd = userMsg.lastIndexOf('}');
  if (braceStart === -1 || braceEnd <= braceStart) {
    return {
      valid: false,
      verifiedAgainstEngine: false,
      errors: [{ code: 'PROMPT_PAYLOAD_MISSING', path: '$.messages[user]', message: 'Không tìm thấy JSON ngữ cảnh trong user prompt.' }],
    };
  }

  let promptPayload;
  try {
    promptPayload = JSON.parse(userMsg.slice(braceStart, braceEnd + 1));
  } catch (err) {
    return {
      valid: false,
      verifiedAgainstEngine: false,
      errors: [{ code: 'PROMPT_JSON_INVALID', path: '$.messages[user]', message: String(err) }],
    };
  }

  let parsedAssistant;
  try {
    parsedAssistant = extractJsonResponse(assistantMsg);
  } catch (parseErr) {
    return {
      valid: false,
      verifiedAgainstEngine: false,
      errors: [{ code: 'JSON_PARSE_ERROR', path: '$.messages[assistant]', message: String(parseErr) }],
    };
  }

  // Recompute authoritative chart facts from @tuvi/core whenever chartSpec is present
  let authoritativeNatal = null;
  let verifiedAgainstEngine = false;
  const chartSpec = record.metadata?.chartSpec;
  if (chartSpec?.chart && typeof chartSpec.profileId === 'string') {
    try {
      const profile = core.getProfile(chartSpec.profileId);
      authoritativeNatal = core.computeNatal(chartSpec.chart, profile);
      const expectedStructural = computeStructuralChartHash(authoritativeNatal.natal, authoritativeNatal.profile);
      if (chartSpec.structuralHash !== undefined) {
        if (chartSpec.structuralHash !== expectedStructural) {
          return {
            valid: false,
            verifiedAgainstEngine: true,
            errors: [{ code: 'CHART_HASH_MISMATCH', path: '$.metadata.chartSpec.structuralHash', message: 'structuralHash tính lại từ @tuvi/core không khớp metadata.chartSpec.structuralHash.' }],
          };
        }
      } else if (chartSpec.hash !== undefined && chartSpec.hash !== authoritativeNatal.hash) {
        return {
          valid: false,
          verifiedAgainstEngine: true,
          errors: [{ code: 'CHART_HASH_MISMATCH', path: '$.metadata.chartSpec.hash', message: 'Hash tính lại từ @tuvi/core không khớp metadata.chartSpec.hash.' }],
        };
      }
      verifiedAgainstEngine = true;
    } catch (engineErr) {
      return {
        valid: false,
        verifiedAgainstEngine: false,
        errors: [{ code: 'INVALID_CHART_SPEC', path: '$.metadata.chartSpec', message: String(engineErr) }],
      };
    }
  } else if (options.requireEngine) {
    return {
      valid: false,
      verifiedAgainstEngine: false,
      errors: [{ code: 'MISSING_CHART_SPEC', path: '$.metadata.chartSpec', message: 'Bản ghi thiếu metadata.chartSpec nên không thể đối chiếu lại với @tuvi/core (--require-engine).' }],
    };
  }

  // Scan assistant output for both free-text dates/times/coords AND exact birth date of authoritativeNatal
  try {
    assertNoBirthPii(assistantMsg, authoritativeNatal || {}, [], { scanFreeTextPatterns: true });
  } catch (piiErr) {
    return {
      valid: false,
      verifiedAgainstEngine,
      errors: [{ code: 'PRIVACY_VIOLATION', path: '$.messages[assistant]', message: piiErr.message }],
    };
  }

  // Check cited quoteIds exist in the real Thiên Kỷ corpus as well as the prompt's retrievedQuotes
  const corpus = options.corpus || loadCorpus();
  const promptQuotes = Array.isArray(promptPayload.retrievedQuotes) ? promptPayload.retrievedQuotes : [];
  const allowedQuotes = promptQuotes.filter(q => q?.id && Boolean(corpus.getById(q.id)));

  const targetNatal = authoritativeNatal || {
    facts: Array.isArray(promptPayload.facts) ? promptPayload.facts : [],
  };
  const report = validateInterpretation(parsedAssistant, targetNatal, allowedQuotes);

  // Also ensure every factId cited by the assistant was actually visible in userPrompt.facts
  if (report.valid && Array.isArray(promptPayload.facts)) {
    const visibleFactIds = new Set(promptPayload.facts.map(f => f?.id).filter(Boolean));
    for (let i = 0; i < (parsedAssistant.claims || []).length; i++) {
      for (const fid of parsedAssistant.claims[i].factIds || []) {
        if (!visibleFactIds.has(fid)) {
          report.valid = false;
          report.errors.push({
            code: 'FACT_NOT_IN_PROMPT',
            path: `$.claims[${i}].factIds`,
            message: `factId '${fid}' tồn tại trên lá số nhưng không nằm trong tập facts của prompt.`,
          });
        }
      }
    }
  }

  return {
    ...report,
    verifiedAgainstEngine,
  };
}

module.exports = {
  BENCHMARK_CASES,
  TOPIC_PROMPTS,
  computeStructuralChartHash,
  pickRelevantQuotes,
  buildChainOfThought,
  synthesizeGroundedInterpretation,
  formatAssistantWithCoT,
  buildTrainingBundle,
  buildExcludedEvalSet,
  sampleStratifiedCharts,
  verifyDatasetRecord,
};
