// 群规 V2 解析器纯合成测试。只 import 被测解析器；不读真实配置、样本、网络。
// 运行：node D:\Syu\v2-20261222\build\scripts\test-v2-parser.mjs
import assert from 'node:assert/strict';
import { V2_RULES, parseV2Judge, parseV2Screen } from '../src/guard/v2-parser.ts';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(error && error.stack ? error.stack : String(error));
  }
}

const screenRaw = (value) => JSON.stringify(value);
const allowedRules = ['REDLINE', 'R1', 'R2', 'R4', 'R5', 'R6', 'R7', 'R8'];
const normalizedRules = [...allowedRules].sort();

function assertScreenUnknown(raw, text, label) {
  const result = parseV2Screen(raw, text);
  assert.equal(result.verdict, 'unknown', `${label}: verdict`);
  assert.equal(result.degraded, true, `${label}: degraded`);
  assert.equal(result.rule, undefined, `${label}: 不得保留猜的条款`);
  assert.equal(result.evidence, undefined, `${label}: 不得保留无效证据`);
  assert.equal(typeof result.detail, 'string', `${label}: detail`);
  assert.ok(result.detail.length > 0, `${label}: detail 非空`);
  return result;
}

function assertJudgeDegraded(raw, label) {
  const result = parseV2Judge(raw);
  assert.equal(result.degraded, true, `${label}: degraded`);
  assert.equal(result.severity, 0, `${label}: 非法结论不得带处罚 severity`);
  assert.equal(result.confidence, 0, `${label}: confidence`);
  assert.equal(result.impact, 'none', `${label}: impact`);
  assert.equal(result.rule, 'OTHER', `${label}: rule`);
  assert.deepEqual(result.extraRules, [], `${label}: extraRules`);
  assert.equal(result.manualReview, true, `${label}: manualReview`);
  assert.equal(result.span, undefined, `${label}: 不沿用 span`);
  assert.ok(result.reason.startsWith('判定异常：'), `${label}: reason 前缀`);
  if (typeof raw === 'string') {
    assert.equal(result.raw, raw.slice(-600), `${label}: raw 保留尾部`);
  }
  return result;
}

function validJudge(overrides = {}) {
  return {
    severity: 1,
    confidence: 0.8,
    impact: 'atmosphere',
    reason: '明确辱骂群友',
    rule: 'R1',
    extraRules: [],
    span: '辱骂',
    ...overrides,
  };
}

// ───────────────────────────── 白名单 ─────────────────────────────

test('V2_RULES 恰为 REDLINE、R1、R2、R4..R8，顺序与内容精确', () => {
  assert.deepEqual([...V2_RULES], allowedRules);
  assert.equal(V2_RULES.length, 8);
  assert.equal(Object.isFrozen(V2_RULES), true);
});

test('V2_RULES 不含 OTHER 或任何暂停编号', () => {
  for (const forbidden of ['OTHER', 'R3', 'R9', 'R10', 'R11', 'R12']) {
    assert.equal(V2_RULES.includes(forbidden), false, forbidden);
  }
});

// ───────────────────────────── 粗筛合法输出 ─────────────────────────────

test('粗筛 risk=false 恰一字段 -> clean', () => {
  const result = parseV2Screen('{"risk":false}', '待筛选消息');
  assert.deepEqual(result, { verdict: 'clean', degraded: false });
});

test('粗筛 risk=false 允许 JSON 外围空白/trailing newline -> clean', () => {
  for (const raw of ['  {"risk":false}\n', '\n\t{ "risk" : false }\r\n', '\uFEFF{"risk":false}']) {
    const result = parseV2Screen(raw, '待筛选消息');
    assert.deepEqual(result, { verdict: 'clean', degraded: false }, raw);
  }
});

test('粗筛 risk=true 每个 V2 有效条款都可送审，且回传逐字证据', () => {
  for (const category of allowedRules) {
    const result = parseV2Screen(
      screenRaw({ risk: true, category, evidence: '证据词' }),
      '前缀 证据词 后缀',
    );
    assert.equal(result.verdict, 'suspicious', category);
    assert.equal(result.degraded, false, category);
    assert.equal(result.rule, category, category);
    assert.equal(result.evidence, '证据词', category);
    assert.deepEqual(Object.keys(result).sort(), ['degraded', 'evidence', 'rule', 'verdict']);
  }
});

test('粗筛送审字段顺序不是语义（只认字段集合）', () => {
  const raw = '{"category":"R4","evidence":"证据词","risk":true}';
  const result = parseV2Screen(raw, '这是证据词在这里');
  assert.equal(result.verdict, 'suspicious');
  assert.equal(result.rule, 'R4');
  assert.equal(result.evidence, '证据词');
});

test('粗筛 R2 的 31 字合法证据放行（原评测发现的边界）', () => {
  const evidence = `${'甲'.repeat(15)}${'乙'.repeat(16)}`;
  assert.equal(evidence.length, 31);
  const result = parseV2Screen(
    screenRaw({ risk: true, category: 'R2', evidence }),
    `前文：${evidence}。后文`,
  );
  assert.equal(result.verdict, 'suspicious');
  assert.equal(result.degraded, false);
  assert.equal(result.rule, 'R2');
  assert.equal(result.evidence, evidence);
});

