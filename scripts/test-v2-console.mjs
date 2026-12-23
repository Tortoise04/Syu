// 控制台 V2 事件记录读侧自测：node scripts/test-v2-console.mjs
// 夹具全部是临时目录里的合成记录：不监听端口、不读 data/ 真实样本、.env 或凭据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'syu-v2-console-'));
const oldCwd = process.cwd();
const oldConfig = process.env.GUARD_CONFIG_PATH;
const oldEnv = process.env.SYU_ENV_PATH;

let passed = 0;
function ok(name) {
  passed += 1;
  console.log('  ok ' + name);
}

function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  let out = typeof node.textContent === 'string' ? node.textContent : '';
  if (Array.isArray(node.children)) {
    for (const child of node.children) out += ' ' + textOf(child);
  }
  return out;
}

function makeEl(tag) {
  const style = new Proxy({}, {
    get(target, prop) { return prop in target ? target[prop] : () => ''; },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  return {
    tagName: tag, style, dataset: {}, children: [], childNodes: [], parentNode: null,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(child) { this.children.push(child); this.childNodes.push(child); return child; },
    insertBefore(child) { this.children.push(child); return child; },
    removeChild() {}, remove() {}, addEventListener() {}, removeEventListener() {},
    querySelector() { return makeEl('div'); }, querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0, width: 400, height: 200 }; },
    focus() {}, blur() {}, click() {}, scrollIntoView() {}, setPointerCapture() {}, releasePointerCapture() {},
    scrollHeight: 100, scrollTop: 0, clientHeight: 100, scrollWidth: 100, clientWidth: 100,
    value: '', checked: false, hidden: false, disabled: false, textContent: '', innerHTML: '',
    title: '', className: '', id: '', offsetWidth: 100,
  };
}

/** 用最小 DOM 桩执行整个内联脚本：只为拿 verdictBar/detailBlock 做离线渲染断言，不发请求。 */
function makeUiContext(script) {
  const byId = new Map();
  const document = {
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, makeEl('div'));
      return byId.get(id);
    },
    querySelectorAll() { return []; },
    querySelector() { return makeEl('div'); },
    createElement(tag) { return makeEl(tag); },
    createTextNode(text) { return { nodeType: 3, textContent: text }; },
    createDocumentFragment() { return makeEl('#fragment'); },
    addEventListener() {}, removeEventListener() {},
    body: makeEl('body'), visibilityState: 'visible', onkeydown: null,
  };
  const ctx = {
    document, console,
    setTimeout: () => 1, clearTimeout() {},
    setInterval: () => 1, clearInterval() {},
    fetch: () => new Promise(() => {}),
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    navigator: {},
    URL, URLSearchParams, encodeURIComponent, decodeURIComponent,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.addEventListener = () => {};
  ctx.open = () => {};
  ctx.location = { href: 'http://127.0.0.1/' };
  vm.createContext(ctx);
  vm.runInContext(script, ctx, { filename: 'src/console/ui.html:inline-script' });
  return ctx;
}

