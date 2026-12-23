// Node 24 · M4.3：只读阶段计时，不载入守卫配置或判定流水。
// 一个桶 = 本地开始日 × 快照 × 阶段。按日读完即汇总，内存仅保留当日数值。
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const USAGE = '用法：node scripts/perf-summary.mjs <目录> [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--hours=18-23]';
const STAGES = ['screen', 'gated', 'ocr', 'forward', 'judge', 'pipeline'];
const CHANNELS = ['keyword', 'link', 'screen', 'gated', 'report', 'sample'];
const FAILURES = ['timeout', 'http', 'invalid', 'error', 'unknown', '其他'];
const DURATIONS = { loadMs: '加载', promptMs: '输入处理', generateMs: '生成' };
const COUNTS = { promptTokens: '输入 token', generatedTokens: '生成 token' };
const nonNegative = n => Number.isFinite(n) && n >= 0;
const count = n => Number.isSafeInteger(n) && n >= 0;
const display = n => String(Number(n.toFixed(2)));

function validDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const date = new Date(s + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === s;
}

function options([dir, ...args]) {
  if (!dir || dir.startsWith('--')) return null;
  const fields = new Map();
  for (const arg of args) {
    const m = /^--(from|to|hours)=(.+)$/.exec(arg);
    if (!m || fields.has(m[1])) return null;
    fields.set(m[1], m[2]);
  }
  const from = fields.get('from') ?? '0000-01-01', to = fields.get('to') ?? '9999-12-31';
  const h = /^(\d{1,2})-(\d{1,2})$/.exec(fields.get('hours') ?? '0-23');
  if (!validDay(from) || !validDay(to) || from > to || !h || +h[1] > +h[2] || +h[2] > 23) return null;
  return { dir, from, to, first: +h[1], last: +h[2] };
}

// 取日志里写出的本地钟面，不能让复核机器的 TZ 把晚上移到另一天。
// 用 UTC 作为钟面加法的坐标，不把原始时间换算成 UTC。
function startOf(row, day) {
  if (!row || typeof row.ts !== 'string' || !STAGES.includes(row.stage) ||
      typeof row.snapshotId !== 'string' || !row.snapshotId.trim() ||
      typeof row.outcome !== 'string' || !row.outcome.trim() ||
      !nonNegative(row.ms) || !count(row.inflight) || row.inflight === 0) return null;
  const m = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(row.ts);
  if (!m || m[1] !== day) return null;
  const ms = Date.parse(row.ts.replace(/(?:Z|[+-]\d\d:\d\d)$/, '') + 'Z');
  if (!Number.isFinite(ms) || !Number.isFinite(new Date(ms + row.ms).getTime())) return null;
  return { ms, hour: +m[2] };
}

function bucket() {
  return { all: [], ok: [], fail: new Map(), arrivals: new Map(), finishes: new Map(), peak: 0,
    metrics: {}, think: new Map(), channels: new Map(), flags: new Map() };
}
function bump(map, key) { map.set(key, (map.get(key) ?? 0) + 1); }
function add(b, r, start) {
  b.all.push(r.ms);
  if (r.outcome === 'ok') b.ok.push(r.ms);
  else bump(b.fail, FAILURES.includes(r.outcome) ? r.outcome : '其他');
  b.peak = Math.max(b.peak, r.inflight);
  bump(b.arrivals, Math.floor(start / 60000));
  bump(b.finishes, Math.floor((start + r.ms) / 60000));
  if (r.stage === 'screen' || r.stage === 'gated') {
    bump(b.think, r.think === true ? '开' : r.think === false ? '关' : '未知');
    if (r.gateDowngraded === true) bump(b.flags, 'gateDowngraded');
    for (const key of [...Object.keys(DURATIONS), ...Object.keys(COUNTS), 'contextCount', 'inputChars']) {
      if (Object.hasOwn(DURATIONS, key) ? nonNegative(r[key]) : count(r[key])) (b.metrics[key] ??= []).push(r[key]);
    }
  }
  if (r.stage === 'pipeline') {
    bump(b.channels, CHANNELS.includes(r.channel) ? r.channel : r.skipped === true ? '跳过' : '其他/未标记');
    for (const key of ['degraded', 'budgetBlocked', 'judgeCalled']) if (r[key] === true) bump(b.flags, key);
  }
}