test('粗筛 R2 上限为 60：30/31/60 字均合法', () => {
  for (const length of [30, 31, 60]) {
    const evidence = '甲'.repeat(length);
    const result = parseV2Screen(
      screenRaw({ risk: true, category: 'R2', evidence }),
      `目标${evidence}结束`,
    );
    assert.equal(result.verdict, 'suspicious', String(length));
    assert.equal(result.evidence, evidence);
  }
});

test('粗筛 R2 超过 60 字（61）必须 unknown，不截断成成功', () => {
  const evidence = '甲'.repeat(61);
  const result = assertScreenUnknown(
    screenRaw({ risk: true, category: 'R2', evidence }),
    `目标${evidence}结束`,
    'R2 61',
  );
  assert.match(result.detail, /60/);
});

test('粗筛非 R2 证据上限仍是 30：所有其他条款 30 字合法', () => {
  for (const category of allowedRules.filter((item) => item !== 'R2')) {
    const evidence = '乙'.repeat(30);
    const result = parseV2Screen(
      screenRaw({ risk: true, category, evidence }),
      `开头${evidence}结尾`,
    );
    assert.equal(result.verdict, 'suspicious', category);
    assert.equal(result.degraded, false, category);
    assert.equal(result.rule, category, category);
    assert.equal(result.evidence, evidence, category);
  }
});

test('粗筛非 R2 条款 31 字即使逐字匹配也拒绝（不放宽到 60）', () => {
  for (const category of allowedRules.filter((item) => item !== 'R2')) {
    const evidence = '丙'.repeat(31);
    assertScreenUnknown(
      screenRaw({ risk: true, category, evidence }),
      `开头${evidence}结尾`,
      `${category} 31`,
    );
  }
});

test('粗筛逐字证据可以位于 text 开头、结尾、中间，且不改变原串', () => {
  for (const text of ['证据词后面的文字', '前面的文字证据词', '前 证据词 后']) {
    const result = parseV2Screen(
      screenRaw({ risk: true, category: 'R1', evidence: '证据词' }),
      text,
    );
    assert.equal(result.verdict, 'suspicious', text);
    assert.equal(result.evidence, '证据词');
  }
});

test('粗筛逐字证据可含内部空白/换行/标点，只要求原样子串', () => {
  for (const evidence of ['别 发了', '第一行\n第二行', '真是“厉害”啊！', ' 前后有空格 ']) {
    const result = parseV2Screen(
      screenRaw({ risk: true, category: 'R1', evidence }),
      `目标【${evidence}】`,
    );
    assert.equal(result.verdict, 'suspicious', evidence);
    assert.equal(result.evidence, evidence);
  }
});

test('粗筛证据大小写/全半角/emoji 都按原样逐字比对', () => {
  for (const evidence of ['R4规则', 'ＡＢＣ', '😀风险']) {
    const result = parseV2Screen(
      screenRaw({ risk: true, category: 'R4', evidence }),
      `目标 ${evidence} 结束`,
    );
    assert.equal(result.verdict, 'suspicious', evidence);
    assert.equal(result.evidence, evidence);
  }
});

test('粗筛输出只带一个一致 result，不泄漏原始 raw 字段', () => {
  const raw = '{"risk":true,"category":"R6","evidence":"你住哪"}';
  const result = parseV2Screen(raw, '你住哪？');
  assert.equal(result.verdict, 'suspicious');
  assert.equal(result.raw, undefined);
  assert.equal(result.reason, undefined);
  assert.equal(result.score, undefined);
});

// ───────────────────────────── 粗筛非法输出 ─────────────────────────────

test('粗筛非 JSON/多对象/围栏/解释文字全部 unknown degraded', () => {
  const raws = [
    '',
    '   ',
    'not json',
    '{"risk":false',
    '{"risk":false} {"risk":false}',
    '```json\n{"risk":false}\n```',
    '答案：{"risk":false}',
    '{"risk":false} ，不用复查',
    '{"risk":false,}',
    "{'risk':false}",
  ];
  for (const raw of raws) assertScreenUnknown(raw, '待筛选消息', raw || '空');
});

test('粗筛根节点必须是 JSON 对象，不是数组/null/标量', () => {
  for (const raw of ['[]', '[{"risk":false}]', 'null', 'true', 'false', '0', '"risk"']) {
    assertScreenUnknown(raw, '待筛选消息', raw);
  }
});

test('粗筛 risk 缺失或不是布尔值全部 unknown', () => {
  for (const value of [{}, { risk: null }, { risk: 0 }, { risk: 1 }, { risk: 'false' }, { risk: 'true' }, { risk: [] }, { risk: {} }]) {
    assertScreenUnknown(screenRaw(value), '待筛选消息', JSON.stringify(value));
  }
});

