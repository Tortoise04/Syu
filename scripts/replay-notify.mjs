// 通知口径重放（只读）：node scripts/replay-notify.mjs [--days=14] [--show=15]
//
// 读 data/violations.jsonl，对每条记录分别按「改造前」「改造后」两套口径判断该不该私聊，
// 输出两边的条数与差异。不写任何文件、不联网、不发消息、一个字节都不改源文件。
//
// 为什么要有它（2026-11-27）：通知口径原来散在 level.ts / pipeline.ts / index.ts 三处，
// 改完没法靠肉眼确认「哪些通知没了、有没有多出来」。这里用纯函数重算，结果可复现。
//
// 口径：
// - 改造前（冻结在此）：条款是 REDLINE / R11，或 R3 且 3 档 ⇒ 通知，不看档位是不是 0。
// - 改造后：level.ts 的 shouldNotify()（后果级为炸群才通知，强度 0 一律不算）。
// - 两边都要求：没降级，且置信度 ≥ config.json 当前的档位门槛（与 index.ts 的 notifyPasses 同口径）。
//
// 局限（必须知道，别把这里的数当实发数）：
// - 比的是「按口径该不该通知」。真发没发在 sent.jsonl，还受 dryRun、notify.enabled、
//   收件人数、当时阈值的影响，这里不还原。
// - 门槛用的是 config.json 现在的值，不是每条记录当时的值。
// - 「第 2 次升 3 档」造成的档位水分没法重放：记录里不带这个标记，只能数出受影响的行数。
//
// 退出码：0 = 跑完；1 = 源文件缺失或通知集合出现「新增」（新口径不该比旧口径多通知任何人）。
import fs from 'node:fs';
import path from 'node:path';
import { shouldNotify, impactOf, IMPACT_TITLES } from '../src/guard/level.ts';
import { loadConfig } from '../src/config.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const SRC = path.join(ROOT, 'data', 'violations.jsonl');

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a.startsWith('--' + name + '='));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}

const DAYS = Number(arg('days', '14')) || 14;
const SHOW = Number(arg('show', '15')) || 15;

process.env.GUARD_GROUP_IDS = process.env.GUARD_GROUP_IDS ?? '20001';
process.env.OWNER_QQ = process.env.OWNER_QQ ?? '99999';
const thresholds = loadConfig().guard.thresholds;

if (!fs.existsSync(SRC)) {
  console.error(`缺源文件：${SRC}`);
  process.exit(1);
}

/** 与 pipeline.ts 的 thresholdFor 同口径：红线固定 redline；1 档及以下用 remind；2/3 档用 normal */
function thresholdFor(rec) {
  if (rec.rule === 'REDLINE') return thresholds.redline;
  if (Number(rec.severity) <= 1) return thresholds.remind;
  return thresholds.normal;
}

/** 改造前的口径：条款命中就算，判 0 档也算（这就是要修的漏洞） */
function oldNotify(rec) {
  const instant = rec.rule === 'REDLINE' || rec.rule === 'R11' || (rec.rule === 'R3' && Number(rec.severity) === 3);
  return instant && passesThreshold(rec);
}

/** 改造后的口径 */
function newNotify(rec) {
  return shouldNotify({ rule: rec.rule, severity: Number(rec.severity) }) && passesThreshold(rec);
}

function passesThreshold(rec) {
  if (rec.degraded === true) return false;
  return Number(rec.confidence) >= thresholdFor(rec);
}

const since = new Date(Date.now() - DAYS * 24 * 3600 * 1000);
const sinceIso = `${since.getFullYear()}-${String(since.getMonth() + 1).padStart(2, '0')}-${String(since.getDate()).padStart(2, '0')}T00:00:00`;

