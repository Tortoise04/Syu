// 判定统计自测：node scripts/test-stats.mjs
// 用夹具记录走一遍「记录 → 分类 → 日 / 周 / 月汇总 → 看板页面」，不读 data/、不联网。
// 退出码 0 = 全过。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  aggregate, buildStatsPage, classifyRecord, readJsonl, renderStats, parseStatsRange, summarize, weekKey, TEMPLATE_PATH,
} from './stats.mjs';
import { embedJson } from './gen-annotate.mjs';

process.env.NO_COLOR = '1';

const failures = [];
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  PASS ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.log('  FAIL ' + name);
    console.log('       ' + (err instanceof Error ? err.stack : String(err)).split('\n').slice(0, 6).join('\n       '));
  }
}

const DATA_OPEN = '<script id="data" type="application/json">';
const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
const T = '2026-12-06T01:00:00.000+08:00';
/** 夹具记录：只写分类要看的那几个字段 */
const rec = (over) => ({
  ts: T, groupId: 20001, userId: 30001, nickname: '甲', messageId: 1, channel: 'screen', text: '原话',
  rule: 'OTHER', extraRules: [], severity: 0, confidence: 0, reason: '', keywords: [], action: 'none',
  cooledDown: false, degraded: false, ...over,
});
const total = (c) => c.pass + c.miss + c.sent;
async function* of(list) { for (const x of list) yield x; }

await test('1) 分类：正常放行四类', () => {
  assert.deepEqual(classifyRecord(rec({ reason: '粗筛 clean，未抽中终审（抽样 roll=0.5 ≥ rate=0），按只记录处理', sampled: false, confidence: 0.3 })),
    { bucket: 'pass', kind: 'screenClean' }, '判干净但置信度 > 0 也不算送审');
  assert.deepEqual(classifyRecord(rec({ reason: '纯图片消息，文本层无可判内容，只记录' })), { bucket: 'pass', kind: 'image' });
  assert.deepEqual(classifyRecord(rec({ reason: '本地确认 clean（游戏策略讨论），只记录', channel: 'gated', confidence: 0.7 })),
    { bucket: 'pass', kind: 'gatedClean' });
  assert.deepEqual(classifyRecord(rec({ reason: '允许的群内交易词，只记录', channel: 'keyword', keywords: ['出号'] })),
    { bucket: 'pass', kind: 'recordOnly' });
});

await test('2) 分类：漏审五小类', () => {
  assert.deepEqual(classifyRecord(rec({ reason: '粗筛 suspicious，未抽中终审（抽样 roll=0.9 ≥ rate=0.3），按只记录处理', sampled: false, confidence: 0.8 })),
    { bucket: 'miss', kind: 'notSampled' });
  assert.deepEqual(classifyRecord(rec({ reason: '本地粗筛降级（unknown）且未抽中复检（抽样 roll=0.4 ≥ rate=0），按只记录处理', degraded: true, sampled: false })),
    { bucket: 'miss', kind: 'screenTimeout' });
  assert.deepEqual(classifyRecord(rec({ reason: '本地确认降级（unknown）：粗筛异常：The operation was aborted due to timeout，只记录', channel: 'gated', degraded: true })),
    { bucket: 'miss', kind: 'gatedTimeout' });
  for (const reason of ['终审异常：The operation was aborted due to timeout', '终审被 max_tokens 截断', '终审输出无法解析为 JSON 结论', '终审 HTTP 500: {"error":{}}', '终审抛出异常：x']) {
    assert.deepEqual(classifyRecord(rec({ reason, degraded: true, sampled: true, channel: 'screen' })),
      { bucket: 'miss', kind: 'judgeFailed' }, reason);
  }
});

await test('2b) OCR、转发与云失败在日周月不能混算', async () => {
  const rows = ['纯图片消息，图片 OCR 失败/超时，只记录', '转发消息展开失败，只记录', '转发消息展开后无可判文字，只记录', '终审失败'].map((reason,i) => rec({ reason, degraded:i !== 2 }));
  const d = await aggregate(of(rows), of([]));
  for (const [c] of Object.values(d.periods)) assert.deepEqual([c.ocrFailed,c.forwardFailed,c.forwardEmpty,c.judgeFailed,c.miss,c.pass], [1,1,1,1,3,1]);
});

