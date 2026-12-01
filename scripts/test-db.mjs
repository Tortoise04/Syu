// 判定库自测：node scripts/test-db.mjs
// 全部用内存库与临时目录，不读 data/、不联网、不发消息、不写工作区。退出码 0 = 全过。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  openDecisionDb,
  importViolationRecords,
  hasVerdict,
  setLabel,
  importLabelsCsv,
  parseCsv,
  parseVerdict,
  dbStats,
  listLabels,
  dbText,
  pickLabelBatch,
  toCsvRow,
} from '../src/decisions.ts';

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
    console.log('       ' + (err instanceof Error ? err.message : String(err)).split('\n').slice(0, 6).join('\n       '));
  }
}

/** violations.jsonl 一行的最小形状；messageId 由调用方给 */
function row(over = {}) {
  return {
    ts: '2026-11-20T10:00:00.000+08:00',
    groupId: 20001,
    userId: 30001,
    nickname: '小明',
    messageId: 0,
    channel: 'screen',
    text: '示例消息',
    rule: 'OTHER',
    extraRules: [],
    severity: 0,
    confidence: 0.9,
    reason: '无违规',
    keywords: [],
    action: 'none',
    cooledDown: false,
    degraded: false,
    ...over,
  };
}

// 11 条夹具：哪些算「有结论」见 src/decisions.ts 的 hasVerdict
const A = row({ messageId: 1, sampled: true }); // 抽中送云，判 0
const B = row({
  messageId: 2, sampled: true, severity: 2, rule: 'R4', action: 'warn', reason: '针对群友的辱骂', extraRules: ['R5'], keywords: ['广告'],
}); // 判违规
const C = row({ messageId: 3, sampled: false, confidence: 0.8, screenScore: 0.8, hintRule: 'R9', reason: '粗筛 clean，未抽中终审' }); // 抽了签没送
const D = row({ messageId: 4, channel: 'keyword', reason: '只是提及' }); // 词表直送，判 0
const E = row({ messageId: 5, channel: 'keyword', confidence: 0, reason: '允许的群内交易词，只记录' }); // recordOnly 词
const F = row({ messageId: 6, sampled: true, degraded: true, confidence: 0, rule: 'OTHER', reason: '预算耗尽' }); // 降级
const G = row({ messageId: 7, channel: 'gated', confidence: 0.5, hintRule: 'R3', reason: '本地确认 clean' }); // 本地确认
const H = row({ messageId: 8, confidence: 0, reason: '纯图片消息' }); // 纯图片
const I = row({ messageId: 9, sampled: true, severity: 1, rule: 'R3', action: 'remind', impact: 'atmosphere', impactSource: 'model' }); // 新记录自带 impact 与出处
const J = row({ messageId: 10, sampled: true, severity: 3, rule: 'R3', action: 'escalate' }); // 旧记录：回填
const K = row({ messageId: 11, sampled: true, severity: 3, rule: 'REDLINE', action: 'escalate' });
const CLOUD = [A, B, D, I, J, K];
const records = [A, B, C, D, E, F, G, H, I, J, K];

const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const one = (db, messageId) => db.prepare('SELECT * FROM decisions WHERE group_id = ? AND message_id = ?').get(20001, messageId);
const effective = (db, messageId) => db.prepare('SELECT * FROM effective_cases WHERE group_id = ? AND message_id = ?').get(20001, messageId);

// ------------------------------------------------------------- 1 导入条件
await test('1) hasVerdict：只有「送过云端终审且置信度 > 0」的记录算有结论', () => {
  const expected = [true, true, false, true, false, false, false, false, true, true, true];
  records.forEach((r, i) => assert.equal(hasVerdict(r), expected[i], `夹具 ${i + 1}（消息 ${r.messageId}）`));
  // 粗筛给了分数但没抽中：不算（这是最容易混进来的一类）
  assert.equal(hasVerdict(row({ sampled: false, confidence: 0.95, reason: '粗筛 suspicious，未抽中终审' })), false);
  // 举报通道：没抽签、没线索字段，算
  assert.equal(hasVerdict(row({ channel: 'report', messageId: 99 })), true);
  // 置信度为 0 的终审：不算
  assert.equal(hasVerdict(row({ sampled: true, confidence: 0, messageId: 98 })), false);
});