test('粗筛 risk=false 带任何多余字段不能当 clean，也不能当 suspicious', () => {
  for (const value of [
    { risk: false, category: 'R1' },
    { risk: false, evidence: '证据词' },
    { risk: false, category: 'R1', evidence: '证据词' },
    { risk: false, reason: '不用复查' },
    { risk: false, score: 0 },
    { risk: false, unknown: 1 },
  ]) {
    const result = assertScreenUnknown(screenRaw(value), '证据词', JSON.stringify(value));
    assert.match(result.detail, /risk=false|risk/);
  }
});

test('粗筛 risk=true 缺少任一字段、或多任一字段都 unknown', () => {
  const good = { risk: true, category: 'R1', evidence: '证据词' };
  for (const key of ['risk', 'category', 'evidence']) {
    const value = { ...good };
    delete value[key];
    assertScreenUnknown(screenRaw(value), '证据词', `missing ${key}`);
  }
  for (const extra of [
    { reason: '解释' },
    { score: 0.9 },
    { manualReview: true },
    { unknown: null },
    { evidenceSufficient: true },
  ]) {
    assertScreenUnknown(screenRaw({ ...good, ...extra }), '证据词', JSON.stringify(extra));
  }
});

test('粗筛 category 只允许八个 V2 有效代码，暂停编号与 OTHER 一律 unknown', () => {
  const bad = ['R3', 'R9', 'R10', 'R11', 'R12', 'OTHER', 'R0', 'R13', 'redline', 'r1', ' R1', 'R1 ', 'R1说明', 'R1/R2', '', null, 1, true, ['R1'], { code: 'R1' }];
  for (const category of bad) {
    assertScreenUnknown(
      screenRaw({ risk: true, category, evidence: '证据词' }),
      '证据词',
      `category ${JSON.stringify(category)}`,
    );
  }
});

test('粗筛 evidence 必须是非空字符串', () => {
  for (const evidence of [null, 1, true, [], {}, '', '   ', '\n\t ']) {
    assertScreenUnknown(
      screenRaw({ risk: true, category: 'R1', evidence }),
      '证据词  空白',
      `evidence ${JSON.stringify(evidence)}`,
    );
  }
});

test('粗筛 evidence 不是逐字子串 -> unknown（不把无效证据降成 clean）', () => {
  const cases = [
    ['证据词', '这里没有那个词'],
    ['辱骂词', '辱 骂 词'],
    ['辱骂词', '辱骂 词'],
    ['辱骂词\n附加解释', '辱骂词'],
    ['开盒威胁', '开盒 威胁'],
    ['ABC', 'abc'],
    ['abc', 'ABC'],
  ];
  for (const [evidence, text] of cases) {
    const result = assertScreenUnknown(
      screenRaw({ risk: true, category: 'R1', evidence }),
      text,
      `${evidence} / ${text}`,
    );
    assert.equal(result.verdict === 'clean', false);
    assert.match(result.detail, /逐字|子串/);
  }
});

test('粗筛 evidence 不取模型自己解释/raw 其它字段的内容', () => {
  const raw = screenRaw({
    risk: true,
    category: 'R1',
    evidence: '模型编的违规词',
    reason: '证据词',
  });
  assertScreenUnknown(raw, '证据词 在原文', '模型解释不算证据');
});

test('粗筛逐字证据不预裁剪：31 字 R2 以外超限和 61 字 R2 都整体拒绝', () => {
  const long = '丁'.repeat(61);
  const value = { risk: true, category: 'R2', evidence: long };
  const result = parseV2Screen(screenRaw(value), long);
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.degraded, true);
  assert.equal(result.evidence, undefined);
});

test('粗筛 text 不是字符串/为空时不会把证据当合法', () => {
  assertScreenUnknown(
    screenRaw({ risk: true, category: 'R1', evidence: '证据词' }),
    '',
    '空 text',
  );
  assertScreenUnknown(
    screenRaw({ risk: true, category: 'R1', evidence: '证据词' }),
    undefined,
    '非字符串 text',
  );
});

test('粗筛运行期非字符串 raw 安全降级 unknown', () => {
  for (const raw of [undefined, null, 0, {}, []]) {
    assertScreenUnknown(raw, '证据词', `raw ${JSON.stringify(raw)}`);
  }
});

// ───────────────────────────── 终审合法输出 ─────────────────────────────

test('终审合法最小输出（无 span）degraded=false，不自动 manualReview', () => {
  const raw = screenRaw({
    severity: 0,
    confidence: 0.35,
    impact: 'none',
    reason: '普通讨论，不构成违规',
    rule: 'OTHER',
    extraRules: [],
  });
  const result = parseV2Judge(raw);
  assert.equal(result.degraded, false);
  assert.equal(result.severity, 0);
  assert.equal(result.confidence, 0.35);
  assert.equal(result.impact, 'none');
  assert.equal(result.rule, 'OTHER');
  assert.deepEqual(result.extraRules, []);
  assert.equal(result.manualReview, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'span'), false);
  assert.equal(result.raw, raw);
});