let total = 0;
let parseFail = 0;
let oldN = 0;
let newN = 0;
let added = 0; // 新口径通知、旧口径不通知：必须为 0
let dropped = 0;
let fakeKill = 0; // 新口径下仍会通知的强度 0 记录：必须为 0
const byDay = new Map();
const droppedByRule = new Map();
const droppedSamples = [];
const newByRule = new Map();
/** 新口径下不该再出现的 3 档：非炸群类的 3 档记录（旧口径多半是次数抬上去的） */
let inflatedThree = 0;
const inflatedByRule = new Map();

const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
const dayOf = (ts) => String(ts).slice(0, 10);

for (const line of fs.readFileSync(SRC, 'utf8').split('\n')) {
  if (!line) continue;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    parseFail += 1;
    continue;
  }
  total += 1;
  if (Number(rec.severity) === 3 && impactOf({ rule: rec.rule, severity: 3 }) !== 'groupRisk') {
    inflatedThree += 1;
    bump(inflatedByRule, String(rec.rule));
  }
  if (typeof rec.ts !== 'string' || rec.ts < sinceIso) continue;
  const day = dayOf(rec.ts);
  const o = oldNotify(rec);
  const n = newNotify(rec);
  if (!byDay.has(day)) byDay.set(day, { old: 0, new: 0 });
  const row = byDay.get(day);
  if (o) {
    oldN += 1;
    row.old += 1;
  }
  if (n) {
    newN += 1;
    row.new += 1;
    bump(newByRule, String(rec.rule));
    if (Number(rec.severity) === 0) fakeKill += 1;
  }
  if (n && !o) added += 1;
  if (o && !n) {
    dropped += 1;
    bump(droppedByRule, `${rec.rule}|${rec.severity} 档`);
    if (droppedSamples.length < SHOW) {
      // 只带系统性的理由前缀，不带原话、不带账号
      droppedSamples.push({
        ts: rec.ts,
        rule: rec.rule,
        severity: rec.severity,
        confidence: Number(rec.confidence).toFixed(2),
        impact: IMPACT_TITLES[impactOf({ rule: rec.rule, severity: Number(rec.severity) })],
        reason: String(rec.reason ?? '').slice(0, 24),
      });
    }
  }
}

const days = byDay.size;
const perDay = (n) => (days === 0 ? '—' : (n / days).toFixed(2));
console.log(`重放 ${SRC}`);
console.log(`范围：近 ${DAYS} 天（${sinceIso.slice(0, 10)} 起），共 ${days} 个有记录的日子；全文件 ${total} 行，解析失败 ${parseFail}`);
console.log('');
console.log(`改造前口径会通知：${oldN} 条（${perDay(oldN)}/天）`);
console.log(`改造后口径会通知：${newN} 条（${perDay(newN)}/天）  ${JSON.stringify([...newByRule.entries()])}`);
console.log(`  其中不再通知：${dropped} 条  ${JSON.stringify([...droppedByRule.entries()])}`);
console.log(`  新口径多出来的通知：${added} 条（必须为 0）`);
console.log(`  新口径下仍是「判 0 档却通知」的：${fakeKill} 条（必须为 0）`);
console.log('');
console.log(`档位水分（全文件）：非炸群类的 3 档记录 ${inflatedThree} 条 ${JSON.stringify([...inflatedByRule.entries()])} —— 新口径下不再产生这类 3 档`);
console.log('');
console.log('每天 | 改造前 | 改造后');
for (const day of [...byDay.keys()].sort()) {
  console.log(`  ${day} | ${byDay.get(day).old} | ${byDay.get(day).new}`);
}
if (droppedSamples.length > 0) {
  console.log('');
  console.log(`不再通知的样例（前 ${droppedSamples.length} 条，只列理由前缀）：`);
  for (const s of droppedSamples) {
    console.log(`  ${s.ts.slice(5, 19)} ${s.rule} ${s.severity} 档 置信 ${s.confidence} → ${s.impact}｜${s.reason}`);
  }
}

if (added > 0 || fakeKill > 0) {
  console.error('');
  console.error('口径核对不通过：新口径出现了旧口径没有的通知，或仍有判 0 档被通知。');
  process.exit(1);
}