// ------------------------------------------------------------- 2 建库与导入
await test('2) 导入：有结论的 6 条进库，其余按原因跳过；后果级回填；JSON 列与空值', () => {
  const db = openDecisionDb(':memory:');
  const stats = importViolationRecords(db, records, { now: () => '2026-11-27T15:00:00.000+08:00' });
  assert.deepEqual(stats, { seen: 11, inserted: 6, updated: 0, degraded: 1, local: 4, badRow: 0 });
  assert.equal(count(db, 'decisions'), 6);
  for (const r of CLOUD) assert.ok(one(db, r.messageId) !== undefined, `消息 ${r.messageId} 应进库`);
  for (const id of [3, 5, 6, 7, 8]) assert.equal(one(db, id), undefined, `消息 ${id} 不该进库`);

  assert.equal(one(db, 2).impact, 'harm', 'R4 2 档 → 伤人（回填）');
  assert.equal(one(db, 10).impact, 'groupRisk', 'R3 3 档 → 炸群（回填）');
  assert.equal(one(db, 11).impact, 'groupRisk');
  assert.equal(one(db, 9).impact, 'atmosphere', '记录里已有 impact 就用记录里的');
  assert.equal(one(db, 1).impact, null, '强度 0 没有后果级');
  assert.equal(one(db, 4).impact, null);

  const b = one(db, 2);
  assert.equal(b.extra_rules, '["R5"]');
  assert.equal(b.keywords, '["广告"]');
  assert.equal(b.cooled_down, 0);
  assert.equal(b.degraded, 0);
  assert.equal(b.imported_at, '2026-11-27T15:00:00.000+08:00');
  const a = one(db, 1);
  assert.equal(a.sampled, 1);
  assert.equal(a.sample_roll, null);
  assert.equal(a.span, null);

  assert.equal(effective(db, 1).kind, 'neg', '判 0 的是负例');
  assert.equal(effective(db, 2).kind, 'pos');
  assert.equal(effective(db, 1).impact_source, 'model');
  assert.equal(one(db, 2).impact_from, 'rule', '记录里没有 impactSource → 按规则兜底算的');
  assert.equal(one(db, 9).impact_from, 'model', '记录里写了 impactSource=model 就照写');
  assert.equal(one(db, 1).impact_from, null, '强度 0 没有后果级，也就没有出处');
  assert.equal(
    JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value),
    2,
    'schema v2：decisions 多了 impact_from',
  );
});

// ------------------------------------------------------------- 2b 入库后的文本
await test('2b) dbText：只有落单的半个代理对变成替换字符；经真实读写后库里存的就是它', () => {
  const emoji = '\uD83D\uDE00';
  assert.equal(dbText('abc' + emoji[0]), 'abc\uFFFD', '末尾半个高位代理对');
  assert.equal(dbText('x' + emoji[1] + 'y'), 'x\uFFFDy', '落单的低位代理对');
  assert.equal(dbText('a' + emoji + 'b'), 'a' + emoji + 'b', '完整的一对原样保留');
  assert.equal(dbText('a\uFFFDb'), 'a\uFFFDb', '本来就是替换字符的不动');
  assert.notEqual(dbText('abc'), 'abC', '普通字符的差异不被吞掉');
  assert.equal(dbText(undefined), '');
  assert.equal(dbText(7), '7');

  const db = openDecisionDb(':memory:');
  const cut = row({ messageId: 40, sampled: true, text: '原文' + emoji[0], nickname: emoji[1] + '昵称' });
  importViolationRecords(db, [cut]);
  const stored = one(db, 40);
  assert.equal(stored.text, dbText(cut.text), '库里的值 = dbText(源值)');
  assert.equal(stored.text, '原文\uFFFD');
  assert.equal(stored.nickname, '\uFFFD昵称');
});

