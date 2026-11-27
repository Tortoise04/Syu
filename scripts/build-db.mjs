// 建判定库：node scripts/build-db.mjs [--src=data/violations.jsonl] [--out=<路径>] [--rebuild] [--verify=50]
//
// 库路径：默认取环境变量 SYU_DB（.env 里可写），未设置时落到 <仓库>/data/db/guard.db。
//
// 读 data/violations.jsonl（只读，一个字节都不改），把「有结论的判定」幂等导入 SQLite。
// 为什么要它（方案 §18，2026-11-27）：violations.jsonl 里九成多是「本地只记录」的零信息行，
// 没法查询；库只收送过云端终审的记录，并给人工结论留了位置。
//
// - 幂等：同一 (群号, 消息ID) 重复导入只是覆盖，不会多出行；labels 表不动。
// - --rebuild：先清空 decisions 再导（标签保留）。
// - --verify=N：导完随机抽 N 个主键，与源文件逐字段核对（默认 50；0 = 不核对）。核对不上退出码 1。
//   抽样用固定种子的伪随机数，同一份源文件每次抽到的是同一批。源文件里同一主键出现多次时
//   （重连重放会有），按最后一条核对——与库的覆盖规则一致。
// - 库文件始终是单个自包含文件（日志模式 DELETE），建完可以直接拷走。
//
// 第一版不进运行时热路径：守卫照常写 violations.jsonl，本脚本什么时候跑都不影响线上。
// 用 Node 22.x 跑会多一行「实验特性」警告，不影响结果。
//
// 退出码：0 = 建成且核对通过；1 = 源文件缺失或核对不上。
import fs from 'node:fs';
import path from 'node:path';
import { openDecisionDb, importViolationRecords, dbStats, hasVerdict, dbText, resolveDbPath } from '../src/decisions.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

// `.env` 里的 SYU_DB 也算配置（loadEnvFile 只补未设置的键，不覆盖父进程传入的值）。
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // 没有 .env：只用进程环境变量，与 config.ts 同口径
}

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a.startsWith('--' + name + '='));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}

const SRC = path.resolve(ROOT, arg('src', 'data/violations.jsonl'));
const OUT = arg('out') === undefined ? resolveDbPath(ROOT) : path.resolve(ROOT, arg('out'));
const REBUILD = process.argv.includes('--rebuild');
const VERIFY = Number(arg('verify', '50')) || 0;

if (!fs.existsSync(SRC)) {
  console.error(`缺源文件：${SRC}`);
  process.exit(1);
}

const t0 = Date.now();
const raw = fs.readFileSync(SRC, 'utf8');
const lines = raw.split('\n');
console.log(`读入 ${lines.length - 1} 行 / ${(raw.length / 1024 / 1024).toFixed(1)} MB：${path.relative(ROOT, SRC) || SRC}`);

// ---------- 蓄水池抽样：从「有结论」的主键里等概率抽 VERIFY 个，导完拿它们逐字段核对 ----------
let seed = 20261127;
const rand = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
};
const pickedKeys = [];
/** 抽中的主键 → 源文件里最后一条出现的记录（与库的覆盖规则一致） */
const lastByKey = new Map();
let distinctCloud = 0;

function sample(rec) {
  const key = `${rec.groupId}|${rec.messageId}`;
  if (lastByKey.has(key)) {
    lastByKey.set(key, rec);
    return;
  }
  distinctCloud += 1;
  if (pickedKeys.length < VERIFY) {
    pickedKeys.push(key);
  } else {
    const j = Math.floor(rand() * distinctCloud);
    if (j >= VERIFY) return;
    lastByKey.delete(pickedKeys[j]);
    pickedKeys[j] = key;
  }
  lastByKey.set(key, rec);
}

let parseFail = 0;
function* records() {
  for (const line of lines) {
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      parseFail += 1;
      continue;
    }
    if (VERIFY > 0 && hasVerdict(rec)) sample(rec);
    yield rec;
  }
}

const db = openDecisionDb(OUT);
const before = db.prepare('SELECT COUNT(*) AS n FROM decisions').get().n;
const stats = importViolationRecords(db, records(), { rebuild: REBUILD });
const total = dbStats(db);