try {
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
    console: {
      enabled: false, host: '127.0.0.1', port: 8799,
      napcatDir: path.join(tmp, 'napcat'), qqPath: path.join(tmp, 'QQ.exe'),
    },
    dataDir: path.join(tmp, 'data'),
  }), 'utf8');
  process.env.GUARD_CONFIG_PATH = path.join(tmp, 'config.json');
  process.env.SYU_ENV_PATH = path.join(tmp, '.env');
  process.chdir(tmp);

  /* ---------- 1. 服务端：版本 / 待核 / 覆盖缺口条数 ---------- */
  const server = await import(pathToFileURL(path.join(repoRoot, 'src', 'console', 'server.ts')).href);
  const { consoleRuleVersion, countCoverageGaps, violationToItem } = server;

  assert.equal(consoleRuleVersion(undefined), 'v1');
  assert.equal(consoleRuleVersion(null), 'v1');
  assert.equal(consoleRuleVersion('v1'), 'v1');
  assert.equal(consoleRuleVersion('v2'), 'v2');
  for (const unknown of ['v9', 'V2', '', 2, {}]) assert.equal(consoleRuleVersion(unknown), 'unknown');
  ok('rulesVersion：缺失/v1 → v1，v2 → v2，其他 → unknown');

  assert.equal(countCoverageGaps(undefined), 0);
  assert.equal(countCoverageGaps('x'), 0);
  assert.equal(countCoverageGaps({}), 0);
  assert.equal(countCoverageGaps(['a', '', '   ', 7, null, 'b']), 2);
  ok('coverageGaps：只数非空字符串条数');

  const baseRec = {
    messageId: 101, ts: '2026-12-22T09:00:00+08:00', groupId: 90001, userId: 80001,
    nickname: '甲', text: '合成测试文本', rule: 'R4', hintRule: 'R5', severity: 2, confidence: 0.88,
    reason: '合成理由', channel: 'screen', keywords: ['合成词'], action: 'warn', sampled: true,
  };
  const v1 = violationToItem(baseRec, new Map());
  assert.equal(v1.rulesVersion, 'v1');
  assert.equal(v1.manualReview, false);
  assert.equal(v1.coverageGapCount, 0);
  assert.equal(v1.rule, 'R4');
  assert.equal(v1.hintRule, 'R5');
  assert.equal(v1.severity, 2);
  ok('V1 旧记录（无 rulesVersion）：仍归 v1，缺省不待核、0 条缺口');

  const v1Sent = violationToItem(baseRec, new Map([[101, [{ to: 90001, scope: 'group', text: '合成回复', ok: true }]]]));
  assert.equal(v1Sent.sent.length, 1);
  assert.equal(v1Sent.sent[0].text, '合成回复');
  ok('旧字段（sent 合并等）保持原样');

  const v2Rec = {
    ...baseRec, messageId: 102, rule: 'R1', hintRule: 'R2', rulesVersion: 'v2',
    manualReview: true,
    coverageGaps: ['转发未展开', '', '   ', '缺图片文字', 7, null],
    snapshotId: 'SNAP-SECRET', ocrText: 'OCR-SECRET', span: 'SPAN-SECRET',
    screenEvidence: 'EVIDENCE-SECRET', screenReason: 'SCREEN-REASON-SECRET', raw: 'RAW-SECRET',
    extraRules: ['R4'], sentText: 'SENT-SECRET',
  };
  const v2 = violationToItem(v2Rec, new Map());
  assert.equal(v2.rulesVersion, 'v2');
  assert.equal(v2.manualReview, true);
  assert.equal(v2.coverageGapCount, 2);
  assert.equal(v2.rule, 'R1');
  assert.equal(v2.hintRule, 'R2');
  const v2Dump = JSON.stringify(v2);
  for (const token of ['SNAP-SECRET', 'OCR-SECRET', 'SPAN-SECRET', 'EVIDENCE-SECRET', 'SCREEN-REASON-SECRET',
    'RAW-SECRET', 'SENT-SECRET', '转发未展开', '缺图片文字']) {
    assert.equal(v2Dump.includes(token), false, 'API 不应带出：' + token);
  }
  for (const key of ['coverageGaps', 'snapshotId', 'ocrText', 'span', 'screenEvidence', 'screenReason',
    'raw', 'extraRules', 'sentText']) {
    assert.equal(Object.hasOwn(v2, key), false, 'API 不应新增字段：' + key);
  }
  ok('V2：manualReview=true、coverageGaps 只回条数，缺口原文/其他敏感字段不出口');

  const unknown = violationToItem({ ...baseRec, messageId: 103, rulesVersion: 'v9', coverageGaps: ['转发未展开'] }, new Map());
  assert.equal(unknown.rulesVersion, 'unknown');
  assert.equal(unknown.manualReview, false);
  assert.equal(unknown.coverageGapCount, 1);
  assert.equal(unknown.rule, 'R4');
  ok('未知 rulesVersion：归 unknown，不回落 v1');

  /* ---------- 2. UI：脚本语法 + 分版显示 ---------- */
  const html = fs.readFileSync(path.join(repoRoot, 'src', 'console', 'ui.html'), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, 'ui.html 应仍只有一个内联脚本');
  const script = scripts[0][1];
  new vm.Script(script, { filename: 'src/console/ui.html:inline-script' });
  ok('ui.html 内联脚本语法可编译');

  const blockMatch = /\/\* v2-record-display:start[^\n]*\n([\s\S]*?)\/\* v2-record-display:end \*\//.exec(script);
  assert.notEqual(blockMatch, null, '应有 v2-record-display 校验块');
  const displayBlock = blockMatch[1];
  assert.equal(displayBlock.includes('?.'), false, '新增显示块不用可选链，照顾旧浏览器');
  assert.equal(displayBlock.includes('??'), false, '新增显示块不用空值合并，照顾旧浏览器');
  ok('新增显示块未引入 ?. / ?? 等较新语法');

  const ui = makeUiContext(script);
  const { V2_TITLES } = await import(pathToFileURL(path.join(repoRoot, 'src', 'stats.ts')).href);
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('V2_RULE_TEXT', ui))), V2_TITLES);
  ok('UI 的 V2_RULE_TEXT 与 stats.ts 的 V2_TITLES 名称逐一相同');

  assert.equal(ui.ruleVersionOf({ rule: 'R4', hintRule: 'R5' }), 'v1');
  assert.equal(ui.ruleVersionOf({ rulesVersion: 'v1', rule: 'R4' }), 'v1');
  assert.equal(ui.ruleVersionOf({ rulesVersion: 'v2', rule: 'R4' }), 'v2');
  assert.equal(ui.ruleVersionOf({ rulesVersion: 'v9', rule: 'R4' }), 'unknown');
  ok('UI ruleVersionOf：缺省按 v1，未知不冒充任何版本');

  assert.equal(ui.ruleBarTextOf({ rule: 'R4', hintRule: 'R5' }), '攻击/广告（R5）');
  assert.equal(ui.ruleDetailTextOf({ rule: 'R4' }), '攻击/广告（R4）');
  assert.equal(ui.ruleBarTextOf({ rule: 'R1' }), 'R1');
  assert.equal(ui.ruleBarTextOf({ rulesVersion: 'v2', rule: 'R4' }), 'V2 违规传播与严重猎奇');
  assert.equal(ui.ruleDetailTextOf({ rulesVersion: 'v2', rule: 'R4' }), 'V2 违规传播与严重猎奇（R4）');
  assert.equal(ui.ruleBarTextOf({ rulesVersion: 'v2', rule: 'R4', hintRule: 'R5' }),
    'V2 违规传播与严重猎奇（粗筛猜：V2 超限色情与现实骚扰）');
  assert.equal(ui.ruleBarTextOf({ rulesVersion: 'v2', rule: 'R3' }), 'V2 其他');
  assert.equal(ui.ruleBarTextOf({ rulesVersion: 'v2', rule: 'R1', hintRule: 'R9' }),
    'V2 人身攻击与开盒（粗筛猜：V2 其他）');
  assert.equal(ui.ruleBarTextOf({ rulesVersion: 'v2', rule: 'REDLINE' }), 'V2 安全红线');
  ok('V1 旧口径逐字未变；V2 按 V2 名称解释，暂停/未知 V2 条款归「其他」');

  const unknownBar = ui.ruleBarTextOf({ rulesVersion: 'v9', rule: 'R4', hintRule: 'R5' });
  assert.equal(unknownBar, '版本未知（粗筛猜：版本未知 R5）');
  assert.equal(ui.ruleDetailTextOf({ rulesVersion: 'v9', rule: 'R4' }), '版本未知（R4）');
  for (const forbidden of ['攻击/广告', '违规传播', '超限色情', '无意义论战']) {
    assert.equal(unknownBar.includes(forbidden), false, '未知版本不能借任何一版的名称：' + forbidden);
  }
  ok('未知版本：rule / hintRule 都不借 V1/V2 名称');

  /* ---------- 3. UI：真实渲染路径（最小 DOM 桩）里的待核与覆盖缺口 ---------- */
  const baseItem = {
    messageId: 201, ts: '2026-12-22T10:00:00+08:00', groupId: 1, userId: 2, nickname: '合成',
    text: '合成原文', rule: 'R4', hintRule: 'R5', severity: 2, confidence: 0.9, reason: '合成理由',
    channel: 'screen', keywords: ['合成词'], action: 'warn', sent: [], mine: false, cloud: true,
  };
  const v1Bar = textOf(ui.verdictBar(baseItem));
  const v1Detail = textOf(ui.detailBlock(baseItem, true));
  assert.ok(v1Bar.includes('攻击/广告（R5）'));
  assert.ok(v1Detail.includes('条款：攻击/广告（R4）'));
  assert.equal(v1Bar.includes('待核'), false);
  assert.equal(v1Bar.includes('覆盖缺口'), false);
  assert.equal(v1Detail.includes('待核'), false);
  assert.equal(v1Detail.includes('覆盖缺口'), false);
  assert.equal(v1Detail.includes('V2'), false);
  ok('旧 V1 行渲染不变：没有新标记，也没有 V2 名称');

  const v2Item = { ...baseItem, rulesVersion: 'v2', rule: 'R1', hintRule: 'R2', manualReview: true, coverageGapCount: 2 };
  const v2Bar = textOf(ui.verdictBar(v2Item));
  const v2Detail = textOf(ui.detailBlock(v2Item, true));
  assert.ok(v2Bar.includes('V2 人身攻击与开盒（粗筛猜：V2 对立与时政评议）'));
  assert.ok(v2Bar.includes('待核'));
  assert.ok(v2Bar.includes('覆盖缺口 2 条'));
  assert.ok(v2Detail.includes('条款：V2 人身攻击与开盒（R1）'));
  assert.ok(v2Detail.includes('粗筛猜测：V2 对立与时政评议（R2）'));
  assert.ok(v2Detail.includes('待核：是'));
  assert.ok(v2Detail.includes('覆盖缺口：2 条'));
  ok('V2 渲染：rule/hintRule 分版，待核与 coverageGaps 条数都出现在摘要和明细');

  const v2Plain = { ...v2Item, manualReview: false, coverageGapCount: 0 };
  assert.equal(textOf(ui.verdictBar(v2Plain)).includes('待核'), false);
  assert.equal(textOf(ui.verdictBar(v2Plain)).includes('覆盖缺口'), false);
  ok('V2 无待核/无缺口时不显示标记');

  const unknownItem = { ...baseItem, rulesVersion: 'v9', rule: 'R4', hintRule: 'R5' };
  const unknownBarText = textOf(ui.verdictBar(unknownItem));
  const unknownDetailText = textOf(ui.detailBlock(unknownItem, true));
  assert.ok(unknownBarText.includes('版本未知（粗筛猜：版本未知 R5）'));
  assert.ok(unknownDetailText.includes('条款：版本未知（R4）'));
  assert.equal(unknownBarText.includes('攻击/广告'), false);
  assert.equal(unknownDetailText.includes('攻击/广告'), false);
  ok('未知版本真实渲染路径同样不出现 V1 名称');
} finally {
  process.chdir(oldCwd);
  if (oldConfig === undefined) delete process.env.GUARD_CONFIG_PATH;
  else process.env.GUARD_CONFIG_PATH = oldConfig;
  if (oldEnv === undefined) delete process.env.SYU_ENV_PATH;
  else process.env.SYU_ENV_PATH = oldEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} 条全过`);