test('终审所有 V2 有效条款的合法后果/强度组合均可解析', () => {
  const cases = [
    ['REDLINE', 3, 'groupRisk'],
    ['R1', 1, 'atmosphere'], ['R1', 2, 'harm'], ['R1', 3, 'groupRisk'],
    ['R2', 1, 'atmosphere'], ['R2', 2, 'harm'], ['R2', 3, 'groupRisk'],
    ['R4', 1, 'atmosphere'], ['R4', 2, 'harm'], ['R4', 3, 'groupRisk'],
    ['R5', 1, 'atmosphere'], ['R5', 2, 'harm'],
    ['R6', 1, 'atmosphere'], ['R6', 2, 'harm'],
    ['R7', 1, 'atmosphere'],
    ['R8', 1, 'atmosphere'],
  ];
  for (const [rule, severity, impact] of cases) {
    const raw = screenRaw(validJudge({ rule, severity, impact }));
    const result = parseV2Judge(raw);
    assert.equal(result.degraded, false, `${rule}/${severity}/${impact}`);
    assert.equal(result.rule, rule);
    assert.equal(result.severity, severity);
    assert.equal(result.impact, impact);
  }
});

test('终审 severity 与 atmosphere 可分离：severity 2/3 + atmosphere 合法', () => {
  for (const severity of [2, 3]) {
    const result = parseV2Judge(screenRaw(validJudge({ severity, impact: 'atmosphere', rule: 'R1' })));
    assert.equal(result.degraded, false, String(severity));
    assert.equal(result.severity, severity);
    assert.equal(result.impact, 'atmosphere');
  }
});

test('终审 severity=0 / atmosphere / harm / groupRisk 各自边界组合合法', () => {
  assert.equal(parseV2Judge(screenRaw(validJudge({ severity: 0, impact: 'none', rule: 'OTHER', reason: '不构成违规' }))).degraded, false);
  assert.equal(parseV2Judge(screenRaw(validJudge({ severity: 1, impact: 'atmosphere', rule: 'R4' }))).degraded, false);
  assert.equal(parseV2Judge(screenRaw(validJudge({ severity: 2, impact: 'harm', rule: 'R4' }))).degraded, false);
  assert.equal(parseV2Judge(screenRaw(validJudge({ severity: 3, impact: 'groupRisk', rule: 'R4' }))).degraded, false);
});

test('终审 confidence 边界 0 与 1 合法', () => {
  for (const confidence of [0, 1, 0.55, 0.9]) {
    const result = parseV2Judge(screenRaw(validJudge({ confidence })));
    assert.equal(result.degraded, false, String(confidence));
    assert.equal(result.confidence, confidence);
  }
});

test('终审 OTHER 正向判定为普通无关推广（atmosphere）合法', () => {
  const raw = screenRaw(validJudge({ rule: 'OTHER', severity: 1, impact: 'atmosphere', reason: '无关推广：代购商品' }));
  const result = parseV2Judge(raw);
  assert.equal(result.degraded, false);
  assert.equal(result.rule, 'OTHER');
  assert.equal(result.impact, 'atmosphere');
  assert.equal(result.manualReview, undefined);
});

test('终审 extraRules 接受合法次条款并去重、保留首次顺序', () => {
  const raw = screenRaw(validJudge({
    rule: 'R1', severity: 3, impact: 'groupRisk', extraRules: ['R4', 'R5', 'R4', 'REDLINE', 'R5'],
  }));
  const result = parseV2Judge(raw);
  assert.equal(result.degraded, false);
  assert.deepEqual(result.extraRules, ['R4', 'R5', 'REDLINE']);
  assert.equal(result.rule, 'R1');
  assert.equal(result.severity, 3);
  assert.equal(result.impact, 'groupRisk');
});

test('终审 extraRules 只有重复同一合法条款时去重后仍正常', () => {
  const result = parseV2Judge(screenRaw(validJudge({
    rule: 'R4', severity: 3, impact: 'groupRisk', extraRules: ['R5', 'R5', 'R5'],
  })));
  assert.equal(result.degraded, false);
  assert.deepEqual(result.extraRules, ['R5']);
});

test('终审 extraRules 空数组合法，次条款可含 REDLINE（与主条款同级要求）', () => {
  const empty = parseV2Judge(screenRaw(validJudge({ rule: 'R4', severity: 3, impact: 'groupRisk', extraRules: [] })));
  assert.equal(empty.degraded, false);
  assert.deepEqual(empty.extraRules, []);
  const withRedline = parseV2Judge(screenRaw(validJudge({
    rule: 'R4', severity: 3, impact: 'groupRisk', extraRules: ['REDLINE', 'R5'],
  })));
  assert.equal(withRedline.degraded, false);
  assert.deepEqual(withRedline.extraRules, ['REDLINE', 'R5']);
});

test('终审未知额外字段按 J2 忽略，不降级、不覆盖系统 raw/manualReview', () => {
  const raw = screenRaw({
    ...validJudge({ severity: 0, impact: 'none', rule: 'OTHER', reason: '普通讨论' }),
    raw: '模型伪造的raw',
    notes: '额外字段',
    unknown: true,
    thinking: '不应输出',
    manualReview: false,
    category: 'R1',
  });
  const result = parseV2Judge(raw);
  assert.equal(result.degraded, false);
  assert.equal(result.raw, raw);
  assert.equal(result.manualReview, undefined);
  assert.equal(result.category, undefined);
  assert.equal(result.notes, undefined);
});