function quantiles(values) {
  if (!values?.length) return '—';
  values.sort((a,b) => a-b);
  return [50,95,99].map(p => display(values[Math.ceil(values.length * p / 100) - 1])).join('/');
}
function peak(map) {
  let best = 0, minute = Infinity;
  for (const [time, n] of map) {
    if (n > best || (n === best && time < minute)) { best = n; minute = time; }
  }
  return `${best} (${new Date(minute * 60000).toISOString().slice(0,16).replace('T',' ')})`;
}
function totals(values) {
  if (!values?.length) return '—';
  const n = values.length, sum = values.reduce((a,b) => a+b, 0);
  return `总 ${sum} 均 ${display(sum/n)} (n=${n})`;
}
function describe(stage, b) {
  const n = b.all.length;
  const failures = FAILURES.map(k => `${k}=${b.fail.get(k) ?? 0}`).join(' ');
  const lines = [
    `  ${stage}｜样本 ${n}，成功 ${b.ok.length}，失败 ${n-b.ok.length}，超时率 ${((b.fail.get('timeout') ?? 0)*100/n).toFixed(2)}%`,
    `    失败分类：${failures}`,
    `    延迟 ms P50/P95/P99：全请求 ${quantiles(b.all)}；成功 ${quantiles(b.ok)}`,
    `    峰值并发 ${b.peak}；分钟到达峰值 ${peak(b.arrivals)}；分钟完成峰值 ${peak(b.finishes)}`,
  ];
  if (stage === 'screen' || stage === 'gated') {
    const m = b.metrics;
    const think = ['开','关','未知'].map(k => `${k} ${b.think.get(k) ?? 0}`).join(' / ');
    lines.push(`    思考 ${think}；证据闸门降级 ${b.flags.get('gateDowngraded') ?? 0}；上下文条数 ${totals(m.contextCount)}；输入字符 ${totals(m.inputChars)}`);
    lines.push('    Ollama ms P50/P95/P99：' + Object.entries(DURATIONS).map(([k,label]) =>
      `${label} ${quantiles(m[k])} (n=${m[k]?.length ?? 0})`).join('；'));
    lines.push('    Ollama ' + Object.entries(COUNTS).map(([k,label]) => `${label} ${totals(m[k])}`).join('；'));
  }
  if (stage === 'pipeline') {
    const channels = [...b.channels.keys()].sort().map(k => `${k}=${b.channels.get(k)}`).join(' ');
    lines.push(`    通道：${channels}；降级 ${b.flags.get('degraded') ?? 0}，预算拦截 ${b.flags.get('budgetBlocked') ?? 0}，调用终审 ${b.flags.get('judgeCalled') ?? 0}`);
  }
  return lines.join('\n');
}

// 正式快照仅有 16 位十六进制。其他来源也能分别汇总，但不能原样打印其任意字符串。
function snapshotLabel(id) {
  if (id === 'unknown') return '未知（unknown）';
  return /^[0-9a-f]{16}$/.test(id) ? id : '非标准-' + createHash('sha256').update(id).digest('hex').slice(0,12);
}

async function readDay(file, day, opts) {
  const input = createReadStream(file, {encoding:'utf8'});
  const lines = createInterface({input, crlfDelay:Infinity});
  const snapshots = new Map();
  let bad = 0, taken = 0, excluded = 0;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line.trimStart()); } catch { bad++; continue; }
      const start = startOf(row,day);
      if (!start) { bad++; continue; }
      if (start.hour < opts.first || start.hour > opts.last) { excluded++; continue; }
      taken++;
      if (!snapshots.has(row.snapshotId)) snapshots.set(row.snapshotId, new Map());
      const stages = snapshots.get(row.snapshotId);
      if (!stages.has(row.stage)) stages.set(row.stage, bucket());
      add(stages.get(row.stage), row, start.ms);
    }
  } finally { input.destroy(); }
  console.log(`\n${day}｜入选阶段行 ${taken}，时段外 ${excluded}，坏行 ${bad}${taken ? '' : '（无有效样本）'}`);
  for (const id of [...snapshots.keys()].sort()) {
    const stages = snapshots.get(id);
    console.log(`【${day} · 快照 ${snapshotLabel(id)}】`);
    for (const stage of STAGES) if (stages.has(stage)) console.log(describe(stage, stages.get(stage)));
  }
  return {bad,taken};
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(USAGE); return; }
  const opts = options(args);
  if (!opts) {
    console.error(`参数无效：日期须有效且起止有序，小时为 0–23（含两端，不跨夜）。\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const entries = await readdir(opts.dir, {withFileTypes:true});
  const days = entries.filter(f => f.isFile() && /^perf-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f.name))
    .map(f => f.name.slice(5,15)).filter(day => validDay(day) && day >= opts.from && day <= opts.to).sort();
  console.log(`M4.3 性能汇总｜按阶段开始的本地日期与小时 ${opts.first}–${opts.last}（含两端）；文件 ${days.length}`);
  console.log('阶段行不等于消息数；成功仅指 outcome=ok。分位数取最近秩，— 表示无可用值。');
  console.log('峰值并发为本进程同阶段开始时在途量（含自身），非模型队列；排队时间未知，不从耗时差推断。');
  console.log('分钟完成峰值按入选请求的开始时刻 + ms 计算（含失败，可跨时段/跨日），并列取最早一分钟。');
  let bad = 0, taken = 0;
  for (const day of days) {
    const summary = await readDay(join(opts.dir, `perf-${day}.jsonl`), day, opts);
    bad += summary.bad;
    taken += summary.taken;
  }
  console.log(`\n合计：入选阶段行 ${taken}，坏行 ${bad}（所选文件内，含字段或日期不符）`);
  if (!days.length) console.log('无数据：未找到日期范围内的 perf-YYYY-MM-DD.jsonl 文件。');
  else if (!taken) console.log('无数据：所选时段没有有效样本。');
}

if (import.meta.main !== false) main(process.argv.slice(2)).catch(() => {
  console.error('性能目录或文件读取失败，请核对路径和权限；本次汇总不完整。');
  process.exitCode = 1;
});
