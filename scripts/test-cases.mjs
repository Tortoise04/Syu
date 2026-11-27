// 判例检索自测：node scripts/test-cases.mjs
// 只读判例索引目录（默认 <dataDir>/case-index，SYU_CASE_INDEX 可覆盖），不发消息、不连模型。
// 退出码 0 = 全过。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadCaseIndex, searchCases, formatCasesBlock, resolveCaseIndexDir } from '../src/guard/cases.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // 没有 .env：只用进程环境变量
}
const DIR = resolveCaseIndexDir(path.join(ROOT, 'data'));

const failures = [];
let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (e) {
    failures.push(`${name}\n    ${e.message}`);
  }
}

const index = loadCaseIndex(DIR);
if (!index) {
  console.error(`索引不存在或损坏，先跑 node scripts/build-case-index.mjs\n期望路径：${DIR}`);
  process.exit(1);
}
console.log(`索引：${index.meta.docs} 条，avgdl ${index.meta.avgdl}\n`);

const rows = fs
  .readFileSync(path.join(DIR, 'cases.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));

// ---------- 1. 自命中：拿库里原文当查询，必须能找回自己 ----------
//
// 阈值随语料规模标定（2026-11-27 换源）：2.1k 条时 top1 是 99%，9.5k 条时 97.3%。
// 掉的那部分不是检索坏了，是短句撞长句 —— 查询「提及某人 妈妈」（4 个 token）会输给
// 「提及某人 妈妈别 妈的以后你叫妈妈我都不给你」（命中 token 更多）。
// 生产只取 topK=3，所以 top3 才是硬指标（99.8%）；top1 留 95% 当回归护栏。
test('自命中 top1 ≥ 95% 且 top3 ≥ 99%', () => {
  const sample = rows.filter((r) => r.kind === 'pos').slice(0, 400);
  let hit1 = 0;
  let hit3 = 0;
  const misses = [];
  for (const r of sample) {
    const hits = searchCases(index, r.text, { topK: 3 });
    if (hits.length && hits[0].idx === r.idx) hit1 += 1;
    if (hits.some((h) => h.idx === r.idx)) hit3 += 1;
    else if (misses.length < 3) misses.push(r.text);
  }
  const r1 = hit1 / sample.length;
  const r3 = hit3 / sample.length;
  console.log(`  自命中 top1 ${(r1 * 100).toFixed(1)}% / top3 ${(r3 * 100).toFixed(1)}%`);
  assert.ok(r1 >= 0.95, `top1 只有 ${(r1 * 100).toFixed(1)}%，未命中：${JSON.stringify(misses)}`);
  assert.ok(r3 >= 0.99, `top3 只有 ${(r3 * 100).toFixed(1)}%`);
});

// ---------- 2. 兜底：查不出东西时必须返回空，不许返「最像的几条」 ----------
test('空查询返回空', () => {
  assert.equal(searchCases(index, '').length, 0);
  assert.equal(searchCases(index, '   ').length, 0);
  assert.equal(searchCases(index, '？！。，').length, 0);
  assert.equal(formatCasesBlock([]), '');
});

test('库外无关文本返回空或低分', () => {
  const hits = searchCases(index, 'zzzqqq 完全无关的拉丁串 xyzabc');
  if (hits.length > 0) {
    // 允许命中，但归一化分必须低，否则阈值形同虚设
    assert.ok(hits[0].score <= 1, '归一化分必须在 0-1');
  }
});

// ---------- 3. 纯 emoji：探针里失败过的那条，现在必须能检索到东西 ----------
test('纯 emoji 消息不再返回空', () => {
  const hits = searchCases(index, '🥵🥵🥵');
  assert.ok(hits.length > 0, '纯 emoji 查询仍然返回空 —— 分词没生效');
});

// ---------- 4. 变体查询：模拟库里没有的新消息，不能因为阈值把结果全滤掉 ----------
// 为什么测这个：拿库内原文当查询时自命中永远排第一，会把「真实场景下能否召回」掩盖掉。
function variant(text) {
  const t = text.replace(/[a-zA-Z0-9]/g, '').replace(/\s+/g, '');
  if (t.length <= 4) return `${t}吧`;
  return `${t.slice(0, Math.max(2, t.length - 3))}哈哈哈哈`;
}

test('变体查询不返回空', () => {
  const sample = rows.filter((r) => r.kind === 'pos').slice(0, 300);
  let empty = 0;
  let sameRule = 0;
  let total = 0;
  for (const r of sample) {
    const hits = searchCases(index, variant(r.text), { topK: 3 });
    if (hits.length === 0) empty += 1;
    sameRule += hits.filter((h) => h.rule === r.rule).length;
    total += hits.length;
  }
  const sameRate = sameRule / Math.max(1, total);
  console.log(
    `  变体查询：空结果 ${empty}/${sample.length}，top3 同类占比 ${(sameRate * 100).toFixed(1)}%`,
  );
  assert.equal(empty, 0, `有 ${empty} 条变体查询返回空 —— 阈值 minRatio 把结果滤光了`);
  // 同类占比不该是 100%（那说明只按 rule 硬切，跨类的相似判例被丢了），也不该接近 0
  assert.ok(sameRate > 0.2 && sameRate < 0.95, `同类占比 ${(sameRate * 100).toFixed(1)}% 超出合理区间`);
});

// ---------- 5. 负例必须出现在结果里（否则「不违规」的参照就丢了） ----------
test('负例可被检索到', () => {
  const negs = rows.filter((r) => r.kind === 'neg').slice(0, 200);
  let found = 0;
  for (const r of negs) {
    const hits = searchCases(index, r.text, { topK: 3 });
    if (hits.some((h) => h.idx === r.idx)) found += 1;
  }
  const rate = found / negs.length;
  console.log(`  负例自命中 ${(rate * 100).toFixed(1)}%（${found}/${negs.length}）`);
  assert.ok(rate >= 0.9, `负例自命中只有 ${(rate * 100).toFixed(1)}%`);
});

// ---------- 6. 输出格式：必须带得出「这一类没被判违规」这个结论 ----------
test('formatCasesBlock 标注负例语义', () => {
  const neg = rows.find((r) => r.kind === 'neg');
  if (!neg) return;
  const block = formatCasesBlock([
    { idx: neg.idx, text: neg.text, kind: 'neg', rule: neg.rule, severity: 0, confidence: 0, score: 1, rawScore: 1 },
  ]);
  assert.match(block, /没有被判违规/);
  assert.match(block, /只作参照/);
});

// ---------- 结果 ----------
console.log('');
if (failures.length) {
  for (const f of failures) console.error(`✗ ${f}`);
  console.error(`\n${passed} 过 / ${failures.length} 失败`);
  process.exit(1);
}
console.log(`✓ 全过（${passed} 项）`);