// ------------------------------------------------------------- 3 幂等
await test('3) 幂等：同一批再导一遍不增行，只覆盖；中途出错整批回滚', () => {
  const db = openDecisionDb(':memory:');
  importViolationRecords(db, records);
  const again = importViolationRecords(db, [{ ...B, reason: '改过的理由' }, ...records.filter((r) => r !== B)]);
  assert.equal(again.inserted, 0);
  assert.equal(again.updated, 6);
  assert.equal(count(db, 'decisions'), 6);
  assert.equal(one(db, 2).reason, '改过的理由', '同一主键后一条覆盖前一条');

  function* broken() {
    yield row({ messageId: 50, sampled: true });
    throw new Error('读到一半源文件坏了');
  }
  assert.throws(() => importViolationRecords(db, broken()), /源文件坏了/);
  assert.equal(count(db, 'decisions'), 6, '出错的那一批不留下半截');
  assert.equal(one(db, 50), undefined);
});

// ------------------------------------------------------------- 4 rebuild 保留标签
await test('4) rebuild：清空 decisions 重导，labels 不动', () => {
  const db = openDecisionDb(':memory:');
  importViolationRecords(db, records);
  assert.equal(setLabel(db, { groupId: 20001, messageId: 1, verdict: 'harm', note: '其实是针对人的', source: 'cli' }), 'applied');
  const stats = importViolationRecords(db, records, { rebuild: true });
  assert.equal(stats.inserted, 6);
  assert.equal(count(db, 'decisions'), 6);
  assert.equal(count(db, 'labels'), 1);
  assert.equal(effective(db, 1).impact, 'harm', '重导后人工结论仍然生效');
});

// ------------------------------------------------------------- 5 人工结论
await test('5) 人工结论：覆盖模型的；库里没有这条判定时提示 orphan；重复写以最后一次为准', () => {
  const db = openDecisionDb(':memory:');
  importViolationRecords(db, records);
  assert.equal(effective(db, 2).impact, 'harm');
  assert.equal(setLabel(db, { groupId: 20001, messageId: 2, verdict: 'none', note: '是玩笑' }), 'applied');
  let e = effective(db, 2);
  assert.equal(e.impact, 'none', '人工说无违规，判例就是负例');
  assert.equal(e.kind, 'neg');
  assert.equal(e.impact_source, 'human');
  assert.equal(e.note, '是玩笑');

  assert.equal(setLabel(db, { groupId: 20001, messageId: 2, verdict: 'groupRisk' }), 'applied');
  assert.equal(count(db, 'labels'), 1, '同一判定不产生第二条标签');
  assert.equal(effective(db, 2).impact, 'groupRisk');

  assert.equal(setLabel(db, { groupId: 20001, messageId: 777, verdict: 'none' }), 'orphan');
  assert.equal(effective(db, 2).impact_source, 'human');
  assert.equal(effective(db, 1).impact_source, 'model', '别的判定不受影响');
  assert.throws(() => setLabel(db, { groupId: 20001, messageId: 3, verdict: 'maybe' }), /不认识的人工结论/);
});

