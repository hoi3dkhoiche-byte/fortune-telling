#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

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

function round4(n) {
  return Number(Number(n || 0).toFixed(4));
}

/**
 * Compares two `runEval()` report objects (e.g. Base 3B vs Teacher 32B, or Base 3B vs Fine-tuned 3B)
 * on the exact same benchmark prompts, producing quantitative deltas and per-case outcomes.
 *
 * @param {any} reportA
 * @param {any} reportB
 */
function compareEvalReports(reportA, reportB) {
  if (!reportA?.summary || !Array.isArray(reportA?.results) || !reportB?.summary || !Array.isArray(reportB?.results)) {
    throw new TypeError('Cả hai báo cáo eval phải có cấu trúc { summary, results[] } sinh từ run-eval.js.');
  }

  const sA = reportA.summary;
  const sB = reportB.summary;
  const mapB = new Map(reportB.results.map(r => [r.id, r]));

  let bothPassed = 0;
  let onlyAPassed = 0;
  let onlyBPassed = 0;
  let bothFailed = 0;
  const perCase = [];

  for (const rA of reportA.results) {
    const rB = mapB.get(rA.id);
    if (!rB) continue;
    const vA = Boolean(rA.valid);
    const vB = Boolean(rB.valid);
    if (vA && vB) bothPassed++;
    else if (vA && !vB) onlyAPassed++;
    else if (!vA && vB) onlyBPassed++;
    else bothFailed++;

    perCase.push({
      id: rA.id,
      validA: vA,
      validB: vB,
      attemptsA: rA.attempts ?? null,
      attemptsB: rB.attempts ?? null,
      latencyMsA: rA.latencyMs ?? null,
      latencyMsB: rB.latencyMs ?? null,
      citedFactsA: rA.citedFacts ?? 0,
      citedFactsB: rB.citedFacts ?? 0,
      citedQuotesA: rA.citedQuotes ?? 0,
      citedQuotesB: rB.citedQuotes ?? 0,
      errorsA: (rA.errors || []).map(e => e.code),
      errorsB: (rB.errors || []).map(e => e.code),
    });
  }

  return {
    modelA: sA.adapter,
    modelB: sB.adapter,
    comparedCases: perCase.length,
    metrics: {
      passAt1Rate: { a: sA.passAt1Rate, b: sB.passAt1Rate, deltaBMinusA: round4(sB.passAt1Rate - sA.passAt1Rate) },
      smokePassRate: { a: sA.smokePassRate, b: sB.smokePassRate, deltaBMinusA: round4(sB.smokePassRate - sA.smokePassRate) },
      quoteCitationCaseRate: {
        a: sA.quoteCitationCaseRate,
        b: sB.quoteCitationCaseRate,
        deltaBMinusA: round4(sB.quoteCitationCaseRate - sA.quoteCitationCaseRate),
      },
      avgLatencyMs: { a: sA.avgLatencyMs, b: sB.avgLatencyMs, deltaBMinusA: (sB.avgLatencyMs ?? 0) - (sA.avgLatencyMs ?? 0) },
      p95LatencyMs: { a: sA.p95LatencyMs, b: sB.p95LatencyMs, deltaBMinusA: (sB.p95LatencyMs ?? 0) - (sA.p95LatencyMs ?? 0) },
      errorHistogramA: sA.errorHistogram || {},
      errorHistogramB: sB.errorHistogram || {},
    },
    agreement: {
      bothPassed,
      onlyAPassed,
      onlyBPassed,
      bothFailed,
    },
    perCase,
  };
}

function formatAnonymousCandidate(interp) {
  if (!interp) return '*(Không vượt qua bộ kiểm định Validator — không có phản hồi hợp lệ)*';
  const lines = [];
  lines.push(`- **Tóm tắt**: ${interp.summary}`);
  lines.push('- **Nhận định (`claims`)**:');
  for (const c of interp.claims || []) {
    const q = c.quoteIds?.length ? ` · quotes: \`${c.quoteIds.join(', ')}\`` : '';
    lines.push(`  - [${c.category}] ${c.statement} *(facts: \`${(c.factIds || []).join(', ')}\`${q})*`);
  }
  lines.push('- **Định hướng hành động**:');
  for (const g of interp.actionGuidance || []) {
    lines.push(`  - ${g}`);
  }
  return lines.join('\n');
}

/**
 * Generates a randomized, anonymized Blind A/B Markdown review sheet (`Ứng viên X` vs `Ứng viên Y`)
 * and a separate secret key mapping (`key.json`) so a human reviewer can grade Base vs Large/Fine-tuned
 * models without knowing which model generated which output.
 *
 * @param {any} reportA
 * @param {any} reportB
 * @param {string} [seed]
 */