await test('3) 分类：预算拦下的按被拦前走到哪一步再分', () => {
  const r = (over) => classifyRecord(rec({ reason: '预算耗尽（每日/单群上限已满），本条不送审，只记录', degraded: true, ...over }));
  assert.deepEqual(r({ channel: 'keyword' }), { bucket: 'miss', kind: 'budget', origin: 'keyword' });
  assert.deepEqual(r({ channel: 'link' }), { bucket: 'miss', kind: 'budget', origin: 'keyword' });
  assert.deepEqual(r({ channel: 'gated', sampled: true }), { bucket: 'miss', kind: 'budget', origin: 'gated' });
  assert.deepEqual(r({ channel: 'screen', sampled: true }), { bucket: 'miss', kind: 'budget', origin: 'screenSuspicious' });
  assert.deepEqual(r({ channel: 'screen', sampled: false }), { bucket: 'miss', kind: 'budget', origin: 'screenClean' });
  assert.deepEqual(r({ channel: 'sample', sampled: true }), { bucket: 'miss', kind: 'budget', origin: 'screenUnknown' });
  assert.deepEqual(r({ channel: 'report' }), { bucket: 'miss', kind: 'budget', origin: 'other' });
});

await test('4) 分类：送审有结论（各通道）与分不了类', () => {
  const judged = (over) => classifyRecord(rec({ reason: '讨论游戏设定，无违规内容', severity: 0, confidence: 0.8, ...over }));
  assert.equal(judged({ channel: 'screen', sampled: true }).bucket, 'judged');
  for (const channel of ['keyword', 'link', 'report', 'gated']) assert.equal(judged({ channel }).bucket, 'judged', channel);
  assert.equal(judged({ channel: 'sample', sampled: true }).bucket, 'judged');
  // 粗筛通道没有抽中签、理由又不是代码写的那几句：老版本或其他来源，不能悄悄归堆
  assert.deepEqual(classifyRecord(rec({ reason: '模型给的理由', channel: 'screen', severity: 2, confidence: 0.9 })), { bucket: 'unknown', kind: 'unclassified' });
});

await test('5) 周从周一起算，跨月也按周一归周', () => {
  assert.equal(weekKey('2026-12-06'), '2026-11-30', '周日归上一周的周一');
  assert.equal(weekKey('2026-12-07'), '2026-12-07', '周一自成一周');
  assert.equal(weekKey('2026-11-01'), '2026-10-26');
  assert.equal(weekKey('2026-01-01'), '2025-12-29');
});