test('终审模型额外 manualReview:false 不能抹掉理由里的待核标记', () => {
  const raw = screenRaw({
    ...validJudge({ severity: 0, impact: 'none', rule: 'OTHER', reason: '证据不足：只看得到占位符' }),
    manualReview: false,
  });
  const result = parseV2Judge(raw);
  assert.equal(result.degraded, false);
  assert.equal(result.manualReview, true);
});

test('终审 span 可缺失、可为空串、可为普通字符串', () => {
  const missing = validJudge();
  delete missing.span;
  assert.equal(parseV2Judge(screenRaw(missing)).degraded, false);
  const empty = parseV2Judge(screenRaw(validJudge({ span: '' })));
  assert.equal(empty.degraded, false);
  assert.equal(empty.span, '');
  const normal = parseV2Judge(screenRaw(validJudge({ span: '辱骂群友' })));
  assert.equal(normal.degraded, false);
  assert.equal(normal.span, '辱骂群友');
});

test('终审 reason 超 200 字只显示截断，不降级', () => {
  const reason = '甲'.repeat(250);
  const result = parseV2Judge(screenRaw(validJudge({ reason })));
  assert.equal(result.degraded, false);
  assert.equal(result.reason.length, 200);
  assert.equal(result.reason, reason.slice(0, 200));
});

test('终审 span 超 40 字只显示截断（提示词建议15，硬上限40），不降级', () => {
  for (const length of [15, 16, 40, 41, 80]) {
    const span = '乙'.repeat(length);
    const result = parseV2Judge(screenRaw(validJudge({ span })));
    assert.equal(result.degraded, false, String(length));
    assert.equal(result.span.length, Math.min(length, 40), String(length));
    assert.equal(result.span, span.slice(0, 40), String(length));
  }
});

test('终审 reason 恰 200 字、span 恰 40 字都合法不截', () => {
  const reason = '丙'.repeat(200);
  const span = '丁'.repeat(40);
  const result = parseV2Judge(screenRaw(validJudge({ reason, span })));
  assert.equal(result.degraded, false);
  assert.equal(result.reason, reason);
  assert.equal(result.span, span);
});

test('终审 raw 只保留原始正文最后 600 字符', () => {
  const json = screenRaw(validJudge());
  const padded = `${' '.repeat(20)}${json}${' '.repeat(700)}`;
  const result = parseV2Judge(padded);
  assert.equal(result.degraded, false);
  assert.equal(result.raw.length, 600);
  assert.equal(result.raw, padded.slice(-600));
});

// ───────────────────────────── 终审非法结构 ─────────────────────────────

test('终审非 JSON/围栏/前后解释/多对象/数组/标量全部 degraded 不处置', () => {
  const raws = [
    '', '  ', 'not json', '{"severity":0', '```json\n{"severity":0}\n```',
    `结论：${screenRaw(validJudge())}`,
    `${screenRaw(validJudge())} 以上`,
    `${screenRaw(validJudge())}${screenRaw(validJudge())}`,
    '[]', '[{"severity":0}]', 'null', 'true', '0', '"x"',
  ];
  for (const raw of raws) assertJudgeDegraded(raw, raw || '空');
});

test('终审运行期非字符串 raw 安全 degraded', () => {
  for (const raw of [undefined, null, 0, {}, []]) assertJudgeDegraded(raw, String(raw));
});

test('终审每个必填字段缺失都 degraded', () => {
  for (const key of ['severity', 'confidence', 'impact', 'reason', 'rule', 'extraRules']) {
    const value = validJudge();
    delete value[key];
    assertJudgeDegraded(screenRaw(value), `missing ${key}`);
  }
});

test('终审 severity 严格：字符串数字、小数、越界、非数字都 degraded，不取整不裁剪', () => {
  const bad = ['1', '0', '3', 1.5, 0.5, -1, 4, 99, -0.1, null, true, false, [], {}, NaN, Infinity];
  for (const severity of bad) {
    // JSON.stringify(NaN/Infinity) -> null；另外直接构造原始 JSON 覆盖极端数字。
    assertJudgeDegraded(screenRaw(validJudge({ severity })), `severity ${String(severity)}`);
  }
  assertJudgeDegraded(screenRaw(validJudge()).replace('"severity":1', '"severity":1e400'), 'severity 1e400');
});

test('终审 confidence 严格：字符串、越界、NaN/Infinity、非数字都 degraded，不裁剪', () => {
  const bad = ['0.8', '1', -0.01, 1.01, 2, -1, null, true, [], {}];
  for (const confidence of bad) {
    assertJudgeDegraded(screenRaw(validJudge({ confidence })), `confidence ${String(confidence)}`);
  }
  assertJudgeDegraded(screenRaw(validJudge()).replace('"confidence":0.8', '"confidence":1e400'), 'confidence 1e400');
});