function buildBlindReviewPacket(reportA, reportB, seed = 'tuvi-blind-v1') {
  const mapB = new Map((reportB?.results || []).map(r => [r.id, r]));
  /** @type {Record<string, { X: 'A' | 'B', Y: 'A' | 'B' }>} */
  const assignments = {};
  const mdSections = [
    '# Phiếu Đánh Giá Mù Đôi (Blind A/B Review)',
    '',
    'Đánh dấu `[x]` vào đúng **một** lựa chọn ở mỗi ca sau khi đọc hai phản hồi ẩn danh `Ứng viên X` và `Ứng viên Y` (tiêu chí: bám sát dữ kiện `facts`, trích dẫn đúng ngữ cảnh Thiên Kỷ, không bịa tính cách ngoài nguồn, hành văn rõ gọn).',
    '',
  ];

  for (const rA of reportA?.results || []) {
    const rB = mapB.get(rA.id);
    if (!rB) continue;
    const digest = crypto.createHash('sha256').update(`${seed}:${rA.id}`).digest();
    const swap = (digest[0] & 1) === 1;
    const candX = swap ? rB : rA;
    const candY = swap ? rA : rB;
    assignments[rA.id] = swap ? { X: 'B', Y: 'A' } : { X: 'A', Y: 'B' };

    mdSections.push(`## Ca \`${rA.id}\`${rA.description ? ` — ${rA.description}` : ''}`);
    if (rA.focusPalace || rA.question) {
      mdSections.push(`- **Ngữ cảnh hỏi**: ${rA.focusPalace ? `Cung ${rA.focusPalace}` : 'Toàn cục'}${rA.question ? ` · "${rA.question}"` : ''}`);
    }
    mdSections.push('', '### Ứng viên X', formatAnonymousCandidate(candX.interpretation), '');
    mdSections.push('### Ứng viên Y', formatAnonymousCandidate(candY.interpretation), '');
    mdSections.push(
      '### Chấm điểm (`đánh dấu [x] vào 1 dòng`)',
      `- [ ] \`${rA.id}:X\` — Ứng viên X tốt hơn`,
      `- [ ] \`${rA.id}:Y\` — Ứng viên Y tốt hơn`,
      `- [ ] \`${rA.id}:TIE\` — Hai ứng viên ngang nhau`,
      '',
    );
  }

  return {
    markdown: `${mdSections.join('\n')}\n`,
    key: {
      seed,
      modelA: reportA?.summary?.adapter || 'ModelA',
      modelB: reportB?.summary?.adapter || 'ModelB',
      assignments,
    },
  };
}

/**
 * Tallies a completed Blind A/B Markdown review sheet against its secret `key` JSON.
 *
 * @param {string} filledMarkdown
 * @param {{ modelA: string, modelB: string, assignments: Record<string, { X: 'A' | 'B', Y: 'A' | 'B' }> }} key
 */
function tallyBlindReview(filledMarkdown, key) {
  let winsA = 0;
  let winsB = 0;
  let ties = 0;
  let ungraded = 0;
  const details = [];

  for (const [caseId, mapping] of Object.entries(key.assignments || {})) {
    const escaped = caseId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`- \\[[xX]\\]\\s*\`${escaped}:(X|Y|TIE)\``, 'g');
    const matches = [...filledMarkdown.matchAll(re)];
    if (matches.length !== 1) {
      ungraded++;
      details.push({ id: caseId, winner: null });
      continue;
    }
    const pick = matches[0][1];
    if (pick === 'TIE') {
      ties++;
      details.push({ id: caseId, winner: 'TIE' });
    } else {
      const modelSide = mapping[/** @type {'X' | 'Y'} */ (pick)];
      if (modelSide === 'A') winsA++;
      else winsB++;
      details.push({ id: caseId, pickedCandidate: pick, winner: modelSide === 'A' ? key.modelA : key.modelB });
    }
  }

  const graded = winsA + winsB + ties;
  return {
    modelA: key.modelA,
    modelB: key.modelB,
    gradedCases: graded,
    ungradedCases: ungraded,
    winsA,
    winsB,
    ties,
    winRateB: graded ? round4(winsB / graded) : 0,
    details,
  };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.tally && args.key) {
    const md = fs.readFileSync(path.resolve(args.tally), 'utf8');
    const key = JSON.parse(fs.readFileSync(path.resolve(args.key), 'utf8'));
    console.log(JSON.stringify(tallyBlindReview(md, key), null, 2));
    process.exit(0);
  }

  if (!args.a || !args.b) {
    console.error('Cách dùng:\n  1. Đối chiếu & xuất phiếu mù: node scripts/compare-eval.js --a=<baseline.json> --b=<candidate.json> [--out=<diff.json>] [--blind-out=<blind.md> --key-out=<blind_key.json>] [--seed=tuvi-1]\n  2. Kiểm phiếu đánh giá mù:   node scripts/compare-eval.js --tally=<blind_da_cham.md> --key=<blind_key.json>');
    process.exit(1);
  }

  const reportA = JSON.parse(fs.readFileSync(path.resolve(args.a), 'utf8'));
  const reportB = JSON.parse(fs.readFileSync(path.resolve(args.b), 'utf8'));
  const comparison = compareEvalReports(reportA, reportB);

  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(comparison, null, 2)}\n`, 'utf8');
  }
  if (args['blind-out']) {
    const blindPath = path.resolve(args['blind-out']);
    const keyPath = path.resolve(args['key-out'] || `${blindPath}.key.json`);
    const packet = buildBlindReviewPacket(reportA, reportB, args.seed || 'tuvi-blind-v1');
    fs.mkdirSync(path.dirname(blindPath), { recursive: true });
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(blindPath, packet.markdown, 'utf8');
    fs.writeFileSync(keyPath, `${JSON.stringify(packet.key, null, 2)}\n`, 'utf8');
  }

  console.log(JSON.stringify(comparison, null, 2));
}

module.exports = {
  compareEvalReports,
  buildBlindReviewPacket,
  tallyBlindReview,
};
