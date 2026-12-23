/**
 * 群规 V2 的离线解析器（只读纯函数，不读写配置、样本或网络）。
 *
 * 契约来源（M4.5-离线实验）：
 * - S2.3-C-轻量粗筛-短输出.txt：粗筛只允许 {"risk":false} 或
 *   {risk:true, category, evidence} 三字段；evidence 必须逐字取自待筛选消息。
 * - J2-新群规终审提示词.txt：终审输出字段、V2 有效条款、extraRules 规则、
 *   manualReview 待核语义与行为-后果一致性。
 *
 * 本文件是 V2 专用解析器，与 V1 解析器无关。V2 暂停的 R3/R9/R10/R11/R12
 * 在本题中一律视为非法输入，绝不沿用 V1 对同号条款的放行口径。
 */
import type { JudgeResult, RuleId, ScreenResult, Severity } from './types.ts';

/**
 * V2 唯一允许用于判定/举证的公告条款集合（不含 OTHER，也不含任何暂停编号）。
 * 顺序与规则资产/R1、R2 的表述顺序一致，并冻结以防调用方误改全局白名单。
 */
export const V2_RULES = Object.freeze([
  'REDLINE',
  'R1',
  'R2',
  'R4',
  'R5',
  'R6',
  'R7',
  'R8',
] as const);

const V2_RULE_SET: ReadonlySet<string> = new Set<string>(V2_RULES);
const JUDGE_RULE_SET: ReadonlySet<string> = new Set<string>([
  ...V2_RULES,
  'OTHER',
]);
const IMPACT_VALUES = ['none', 'atmosphere', 'harm', 'groupRisk'] as const;
type V2Impact = (typeof IMPACT_VALUES)[number];
const IMPACT_SET: ReadonlySet<string> = new Set<string>(IMPACT_VALUES);

/** 终审 raw 尾部排障上限；模型输出中的同名字段一律忽略。 */
const RAW_TAIL_LIMIT = 600;
/** J2 的 reason 上限（字符）；超长截断用于显示，不因长度降级。 */
const REASON_LIMIT = 200;
/** J2 说明解析器对 span 的硬上限是 40 字（提示词建议 15 字）。 */
const SPAN_LIMIT = 40;
/** S2.3-C 粗筛 evidence 上限；只有 R2 放宽到 60，不放宽其他校验。 */
const SCREEN_EVIDENCE_LIMIT = 30;
const R2_SCREEN_EVIDENCE_LIMIT = 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rawTail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.length > RAW_TAIL_LIMIT ? raw.slice(-RAW_TAIL_LIMIT) : raw;
}

function screenInvalid(detail: string): ScreenResult {
  // unknown 是「没筛成」，不是 clean；degraded 必须一起置位，调用方不得放行。
  return { verdict: 'unknown', degraded: true, detail };
}

/**
 * 解析 V2 粗筛的一行 JSON，并用待筛选消息做逐字证据闸门。
 *
 * 只有两种非降级结果：
 * - 原文恰为 {"risk":false}（不多不少一个字段） -> clean；
 * - risk=true 且恰含 risk/category/evidence，category 属于 V2_RULES，
 *   evidence 是 text 的逐字子串且长度合规 -> suspicious。
 * 其余任何情况都是 unknown + degraded，不会把非法证据当成 clean 或 suspicious。
 */
