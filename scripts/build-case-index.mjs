// 建判例索引：node scripts/build-case-index.mjs
// 读 data/violations.jsonl（只读，一个字节都不改），筛出「真的被判过」的记录，
// 归一化 → 分词 → 去重 → 落 data/case-index/{cases.jsonl,bm25.json}。
//
// 为什么只收「被判过」的：检索出来的判例是给终审当参照的。把一条从没被判定过的
// 消息塞进参照里，等于拿没结论的东西当结论——判例会自己污染自己。
//
// 退出码 0 = 建成；1 = 源文件缺失或没有可用记录。
import fs from 'node:fs';
import path from 'node:path';
import { tokenizeCase, normalizeCaseText } from '../src/guard/caseTokens.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const SRC = path.join(ROOT, 'data', 'violations.jsonl');
const OUT_DIR = path.join(ROOT, 'data', 'case-index');

/** 这些通道意味着「最终判定过」，severity=0 也带着结论（放过/只记录）。 */
const JUDGED_CHANNELS = new Set(['keyword', 'gated', 'link', 'report', 'sample']);

if (!fs.existsSync(SRC)) {
  console.error(`缺源文件：${SRC}`);
  process.exit(1);
}

const t0 = Date.now();
const raw = fs.readFileSync(SRC, 'utf8');
const lines = raw.split('\n');
console.log(`读入 ${lines.length} 行 / ${(raw.length / 1024 / 1024).toFixed(1)} MB`);

/** text 是每条记录的判定依据，同一条被反复判过只留一条，但要记住它出现过几次。 */
const seen = new Map();
let pos = 0;
let neg = 0;
let skipped = 0;
let parseFail = 0;

for (const line of lines) {
  if (!line) continue;
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    parseFail += 1;
    continue;
  }

  const text = normalizeCaseText(String(o.text ?? ''));
  if (!text || text.length < 2) {
    skipped += 1;
    continue;
  }

  const severity = Number(o.severity ?? 0);
  const isPos = severity > 0;
  const isNeg = !isPos && JUDGED_CHANNELS.has(String(o.channel));
  if (!isPos && !isNeg) {
    skipped += 1;
    continue;
  }

  if (isPos) pos += 1;
  else neg += 1;

  const key = `${isPos ? 'P' : 'N'}:${text}`;
  const hit = seen.get(key);
  if (hit) {
    hit.hitCount += 1;
    // 同一句多次判过：保留最高的严重度与置信度，别让后来的低判覆盖掉真结论
    if (severity > hit.severity) hit.severity = severity;
    if (Number(o.confidence ?? 0) > hit.confidence) hit.confidence = Number(o.confidence ?? 0);
    continue;
  }

  seen.set(key, {
    text,
    kind: isPos ? 'pos' : 'neg',
    rule: String(o.rule ?? 'OTHER'),
    severity,
    confidence: Number(o.confidence ?? 0),
    channel: String(o.channel ?? ''),
    sampleRoll: typeof o.sampleRoll === 'number' ? o.sampleRoll : null,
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
      confidence: d.confidence,
      channel: d.channel,
      hitCount: d.hitCount,
      len: docLen[d.idx],
    }),
  )
  .join('\n');
fs.writeFileSync(casesPath, `${casesBody}\n`, 'utf8');

const index = {
  meta: {
    builtAt: new Date().toISOString(),
    source: 'data/violations.jsonl',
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
console.log('');
console.log(`正例 ${pos} → 去重后 ${docs.filter((d) => d.kind === 'pos').length}`);
console.log(`负例 ${neg} → 去重后 ${docs.filter((d) => d.kind === 'neg').length}`);
console.log(`丢弃（无文本/无判定）${skipped}；解析失败 ${parseFail}；分词为空 ${noTokens}`);
console.log(`入库 ${withTokens.length} 条，平均长度 ${avgdl.toFixed(1)} token，词表 ${postings.size}`);
console.log(`长尾：只出现 1 条的 token 占 ${((df1 / postings.size) * 100).toFixed(1)}%`);
console.log(`落盘 cases.jsonl ${kb(casesPath)} KB / bm25.json ${kb(indexPath)} KB`);
console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