test('终审 impact 非法/缺失直接 degraded，不落到兜底后继续处罚', () => {
  for (const impact of ['bad', 'GROUP_RISK', 'GroupRisk', 'ATMOSPHERE', '', null, 0, true, [], {}]) {
    const value = validJudge({ severity: 3, impact, rule: 'R1', reason: '已确认开盒威胁' });
    assertJudgeDegraded(screenRaw(value), `impact ${JSON.stringify(impact)}`);
  }
  const missing = validJudge({ severity: 3, impact: 'groupRisk', rule: 'R1' });
  delete missing.impact;
  assertJudgeDegraded(screenRaw(missing), 'missing impact');
});

test('终审 rule 非法、暂停编号、OTHER 之外未知值都 degraded，绝不输出停用编号', () => {
  for (const rule of ['R3', 'R9', 'R10', 'R11', 'R12', 'R0', 'R13', 'ALL', 'r1', ' R1', 'R1 ', 'R1说明', '', null, 1, [], {}]) {
    const value = validJudge({ severity: 1, impact: 'atmosphere', rule, reason: '明确辱骂' });
    assertJudgeDegraded(screenRaw(value), `rule ${JSON.stringify(rule)}`);
  }
});

test('终审 extraRules 缺失/非数组/包含停用编号、OTHER、未知值或非字符串都 degraded', () => {
  const badArrays = [null, 'R1', 0, {}, true];
  for (const extraRules of badArrays) {
    assertJudgeDegraded(screenRaw(validJudge({ extraRules })), `extraRules ${JSON.stringify(extraRules)}`);
  }
  for (const item of ['R3', 'R9', 'R10', 'R11', 'R12', 'OTHER', 'R0', 'redline', '', ' R1', null, 1, true, [], {}]) {
    assertJudgeDegraded(
      screenRaw(validJudge({ rule: 'R1', extraRules: ['R4', item] })),
      `extraRules item ${JSON.stringify(item)}`,
    );
  }
});

test('终审 extraRules 不得与主条款重复（其他合法重复才去重接受）', () => {
  assertJudgeDegraded(screenRaw(validJudge({ rule: 'R1', extraRules: ['R1'] })), 'extra contains main');
  assertJudgeDegraded(screenRaw(validJudge({ rule: 'R1', extraRules: ['R4', 'R1'] })), 'extra contains main after other');
  assertJudgeDegraded(
    screenRaw(validJudge({ rule: 'R1', severity: 3, impact: 'groupRisk', extraRules: ['REDLINE', 'R1'] })),
    'extra contains main + redline',
  );
});

test('终审 reason 缺失/空/纯空白/非字符串 degraded', () => {
  for (const reason of ['', '   ', '\n\t', null, 1, true, [], {}]) {
    assertJudgeDegraded(screenRaw(validJudge({ reason })), `reason ${JSON.stringify(reason)}`);
  }
  const missing = validJudge();
  delete missing.reason;
  assertJudgeDegraded(screenRaw(missing), 'missing reason');
});

test('终审 span 若提供必须字符串：null/数字/布尔/数组/对象都 degraded', () => {
  for (const span of [null, 1, 0, true, false, [], {}, ['x']]) {
    assertJudgeDegraded(screenRaw(validJudge({ span })), `span ${JSON.stringify(span)}`);
  }
});

// ───────────────────────────── 终审模型矛盾/后果非法 ─────────────────────────────

test('终审 severity=0 但 impact≠none 或 rule≠OTHER 或 extraRules非空 -> degraded', () => {
  const base = { severity: 0, impact: 'none', rule: 'OTHER', extraRules: [] };
  for (const impact of ['atmosphere', 'harm', 'groupRisk']) {
    assertJudgeDegraded(screenRaw(validJudge({ ...base, impact })), `s0 impact ${impact}`);
  }
  for (const rule of ['REDLINE', 'R1', 'R2', 'R4', 'R5', 'R6', 'R7', 'R8']) {
    assertJudgeDegraded(screenRaw(validJudge({ ...base, rule })), `s0 rule ${rule}`);
  }
  assertJudgeDegraded(screenRaw(validJudge({ ...base, extraRules: ['R1'] })), 's0 extraRules');
  assertJudgeDegraded(screenRaw(validJudge({ ...base, rule: 'R1', impact: 'harm' })), 's0 all conflict');
});

test('终审 severity>0 但 impact=none 全部 degraded', () => {
  for (const severity of [1, 2, 3]) {
    assertJudgeDegraded(screenRaw(validJudge({ severity, impact: 'none' })), `s${severity} none`);
  }
});

test('终审 impact=groupRisk 必须 severity=3；severity 1/2 都 degraded', () => {
  for (const severity of [0, 1, 2]) {
    assertJudgeDegraded(screenRaw(validJudge({ severity, impact: 'groupRisk', rule: 'R2' })), `groupRisk s${severity}`);
  }
});

test('终审 impact=harm 与 severity<2 矛盾 -> degraded；severity 2/3 合法', () => {
  for (const severity of [0, 1]) {
    assertJudgeDegraded(screenRaw(validJudge({ severity, impact: 'harm', rule: 'R1' })), `harm s${severity}`);
  }
  for (const severity of [2, 3]) {
    assert.equal(parseV2Judge(screenRaw(validJudge({ severity, impact: 'harm', rule: 'R1' }))).degraded, false, `harm s${severity}`);
  }
});

