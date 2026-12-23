// 群规 V2 版本化标签回归：只用合成判定/合成流水，离线运行。
// 不读取真实配置、日志、样本或凭据，不联网、不启动机器人、不发送任何真实消息。
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildActionMessages, notifyOwners, ruleLabel, ruleTitle } from '../src/guard/action.ts';
import { dueDay, reports, createDigest } from '../src/guard/digest.ts';
import { V2_TITLES } from '../src/stats.ts';

let passed = 0;
const eq = (actual, expected, message) => { assert.equal(actual, expected, message); passed++; };
const ok = (value, message) => { assert.ok(value, message); passed++; };
const deep = (actual, expected, message) => { assert.deepEqual(actual, expected, message); passed++; };

// ---------------------------------------------------------------- V1 原样
const V1_TITLES = {
  REDLINE: '红线违禁内容',
  R3: '敏感话题',
  R4: '人身攻击／引战／广告',
  R5: '无意义论战',
  R6: '营销号转发',
  R7: '露点（涉黄）图片',
  R8: '盘问家产',
  R9: '重复旧梗刷屏',
  R10: '见证类话题',
  R11: 'esu 相关内容',
  OTHER: '群规',
};
for (const [rule, title] of Object.entries(V1_TITLES)) {
  eq(ruleTitle(rule), title, `ruleTitle 缺省必须按 V1：${rule}`);
  eq(ruleTitle(rule, 'v1'), title, `ruleTitle v1：${rule}`);
  const label = rule === 'REDLINE' ? '红线条款（违禁内容）'
    : rule === 'OTHER' ? '群规通用条款' : `群规第${rule.slice(1)}条「${title}」`;
  eq(ruleLabel(rule), label, `ruleLabel 缺省必须保持原 V1 输出：${rule}`);
  eq(ruleLabel(rule, undefined), label, `ruleLabel(rule, undefined) 等同缺省：${rule}`);
  eq(ruleLabel(rule, 'v1'), label, `ruleLabel v1：${rule}`);
}
// V1 没有 R1/R2；默认 v1 时不能借用 V2 的同号新名。
eq(ruleLabel('R1'), '群规通用条款');
eq(ruleLabel('R2'), '群规通用条款');
eq(ruleTitle('R1'), '群规');
eq(ruleTitle('R2'), '群规');
console.log('PASS V1 ruleTitle/ruleLabel 缺省口径逐字不变，未把 R1/R2 新名混进 V1');

// ------------------------------------------------------------ V2 生效条款
const V2_ACTIVE = {
  R1: '人身攻击与开盒',
  R2: '对立与时政评议',
  R4: '违规传播与严重猎奇',
  R5: '超限色情与现实骚扰',
  R6: '过度质询隐私',
  R7: '圈子宣传',
  R8: '角色拉踩',
};
for (const [rule, title] of Object.entries(V2_ACTIVE)) {
  eq(V2_TITLES[rule], title, `V2_TITLES 与通知/日报共用同一份短名：${rule}`);
  eq(ruleTitle(rule, 'v2'), title);
  eq(ruleLabel(rule, 'v2'), `群规第${rule.slice(1)}条「${title}」`);
  if (V1_TITLES[rule] !== undefined) {
    ok(ruleLabel(rule, 'v2') !== ruleLabel(rule, 'v1'), `同号 V1/V2 不得串名：${rule}`);
    ok(!ruleLabel(rule, 'v2').includes(V1_TITLES[rule]), `V2 文案不得出现 V1 旧名：${rule}`);
  }
}
// 红线独立于公告条号；两版沿用原群规标签，证据短名按版本解释。
eq(ruleLabel('REDLINE'), '红线条款（违禁内容）');
eq(ruleLabel('REDLINE', 'v2'), '红线条款（违禁内容）');
eq(ruleTitle('REDLINE', 'v1'), '红线违禁内容');
eq(ruleTitle('REDLINE', 'v2'), '安全红线');
// 其他/未知/暂停条不得按同号继承 V1 含义。
eq(ruleLabel('OTHER', 'v2'), '群规通用条款');
eq(ruleTitle('OTHER', 'v2'), '其他');
for (const suspended of ['R3', 'R9', 'R10', 'R11', 'R12']) {
  eq(ruleLabel(suspended, 'v2'), '群规通用条款', `V2 暂停条不能显示条号/旧名：${suspended}`);
  eq(ruleTitle(suspended, 'v2'), '其他', `V2 暂停条短名为其他：${suspended}`);
  if (V1_TITLES[suspended] !== undefined) {
    ok(!ruleLabel(suspended, 'v2').includes(V1_TITLES[suspended]), `暂停条不得借 V1 含义：${suspended}`);
  }
}
eq(ruleLabel('R99'), '群规通用条款');
eq(ruleLabel('R99', 'v2'), '群规通用条款');
eq(ruleTitle('R99', 'v2'), '其他');
// 版本值写坏时既不借 V1 也不借 V2。
eq(ruleLabel('R4', 'v3'), '群规通用条款');
eq(ruleLabel('R1', 'v3'), '群规通用条款');
eq(ruleTitle('R4', 'v3'), '版本未知');
console.log('PASS V2 R1/R2/R4/R5/R6/R7/R8 短名、REDLINE 独立、OTHER/暂停条/未知版本不串号');

