// 建判例索引：node scripts/build-case-index.mjs [--db=<库>] [--out=<目录>]
//
// 源从 data/violations.jsonl 换成了判定库的 effective_cases 视图（2026-11-27，方案 §19）：
//   - 有人工结论就用人工的，没有才用模型的 —— 标注回流后重建索引即生效，不用改代码；
//   - 「判过没违规」不再靠 channel 白名单猜：视图里 kind 直接由 impact 算出来，
//     screen 通道的负例也进来了（旧脚本漏了 7800 多条）。
//
// 库路径默认 SYU_DB（.env 可写），索引目录默认 SYU_CASE_INDEX，两者都可被参数覆盖。
// 只读库、只写索引目录，一个字节不改源数据。
//
// 退出码 0 = 建成；1 = 库缺失或没有可用记录。
import fs from 'node:fs';
import path from 'node:path';
import { openDecisionDb, resolveDbPath } from '../src/decisions.ts';
import { resolveCaseIndexDir } from '../src/guard/cases.ts';
import { tokenizeCase, normalizeCaseText } from '../src/guard/caseTokens.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // 没有 .env：只用进程环境变量
}

function arg(name) {
  const hit = process.argv.slice(2).find((a) => a.startsWith('--' + name + '='));
  return hit === undefined ? undefined : hit.slice(name.length + 3);
}

const DB = arg('db') === undefined ? resolveDbPath(ROOT) : path.resolve(ROOT, arg('db'));
const OUT_DIR = arg('out') === undefined ? resolveCaseIndexDir(path.join(ROOT, 'data')) : path.resolve(ROOT, arg('out'));

if (!fs.existsSync(DB)) {
  console.error(`缺判定库：${DB}（先跑 node scripts/build-db.mjs）`);
  process.exit(1);
}

const t0 = Date.now();
const db = openDecisionDb(DB);
const rows = db
  .prepare(
    `SELECT group_id, message_id, ts, channel, text, rule, severity, confidence, impact, kind, impact_source
       FROM effective_cases ORDER BY ts ASC, message_id ASC`,
  )
  .all();
console.log(`读库 ${DB}：${rows.length} 条生效判例`);

/**
 * 一条判例的档位口径（方案 §19）：
 *   - 负例一律 0 —— 判例块会把它读成「这一类最终没有被判违规」，写几档都不该被读出来；
 *   - 正例至少 1 —— 免得人工标了后果级、模型却给了 0 档时，prompt 里出现「R3 · 0 级」。
 * 模型原始档位另存 modelSeverity，只用于回溯，不进 prompt。
 */
function caseSeverity(kind, rawSeverity) {
  if (kind === 'neg') return 0;
  return Math.max(1, rawSeverity);
}

/** 同一句话被反复判过只留一条，但要记住它出现过几次；回溯字段取最早那次。 */
const seen = new Map();
let rawPos = 0;
let rawNeg = 0;
let skipped = 0;
let correctedNeg = 0;
let correctedPos = 0;

for (const r of rows) {
  const text = normalizeCaseText(String(r.text ?? ''));
  if (!text || text.length < 2) {
    skipped += 1;
    continue;
  }

  const kind = r.kind === 'pos' ? 'pos' : 'neg';
  const rawSeverity = Number(r.severity ?? 0);
  const severity = caseSeverity(kind, rawSeverity);
  const confidence = Number(r.confidence ?? 0);

  if (kind === 'pos') rawPos += 1;
  else rawNeg += 1;
  if (kind === 'neg' && rawSeverity !== 0) correctedNeg += 1;
  if (kind === 'pos' && severity !== rawSeverity) correctedPos += 1;

  const key = `${kind === 'pos' ? 'P' : 'N'}:${text}`;
  const hit = seen.get(key);
  if (hit) {
    hit.hitCount += 1;
    // 同一句多次判过：保留最高的严重度与置信度，别让后来的低判覆盖掉真结论
    if (severity > hit.severity) hit.severity = severity;
    if (rawSeverity > hit.modelSeverity) hit.modelSeverity = rawSeverity;
    if (confidence > hit.confidence) hit.confidence = confidence;
    continue;
  }

  seen.set(key, {
    text,
    kind,
    rule: String(r.rule ?? 'OTHER'),
    severity,
    modelSeverity: rawSeverity,
    confidence,
    channel: String(r.channel ?? ''),
    impact: String(r.impact ?? 'none'),
    impactSource: String(r.impact_source ?? 'model'),
    groupId: Number(r.group_id ?? 0),
    messageId: Number(r.message_id ?? 0),
    ts: String(r.ts ?? ''),
    hitCount: 1,
  });
}

