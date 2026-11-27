/**
 * 判例检索 A/B 实测：同一批真实消息，跑两遍终审 —— 不注入判例 vs 注入判例。
 *
 * 用法：node scripts/eval-cases.mjs [--n=150] [--seed=1] [--out=path] [--concurrency=4]
 *
 * 为什么是 A/B 而不是「准确率」：violations.jsonl 里的 severity 是线上模型自己判的，
 * 不是人工标注，拿它当 ground truth 等于用模型给自己打分。这里只统计**判定的变化**
 * （翻转、置信度漂移、条款变化），再人工抽检翻转的样本判断改得对不对。
 *
 * 局限（必须写清楚，不许当成准确率汇报）：
 * - 上下文只有被举报那一条：复现不了线上前后文，长上下文导致的判定差异看不到。
 * - 每条正文截断到 1000 字，与 judge.ts 的口径一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Judge } from '../src/guard/judge.ts';
import { resolveCaseIndexDir } from '../src/guard/cases.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const DATA = path.join(ROOT, 'data');

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a.startsWith('--' + name + '='));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}

const N = Number(arg('n', '150')) || 150;
const SEED = Number(arg('seed', '1')) || 1;
const CONC = Math.max(1, Number(arg('concurrency', '4')) || 4);
const OUT = arg('out', 'D:/Syu/samples/eval-cases.json');

// ---------------------------------------------------------------- 配置
function readEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

const env = readEnv(path.join(ROOT, '.env'));
const apiKey = env.DEEPSEEK_API_KEY ?? '';
if (apiKey.length === 0) {
  console.error('.env 里没有 DEEPSEEK_API_KEY，无法调用终审');
  process.exit(1);
}

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const judgeCfg = cfg.judge ?? {};

// ---------------------------------------------------------------- 抽样
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);

const JUDGED = new Set(['keyword', 'gated', 'link', 'report', 'sample']);
const pos = [];
const neg = [];
const seen = new Set();
const lines = fs.readFileSync(path.join(DATA, 'violations.jsonl'), 'utf8').split('\n');
for (const line of lines) {
  if (!line) continue;
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    continue;
  }
  if (!r.text || r.degraded === true) continue;
  const key = `${r.severity > 0 ? 'p' : 'n'}:${r.text}`;
  if (seen.has(key)) continue;
  seen.add(key);
  const item = {
    id: seen.size,
    text: r.text,
    rule: r.rule,
    severity: r.severity,
    confidence: r.confidence,
    channel: r.channel,
    groupId: r.groupId,
    userId: r.userId,
    nickname: r.nickname,
  };
  if (r.severity > 0) pos.push(item);
  else if (JUDGED.has(r.channel)) neg.push(item);
}

function take(list, k) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, k);
}

// 正例:负例 ≈ 2:1，贴近库里 1334:771 的真实比例
const nPos = Math.min(pos.length, Math.round((N * 2) / 3));
const nNeg = Math.min(neg.length, N - nPos);
const sample = [...take(pos, nPos), ...take(neg, nNeg)];
console.log(
  `抽取 ${sample.length} 条（正例 ${nPos}/${pos.length}，负例 ${nNeg}/${neg.length}），seed=${SEED}`,
);
console.log(`两组各调用 ${sample.length} 次终审，合计 ${sample.length * 2} 次\n`);

// ---------------------------------------------------------------- 两次终审
const baseOpts = {
  baseUrl: judgeCfg.baseUrl ?? 'https://api.deepseek.com/v1',
  apiKey,
  model: judgeCfg.model ?? 'deepseek-flash',
  maxTokens: judgeCfg.maxTokens ?? 512,
  timeoutMs: judgeCfg.timeoutMs ?? 30000,
};

const judgeA = new Judge(baseOpts); // before：不注入判例
// after：注入判例。索引目录跟线上同源（SYU_CASE_INDEX 可覆盖）——若写成固定路径而索引确实搬走了，
// B 组会加载不到索引、悄悄退化成 A 组，A/B 就成了 A/A，结论看似「无差异」。
const judgeB = new Judge({ ...baseOpts, caseIndexDir: resolveCaseIndexDir(DATA) });

function toInput(item) {
  const target = {
    messageId: item.id,
    userId: item.userId,
    nickname: item.nickname,
    time: Math.floor(Date.now() / 1000),
    text: item.text,
    images: [],
    isTarget: true,
  };
  return {
    channel: item.channel === 'sample' ? 'sample' : 'report',
    target,
    context: [target],
    rulesText: cfg.guard?.rulesText ?? '（群规原文缺失）',
    keywordHits: [],
  };
}

const results = [];
let cursor = 0;
let done = 0;

async function worker() {
  while (cursor < sample.length) {
    const i = cursor++;
    const item = sample[i];
    const input = toInput(item);
    const [a, b] = await Promise.all([judgeA.judge(input), judgeB.judge(input)]);
    results[i] = { item, before: strip(a), after: strip(b) };
    done += 1;
    if (done % 10 === 0) process.stdout.write(`  ${done}/${sample.length}\r`);
  }
}

function strip(r) {
  return {
    severity: r.severity,
    confidence: r.confidence,
    rule: r.rule,
    reason: r.reason,
    degraded: r.degraded,
  };
}

await Promise.all(Array.from({ length: CONC }, () => worker()));
process.stdout.write('\n\n');

// ---------------------------------------------------------------- 汇总
const ok = results.filter((r) => !r.before.degraded && !r.after.degraded);
const degraded = results.length - ok.length;

let flipped = 0; // severity 变了
let up = 0; // 判得更重
let down = 0; // 判得更轻
let ruleChanged = 0;
let confUp = 0;
let confDown = 0;
const flipList = [];

for (const r of ok) {
  const d = r.after.severity - r.before.severity;
  if (d !== 0) {
    flipped += 1;
    if (d > 0) up += 1;
    else down += 1;
    flipList.push({
      text: r.item.text,
      before: `${r.before.severity}·${r.before.rule}·${r.before.confidence.toFixed(2)}`,
      after: `${r.after.severity}·${r.after.rule}·${r.after.confidence.toFixed(2)}`,
      delta: d > 0 ? `+${d}` : String(d),
      beforeReason: r.before.reason,
      afterReason: r.after.reason,
    });
  }
  if (r.before.rule !== r.after.rule) ruleChanged += 1;
  if (r.after.confidence > r.before.confidence + 0.02) confUp += 1;
  if (r.after.confidence < r.before.confidence - 0.02) confDown += 1;
}

const pct = (a, b) => (b === 0 ? '—' : `${((a / b) * 100).toFixed(1)}%`);
console.log(`有效对比 ${ok.length} 条（降级 ${degraded} 条未计入）`);
console.log(`档位翻转 ${flipped} 条（${pct(flipped, ok.length)}）：判重 +${up} / 判轻 -${down}`);
console.log(`条款变化 ${ruleChanged} 条（${pct(ruleChanged, ok.length)}）`);
console.log(`置信度 >+0.02 ${confUp} 条 / <-0.02 ${confDown} 条`);

// 分正负例看：正例被降档（漏放）比负例被升档（误报）更危险，要分开
for (const kind of ['pos', 'neg']) {
  const sub = ok.filter((r) => (kind === 'pos' ? r.item.severity > 0 : r.item.severity === 0));
  if (sub.length === 0) continue;
  const f = sub.filter((r) => r.after.severity !== r.before.severity).length;
  const u = sub.filter((r) => r.after.severity > r.before.severity).length;
  console.log(
    `  ${kind === 'pos' ? '线上判违规' : '线上判无违规'} ${sub.length} 条：翻转 ${f}（升 ${u} / 降 ${f - u}）`,
  );
}

if (flipList.length > 0) {
  console.log('\n翻转明细（前 20 条，需人工判断哪个对）：');
  for (const f of flipList.slice(0, 20)) {
    console.log(`  ${f.delta} 「${f.text.slice(0, 40)}」 ${f.before} → ${f.after}`);
  }
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(
  OUT,
  JSON.stringify(
    {
      ranAt: new Date().toISOString(),
      seed: SEED,
      model: baseOpts.model,
      sampleCount: sample.length,
      valid: ok.length,
      degraded,
      flipped,
      up,
      down,
      ruleChanged,
      confUp,
      confDown,
      flips: flipList,
      results,
    },
    null,
    2,
  ),
);
console.log(`\n明细已写入 ${OUT}`);