// 夹具：两天，跨周（12-06 周日属 11-30 那周；12-07 周一属新周），同一月
const at = (day, hour, n) => `${day}T${String(hour).padStart(2, '0')}:00:00.000+08:00`;
const fixtures = [
  // 12-06
  rec({ ts: at('2026-12-06', 1), messageId: 1, reason: '粗筛 clean，未抽中终审（x），按只记录处理', sampled: false }),
  rec({ ts: at('2026-12-06', 1), messageId: 2, reason: '纯图片消息，文本层无可判内容，只记录', text: '[image]' }),
  rec({ ts: at('2026-12-06', 2), messageId: 3, reason: '粗筛 suspicious，未抽中终审（x），按只记录处理', sampled: false, confidence: 0.8, screenReason: '讨论命途' }),
  rec({ ts: at('2026-12-06', 2), messageId: 4, reason: '预算耗尽（每日/单群上限已满），本条不送审，只记录', degraded: true, channel: 'screen', sampled: true }),
  rec({ ts: at('2026-12-06', 2), messageId: 5, reason: '预算耗尽（每日/单群上限已满），本条不送审，只记录', degraded: true, channel: 'keyword' }),
  rec({ ts: at('2026-12-06', 3), messageId: 6, reason: '本地粗筛降级（unknown）且未抽中复检（x），按只记录处理', degraded: true, sampled: false }),
  rec({ ts: at('2026-12-06', 3), messageId: 7, reason: '本地确认降级（unknown）：超时，只记录', channel: 'gated', degraded: true }),
  rec({ ts: at('2026-12-06', 3), messageId: 8, reason: '终审异常：The operation was aborted due to timeout', degraded: true, channel: 'screen', sampled: true }),
  rec({ ts: at('2026-12-06', 4), messageId: 9, reason: '讨论游戏设定，无违规内容', channel: 'screen', sampled: true, severity: 0, confidence: 0.8 }),
  rec({ ts: at('2026-12-06', 4), messageId: 10, reason: '发癫口嗨', channel: 'screen', sampled: true, severity: 1, confidence: 0.7, rule: 'R3', impact: 'atmosphere' }),
  rec({ ts: at('2026-12-06', 4), messageId: 11, reason: '索要色图', channel: 'keyword', severity: 1, confidence: 0.65, rule: 'R7', impact: 'harm', keywords: ['色图'] }),
  rec({ ts: at('2026-12-06', 5), messageId: 12, reason: '开盒威胁', channel: 'report', severity: 3, confidence: 0.9, rule: 'R11', impact: 'groupRisk' }),
  rec({ ts: at('2026-12-06', 5), messageId: 13, reason: '没判成后抽中复检', channel: 'sample', sampled: true, severity: 0, confidence: 0.6 }),
  rec({ ts: at('2026-12-06', 5), messageId: 14, reason: '模型理由（老版本）', channel: 'screen', severity: 2, confidence: 0.9 }),
  null, // 坏行
  rec({ ts: '不是时间', messageId: 15, reason: '纯图片消息，x' }), // 没有可识别的日期
  // 12-07（新的一周）
  rec({ ts: at('2026-12-07', 1), messageId: 16, reason: '粗筛 clean，未抽中终审（x），按只记录处理', sampled: false }),
  rec({ ts: at('2026-12-07', 1), messageId: 17, reason: '辱骂群友', channel: 'screen', sampled: true, severity: 2, confidence: 0.8, rule: 'R4', impact: 'harm' }),
  // 范围外：11 月
  rec({ ts: at('2026-11-30', 1), messageId: 18, reason: '纯图片消息，文本层无可判内容，只记录' }),
];
const sentRows = [
  { ts: at('2026-12-06', 5), scope: 'private', kind: 'notify', ok: true },
  { ts: at('2026-12-06', 5), scope: 'private', kind: 'escalate', ok: true },
  { ts: at('2026-12-06', 5), scope: 'group', kind: 'escalate', ok: true },      // 群里发的，不算通知
  { ts: at('2026-12-06', 5), scope: 'private', kind: 'notify', ok: false },     // 发送失败
  { ts: at('2026-12-06', 5), scope: 'private', kind: 'warn', ok: true },        // 群内动作的私聊兜底，不算
  { ts: at('2026-12-10', 5), scope: 'private', kind: 'notify', ok: true },      // 那天没有判定记录，无处可记
  null,
];