console.log('');
console.log(`导入：新插入 ${stats.inserted} 行，覆盖 ${stats.updated} 行（导入前库内 ${before} 行）`);
console.log(
  `跳过：本地只记录 ${stats.local} 行、降级 ${stats.degraded} 行、进不了库的坏行 ${stats.badRow} 行` +
    (parseFail > 0 ? `；解析失败 ${parseFail} 行` : ''),
);

// ---------- 逐字段核对 ----------
// [库里的列, violations.jsonl 的字段]
const PLAIN_FIELDS = [
  ['ts', 'ts'], ['user_id', 'userId'], ['nickname', 'nickname'], ['channel', 'channel'], ['rule', 'rule'],
  ['severity', 'severity'], ['confidence', 'confidence'], ['reason', 'reason'], ['action', 'action'],
  ['span', 'span'], ['text', 'text'],
];
const BOOL_FIELDS = [['cooled_down', 'cooledDown'], ['degraded', 'degraded']];
const JSON_FIELDS = [
  ['extra_rules', 'extraRules'],
  ['keywords', 'keywords'],
];

/**
 * 与库里的值比。字符串先过 dbText：源记录可能以半个 emoji 结尾（原文按 200 个 UTF-16 单元截断），
 * 入库后是替换字符——只放过这一种转换，别的差异照报。
 */
function normalize(value) {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' ? value : dbText(value);
}

function diffRow(rec) {
  const row = db.prepare('SELECT * FROM decisions WHERE group_id = ? AND message_id = ?').get(rec.groupId, rec.messageId);
  if (row === undefined) return ['(库里没有这一行)'];
  const bad = [];
  for (const [column, key] of PLAIN_FIELDS) {
    if (normalize(row[column]) !== normalize(rec[key])) bad.push(column);
  }
  for (const [column, key] of BOOL_FIELDS) {
    if (row[column] !== (rec[key] === true ? 1 : 0)) bad.push(column);
  }
  // JSON 列在库里是文本：源记录是数组就按数组比，不是数组（老记录可能没有）按空数组比
  for (const [column, key] of JSON_FIELDS) {
    const want = JSON.stringify(Array.isArray(rec[key]) ? rec[key].map(String) : []);
    if (row[column] !== want) bad.push(column);
  }
  const sampled = rec.sampled === true ? 1 : rec.sampled === false ? 0 : null;
  if (row.sampled !== sampled) bad.push('sampled');
  return bad;
}

let mismatched = 0;
let surrogateCut = 0;
const checked = [...lastByKey.values()];
if (VERIFY > 0) {
  for (const rec of checked) {
    if (dbText(rec.text) !== rec.text) surrogateCut += 1;
    const bad = diffRow(rec);
    if (bad.length > 0) {
      mismatched += 1;
      console.log(`  核对不上：消息ID ${rec.messageId} 的字段 ${bad.join(' / ')}`);
    }
  }
}

const fmt = (m) => Object.entries(m).sort().map(([k, v]) => `${k}: ${v}`).join(' / ');
console.log('');
console.log(`库：${OUT}`);
console.log(`  decisions ${total.decisions} 行（强度 ${fmt(total.bySeverity)}），时间 ${total.firstTs ?? '—'} .. ${total.lastTs ?? '—'}`);
console.log(`  后果级 ${fmt(total.byImpact)}`);
console.log(`  人工标签 ${total.labels} 条（覆盖了模型结论的 ${total.humanOverridden} 条）；生效判例 pos ${total.effective.pos} / neg ${total.effective.neg}`);
if (VERIFY > 0) {
  console.log(`  逐字段核对 ${checked.length} 行：一致 ${checked.length - mismatched}，不一致 ${mismatched}`);
  if (surrogateCut > 0) console.log(`    （其中 ${surrogateCut} 行的原文以半个 emoji 结尾，入库后按替换字符存）`);
}
console.log(`  文件 ${(fs.statSync(OUT).size / 1024 / 1024).toFixed(2)} MB，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
db.close();

if (mismatched > 0) {
  console.error('核对不通过：库里的行与源文件对不上，这一份库不要用。');
  process.exit(1);
}