export function parseV2Screen(raw: string, text: string): ScreenResult {
  if (typeof raw !== 'string') return screenInvalid('V2粗筛输出不是字符串');
  if (typeof text !== 'string') return screenInvalid('V2粗筛待筛选消息不是字符串');

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return screenInvalid('V2粗筛输出不是合法 JSON');
  }
  if (!isRecord(parsed)) return screenInvalid('V2粗筛输出必须是 JSON 对象');

  const keys = Object.keys(parsed);

  // 粗筛的 risk=false 契约是「只写 {"risk":false}」；夹带任何字段都非法。
  // 特别是 {risk:false, category:"R1", evidence:"..."} 不能当 clean 放行。
  if (parsed.risk === false) {
    if (keys.length === 1 && keys[0] === 'risk') {
      return { verdict: 'clean', degraded: false };
    }
    return screenInvalid('V2粗筛 risk=false 时只能包含 risk 一个字段');
  }
  if (parsed.risk !== true) {
    return screenInvalid('V2粗筛 risk 必须是布尔值');
  }

  // 送审恰好三个字段，不得夹带 score/reason/中文解释等任何其他字段。
  if (
    keys.length !== 3 ||
    !Object.prototype.hasOwnProperty.call(parsed, 'risk') ||
    !Object.prototype.hasOwnProperty.call(parsed, 'category') ||
    !Object.prototype.hasOwnProperty.call(parsed, 'evidence')
  ) {
    return screenInvalid('V2粗筛送审必须恰好包含 risk、category、evidence 三个字段');
  }

  const category = parsed.category;
  if (typeof category !== 'string' || !V2_RULE_SET.has(category)) {
    // R3/R9/R10/R11/R12、OTHER、中文条款名及未知代码全部非法。
    return screenInvalid('V2粗筛 category 不是 V2 有效条款');
  }

  const evidence = parsed.evidence;
  if (typeof evidence !== 'string' || evidence.trim().length === 0) {
    return screenInvalid('V2粗筛 evidence 必须是非空字符串');
  }

  const limit = category === 'R2' ? R2_SCREEN_EVIDENCE_LIMIT : SCREEN_EVIDENCE_LIMIT;
  if ([...evidence].length > limit) {
    // 超限不退化成无证据、不截断后当成功；直接 unknown/degraded。
    return screenInvalid(`V2粗筛 evidence 超过 ${limit} 个字符`);
  }
  if (!text.includes(evidence)) {
    // 逐字闸门：不做空白归一化、大小写折叠、模糊匹配或模型解释回填。
    return screenInvalid('V2粗筛 evidence 不是待筛选消息的逐字子串');
  }

  return {
    verdict: 'suspicious',
    rule: category as RuleId,
    evidence,
    degraded: false,
  };
}

/**
 * 解析失败/结构非法/自相矛盾时的保守终审结果：
 * severity=0、impact=none、rule=OTHER，degraded 且 manualReview，绝不带处罚字段。
 */
function degradedJudge(raw: unknown, why: string): JudgeResult {
  return {
    severity: 0,
    confidence: 0,
    reason: `判定异常：V2 终审输出非法（${why}），已降级不处置`,
    rule: 'OTHER',
    degraded: true,
    impact: 'none',
    extraRules: [],
    manualReview: true,
    raw: rawTail(raw),
  };
}

/**
 * 终审明确说「证据不足/视觉不足/转发未取全/判定异常」或标注待人工/待核时，
 * 不能把它记成普通正常放行。只有这些明确信号才启用 manualReview；
 * 行为-后果校验已修正、无关推广等正常结论不自动启用。
 */
function needsManualReview(reason: string): boolean {
  const head = reason.trimStart();
  for (const marker of ['证据不足', '视觉不足', '转发未取全', '判定异常']) {
    if (head.startsWith(marker)) return true;
  }
  for (const marker of ['待人工确认', '待人工复核', '待人工', '待复核', '待核']) {
    if (reason.includes(marker)) return true;
  }
  return false;
}

/**
 * 解析 V2 终审 JSON。
 *
 * 与 J2 提示词的契约：
 * - 未知额外字段按 J2 行 252 忽略（raw 由系统自行截尾，不信任模型给的 raw）。
 * - severity/confidence 严格校验数值与范围，不取整、不裁剪、不接受字符串数字。
 * - impact 必须合法；非法或缺失直接降级，不留给兜底后继续处罚。
 * - rule 只允许 V2_RULES + OTHER；extraRules 只能是 V2_RULES，去重后保留首次顺序，
 *   不能含主条款/OTHER/暂停编号/非字符串。
 * - span 可缺失；若给必须是字符串，超过 40 字仅显示截断；非字符串降级。
 * - reason 必须是非空字符串，超过 200 字仅显示截断。
 * - 结构性自相矛盾（severity/impact/rule/REDLINE 档位冲突）直接降级。
 * - 合法的待核/不足结论只置 manualReview，不丢掉已经确认的风险字段。
 */