// ------------------------------------------------------------- 6 CSV 解析
await test('6) parseCsv：引号、转义引号、引号内换行、CRLF、BOM、末行无换行', () => {
  assert.deepEqual(parseCsv('a,b\r\n"c,d","e""f"\r\n'), [['a', 'b'], ['c,d', 'e"f']]);
  assert.deepEqual(parseCsv('"第一行\n第二行",x\n'), [['第一行\n第二行', 'x']]);
  assert.deepEqual(parseCsv('\ufeff群号,消息ID\n1,2\n'), [['群号', '消息ID'], ['1', '2']], 'BOM 不进表头');
  assert.deepEqual(parseCsv('a,b'), [['a', 'b']], '末行没有换行符也要收');
  assert.deepEqual(parseCsv('a,b\n\n \nc\n'), [['a', 'b'], ['c']], '空行不产生记录');
  assert.deepEqual(parseCsv('a,\nb,""\n'), [['a', ''], ['b', '']], '末尾空字段保留');
});

// ------------------------------------------------------------- 7 导入标注 CSV
await test('7) importLabelsCsv：按列名取值；旧四档映射；没标的与坏值的跳过并计数；重复导入不增行', () => {
  const db = openDecisionDb(':memory:');
  importViolationRecords(db, records);
  const csv = [
    '编号,现判档位,时间,群号,QQ,昵称,消息ID,原话,条款,置信度,通道,判定理由,是否送云,人工档位,人工备注',
    '1,0,2026-11-20T10:00:00+08:00,20001,30001,小明,1,"他说""你好"",然后走了",OTHER,0.9,screen,无违规,是,0,"是玩笑, 含逗号"',
    '2,3,2026-11-20T10:00:00+08:00,20001,30001,小明,2,辱骂,R4,0.9,screen,攻击,是,3,',
    '3,0,2026-11-20T10:00:00+08:00,20001,30001,小明,3,还没标,OTHER,0.8,screen,,是,,',
    '4,0,2026-11-20T10:00:00+08:00,20001,30001,小明,4,坏档位,OTHER,0.7,keyword,,是,9,',
    '5,0,2026-11-20T10:00:00+08:00,20001,30001,小明,abc,坏键,OTHER,0.7,keyword,,是,1,',
    '',
  ].join('\r\n');
  const stats = importLabelsCsv(db, csv, 'csv:标定-四档-测试.csv', { now: () => '2026-11-27T15:00:00.000+08:00' });
  assert.equal(stats.rows, 5);
  assert.equal(stats.labeled, 2);
  assert.deepEqual(stats.skipped, { 还没标: 1, 结论不认识: 1, '群号或消息ID不是数字': 1 });
  assert.equal(count(db, 'labels'), 2);
  assert.equal(effective(db, 1).impact, 'none', '旧 0 档 → 无违规');
  assert.equal(effective(db, 1).note, '是玩笑, 含逗号', '引号里的逗号不切列');
  assert.equal(effective(db, 2).impact, 'groupRisk', '旧 3 档 → 炸群');
  const l1 = db.prepare('SELECT * FROM labels WHERE message_id = 1').get();
  assert.equal(l1.source, 'csv:标定-四档-测试.csv');
  assert.equal(l1.labeled_at, '2026-11-27T15:00:00.000+08:00');

  importLabelsCsv(db, csv, 'csv:再来一次.csv');
  assert.equal(count(db, 'labels'), 2, '重复导入不增行');

  // 新写法：人工结论列直接写后果级
  const named = importLabelsCsv(db, '群号,消息ID,人工结论,人工备注\n20001,4,氛围,\n', 'csv:新.csv');
  assert.equal(named.labeled, 1);
  assert.equal(effective(db, 4).impact, 'atmosphere');
  assert.throws(() => importLabelsCsv(db, '群号,消息ID\n20001,1\n', 'csv:x.csv'), /表头缺少/);
});

await test('7b) parseVerdict：中文 / 英文 / 旧四档都认，其余为 null', () => {
  assert.equal(parseVerdict('炸群'), 'groupRisk');
  assert.equal(parseVerdict(' none '), 'none');
  assert.equal(parseVerdict('GroupRisk'), 'groupRisk');
  assert.equal(parseVerdict('2'), 'harm');
  assert.equal(parseVerdict('9'), null);
  assert.equal(parseVerdict(''), null);
});