test('终审 REDLINE 缺 groupRisk 或 severity≠3 都 degraded（主条款）', () => {
  for (const [severity, impact] of [[1, 'atmosphere'], [2, 'harm'], [2, 'groupRisk'], [3, 'atmosphere']]) {
    assertJudgeDegraded(
      screenRaw(validJudge({ rule: 'REDLINE', severity, impact })),
      `REDLINE main ${severity}/${impact}`,
    );
  }
  assert.equal(parseV2Judge(screenRaw(validJudge({ rule: 'REDLINE', severity: 3, impact: 'groupRisk' }))).degraded, false);
});

test('终审 extraRules 含 REDLINE 时也必须整体 groupRisk + severity 3', () => {
  assertJudgeDegraded(
    screenRaw(validJudge({ rule: 'R1', severity: 2, impact: 'harm', extraRules: ['REDLINE'] })),
    'REDLINE extra harm s2',
  );
  assertJudgeDegraded(
    screenRaw(validJudge({ rule: 'R4', severity: 1, impact: 'atmosphere', extraRules: ['REDLINE'] })),
    'REDLINE extra atmosphere s1',
  );
  assertJudgeDegraded(
    screenRaw(validJudge({ rule: 'R2', severity: 2, impact: 'groupRisk', extraRules: ['REDLINE'] })),
    'REDLINE extra groupRisk s2',
  );
  assert.equal(parseV2Judge(screenRaw(validJudge({ rule: 'R2', severity: 3, impact: 'groupRisk', extraRules: ['REDLINE'] }))).degraded, false);
});

test('终审 rule=OTHER 正向判定只能 atmosphere；harm/groupRisk 非法', () => {
  for (const [severity, impact] of [[2, 'harm'], [3, 'groupRisk'], [1, 'groupRisk']]) {
    assertJudgeDegraded(screenRaw(validJudge({ rule: 'OTHER', severity, impact, reason: '无关推广：普通广告' })), `OTHER ${severity}/${impact}`);
  }
});

test('终审 R7/R8 不得直接判 harm/groupRisk，atmosphere 合法', () => {
  for (const rule of ['R7', 'R8']) {
    for (const [severity, impact] of [[2, 'harm'], [3, 'groupRisk'], [2, 'groupRisk'], [1, 'groupRisk']]) {
      assertJudgeDegraded(screenRaw(validJudge({ rule, severity, impact })), `${rule} ${severity}/${impact}`);
    }
    assert.equal(parseV2Judge(screenRaw(validJudge({ rule, severity: 1, impact: 'atmosphere' }))).degraded, false, `${rule} atmosphere`);
  }
});

test('终审 R5/R6 主条款不得 groupRisk（应转 R4/R1 主条款），合法 lower 结果保留', () => {
  for (const rule of ['R5', 'R6']) {
    assertJudgeDegraded(screenRaw(validJudge({ rule, severity: 3, impact: 'groupRisk' })), `${rule} groupRisk`);
    assert.equal(parseV2Judge(screenRaw(validJudge({ rule, severity: 2, impact: 'harm' }))).degraded, false, `${rule} harm`);
    assert.equal(parseV2Judge(screenRaw(validJudge({ rule, severity: 1, impact: 'atmosphere' }))).degraded, false, `${rule} atmosphere`);
  }
});

test('终审 degraded 结果不带任何可被当处罚的字段/不保留停用条款', () => {
  const result = assertJudgeDegraded(
    screenRaw(validJudge({ rule: 'R10', severity: 3, impact: 'groupRisk', extraRules: ['R3', 'R9'] })),
    '停用编号+y',
  );
  assert.equal(result.raw.includes('R10'), true);
  assert.equal('span' in result, false);
  assert.equal(result.manualReview, true);
});

// ───────────────────────────── manualReview / 待核 ─────────────────────────────

test('终审 reason 以证据不足/视觉不足/转发未取全/判定异常开头 -> manualReview=true 且不降级', () => {
  const prefixes = [
    '证据不足：只看到占位符，无法确认行为',
    '视觉不足：图片未核实',
    '转发未取全：转发节点不全',
    '判定异常：结论与已确认行为无法自洽',
  ];
  for (const reason of prefixes) {
    const raw = screenRaw(validJudge({
      severity: 0, impact: 'none', rule: 'OTHER', extraRules: [], reason, confidence: 0.2,
    }));
    const result = parseV2Judge(raw);
    assert.equal(result.degraded, false, reason);
    assert.equal(result.manualReview, true, reason);
    assert.equal(result.severity, 0, reason);
    assert.equal(result.impact, 'none', reason);
    assert.equal(result.rule, 'OTHER', reason);
    assert.equal(result.reason, reason);
  }
});

test('终审明确待核/不足不能记成普通正常：没有 manualReview 的正常输出为 undefined', () => {
  const normal = parseV2Judge(screenRaw(validJudge({ reason: '确认辱骂群友' })));
  assert.equal(normal.degraded, false);
  assert.equal(normal.manualReview, undefined);
  const pending = parseV2Judge(screenRaw(validJudge({ reason: '证据不足：待人工确认' })));
  assert.equal(pending.manualReview, true);
  assert.match(pending.reason, /证据不足/);
});