// ------------------------------------------------------------- 通知文案
const GROUP = 20001;
const OWNER = 70001;
const target = { messageId: 90001, userId: 70002, nickname: '合成成员', text: '合成文本' };
function decision(over = {}) {
  return {
    channel: 'keyword', rule: 'R4', severity: 2, confidence: 0.9, action: 'warn',
    reason: '合成判定', hits: [], degraded: false, cooledDown: false,
    impact: 'harm', impactSource: 'model', ...over,
  };
}

// 默认/显式 v1 的原文案不变。
let plan = buildActionMessages(decision(), target, GROUP, {});
eq(plan.length, 1);
ok(plan[0].text.includes('明确警告：你这条消息违反群规第4条「人身攻击／引战／广告」'));
ok(!plan[0].text.includes('违规传播与严重猎奇'));
eq(buildActionMessages(decision({ rulesVersion: 'v1' }), target, GROUP, {})[0].text, plan[0].text);

// 每个 V2 生效条款的 1/2 级群内文案都用 V2 名。
for (const [rule, title] of Object.entries(V2_ACTIVE)) {
  for (const [action, severity, prefix] of [['remind', 1, '注意'], ['warn', 2, '明确警告：你这条消息违反']]) {
    plan = buildActionMessages(decision({ rulesVersion: 'v2', rule, action, severity, impact: 'atmosphere' }), target, GROUP, {});
    eq(plan.length, 1);
    ok(plan[0].text.includes(`${prefix}群规第${rule.slice(1)}条「${title}」`), `V2 ${action} ${rule} 应使用 V2 名`);
    if (V1_TITLES[rule] !== undefined) ok(!plan[0].text.includes(V1_TITLES[rule]), `V2 ${action} ${rule} 不得出现 V1 名`);
    ok(!plan[0].text.includes(`R${rule.slice(1)}`), '群内文案不暴露内部代号');
  }
}

// 3 级：群内警示 + 证据私聊都按 V2 解释。
plan = buildActionMessages(decision({ rulesVersion: 'v2', rule: 'R1', severity: 3, action: 'escalate', impact: 'groupRisk' }), target, GROUP, { ownerQqs: [OWNER] });
eq(plan.length, 2);
eq(plan[0].scope, 'group');
ok(plan[0].text.includes('本群有消息违反群规第1条「人身攻击与开盒」，已记录'));
ok(!plan[0].text.includes('R1'));
eq(plan[1].scope, 'private');
eq(plan[1].to, OWNER);
ok(plan[1].text.includes('条款：R1｜人身攻击与开盒'));
ok(!plan[1].text.includes('esu 相关内容'));