// ------------------------------------------------------------- 8 统计与列表
await test('8) dbStats / listLabels：计数对得上', () => {
  const db = openDecisionDb(':memory:');
  importViolationRecords(db, records, { now: () => '2026-11-27T15:00:00.000+08:00' });
  setLabel(db, { groupId: 20001, messageId: 1, verdict: 'harm', note: '其实是针对人的', source: 'cli', now: () => '2026-11-27T16:00:00.000+08:00' });
  const s = dbStats(db);
  assert.equal(s.decisions, 6);
  assert.deepEqual(s.bySeverity, { '0': 2, '1': 1, '2': 1, '3': 2 });
  assert.deepEqual(s.byImpact, { atmosphere: 1, groupRisk: 2, harm: 1, none: 2 });
  assert.equal(s.labels, 1);
  assert.equal(s.humanOverridden, 1);
  // 模型判的是 pos 4 / neg 2；人工把消息 1（模型判无违规）改成伤人，它从负例变成正例
  assert.deepEqual(s.effective, { pos: 5, neg: 1 });
  assert.equal(s.firstTs, '2026-11-20T10:00:00.000+08:00');

  const listed = listLabels(db, 10);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].messageId, 1);
  assert.equal(listed[0].modelImpact, null, '模型判 0 档时库里没有后果级（空值），显示时按无违规');
  assert.equal(listed[0].verdict, 'harm');
  setLabel(db, { groupId: 20001, messageId: 777, verdict: 'none', now: () => '2026-11-27T17:00:00.000+08:00' });
  const orphan = listLabels(db, 10)[0];
  assert.equal(orphan.messageId, 777, '按写入时间倒序');
  assert.equal(orphan.ts, null);
});

// ------------------------------------------------------------- 8b 待标批次
/** 19 条有结论的判定：炸群 5 / 伤人 4 / 氛围 4 / 无违规 6 */
function batchRecords() {
  const mk = (messageId, over) => row({ messageId, sampled: true, ...over });
  return [
    mk(101, { severity: 3, rule: 'R3', action: 'escalate' }),
    mk(102, { severity: 3, rule: 'R3', action: 'escalate' }),
    mk(103, { severity: 3, rule: 'R3', action: 'escalate' }),
    mk(104, { severity: 3, rule: 'R11', action: 'escalate' }),
    mk(105, { severity: 3, rule: 'REDLINE', action: 'escalate' }),
    mk(111, { severity: 2, rule: 'R4', action: 'warn' }),
    mk(112, { severity: 2, rule: 'R4', action: 'warn' }),
    mk(113, { severity: 2, rule: 'R4', action: 'warn' }),
    mk(114, { severity: 2, rule: 'R7', action: 'warn' }),
    mk(121, { severity: 1, rule: 'R3', action: 'remind' }),
    mk(122, { severity: 1, rule: 'R3', action: 'remind' }),
    mk(123, { severity: 1, rule: 'R4', action: 'remind' }),
    mk(124, { severity: 1, rule: 'R5', action: 'remind' }),
    mk(131, {}), mk(132, {}), mk(133, {}), mk(134, {}), mk(135, {}), mk(136, {}),
  ];
}
const tally = (rows) => {
  const out = {};
  for (const r of rows) out[r.impact] = (out[r.impact] || 0) + 1;
  return out;
};