const cases = [...seen.values()];
const docs = cases.map((c, i) => ({ ...c, idx: i, tokens: tokenizeCase(c.text) }));
const withTokens = docs.filter((d) => d.tokens.length > 0);
const noTokens = docs.length - withTokens.length;

if (withTokens.length === 0) {
  console.error('没有可用记录，放弃建库');
  process.exit(1);
}

// ---------- 倒排索引 ----------
const postings = new Map();
const docLen = new Array(withTokens.length);
for (let i = 0; i < withTokens.length; i += 1) {
  const tf = new Map();
  for (const tok of withTokens[i].tokens) tf.set(tok, (tf.get(tok) ?? 0) + 1);
  docLen[i] = withTokens[i].tokens.length;
  for (const [tok, n] of tf) {
    let arr = postings.get(tok);
    if (!arr) {
      arr = [];
      postings.set(tok, arr);
    }
    arr.push([i, n]);
  }
}

const avgdl = docLen.reduce((a, b) => a + b, 0) / docLen.length;
const df1 = [...postings.values()].filter((a) => a.length === 1).length;

// ---------- 落盘 ----------
fs.mkdirSync(OUT_DIR, { recursive: true });

const casesPath = path.join(OUT_DIR, 'cases.jsonl');
const casesBody = withTokens
  .map((d) =>
    JSON.stringify({
      idx: d.idx,
      text: d.text,
      kind: d.kind,
      rule: d.rule,
      severity: d.severity,
      modelSeverity: d.modelSeverity,
      confidence: d.confidence,
      channel: d.channel,
      impact: d.impact,
      impactSource: d.impactSource,
      groupId: d.groupId,
      messageId: d.messageId,
      ts: d.ts,
      hitCount: d.hitCount,
      len: docLen[d.idx],
    }),
  )
  .join('\n');
fs.writeFileSync(casesPath, `${casesBody}\n`, 'utf8');

const index = {
  meta: {
    builtAt: new Date().toISOString(),
    source: 'guard.db/effective_cases',
    docs: withTokens.length,
    avgdl: Number(avgdl.toFixed(2)),
    k1: 1.5,
    b: 0.75,
    tokenizer: 'han-bigram+alnum+emoji/v1',
  },
  docs: withTokens.map((d) => ({
    idx: d.idx,
    kind: d.kind,
    rule: d.rule,
    severity: d.severity,
    confidence: d.confidence,
    len: docLen[d.idx],
  })),
  postings: Object.fromEntries(postings),
};
const indexPath = path.join(OUT_DIR, 'bm25.json');
fs.writeFileSync(indexPath, JSON.stringify(index), 'utf8');

// ---------- 统计 ----------
const kb = (p) => (fs.statSync(p).size / 1024).toFixed(1);
const human = withTokens.filter((d) => d.impactSource === 'human').length;
console.log('');
console.log(`正例 ${rawPos} → 去重后 ${docs.filter((d) => d.kind === 'pos').length}`);
console.log(`负例 ${rawNeg} → 去重后 ${docs.filter((d) => d.kind === 'neg').length}`);
console.log(`丢弃（无文本）${skipped}；分词为空 ${noTokens}`);
console.log(`档位校正：负例归 0 ${correctedNeg} 条、正例抬到 ≥1 ${correctedPos} 条（原始值留在 modelSeverity）`);
console.log(`人工结论作准 ${human} 条（其余按模型结论）`);
console.log(`入库 ${withTokens.length} 条，平均长度 ${avgdl.toFixed(1)} token，词表 ${postings.size}`);
console.log(`长尾：只出现 1 条的 token 占 ${((df1 / postings.size) * 100).toFixed(1)}%`);
console.log(`落盘 ${OUT_DIR}：cases.jsonl ${kb(casesPath)} KB / bm25.json ${kb(indexPath)} KB`);
console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
