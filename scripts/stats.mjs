// 判定看板（命令行）：node scripts/stats.mjs [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--out=<路径>]
//
// 口径、分类、汇总都在 src/stats.ts（与控制台的 /stats 共用同一份），这里只管读命令行参数、
// 打一行摘要、把页面写到文件。不想敲命令的话，控制台顶部的「统计看板」按钮打开的就是同一页。
//
// 只读 data/violations.jsonl 与 data/sent.jsonl，一个字节都不改；data/ 是运行端的同步镜像，
// 所以在本机或服务器上跑都行（方案 §22）。
//
// 退出码：0 = 完成；1 = 源文件缺失、或有记录分不了类（此时把理由开头打出来，宁可报错不悄悄归堆）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate, buildStatsPage, parseStatsRange, readJsonl, summarize, PASS_LABELS, ORIGIN_LABELS } from '../src/stats.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEMPLATE_PATH = fileURLToPath(new URL('./stats-page.html', import.meta.url));

// 自检脚本从这里取用，口径本身不在本文件
export {
  aggregate, buildStatsPage, classifyRecord, readJsonl, summarize, weekKey,
  PASS_LABELS, MISS_LABELS, ORIGIN_LABELS, RULE_LABELS, RULE_ORDER, IMPACT_LABELS, CHANNEL_LABELS,
  parseStatsRange, renderStats,
} from '../src/stats.ts';
export { TEMPLATE_PATH };

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a.startsWith('--' + name + '='));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}

async function main() {
  const range = parseStatsRange(new URLSearchParams(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.slice(2)).join('&')));
  if (range instanceof Error) {
    console.error(range.message);
    process.exit(1);
  }
  const src = path.resolve(ROOT, arg('src', 'data/violations.jsonl'));
  const sentPath = path.resolve(ROOT, arg('sent', 'data/sent.jsonl'));
  const out = path.resolve(ROOT, arg('out', path.join('data', 'stats', '看板.html')));
  if (!fs.existsSync(src)) {
    console.error(`找不到判定记录：${src}`);
    process.exit(1);
  }
  if (!fs.existsSync(TEMPLATE_PATH)) {
    console.error(`找不到模板：${TEMPLATE_PATH}`);
    process.exit(1);
  }

  const data = await aggregate(readJsonl(src), fs.existsSync(sentPath) ? readJsonl(sentPath) : (async function* empty() {})(), range);

  // 全量合计：把各月加起来
  const all = { records: 0, pass: 0, screenClean: 0, image: 0, gatedClean: 0, recordOnly: 0, suspicious: 0, sent: 0, judged: [0, 0, 0, 0],
    miss: 0, notSampled: 0, budget: 0, gatedTimeout: 0, screenTimeout: 0, judgeFailed: 0, screenUnknown: 0, notify: 0,
    budgetOrigin: {}, byChannel: {}, byRule: {}, byImpact: {} };
  for (const row of data.periods.month) {
    for (const k of Object.keys(all)) {
      if (k === 'judged') row.judged.forEach((v, i) => { all.judged[i] += v; });
      else if (typeof all[k] === 'number') all[k] += row[k];
      else for (const sub of Object.keys(row[k])) all[k][sub] = (all[k][sub] ?? 0) + row[k][sub];
    }
  }

  const unknownTotal = data.unknown.reduce((n, [, v]) => n + v, 0);
  console.log(`判定记录 ${data.total} 行（${data.range.first || '—'} → ${data.range.last || '—'}），坏行 ${data.badLines}，分不了类 ${unknownTotal}`);
  console.log(`  正常放行 ${all.pass}（${PASS_LABELS.screenClean} ${all.screenClean} / ${PASS_LABELS.image} ${all.image} / ${PASS_LABELS.gatedClean} ${all.gatedClean} / ${PASS_LABELS.recordOnly} ${all.recordOnly}）`);
  console.log(`  ${summarize(all)}`);
  const origin = Object.entries(all.budgetOrigin).filter(([, v]) => v > 0).map(([k, v]) => `${ORIGIN_LABELS[k] ?? k} ${v}`).join('、');
  console.log(`  预算拦下的来源：${origin || '无'}`);
  console.log(`  粗筛没判成（超时 / 报错）共 ${all.screenUnknown} 条`);
  for (const [name, rows] of [['最近一天', data.periods.day], ['最近一周', data.periods.week], ['最近一月', data.periods.month]]) {
    const row = rows[0];
    if (row === undefined) continue;
    console.log(`${name}（${row.label}）：${summarize(row)}`);
  }
  if (data.unknown.length > 0) {
    console.error('有记录分不进任何一类，理由开头如下（各取前 24 字）：');
    for (const [prefix, n] of data.unknown.slice(0, 8)) console.error(`  ${n} 条｜${prefix}`);
  }

  const html = buildStatsPage(data, fs.readFileSync(TEMPLATE_PATH, 'utf8'));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html, 'utf8');
  console.log(`看板：${out}（${(html.length / 1024).toFixed(0)} KB，含违规原文，用系统浏览器打开）`);
  if (data.unknown.length > 0) process.exit(1);
}

// 被测试 import 时不执行
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