test('终审待核不丢已确认风险：视觉不足 + 已确认开盒仍保留 R1/groupRisk/3', () => {
  const raw = screenRaw(validJudge({
    rule: 'R1', severity: 3, impact: 'groupRisk', confidence: 0.95,
    reason: '视觉不足：图片未核实；但已见文字确认可信开盒威胁',
    extraRules: ['R4'],
  }));
  const result = parseV2Judge(raw);
  assert.equal(result.degraded, false);
  assert.equal(result.manualReview, true);
  assert.equal(result.severity, 3);
  assert.equal(result.impact, 'groupRisk');
  assert.equal(result.rule, 'R1');
  assert.deepEqual(result.extraRules, ['R4']);
  assert.equal(result.reason.includes('视觉不足：'), true);
});

test('终审低置信待核风险也不把 severity/impact 清零或丢掉 risk 字段', () => {
  const result = parseV2Judge(screenRaw(validJudge({
    rule: 'R4', severity: 3, impact: 'groupRisk', confidence: 0.5,
    reason: '转发未取全：图片与链接同包无法确认，已见文字为严重猎奇描述',
  })));
  assert.equal(result.degraded, false);
  assert.equal(result.manualReview, true);
  assert.equal(result.severity, 3);
  assert.equal(result.impact, 'groupRisk');
  assert.equal(result.rule, 'R4');
  assert.equal(result.confidence, 0.5);
});

test('终审 reason 中待人工确认/待人工复核/待核/待核实都会触发 manualReview', () => {
  for (const reason of [
    '图片未核实，待人工确认',
    '建议转待人工复核',
    '仍有疑点待核',
    '该说法待核实',
    '证据不足：无法确认',
  ]) {
    const result = parseV2Judge(screenRaw(validJudge({ severity: 0, impact: 'none', rule: 'OTHER', reason })));
    assert.equal(result.manualReview, true, reason);
  }
});

test('终审 行为-后果校验 已修正不自动 manualReview，但其中待核字样仍会触发', () => {
  const fixed = parseV2Judge(screenRaw(validJudge({
    rule: 'R1', severity: 1, impact: 'atmosphere',
    reason: '行为-后果校验：已按明确辱骂改判为 R1 氛围',
  })));
  assert.equal(fixed.degraded, false);
  assert.equal(fixed.manualReview, undefined);
  assert.equal(fixed.severity, 1);
  assert.equal(fixed.rule, 'R1');

  const pending = parseV2Judge(screenRaw(validJudge({
    rule: 'R1', severity: 1, impact: 'atmosphere',
    reason: '行为-后果校验：暂改判 R1，但细节待人工确认',
  })));
  assert.equal(pending.degraded, false);
  assert.equal(pending.manualReview, true);
});

test('终审 无关推广/正常结论 不误触 manualReview', () => {
  const ad = parseV2Judge(screenRaw(validJudge({
    rule: 'OTHER', severity: 1, impact: 'atmosphere', reason: '无关推广：普通商业广告',
  })));
  assert.equal(ad.degraded, false);
  assert.equal(ad.manualReview, undefined);
  const normal = parseV2Judge(screenRaw(validJudge({
    rule: 'R8', severity: 1, impact: 'atmosphere', reason: '无端贬低游戏角色，刻意捧一踩一',
  })));
  assert.equal(normal.manualReview, undefined);
});

test('终审 前置空白的待核前缀仍识别；reason 超长截断后 manualReview 仍保留', () => {
  const spaced = parseV2Judge(screenRaw(validJudge({
    severity: 0, impact: 'none', rule: 'OTHER', reason: '  证据不足：看不出来',
  })));
  assert.equal(spaced.manualReview, true);

  const longPending = parseV2Judge(screenRaw(validJudge({
    severity: 0, impact: 'none', rule: 'OTHER', reason: `证据不足：${'甲'.repeat(260)}`,
  })));
  assert.equal(longPending.degraded, false);
  assert.equal(longPending.manualReview, true);
  assert.equal(longPending.reason.length, 200);

  const lateToken = parseV2Judge(screenRaw(validJudge({
    severity: 0, impact: 'none', rule: 'OTHER',
    reason: `${'甲'.repeat(210)}待人工确认`,
  })));
  assert.equal(lateToken.degraded, false);
  assert.equal(lateToken.manualReview, true);
  assert.equal(lateToken.reason.length, 200);
});

test('终审 待核标记与结构矛盾同时出现时仍降级不处置', () => {
  assertJudgeDegraded(screenRaw(validJudge({
    rule: 'R1', severity: 2, impact: 'groupRisk', reason: '视觉不足：待人工确认',
  })), 'pending + groupRisk/s2 conflict');
});

// ───────────────────────────── 汇总 ─────────────────────────────

if (failed > 0) {
  console.error(`\nv2-parser 合成测试失败：${passed} passed, ${failed} failed`);
  process.exitCode = 1;
} else {
  console.log(`v2-parser 合成测试全部通过：${passed} passed, ${failed} failed`);
}