await test('6) 汇总：各大类相加等于记录数，分不了类与坏行分开计数', async () => {
  const d = await aggregate(of(fixtures), of(sentRows), { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(d.total, 16, '范围外的 1 条不计');
  assert.equal(d.badLines, 2, '坏行 + 没有日期的行');
  assert.deepEqual(d.unknown, [['模型理由（老版本）', 1]]);
  const day = d.periods.day.find((r) => r.key === '2026-12-06');
  assert.equal(day.records, 14);
  assert.equal(total(day), 13, '分不了类的 1 条不计入三大类');
  assert.deepEqual([day.pass, day.miss, day.sent], [2, 6, 5]);
  assert.deepEqual(day.judged, [2, 2, 0, 1]);
  assert.deepEqual([day.notSampled, day.budget, day.gatedTimeout, day.screenTimeout, day.judgeFailed], [1, 2, 1, 1, 1]);
  assert.equal(day.suspicious, 4, '没抽中 1 + 可疑后被预算拦 1 + 可疑送审 2');
  assert.equal(day.screenUnknown, 2, '粗筛超时未复检 1 + 没判成后抽中复检 1');
  assert.equal(day.notify, 2);
  assert.deepEqual(day.byRule, { R7: 1, R3: 1, R11: 1 });
  assert.deepEqual(day.byImpact, { atmosphere: 1, harm: 1, groupRisk: 1 });
  assert.equal(d.notifyCounted, 3, '范围内发送成功的通知 3 条，其中 1 条那天没有判定记录');
});

await test('7) 汇总：周、月等于所含各日之和；明细只收漏审与违规', async () => {
  const d = await aggregate(of(fixtures), of(sentRows), { from: '2026-12-01', to: '2026-12-31' });
  const sum = (rows, pick) => rows.reduce((n, r) => n + pick(r), 0);
  for (const [unit, keys] of [['week', ['2026-11-30', '2026-12-07']], ['month', ['2026-12']]]) {
    const rows = d.periods[unit];
    assert.deepEqual(rows.map((r) => r.key).sort(), keys, unit + ' 的键');
    for (const pick of [total, (r) => r.suspicious, (r) => r.miss, (r) => r.sent, (r) => r.notify, (r) => r.screenUnknown]) {
      assert.equal(sum(rows, pick), sum(d.periods.day, pick), unit + '：' + pick);
    }
  }
  assert.equal(d.periods.week[0].label, '12/07 起（至 12/13）');
  assert.equal(d.periods.month[0].label, '2026 年 12 月');
  const det = d.details.find((x) => x.d === '2026-12-06');
  assert.equal(det.miss.length, 6);
  assert.equal(det.viol.length, 3, '档 0 的送审不进明细');
  assert.equal(det.miss.find((x) => x.o === 'keyword').k, 'budget');
  assert.equal(d.details.length, 2);
});

await test('8) 汇总：日期范围含两端；不给范围就是全部', async () => {
  const all = await aggregate(of(fixtures), of([]), {});
  assert.equal(all.total, 17, '18 条里 1 条坏行');
  const one = await aggregate(of(fixtures), of([]), { from: '2026-11-30', to: '2026-11-30' });
  assert.equal(one.total, 1);
  assert.equal(one.periods.month.length, 1, '11 月只有 11-30 一条');
  assert.deepEqual(one.range, { first: '2026-11-30', last: '2026-11-30' });
  const none = await aggregate(of(fixtures), of([]), { from: '2027-01-01' });
  assert.equal(none.total, 0);
  assert.deepEqual(none.periods.day, []);
});

await test('9) 看板页面：内嵌数据能原样解析回来，原话里的 </script> 不结束数据段', async () => {
  const list = [rec({ reason: '讨论游戏设定，无违规内容', channel: 'screen', sampled: true, severity: 3, confidence: 0.9, rule: 'R3', impact: 'groupRisk', text: '带 </script><script>alert(1)</script> 的原话' })];
  const d = await aggregate(of(list), of([]), {});
  const html = buildStatsPage(d, template);
  const start = html.indexOf(DATA_OPEN) + DATA_OPEN.length;
  const payload = JSON.parse(html.slice(start, html.indexOf('</script>', start)));
  assert.equal(payload.total, 1);
  assert.equal(payload.details[0].viol[0].x, '带 </script><script>alert(1)</script> 的原话');
  assert.deepEqual(payload.labels.miss.notSampled, '粗筛可疑·没抽中');
  assert.equal((html.match(/<script/g) || []).length, (template.match(/<script/g) || []).length, '脚本标签数与模板一致');
  assert.equal(/<script>alert/.test(html), false);
  assert.equal(embedJson({ a: '</script>' }), '{"a":"\\u003c/script>"}', '转义后的文本里是反斜杠加 u003c');
});

await test('10) 看板页面：页面脚本能过语法检查，不引外部资源，七小类都有说明', async () => {
  const html = buildStatsPage(await aggregate(of(fixtures), of(sentRows), {}), template);
  const dataEnd = html.indexOf('</script>', html.indexOf(DATA_OPEN));
  const logic = html.slice(html.indexOf('<script>', dataEnd) + '<script>'.length, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new Function(logic));
  assert.equal(/(?:src|href)="https?:\/\//.test(html), false, '单文件，不引外部资源');
  for (const text of ['粗筛可疑·没抽中', '预算用完被拦', '本地确认超时', '粗筛失败·未复检', '图片识别失败', '转发未展开', '送审了但终审失败', '粗筛干净（抽中复核）', '漏审']) {
    assert.ok(html.includes(text), '缺文案 ' + text);
  }
  assert.ok(logic.includes('MISS_NOTE[k]'), '小类说明要在使用之前定义：脚本里先查得到 MISS_NOTE');
  assert.ok(logic.indexOf('var MISS_NOTE') < logic.indexOf('MISS_NOTE[k]'));
  assert.ok(template.includes("['漏审', 1 + Object.keys(L.miss).length]"));
  assert.ok(logic.includes('...Object.keys(L.miss).map('));
  assert.ok(logic.includes('headCols !== bodyCols'), '页面要自查表头与表体列数');
});

await test('10b) 日期参数：只认 YYYY-MM-DD，不合法时给出能直接回给请求方的提示', () => {
  const ok = parseStatsRange(new URLSearchParams('from=2026-12-01&to=2026-12-06'));
  assert.deepEqual(ok, { from: '2026-12-01', to: '2026-12-06' });
  assert.deepEqual(parseStatsRange(new URLSearchParams('')), { from: '', to: '' });
  assert.ok(parseStatsRange(new URLSearchParams('from=2026/12/01')) instanceof Error);
  assert.ok(parseStatsRange(new URLSearchParams('to=abc')) instanceof Error);
});

await test('13) 控制台用的生成函数：现算一页；范围相同且源文件没变就复用；源文件变了就重算', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syu-stats-render-'));
  try {
    const violationsPath = path.join(dir, 'violations.jsonl');
    const sentPath = path.join(dir, 'sent.jsonl'); // 故意不建：发出记录缺失时照常出页面
    fs.writeFileSync(violationsPath, JSON.stringify(rec({ messageId: 1, reason: '纯图片消息，x' })) + '\n');
    const src = { violationsPath, sentPath, templatePath: TEMPLATE_PATH };
    const cache = {};
    const first = await renderStats({ ...src, cache });
    assert.equal(first.fromCache, false);
    assert.ok(first.html.includes('守卫判定看板') && first.html.includes('"total":1'));
    const again = await renderStats({ ...src, cache });
    assert.equal(again.fromCache, true);
    assert.equal(again.html, first.html);
    fs.appendFileSync(violationsPath, JSON.stringify(rec({ messageId: 2, reason: '纯图片消息，x' })) + '\n');
    const changed = await renderStats({ ...src, cache });
    assert.equal(changed.fromCache, false);
    assert.ok(changed.html.includes('"total":2'));
    // 换了日期范围：不复用另一范围的页面
    const other = await renderStats({ ...src, cache, from: '2027-01-01' });
    assert.equal(other.fromCache, false);
    assert.ok(other.html.includes('"total":0'));
    await assert.rejects(renderStats({ ...src, violationsPath: path.join(dir, 'nope.jsonl') }), /找不到判定记录/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('11) 读文件：几份读取器先一起建好，后读的小文件也不会卡住', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syu-stats-'));
  try {
    const big = path.join(dir, 'big.jsonl');
    const small = path.join(dir, 'small.jsonl');
    fs.writeFileSync(big, Array.from({ length: 500 }, (_, i) => JSON.stringify({ ts: at('2026-12-06', 1), messageId: i, reason: '纯图片消息，x', channel: 'screen' })).join('\n'));
    fs.writeFileSync(small, JSON.stringify({ ts: at('2026-12-06', 5), scope: 'private', kind: 'notify', ok: true }) + '\n');
    const readers = [readJsonl(big), readJsonl(small)]; // 同时建好
    const counts = [];
    for (const r of readers) {
      let n = 0;
      for await (const line of r) n += 1;
      counts.push(n);
    }
    assert.deepEqual(counts, [500, 1]);
    // 末尾半行（镜像同步到一半）算坏行，不抛
    fs.appendFileSync(small, '{"ts":"2026-12');
    let bad = 0;
    for await (const line of readJsonl(small)) if (line === null) bad += 1;
    assert.equal(bad, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('12) 文字摘要与模板校验：不是页面或数据段没闭合时直接报错，不产出半截页面', async () => {
  const d = await aggregate(of(fixtures.slice(0, 2)), of([]), {});
  assert.ok(summarize(d.periods.day[0]).includes('漏审 0'));
  assert.throws(() => buildStatsPage(d, '<html></html>'), /找不到数据段/);
  assert.throws(() => buildStatsPage(d, DATA_OPEN + '{}'), /没有闭合/);
});

if (failures.length === 0) {
  console.log('');
  console.log('全部通过：' + passed + ' 条');
  process.exit(0);
}
console.log('');
console.log('失败 ' + failures.length + ' 条');
process.exit(1);