// REDLINE 两版都是独立红线，但证据短名按版本读；不得套成任何公告条号。
plan = buildActionMessages(decision({ rulesVersion: 'v2', rule: 'REDLINE', severity: 3, action: 'escalate', impact: 'groupRisk' }), target, GROUP, { ownerQqs: [OWNER] });
eq(plan.length, 2);
ok(plan[0].text.includes('红线条款（违禁内容）'));
ok(!plan[0].text.includes('第3条'));
ok(plan[1].text.includes('条款：REDLINE｜安全红线'));
const v1Redline = buildActionMessages(decision({ rule: 'REDLINE', severity: 3, action: 'escalate', impact: 'groupRisk' }), target, GROUP, { ownerQqs: [OWNER] });
ok(v1Redline[1].text.includes('条款：REDLINE｜红线违禁内容'), 'V1 红线证据短名保持原样');

// V2 暂停条即使被误送进来也只说通用条款，不能显示 V1 条名；未知版本同理。
eq(buildActionMessages(decision({ rulesVersion: 'v2', rule: 'R3', action: 'warn', severity: 1, impact: 'atmosphere' }), target, GROUP, {})[0].text,
  `@${target.userId} 明确警告：你这条消息违反群规通用条款，请立刻停止，再犯将升级处理。`);
eq(buildActionMessages(decision({ rulesVersion: 'v3', rule: 'R4', action: 'warn', severity: 1, impact: 'atmosphere' }), target, GROUP, {})[0].text,
  `@${target.userId} 明确警告：你这条消息违反群规通用条款，请立刻停止，再犯将升级处理。`);

// 通知类私聊（notifyOwners）里的证据同样按 decision.rulesVersion 解释。
const notices = [];
const fakeClient = {
  async sendGroup() { throw Error('通知类私聊不允许群发'); },
  async sendPrivate(to, message) { notices.push({ to, text: message.map((s) => s.data.text ?? '').join('') }); return 1; },
};
const fakeDeps = {
  client: fakeClient,
  store: { snapshot: {}, setLastActionMessageId() {} },
  actions: { dryRun: false, groupSilent: false, muteEnabled: false, cooldownMs: 300000, actionDailyCap: 40 },
  ownerQqs: [OWNER],
  now: () => new Date(2099, 0, 1, 9, 30),
};
for (const [dryRun, live] of [[true, true], [false, false], [true, false]]) {
  const denied = await notifyOwners({ ...fakeDeps, actions:{...fakeDeps.actions, dryRun} }, {
    why:'模拟保护', decision:decision({ rulesVersion:'v2', impact:'groupRisk' }), target, groupId:GROUP, live,
  });
  eq(denied.sent, 0);
  eq(notices.length, 0);
}
let notice = await notifyOwners(fakeDeps, {
  live: true,
  why: '判定到炸群级（违规传播与严重猎奇）',
  decision: decision({ rulesVersion: 'v2', rule: 'R4', severity: 3, action: 'escalate', impact: 'groupRisk' }),
  target, groupId: GROUP,
});
eq(notice.status, 'sent');
eq(notice.sent, 1);
eq(notices.length, 1);
ok(notices[0].text.includes('【群守卫·通知】'));
ok(notices[0].text.includes('条款：R4｜违规传播与严重猎奇'));
ok(!notices[0].text.includes('人身攻击／引战／广告'));
notices.length = 0;
notice = await notifyOwners(fakeDeps, {
  why: '判定到炸群级（人身攻击／引战／广告）',
  decision: decision({ rule: 'R4', severity: 3, action: 'escalate', impact: 'groupRisk' }),
  target, groupId: GROUP,
});
ok(notices[0].text.includes('条款：R4｜人身攻击／引战／广告'), 'notifyOwners 缺省版本仍按 V1');
ok(!notices[0].text.includes('违规传播与严重猎奇'));
console.log('PASS V2 1/2/3 级群内文案、证据私聊、REDLINE 与 notifyOwners 均按 rulesVersion 解释');

