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
 * Returns a canonical sexagenary & effective-lunar fingerprint
 * (`yearStem:yearBranch:lunarMonth:lunarDay:isLeapMonth:hourBranch:gender`)
 * that is invariant across 60-year cycles (e.g. solar 1990-08-15 and 2050-08-12).
 *
 * @param {any} natal
 * @returns {string}
 */
function computeSexagenaryFingerprint(natal) {
  const b = natal?.birthInfo || {};
  const l = natal?.lunarInfo || {};
  return [
    l.yearStem ?? '',
    l.yearBranch ?? '',
    l.lunarMonth ?? '',
    l.lunarDay ?? '',
    l.isLeapMonth ? '1' : '0',
    b.hour ?? '',
    b.gender ?? '',
  ].join(':');
}

/**
 * Computes a true date-stripped structural SHA-256 digest of `(sexagenary, chartStructure, profile)`:
 * - Strips Gregorian `birthInfo.{year,month,day}` and `lunarInfo.{lunarYear,fourPillars,fourPillarsLunar}`
 *   so two charts 60 years apart with identical palaces, Mệnh, Cục, stars, and Tứ Hóa
 *   (e.g. 1990-08-15 and 2050-08-12) produce the EXACT same `structuralHash`!
 * - Independent of `package-lock.json`, while catching any tampering of stars, palaces,
 *   stems, branches, Tứ Hóa, or profile rules.
 *
 * @param {any} natal
 * @param {any} [profile]
 * @returns {string}
 */