await test('8b) pickLabelBatch：炸群级全收、其余三层均分；固定种子可复现；已标的不进；只读不写库', () => {
  const db = openDecisionDb(':memory:');
  importViolationRecords(db, batchRecords());
  const a = pickLabelBatch(db, { size: 11 });
  assert.equal(a.length, 11);
  assert.deepEqual(tally(a), { groupRisk: 5, harm: 2, atmosphere: 2, none: 2 });
  assert.deepEqual(pickLabelBatch(db, { size: 11 }).map((r) => r.messageId), a.map((r) => r.messageId), '同一种子抽到同一批、同一顺序');
  assert.notDeepEqual(
    pickLabelBatch(db, { size: 11 }).map((r) => r.messageId).slice(0, 5),
    [101, 102, 103, 104, 105],
    '顺序已打乱，不会先把炸群级排在一起',
  );
  assert.equal(new Set(a.map((r) => r.messageId)).size, 11, '不重复');
  assert.equal(a.find((r) => r.messageId === 105).impact, 'groupRisk');
  assert.equal(a.find((r) => r.messageId === 105).sampled, true);

  assert.equal(pickLabelBatch(db, { size: 3 }).length, 5, '目标比炸群级还少：仍以炸群级全收为准');
  assert.equal(pickLabelBatch(db, { size: 100 }).length, 19, '目标比总数还多：全出');
  assert.equal(count(db, 'labels'), 0);

  setLabel(db, { groupId: 20001, messageId: 101, verdict: 'none' });
  const b = pickLabelBatch(db, { size: 11 });
  assert.equal(b.some((r) => r.messageId === 101), false, '已标过的不进批次');
  assert.deepEqual(tally(b), { groupRisk: 4, harm: 3, atmosphere: 2, none: 2 }, '空出的名额均分，余数给靠前的层');

  // 某层不够时名额让给其它层：炸群 5 / 伤人 1 / 氛围 2 / 无违规 11，目标 14
  const sparse = openDecisionDb(':memory:');
  importViolationRecords(
    sparse,
    batchRecords().filter((r) => ![112, 113, 114, 123, 124, 131, 132].includes(r.messageId)),
  );
  const extra = [];
  for (let i = 0; i < 7; i += 1) extra.push(row({ messageId: 200 + i, sampled: true }));
  importViolationRecords(sparse, extra);
  assert.deepEqual(tally(pickLabelBatch(sparse, { size: 1000 })), { groupRisk: 5, harm: 1, atmosphere: 2, none: 11 }, '先确认夹具本身');
  const c = pickLabelBatch(sparse, { size: 14 });
  assert.deepEqual(tally(c), { groupRisk: 5, harm: 1, atmosphere: 2, none: 6 }, '伤人、氛围不够的名额全让给无违规');
  assert.equal(c.length, 14);
});

await test('8c) toCsvRow：引号 / 逗号 / 换行加引号包裹，与 parseCsv 互逆', () => {
  assert.equal(toCsvRow(['a', 1, true, null, undefined]), 'a,1,true,,');
  const NL = String.fromCharCode(10);
  assert.equal(toCsvRow(['a,b', 'c"d', 'e' + NL + 'f']), '"a,b","c""d","e' + NL + 'f"');
  const cells = ['普通', '带,逗号', '带"引号"', '带\n换行', 3.5, 0];
  assert.deepEqual(parseCsv(toCsvRow(cells) + '\n'), [cells.map(String)]);
});

// ------------------------------------------------------------- 9 落成单个文件
await test('9) 落盘：自建目录；关库后目录里只有 guard.db，没有 -wal / -shm 旁文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syu-decisiondb-'));
  try {
    const file = path.join(dir, 'nested', 'guard.db');
    const db = openDecisionDb(file);
    importViolationRecords(db, records);
    setLabel(db, { groupId: 20001, messageId: 1, verdict: 'none' });
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    db.close();
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['guard.db']);
    // 重新打开：数据还在，重复导入不增行（模拟「建完拷走、换个地方再跑」）
    const again = openDecisionDb(file);
    assert.equal(count(again, 'decisions'), 6);
    assert.equal(count(again, 'labels'), 1);
    assert.equal(importViolationRecords(again, records).inserted, 0);
    again.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (failures.length === 0) {
  console.log('');
  console.log('全部通过：' + passed + ' 条');
  process.exit(0);
}
console.log('');
console.log('失败 ' + failures.length + ' 条');
process.exit(1);