// ------------------------------------------------------ 日报 / 生成器输入
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'syu-v2-labels-'));
const dataDir = path.join(dir, 'logs');
const now = new Date(2099, 0, 1, 9, 30);
const day = dueDay(now);
try {
  await fs.mkdir(dataDir, { recursive: true });
  const violations = [];
  let seq = 0;
  function add(groupId, nickname, over) {
    seq += 1;
    violations.push({
      ts: `${day}T12:00:${String(seq).padStart(2, '0')}+08:00`,
      groupId, userId: 80000 + seq, messageId: 1000 + seq, nickname,
      rule: 'OTHER', severity: 1, channel: 'keyword', text: `合成内容-${nickname}`,
      confidence: 0.9, reason: `合成判定-${nickname}`, keywords: [], extraRules: [],
      action: 'none', cooledDown: false, degraded: false, ...over,
    });
  }
  // 同一群同一天混入 V1、V2、未知版本；无 rulesVersion 的历史行必须仍按 V1。
  add(11, 'v1-r4', { rule: 'R4', severity: 2, impact: 'harm' });
  add(11, 'v1-r5', { rule: 'R5', severity: 1, impact: 'atmosphere' });
  add(11, 'v1-r7', { rule: 'R7', severity: 1, impact: 'atmosphere' });
  add(11, 'v2-r1', { rulesVersion: 'v2', rule: 'R1', severity: 2, impact: 'harm' });
  add(11, 'v2-r2', { rulesVersion: 'v2', rule: 'R2', severity: 1, impact: 'atmosphere' });
  add(11, 'v2-r4', { rulesVersion: 'v2', rule: 'R4', severity: 1, impact: 'atmosphere' });
  add(11, 'v2-r5', { rulesVersion: 'v2', rule: 'R5', severity: 1, impact: 'atmosphere' });
  add(11, 'v2-r6', { rulesVersion: 'v2', rule: 'R6', severity: 1, impact: 'atmosphere' });
  add(11, 'v2-r7', { rulesVersion: 'v2', rule: 'R7', severity: 1, impact: 'atmosphere' });
  add(11, 'v2-r8', { rulesVersion: 'v2', rule: 'R8', severity: 1, impact: 'atmosphere' });
  add(11, 'v2-redline', { rulesVersion: 'v2', rule: 'REDLINE', severity: 3, impact: 'groupRisk' });
  // V2 下 R3 已暂停：即便有历史/脏行也只能归 V2 其他，不能读成 V1「敏感话题」。
  add(11, 'v2-r3', { rulesVersion: 'v2', rule: 'R3', severity: 1, impact: 'atmosphere' });
  add(11, 'v2-missing', { rulesVersion: 'v2', rule: 'R1', severity: 2 });
  add(11, 'unknown-version', { rulesVersion: 'v9', rule: 'R4', severity: 1 });
  add(11, 'manual', { rulesVersion: 'v2', rule: 'OTHER', severity: 0, impact: 'none', manualReview: true });
  add(11, 'gaps', { rulesVersion: 'v2', rule: 'OTHER', severity: 0, impact: 'none', coverageGaps: ['forward:not_expanded', 'image:ocr_unavailable', '  '] });
  add(11, 'both', { rulesVersion: 'v2', rule: 'OTHER', severity: 0, impact: 'none', manualReview: true, coverageGaps: ['forward:not_expanded'] });
  // 22 群只有待核/覆盖缺口记录：没有炸群/伤人也不能报「未发现需关注」。
  add(22, 'p-manual', { rulesVersion: 'v2', rule: 'OTHER', severity: 0, impact: 'none', manualReview: true });
  add(22, 'p-gaps', { rulesVersion: 'v2', rule: 'OTHER', severity: 0, impact: 'none', coverageGaps: ['forward:not_expanded'] });
  // 33 群只有 V1：摘要不许多出 V2/版本/待核字样，原有「无异常」口径不变。
  add(33, 'v1-only', { rule: 'R5', severity: 1, impact: 'atmosphere' });
  // 44 群 V1 缺 impact 仍走 impactOf 兜底（V1 原逻辑）。
  add(44, 'v1-fallback', { rule: 'R3', severity: 3 });

  await fs.writeFile(path.join(dataDir, 'violations.jsonl'), violations.map((r) => JSON.stringify(r)).join('\n') + '\n');
  await fs.writeFile(path.join(dataDir, 'sent.jsonl'), '');
  const batch = await reports(dataDir, day, [11, 22, 33, 44]);
  const r = batch.get(11);

  eq(r.counts.records, 17);
  eq(r.counts.sent, 17);
  deep(r.counts.judged, [3, 10, 3, 1]);
  deep(r.pending, { total: 3, manualReview: 2, coverageGaps: 2 });
  eq(r.attention, '炸群风险 1 起，伤人 2 起');
  assert.match(r.summary, /群规记录：V1 3 \/ V2 13 \/ 未知 1/);
  assert.match(r.summary, /⚠ 有未知版本，请核对原记录/);
  assert.match(r.summary, /⚠ 有后果未标明的记录，请核对/);
  assert.match(r.summary, /⚠ 待核 3 条（人工复核 2、覆盖缺口 2），不等同已确认正常/);
  assert.match(r.summary, /关注：炸群风险 1 起，伤人 2 起/);
  ok(r.alerts.includes('待核 3 条（人工复核 2、覆盖缺口 2），不等同已确认正常'));
  passed += 5;

  // 统计按 (版本, 条款) 分桶：V1 R4/R5/R7 不吞并 V2 同号，V2 R3 落 v2:OTHER，未知版本单列。
  deep(r.counts.byRule, {
    R4: 1, R5: 1, R7: 1,
    'v2:R1': 2, 'v2:R2': 1, 'v2:R4': 1, 'v2:R5': 1, 'v2:R6': 1, 'v2:R7': 1, 'v2:R8': 1,
    'v2:REDLINE': 1, 'v2:OTHER': 1, 'unknown:OTHER': 1,
  });
  ok(!Object.hasOwn(r.counts.byRule, 'R1'), 'V2 R1 不得记到 V1 的 R1 分桶');
  ok(!Object.hasOwn(r.counts.byRule, 'v2:R3'), '暂停条 R3 不得作为 V2 生效条款计数');

  eq(r.rows.length, 14);
  const rowsByNick = new Map(r.rows.map((row) => [row.cells[1], row]));
  const expectLabels = {
    'v1-r4': '人身攻击／引战／广告',
    'v1-r5': '无意义论战',
    'v1-r7': '露点（涉黄）图片',
    'v2-r1': 'V2 人身攻击与开盒',
    'v2-r2': 'V2 对立与时政评议',
    'v2-r4': 'V2 违规传播与严重猎奇',
    'v2-r5': 'V2 超限色情与现实骚扰',
    'v2-r6': 'V2 过度质询隐私',
    'v2-r7': 'V2 圈子宣传',
    'v2-r8': 'V2 角色拉踩',
    'v2-redline': 'V2 安全红线',
    'v2-r3': 'V2 其他',
    'v2-missing': 'V2 人身攻击与开盒',
    'unknown-version': '版本未知',
  };
  for (const [nick, label] of Object.entries(expectLabels)) {
    eq(rowsByNick.get(nick)?.cells[4], label, `日报明细条款标签：${nick}`);
  }
  eq(rowsByNick.get('v1-r4')?.cells[2], '伤人');
  eq(rowsByNick.get('v2-r1')?.cells[2], '伤人');
  eq(rowsByNick.get('v2-redline')?.cells[2], '炸群');
  eq(rowsByNick.get('v2-missing')?.cells[2], '待核');
  eq(rowsByNick.get('unknown-version')?.cells[2], '待核');
  ok(!JSON.stringify([...rowsByNick].filter(([nick]) => nick.startsWith('v2-'))).includes('人身攻击／引战／广告'));
  ok(!JSON.stringify([...rowsByNick].filter(([nick]) => nick.startsWith('v1-'))).includes('V2 '));

  // 只有待核/覆盖缺口的群：不能宣称未发现需关注事项。
  const pendingOnly = batch.get(22);
  eq(pendingOnly.attention, '数据不足，请核实');
  deep(pendingOnly.pending, { total: 2, manualReview: 1, coverageGaps: 1 });
  assert.match(pendingOnly.summary, /群规记录：V1 0 \/ V2 2 \/ 未知 0/);
  assert.match(pendingOnly.summary, /⚠ 待核 2 条（人工复核 1、覆盖缺口 1），不等同已确认正常/);
  assert.doesNotMatch(pendingOnly.summary, /未发现需关注的炸群或伤人事件/);
  passed += 5;

  // 纯 V1：不新增任何版本/待核行，输出口径与旧版一致。
  const v1Only = batch.get(33);
  deep(v1Only.pending, { total: 0, manualReview: 0, coverageGaps: 0 });
  eq(v1Only.attention, '未发现需关注的炸群或伤人事件');
  eq(v1Only.rows[0].cells[4], '无意义论战');
  assert.doesNotMatch(v1Only.summary, /群规记录|待核|⚠/);
  ok(!JSON.stringify(v1Only.rows).includes('V2 '));
  passed += 4;
  const v1Fallback = batch.get(44);
  eq(v1Fallback.rows[0].cells[2], '炸群');
  eq(v1Fallback.rows[0].cells[4], '敏感话题');
  eq(v1Fallback.attention, '炸群风险 1 起，伤人 0 起');
  assert.doesNotMatch(v1Fallback.summary, /待核|未知版本/);
  passed += 4;

  // createDigest 注入 render，直接核对「发给生成器的 report」带的是 V2 标签与待核统计（不启动 Python）。
  const renderSends = [];
  const renderWarns = [];
  let captured;
  const tick = createDigest({
    dir, dataDir, owner: 33, python: 'not-used', groups: () => [11], allowed: () => true,
    warn: (m) => renderWarns.push(m),
    render: async (_python, report, file) => { captured = report; await fs.writeFile(file, 'synthetic-docx'); },
    send: async (owner, part, payload) => { renderSends.push({ owner, part, payload }); },
  });
  await tick(now);
  deep(renderWarns, []);
  deep(renderSends.map((s) => s.part), ['text', 'file']);
  eq(renderSends[0].owner, 33);
  ok(captured !== undefined, '注入的 render 应被调用');
  eq(captured.rows.length, 14);
  eq(captured.rows.find((row) => row.cells[1] === 'v2-r4')?.cells[4], 'V2 违规传播与严重猎奇');
  eq(captured.rows.find((row) => row.cells[1] === 'v1-r4')?.cells[4], '人身攻击／引战／广告');
  deep(captured.pending, { total: 3, manualReview: 2, coverageGaps: 2 });
  assert.match(captured.summary, /待核 3 条（人工复核 2、覆盖缺口 2）/);
  ok(renderSends[0].payload.includes(captured.summary));
  ok(renderSends[0].payload.includes('明细见随后附件'));
  ok((await fs.stat(renderSends[1].payload)).isFile());
  passed += 7;

  console.log(`PASS V2 标签/通知/日报回归：${passed} 项断言（合成数据）`);
} finally {
  const real = await fs.realpath(dir);
  if (path.dirname(real) === await fs.realpath(os.tmpdir()) && path.basename(real).startsWith('syu-v2-labels-')) {
    await fs.rm(real, { recursive: true, force: true });
  }
}