export function parseV2Judge(raw: string): JudgeResult {
  if (typeof raw !== 'string') return degradedJudge(raw, '输出不是字符串');

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return degradedJudge(raw, '不是合法 JSON');
  }
  if (!isRecord(parsed)) return degradedJudge(raw, '输出必须是 JSON 对象');

  // 所有必填字段都先做严格类型/范围校验。JSON 中缺失等同于 undefined，非法。
  const severityValue = parsed.severity;
  if (
    typeof severityValue !== 'number' ||
    !Number.isInteger(severityValue) ||
    severityValue < 0 ||
    severityValue > 3
  ) {
    return degradedJudge(raw, 'severity 必须是 0..3 的整数');
  }
  const severity = severityValue as Severity;

  const confidenceValue = parsed.confidence;
  if (
    typeof confidenceValue !== 'number' ||
    !Number.isFinite(confidenceValue) ||
    confidenceValue < 0 ||
    confidenceValue > 1
  ) {
    return degradedJudge(raw, 'confidence 必须是 0..1 的有限数字');
  }
  const confidence = confidenceValue;

  const impactValue = parsed.impact;
  if (typeof impactValue !== 'string' || !IMPACT_SET.has(impactValue)) {
    return degradedJudge(raw, 'impact 缺失或不在合法枚举中');
  }
  const impact = impactValue as V2Impact;

  const ruleValue = parsed.rule;
  if (typeof ruleValue !== 'string' || !JUDGE_RULE_SET.has(ruleValue)) {
    return degradedJudge(raw, 'rule 缺失或不是 V2 有效条款');
  }
  const rule = ruleValue as RuleId;

  const reasonValue = parsed.reason;
  if (typeof reasonValue !== 'string' || reasonValue.trim().length === 0) {
    return degradedJudge(raw, 'reason 缺失或为空');
  }
  const reason = reasonValue.length > REASON_LIMIT ? reasonValue.slice(0, REASON_LIMIT) : reasonValue;

  const extraValue = parsed.extraRules;
  if (!Array.isArray(extraValue)) {
    return degradedJudge(raw, 'extraRules 缺失或不是数组');
  }
  const extraRules: RuleId[] = [];
  for (const item of extraValue) {
    if (typeof item !== 'string' || !V2_RULE_SET.has(item)) {
      return degradedJudge(raw, 'extraRules 含 V2 无效条款或非字符串');
    }
    if (item === rule) {
      return degradedJudge(raw, 'extraRules 不得包含主条款');
    }
    // 资产要求 extraRules 不重复；模型偶尔重复同一有效条款时归一化去重后接受。
    if (!extraRules.includes(item as RuleId)) extraRules.push(item as RuleId);
  }

  let span: string | undefined;
  if (Object.prototype.hasOwnProperty.call(parsed, 'span')) {
    const spanValue = parsed.span;
    if (typeof spanValue !== 'string') {
      return degradedJudge(raw, 'span 若提供必须是字符串');
    }
    span = spanValue.length > SPAN_LIMIT ? spanValue.slice(0, SPAN_LIMIT) : spanValue;
  }

  // ---- 行为-后果-强度结构一致性校验（只校验输出字段间可确定的硬约束） ----
  if (severity === 0) {
    if (impact !== 'none') {
      return degradedJudge(raw, 'severity=0 与 impact 非 none 矛盾');
    }
    if (rule !== 'OTHER') {
      return degradedJudge(raw, 'severity=0 时 rule 必须是 OTHER');
    }
    if (extraRules.length > 0) {
      return degradedJudge(raw, 'severity=0 时 extraRules 必须为空');
    }
  } else {
    if (impact === 'none') {
      return degradedJudge(raw, 'severity>0 与 impact=none 矛盾');
    }
  }

  if (impact === 'groupRisk' && severity !== 3) {
    return degradedJudge(raw, 'impact=groupRisk 必须同时 severity=3');
  }
  if (impact === 'harm' && severity < 2) {
    return degradedJudge(raw, 'impact=harm 与 severity<2 矛盾');
  }
  if (severity > 0 && rule === 'OTHER' && impact !== 'atmosphere') {
    return degradedJudge(raw, 'rule=OTHER 的正向判定只能是 impact=atmosphere');
  }
  const independentRedline = extraRules.includes('REDLINE');
  if (!independentRedline && (rule === 'R7' || rule === 'R8') && impact !== 'atmosphere') {
    return degradedJudge(raw, `${rule} 的后果只能是 atmosphere`);
  }
  if (!independentRedline && (rule === 'R5' || rule === 'R6') && impact === 'groupRisk') {
    return degradedJudge(raw, `${rule} 不得直接判 groupRisk`);
  }
  if (
    (rule === 'REDLINE' || extraRules.includes('REDLINE')) &&
    (impact !== 'groupRisk' || severity !== 3)
  ) {
    // 平台红线独立成立时与固定炸群同级：groupRisk + severity 3。
    return degradedJudge(raw, 'REDLINE 必须同时 impact=groupRisk、severity=3');
  }

  const result: JudgeResult = {
    severity,
    confidence,
    reason,
    rule,
    degraded: false,
    impact,
    extraRules,
    raw: rawTail(raw),
  };
  if (span !== undefined) result.span = span;
  // 终审明确待核/不足必须保留；正常输出不主动设置该可选字段。
  if (needsManualReview(reasonValue)) result.manualReview = true;
  return result;
}