function computeStructuralChartHash(natal, profile) {
  const { birthInfo, lunarInfo, ...chartStructure } = natal || {};
  return core.canonicalHash({
    schemaVersion: 'tuvi.structural.v2',
    profile: {
      id: profile?.id ?? '',
      brightnessSchool: profile?.brightnessSchool ?? '',
      leapMonth: profile?.leapMonth ?? '',
      lateZi: profile?.lateZi ?? '',
      solarTime: profile?.solarTime ?? '',
    },
    sexagenary: {
      yearStem: lunarInfo?.yearStem ?? null,
      yearBranch: lunarInfo?.yearBranch ?? null,
      lunarMonth: lunarInfo?.lunarMonth ?? null,
      lunarDay: lunarInfo?.lunarDay ?? null,
      isLeapMonth: Boolean(lunarInfo?.isLeapMonth),
      hourBranch: birthInfo?.hour ?? null,
      gender: birthInfo?.gender ?? null,
    },
    chartStructure,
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
    // Match strictly against the visible quote text (`q.visibleText ?? q.text`) shown in userPrompt;
    // curated tags/section act only as a tie-breaker boost once the entity genuinely appears in the quote text!
    const visibleZone = foldVietnamese(String(q.visibleText ?? q.text ?? ''));
    const tagZone = foldVietnamese(`${q.tags || ''} ${q.section || ''}`);
    let relScore = 0;
    for (const parts of normalizedSpecs) {
      if (parts.every(part => hasFoldedPhrase(visibleZone, part))) {
        relScore += 3 * parts.length;
        if (parts.every(part => hasFoldedPhrase(tagZone, part))) {
          relScore += 1.5 * parts.length;
        }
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
 * Deterministic 32-bit mixing helper so independent phrasing slots do not lock-step on `seedIndex % k`.
 * @param {number} baseSeed
 * @param {number} salt
 * @returns {number}
 */
function mixSlotSeed(baseSeed, salt) {
  let h = (Math.imul(baseSeed + 1, 2654435761) ^ Math.imul(salt + 1, 2246822519)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 2246822519) >>> 0;
  return (h ^ (h >>> 13)) >>> 0;
}

/**
 * @template T
 * @param {readonly T[]} options
 * @param {number} baseSeed
 * @param {number} salt
 * @returns {T}
 */
function pickSlot(options, baseSeed, salt) {
  return options[mixSlotSeed(baseSeed, salt) % options.length];
}

/**
 * Generates a compact, schema-compliant structural bootstrap interpretation (`tuvi.interpretation.v0`)
 * grounded strictly in `context.promptFacts` and visible-text entity-verified `retrievedQuotes`.
 * Uses multi-slot compositional phrasing so bootstrap warm-up data avoids rigid 3-template repetition;
 * as noted in `TRAINING.md`, run `distill:dataset` with a Teacher LLM for full natural-language SFT prose.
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

  const baseSeed = (
    (Number(seedIndex) || 0) * 131
    + (mingPalace?.branch ?? 0) * 17
    + (chartSummary.wuxingJu ?? 0) * 7
    + usableFacts.length * 3
  ) >>> 0;

  /** @type {any[]} */
  const claims = [];
  let seq = 1;
  const nextId = () => `CLAIM.${seq++}`;

  const mingOpeners = [
    'Theo tử vi đẩu số, ',
    'Trên lá số tử vi, ',
    'Xét trục gốc của mệnh bàn, ',
    'Khảo sát cấu trúc bản mệnh, ',
    'Đối chiếu cung gốc trên bàn số, ',
    'Từ dữ kiện lập cực của mệnh bàn, ',
    'Theo phép an sao trên lá số tử vi, ',
    'Quan sát điểm tựa trung tâm của bàn số, ',
    'Phân tích nền tảng cung bản mệnh, ',
    '',
  ];

  const buildShenClause = salt => {
    if (!shenFact || !chartSummary.shenPalaceLabelVi) return '.';
    if (chartSummary.shenPalaceId === 'PALACE.MING') {
      return pickSlot([
        '; đồng thời cung Thân an ngay tại Mệnh tạo thế Mệnh Thân đồng cung.',
        ', kết hợp cấu trúc Thân cư Mệnh trên cùng một cung vị.',
        '; vị trí cung Thân trùng khớp trực tiếp với cung Mệnh.',
        ', đi cùng bố cục Mệnh Thân đồng cung tại cùng địa chi.',
        '; trục Mệnh và trục Thân cùng đặt chung tại cung Mệnh.',
        ', song hành thế Thân cư Mệnh trên mệnh bàn.',
        '; hơn nữa cung Thân đồng độ trực tiếp tại cung Mệnh.',
        ', kèm theo thế đứng Mệnh Thân đồng cung không tách cung.',
      ], baseSeed, salt);
    }
    const sp = chartSummary.shenPalaceLabelVi;
    return pickSlot([
      `, trong khi cung Thân cư tại cung ${sp}.`,
      `; phần cung Thân trên bàn số đặt ở trục cung ${sp}.`,
      `, kết hợp thế Thân cư ${sp} trong bố cục mười hai cung.`,
      `; còn cung Thân được an tại cung ${sp}.`,
      `, đồng thời ghi nhận cấu trúc Thân cư ${sp}.`,
      `; bên cạnh đó trục cung Thân đóng tại cung ${sp}.`,
      `, song hành cùng vị trí Thân cư ${sp} trên mệnh bàn.`,
      `; mặt khác cung Thân phân bổ về cung ${sp}.`,
    ], baseSeed, salt);
  };

  // Claim 1: Mệnh & Thân — purely structural statements + visible-text entity-matched quoteIds
  if (mingPalace && mingFact) {
    const opener = pickSlot(mingOpeners, baseSeed, 1);
    const b = chartSummary.mingBranchLabelVi;
    if (chartSummary.mingIsEmpty) {
      const emptyFacts = findFacts(
        f => f.subjectId === mingPalace.id && (f.predicate === 'HAS_NO_MAJOR_STAR' || f.predicate === 'BORROWS_OPPOSITE_MAJOR_STAR'),
      );
      const selected = [mingFact, ...(shenFact ? [shenFact] : []), ...emptyFacts];
      const qIds = pickRelevantQuotes(retrievedQuotes, ['vô chính diệu', ...chartSummary.mingBorrowedStars], 2);
      const emptyCore = pickSlot([
        `cung Mệnh an tại ${b} thuộc thế Mệnh vô chính diệu`,
        `cung Mệnh lập tại ${b} ở trạng thái Mệnh vô chính diệu`,
        `cung Mệnh đóng ở chi ${b} mang cấu trúc Mệnh vô chính diệu`,
        `cung Mệnh đặt tại địa chi ${b} là Mệnh vô chính diệu`,
        `tại địa chi ${b}, cung Mệnh rơi vào thế Mệnh vô chính diệu`,
        `địa chi ${b} an cung Mệnh theo bố cục Mệnh vô chính diệu`,
        `vị trí cung Mệnh tại ${b} biểu hiện thế Mệnh vô chính diệu`,
        `cung Mệnh tại chi ${b} không có chính tinh tọa thủ (Mệnh vô chính diệu)`,
      ], baseSeed, 2);
      const bs = chartSummary.mingBorrowedStars.join(', ');
      const borrowClause = chartSummary.mingBorrowedStars.length > 0
        ? pickSlot([
          `, mượn chính tinh ${bs} từ đối cung Thiên Di`,
          `, đối chiếu mượn chính tinh ${bs} bên đối cung Thiên Di`,
          `, mượn sao ${bs} từ cung đối diện Thiên Di trên trục tứ chính`,
          `, ghi nhận sao mượn ${bs} từ trục đối cung Thiên Di`,
          `, tham chiếu chính tinh ${bs} từ đối cung Thiên Di chiếu sang`,
          `, kết nối chính tinh ${bs} mượn ở cung Thiên Di xung chiếu`,
        ], baseSeed, 3)
        : '';
      const rawStmt = `${opener}${emptyCore}${borrowClause}${buildShenClause(4)}`;
      claims.push({
        id: nextId(),
        category: 'menh-than',
        statement: rawStmt.charAt(0).toUpperCase() + rawStmt.slice(1),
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
      const starCore = pickSlot([
        `cung Mệnh tại ${b} có ${starDetails} tọa thủ Mệnh`,
        `cung Mệnh an tại ${b} với ${starDetails} tọa thủ`,
        `${starDetails} tọa thủ cung Mệnh tại địa chi ${b}`,
        `cung Mệnh lập ở chi ${b}, quy tụ ${starDetails} trấn giữ`,
        `tại chi ${b}, cung Mệnh ghi nhận ${starDetails} đóng giữ`,
        `địa chi ${b} là nơi an cung Mệnh với ${starDetails} thủ mệnh`,
        `thế đứng cung Mệnh tại ${b} định hình bởi ${starDetails} tọa thủ`,
        `cung Mệnh đặt tại chi ${b}, được ${starDetails} tọa thủ làm nòng cốt`,
        `trung tâm cung Mệnh ở chi ${b} có sự hiện diện của ${starDetails}`,
        `${starDetails} đóng tại cung Mệnh ở địa chi ${b}`,
      ], baseSeed, 2);
      const rawStmt = `${opener}${starCore}${buildShenClause(4)}`;
      claims.push({
        id: nextId(),
        category: 'menh-than',
        statement: rawStmt.charAt(0).toUpperCase() + rawStmt.slice(1),
        assertions: selected.map(toAssertion),
        factIds: selected.map(f => f.id),
        quoteIds: qIds,
        confidence: 'high',
      });
    }
  }

  // Claim 2: Ngũ Hành Cục & Đại hạn mở đầu — quoteIds matched strictly on specific Cục label
  const firstDecadal = findFacts(f => f.predicate === 'HAS_DECADAL_AGE_RANGE' && Array.isArray(f.value))
    .sort((a, b) => a.value[0] - b.value[0])[0];
  if (juFact && chartSummary.wuxingJuLabelVi) {
    const selected = [juFact, ...(firstDecadal ? [firstDecadal] : [])];
    const decPalaceName = firstDecadal ? (palaceById.get(firstDecadal.subjectId)?.nameVi || firstDecadal.subjectId) : '';
    const juCore = pickSlot([
      `Ngũ hành cục là ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender})`,
      `Cục trên lá số thuộc ${chartSummary.wuxingJuLabelVi} ứng với mệnh ${chartSummary.yinYangGender}`,
      `Bàn số mang kết cấu ${chartSummary.wuxingJuLabelVi} của nhóm ${chartSummary.yinYangGender}`,
      `Về cục số, mệnh bàn thuộc ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender})`,
      `Khung ngũ hành bản mệnh định ở ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender})`,
      `Nền tảng ngũ hành cục của lá số là ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender})`,
    ], baseSeed, 5);
    const decText = firstDecadal
      ? pickSlot([
        `, đại hạn đầu ${firstDecadal.value[0]}–${firstDecadal.value[1]} tuổi khởi tại cung ${decPalaceName}.`,
        `; chu kỳ đại hạn mở đầu (${firstDecadal.value[0]}–${firstDecadal.value[1]} tuổi) đặt ở cung ${decPalaceName}.`,
        `, mở vận đại hạn tại cung ${decPalaceName} từ ${firstDecadal.value[0]} đến ${firstDecadal.value[1]} tuổi.`,
        `; nhịp đại hạn đầu tiên ${firstDecadal.value[0]}–${firstDecadal.value[1]} tuổi vận hành từ cung ${decPalaceName}.`,
        `, theo đó đại hạn ở cung ${decPalaceName} ${firstDecadal.value[0]}–${firstDecadal.value[1]} tuổi mở màn tiến trình vận hạn.`,
      ], baseSeed, 6)
      : '.';
    claims.push({
      id: nextId(),
      category: 'ngu-hanh-cuc',
      statement: `${juCore}${decText}`,
      assertions: selected.map(toAssertion),
      factIds: selected.map(f => f.id),
      quoteIds: pickRelevantQuotes(retrievedQuotes, [chartSummary.wuxingJuLabelVi], 1),
      confidence: 'high',
    });
  }

  // Claim 3: Tứ Hóa bản mệnh — quoteIds require co-occurrence of [starNameVi, transformation]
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
          extraPattern = '; ghi nhận tổ hợp Hóa Lộc và Hóa Kỵ đồng cung (Lộc phùng Kỵ)';
        }
        if (set.has('Hóa Khoa') && set.has('Hóa Kỵ')) {
          siHuaSpecs.push('khoa phùng kỵ');
          extraPattern = '; ghi nhận tổ hợp Hóa Khoa và Hóa Kỵ đồng cung (Khoa phùng Kỵ)';
        }
      }
      const shIntro = pickSlot([
        'Tứ Hóa bản mệnh gồm ',
        'Trục biến hóa Tứ Hóa tiên thiên ghi nhận ',
        'Bốn sao Tứ Hóa theo can năm an lần lượt là ',
        'Cấu trúc Tứ Hóa gốc trên bàn số phân bổ gồm ',
        'Hệ thống Tứ Hóa bản mệnh xác lập ',
        'Dữ kiện Tứ Hóa tiên thiên thể hiện ',
      ], baseSeed, 7);
      claims.push({
        id: nextId(),
        category: 'tu-hoa',
        statement: `${shIntro}${siHuaClauses}${extraPattern}.`,
        assertions: siHuaFacts.map(toAssertion),
        factIds: siHuaFacts.map(f => f.id),
        quoteIds: pickRelevantQuotes(retrievedQuotes, siHuaSpecs, 2),
        confidence: 'high',
      });
    }
  }

  // Claim 4: Cung trọng tâm & Đối cung — quoteIds matched strictly on visible quote text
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
      /** @type {Array<string | string[]>} */
      const centerSpecs = [];
      if (centerMajorFacts.length > 0) {
        for (const st of centerStarNames) {
          centerSpecs.push(centerPalace.id !== 'PALACE.MING' ? [centerPalace.nameVi, st] : st);
        }
      } else if (centerPalace.id !== 'PALACE.MING') {
        centerSpecs.push([centerPalace.nameVi, oppName]);
      }
      const tpStmt = centerMajorFacts.length > 0
        ? pickSlot([
          `Cung ${centerPalace.nameVi} có ${centerStarNames.join(', ')} tọa thủ, xung chiếu trực tiếp với đối cung ${oppName}.`,
          `Xét tuyến đối xứng, cung ${centerPalace.nameVi} (${centerStarNames.join(', ')} đóng giữ) tạo trục tương tác trực diện với cung ${oppName}.`,
          `Trên trục xung chiếu, ${centerStarNames.join(', ')} tọa thủ cung ${centerPalace.nameVi}, đối ứng trực tiếp cùng cung ${oppName}.`,
          `Trọng tâm cung ${centerPalace.nameVi} quy tụ ${centerStarNames.join(', ')}, luôn cần đọc đồng bộ với đối cung ${oppName}.`,
          `Tại cung ${centerPalace.nameVi} có ${centerStarNames.join(', ')} trấn giữ; khi luận giải phải phối hợp tuyến đối cung ${oppName}.`,
        ], baseSeed, 8)
        : pickSlot([
          `Cung ${centerPalace.nameVi} xung chiếu trực tiếp với đối cung ${oppName} trên trục tứ chính.`,
          `Xét quan hệ cung vị, cung ${centerPalace.nameVi} nằm đối diện trực tiếp với cung ${oppName} trên bàn số.`,
          `Trên tuyến đối cung, ${centerPalace.nameVi} và ${oppName} tạo thành cặp trục đối xứng trực tiếp.`,
          `Khảo sát cung ${centerPalace.nameVi} luôn đặt đồng bộ trong thế đối chiếu cùng cung ${oppName}.`,
          `Trục ${centerPalace.nameVi} – ${oppName} giữ quan hệ đối cung trực tiếp trong cấu trúc tam phương tứ chính.`,
        ], baseSeed, 8);
      claims.push({
        id: nextId(),
        category: 'tam-phuong',
        statement: tpStmt,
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
  const oppOfFocusId = findFacts(f => f.subjectId === (centerPalace?.id || 'PALACE.MING') && f.predicate === 'OPPOSITE_TO')[0]?.objectId;
  const oppFocusLabel = (oppOfFocusId && palaceById.get(oppOfFocusId)?.nameVi) || 'Thiên Di';

  // Compositional structural & methodological guidance (8 × 6 × 5 = 240+ masked variants per slot, zero unsourced personality claims)
  const g1Verb = pickSlot([
    'Khi đối chiếu thực tế,',
    'Trong quá trình khảo sát lá số,',
    'Để kiểm chứng dữ kiện khách quan,',
    'Theo trình tự đọc bàn số,',
    'Khi tra cứu chuyên đề trên mệnh bàn,',
    'Ở bước rà soát cấu trúc cung vị,',
    'Nhằm giữ độ chính xác khi tham chiếu,',
    'Từ bố cục dữ kiện đã trích xuất,',
  ], baseSeed, 9);
  const g1Target = jiEntry
    ? pickSlot([
      `cần xem đồng bộ cung ${jiEntry.palaceNameVi} (${jiEntry.starNameVi} Hóa Kỵ) cùng tuyến tam phương tứ chính`,
      `nên đặt biến hóa ${jiEntry.starNameVi} Hóa Kỵ tại cung ${jiEntry.palaceNameVi} trong mối liên hệ với đối cung`,
      `ưu tiên kiểm tra tương quan giữa cung ${jiEntry.palaceNameVi} (có ${jiEntry.starNameVi} Hóa Kỵ) và trục ${focusLabel}`,
      `hãy đối chiếu vị trí ${jiEntry.starNameVi} Hóa Kỵ ở cung ${jiEntry.palaceNameVi} với các cung tam hợp liên đới`,
      `cần đọc kèm cung ${jiEntry.palaceNameVi} nơi đóng ${jiEntry.starNameVi} Hóa Kỵ thay vì tách rời từng sao đơn lẻ`,
      `lưu ý phối hợp dữ kiện ${jiEntry.starNameVi} Hóa Kỵ tại cung ${jiEntry.palaceNameVi} cùng cung Thân (${chartSummary.shenPalaceLabelVi})`,
    ], baseSeed, 18)
    : pickSlot([
      `cần đọc đồng bộ trục cung ${focusLabel} – ${oppFocusLabel} cùng hai cung tam hợp`,
      `nên phối hợp dữ kiện cung ${focusLabel} với cung Thân (${chartSummary.shenPalaceLabelVi}) trên toàn bàn số`,
      `ưu tiên đối chiếu tương quan giữa cung ${focusLabel} và đối cung ${oppFocusLabel}`,
      `hãy kiểm tra đầy đủ bốn cung tam phương tứ chính xoay quanh cung ${focusLabel}`,
      `cần đặt cung ${focusLabel} trong tổng thể liên kết với cung ${oppFocusLabel} và cung ${chartSummary.shenPalaceLabelVi}`,
      `lưu ý xem xét đồng thời cung ${focusLabel} và tuyến đối chiếu ${oppFocusLabel} thay vì nhìn đơn cung`,
    ], baseSeed, 18);
  const g1Close = pickSlot([
    'trước khi rút ra nhận định.',
    'để tránh suy diễn ngoài tập facts.',
    'nhằm bảo đảm tính nhất quán với dữ kiện @tuvi/core.',
    'dựa trên hiện trạng thực tế của đương số.',
    'thay vì tách lẻ từng chi tiết rời rạc.',
  ], baseSeed, 19);

  const g2Frame = luEntry
    ? pickSlot([
      `Với dữ kiện ${luEntry.starNameVi} Hóa Lộc tại cung ${luEntry.palaceNameVi},`,
      `Trên phương diện vận dụng nguyên lý Tam Tài (kèm mốc ${luEntry.starNameVi} Hóa Lộc ở cung ${luEntry.palaceNameVi}),`,
      `Đối chiếu mốc ${luEntry.starNameVi} Hóa Lộc tại cung ${luEntry.palaceNameVi} theo học thuyết Thiên Kỷ,`,
      `Khi tham khảo vị trí ${luEntry.starNameVi} Hóa Lộc ở cung ${luEntry.palaceNameVi},`,
      `Gắn kết dữ kiện cung ${luEntry.palaceNameVi} (${luEntry.starNameVi} Hóa Lộc) với nguyên tắc Thiên – Địa – Nhân,`,
      `Xét điểm phân bổ ${luEntry.starNameVi} Hóa Lộc tại cung ${luEntry.palaceNameVi} dưới góc nhìn thực tiễn,`,
      `Từ thông tin ${luEntry.starNameVi} Hóa Lộc đóng ở cung ${luEntry.palaceNameVi},`,
      `Kết hợp mốc cấu trúc cung ${luEntry.palaceNameVi} (${luEntry.starNameVi} Hóa Lộc) và phương pháp Thiên Kỷ,`,
    ], baseSeed, 10)
    : pickSlot([
      'Theo nguyên lý Tam Tài (Thiên 1/3 – Địa 1/3 – Nhân 1/3) của hệ Thiên Kỷ,',
      'Áp dụng tinh thần Dĩ quả quyết hành trong nghiên cứu mệnh lý,',
      'Đặt lá số trong khung tham chiếu Nhân đạo 1/3 và Địa lý 1/3,',
      'Dựa trên quan điểm học thuật thực chứng của khóa giảng Thiên Kỷ,',
      'Khi sử dụng bản đối chiếu cấu trúc vào đời sống thực tế,',
      'Theo nguyên tắc tiếp cận phi mê tín của hệ phái Thiên Kỷ,',
    ], baseSeed, 10);
  const g2Action = pickSlot([
    'trọng tâm luôn đặt ở quyết định thực tế và điều kiện môi trường cụ thể;',
    'mọi phương án cần dựa trên hành động thực tiễn và tri thức kiểm chứng được;',
    'ưu tiên giải pháp thực tế về công việc, sinh hoạt và môi trường cư ngụ;',
    'chỉ sử dụng dữ kiện bàn số như bản đồ tham khảo cho kế hoạch thực tiễn;',
    'kết quả thực tế phụ thuộc vào lựa chọn hành động cụ thể của con người;',
    'hướng xử lý đúng đắn luôn đi từ phân tích hoàn cảnh thực tế và năng lực chuyên môn;',
  ], baseSeed, 20);
  const g2AntiSuperstition = pickSlot([
    'tuyệt đối không cần cúng sao giải hạn hay dùng bùa chú.',
    'không phải cúng bái hay mua bùa dưới bất kỳ hình thức nào.',
    'hãy bài trừ mê tín như đeo bùa, cúng bái hoặc giải hạn hình thức.',
    'không áp dụng các nghi lễ cúng giải hạn hay bùa chú vô căn cứ.',
    'tuyệt đối tránh xa việc mua bùa, yểm bùa hay cúng sao giải hạn.',
  ], baseSeed, 21);

  const guidanceOptions = [
    `${g1Verb} ${g1Target} ${g1Close}`,
    `${g2Frame} ${g2Action} ${g2AntiSuperstition}`,
  ];

  const mingBrief = chartSummary.mingIsEmpty
    ? pickSlot([
      `Mệnh vô chính diệu tại ${chartSummary.mingBranchLabelVi}`,
      `cung Mệnh tại ${chartSummary.mingBranchLabelVi} thuộc thế Mệnh vô chính diệu`,
      `thế Mệnh vô chính diệu an ở chi ${chartSummary.mingBranchLabelVi}`,
      `Mệnh lập tại ${chartSummary.mingBranchLabelVi} (Mệnh vô chính diệu)`,
    ], baseSeed, 11)
    : pickSlot([
      `Mệnh tại ${chartSummary.mingBranchLabelVi} (${chartSummary.mingMajorStars.join(', ')})`,
      `cung Mệnh an tại ${chartSummary.mingBranchLabelVi} có ${chartSummary.mingMajorStars.join(', ')} tọa thủ`,
      `${chartSummary.mingMajorStars.join(', ')} tọa thủ Mệnh ở chi ${chartSummary.mingBranchLabelVi}`,
      `trục Mệnh đóng tại ${chartSummary.mingBranchLabelVi} quy tụ ${chartSummary.mingMajorStars.join(', ')}`,
    ], baseSeed, 11);

  const sumHead = pickSlot([
    `Lá số tử vi thuộc ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender})`,
    `Tổng quan mệnh bàn ${chartSummary.yinYangGender} mang cục số ${chartSummary.wuxingJuLabelVi}`,
    `Cấu trúc bàn số định hình trên nền ${chartSummary.wuxingJuLabelVi} của mệnh ${chartSummary.yinYangGender}`,
    `Khung tổng cục ghi nhận ${chartSummary.wuxingJuLabelVi} (${chartSummary.yinYangGender})`,
    `Theo hệ Thiên Kỷ, mệnh bàn ${chartSummary.yinYangGender} thuộc ${chartSummary.wuxingJuLabelVi}`,
    `Bức tranh cấu trúc của đương số ${chartSummary.yinYangGender} đặt trên ${chartSummary.wuxingJuLabelVi}`,
    `Điểm cốt lõi trên lá số tử vi (${chartSummary.yinYangGender}, ${chartSummary.wuxingJuLabelVi})`,
    `Khảo sát tổng thể bàn số ${chartSummary.yinYangGender} thuộc ${chartSummary.wuxingJuLabelVi}`,
  ], baseSeed, 12);

  const sumShen = chartSummary.shenPalaceId === 'PALACE.MING'
    ? pickSlot([
      'Mệnh Thân đồng cung',
      'Thân cư Mệnh trên cùng chi',
      'cung Thân đồng cung tại Mệnh',
      'trục Mệnh Thân đặt chung một cung',
    ], baseSeed, 13)
    : pickSlot([
      `Thân cư ${chartSummary.shenPalaceLabelVi}`,
      `trục cung Thân cư ${chartSummary.shenPalaceLabelVi}`,
      `cung Thân an tại ${chartSummary.shenPalaceLabelVi}`,
      `vị trí Thân đặt ở ${chartSummary.shenPalaceLabelVi}`,
    ], baseSeed, 13);

  const sumTail = focusPalaceId
    ? pickSlot([
      `, trọng tâm khảo sát đặt tại cung ${focusLabel}.`,
      `, phạm vi đối chiếu chuyên đề hướng vào cung ${focusLabel}.`,
      `; cung trọng tâm đang xét là cung ${focusLabel}.`,
      `, tập trung trích xuất quan hệ xoay quanh cung ${focusLabel}.`,
    ], baseSeed, 14)
    : (jiEntry
      ? pickSlot([
        `, ghi nhận ${jiEntry.starNameVi} Hóa Kỵ tại cung ${jiEntry.palaceNameVi}.`,
        `; biến hóa ${jiEntry.starNameVi} Hóa Kỵ phân bổ ở cung ${jiEntry.palaceNameVi}.`,
        `, đồng thời trục Hóa Kỵ bản mệnh nằm tại cung ${jiEntry.palaceNameVi} (${jiEntry.starNameVi} Hóa Kỵ).`,
        `; vị trí Hóa Kỵ tiên thiên đặt ở cung ${jiEntry.palaceNameVi} (${jiEntry.starNameVi} Hóa Kỵ).`,
      ], baseSeed, 14)
      : '.');

  const discOrigin = pickSlot([
    `Dữ kiện tính tất định bởi @tuvi/core trên profile '${profile.id}'`,
    `Bản tổng hợp cấu trúc trích xuất từ lõi @tuvi/core ('${profile.id}')`,
    `Tham chiếu kỹ thuật dựa trên động cơ an sao @tuvi/core với cấu hình '${profile.id}'`,
    `Hồ sơ cấu trúc đối chiếu từ @tuvi/core theo chuẩn '${profile.id}'`,
    `Kết quả phân tích bám sát tập facts của @tuvi/core (cấu hình '${profile.id}')`,
    `Thông tin suy dẫn từ mô hình cấu trúc @tuvi/core trên profile '${profile.id}'`,
    `Biên bản đọc cấu trúc mệnh bàn từ @tuvi/core ('${profile.id}')`,
    `Tài liệu tham khảo học thuật lập từ @tuvi/core với bộ quy tắc '${profile.id}'`,
  ], baseSeed, 15);

  const discRule = pickSlot([
    `(trạng thái '${profile.status}', bảng sáng '${profile.brightnessSchool}')`,
    `(mức xác thực '${profile.status}', hệ độ sáng '${profile.brightnessSchool}')`,
    `(cờ kiểm chứng '${profile.status}' · bảng sáng '${profile.brightnessSchool}')`,
    `(chế độ '${profile.status}', thang miếu hãm '${profile.brightnessSchool}')`,
    `(nhánh cấu hình '${profile.status}', chuẩn độ sáng '${profile.brightnessSchool}')`,
    `(trạng thái quy ước '${profile.status}', bảng '${profile.brightnessSchool}')`,
  ], baseSeed, 16);

  const discScope = pickSlot([
    '; chỉ phục vụ nghiên cứu học thuật, không thay thế quyết định chuyên môn thực tế.',
    '; nội dung mang tính đối chiếu cấu trúc, không phải phán quyết định mệnh bất biến.',
    '; bản kê dữ kiện dùng cho mục đích tra cứu kỹ thuật, không xem như tiên tri tuyệt đối.',
    '; phạm vi sử dụng giới hạn trong đối chiếu cấu trúc mệnh bàn, không thay cho tư vấn y tế, tài chính hay pháp lý.',
    '; mọi nhận định chỉ phản ánh dữ kiện mô hình hóa trên bàn số, không suy diễn ngoài tập facts.',
    '; giá trị tham khảo giới hạn trong phạm vi học thuật phi mê tín theo nguyên tắc Thiên Kỷ.',
    '; chỉ trình bày cấu trúc sao – cung đã kiểm chứng, không quyết định thay lựa chọn thực tiễn của đương số.',
  ], baseSeed, 17);

  return {
    schemaVersion: INTERPRETATION_SCHEMA_VERSION,
    reasoningSteps,
    summary: `${sumHead}: ${mingBrief}, ${sumShen}${sumTail}`,
    claims,
    actionGuidance: guidanceOptions,
    disclaimer: `${discOrigin} ${discRule}${discScope}`,
  };
}

/**
 * Formats an assistant turn as compact, readable pure JSON matching `response_format: json_schema`
 * 1-to-1 (measured ~3,000–3,900 chars ≈ 1,110–1,450 tokens, median ~3,600 chars ≈ 1,334 tokens;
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
 * Computes the set of excluded structural hashes, sexagenary fingerprints, provenance chart hashes,
 * and raw date strings from `BENCHMARK_CASES` across all shipped profiles so zero eval charts
 * (including 60-year cycle twins) can ever leak into train/val.
 */
function buildExcludedEvalSet() {
  const excludedHashes = new Set();
  const excludedStructuralHashes = new Set();
  const excludedFingerprints = new Set();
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
          excludedFingerprints.add(computeSexagenaryFingerprint(comp.natal));
        }
      } catch {
        // Ignore profile-specific unsupported cases
      }
    }
  }
  return { excludedHashes, excludedStructuralHashes, excludedFingerprints, excludedDates };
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
  const { excludedHashes, excludedStructuralHashes, excludedFingerprints, excludedDates } = buildExcludedEvalSet();

  const seenHashes = new Set();
  const seenFingerprints = new Set();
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
    const sexagenaryFingerprint = computeSexagenaryFingerprint(computed.natal);
    seenHashes.add(structuralHash);
    seenFingerprints.add(sexagenaryFingerprint);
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
      const fp = computeSexagenaryFingerprint(computed.natal);
      if (
        excludedHashes.has(computed.hash)
        || excludedStructuralHashes.has(sHash)
        || excludedFingerprints.has(fp)
        || seenHashes.has(sHash)
        || seenFingerprints.has(fp)
      ) return;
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
    const fp = computeSexagenaryFingerprint(computed.natal);
    if (
      excludedHashes.has(computed.hash)
      || excludedStructuralHashes.has(sHash)
      || excludedFingerprints.has(fp)
      || seenHashes.has(sHash)
      || seenFingerprints.has(fp)
    ) continue;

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
  computeSexagenaryFingerprint,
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
