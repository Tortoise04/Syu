/**
 * M4.4 离线评测核心（2026-12-14，方案 §28.2）。
 *
 * 只被 scripts/eval-offline.mjs 与合成测试 import，运行时不依赖。
 * 这里没有动作、通知、QQ、生产状态文件读写；完整管线只复用纯的 handleMessage。
 * 数据集与明细含原文/身份信息，CLI 写文件前必须通过 assertSafeOutputPath。
 */
import path from 'node:path';
import type { GuardConfig } from './config.ts';
import { parseVerdict } from './decisions.ts';
import { DEFAULT_POLICY, impactOf, shouldNotify, type PolicyConfig, type ResolvedPolicy } from './guard/level.ts';
import { handleMessage, notifyPasses, type PipelineDeps } from './guard/pipeline.ts';
import { extractMessage, isCasualCaoTalk, isExempt, isOnlyExemptPhrase, RingBuffer, scan } from './guard/rules.ts';
import { SYSTEM_PROMPT } from './guard/screen.ts';
import { buildSystemPrompt } from './guard/judge.ts';
import { fingerprint } from './guard/runtime.ts';
import type { SampleRates } from './guard/sample.ts';
import { DEFAULT_SAMPLE_RATES } from './guard/sample.ts';
import type {
  Channel,
  ContextItem,
  Impact,
  JudgeInput,
  JudgeResult,
  RuleId,
  ScreenResult,
  ScreenVerdict,
  Severity,
} from './guard/types.ts';
import type { MessageEvent, MessageSegment } from './onebot/types.ts';

export const EVAL_SCHEMA = 1;

export type EvalStage = 'screen' | 'judge' | 'pipeline';

export type TextCoverage = 'full' | 'summary' | 'missing';
export type ContextCoverage = 'full' | 'partial' | 'missing' | 'not_applicable';
export type ImageCoverage = 'none' | 'refs_only' | 'available' | 'partial' | 'unknown';

export interface EvalCoverageInput {
  text?: TextCoverage;
  context?: ContextCoverage;
  images?: ImageCoverage;
}

export interface EvalCoverage {
  text: TextCoverage;
  context: ContextCoverage;
  images: ImageCoverage;
  /** 原文/上下文/图片转发都足以等价重放 */
  equivalent: boolean;
  /** equivalent 且人工没有标“证据不足” */
  sufficient: boolean;
  reasons: string[];
}

export interface EvalLabelsInput {
  rulesVersion?: string;
  shouldSend?: boolean;
  rule?: string;
  extraRules?: string[];
  impact?: string;
  severity?: number;
  shouldNotify?: boolean;
  evidenceSufficient?: boolean;
  /** 旧标注口径的别名：none/atmosphere/harm/groupRisk 或 无违规/氛围/伤人/炸群 */
  verdict?: string;
  note?: string;
  source?: string;
}

export interface NormalizedLabels {
  rulesVersion?: string;
  shouldSend?: boolean;
  rule?: string;
  extraRules?: string[];
  impact?: Impact;
  severity?: number;
  shouldNotify?: boolean;
  evidenceSufficient?: boolean;
  note: string;
  source: string;
}

export interface EvalRecorded {
  screen?: ScreenResult;
  gated?: ScreenResult;
  judge?: JudgeResult;
}

export interface EvalOcrFixture {
  texts: string[];
  engine: string;
  ms: number;
  degraded: boolean;
  detail?: string;
}

export interface EvalFixtures {
  ocr?: EvalOcrFixture;
  forward?: Record<string, unknown>;
}

export interface EvalDatasetItem {
  id: string;
  source: string;
  stratum: string;
  weight: number;
  event: MessageEvent;
  /** 目标之前的历史消息（不含目标） */
  context: ContextItem[];
  labels: NormalizedLabels;
  coverage: EvalCoverage;
  recorded: EvalRecorded;
  fixtures: EvalFixtures;
  channel?: Channel;
  /** 事件解析出来的目标文本（含占位符） */
  text: string;
  meta: Record<string, unknown>;
}

export interface EvalBudget {
  daily: number;
  perGroup: number;
  groupDaily: Record<string, number>;
}

export interface EvalThresholds {
  redline: number;
  normal: number;
  remind: number;
}

export interface EvalProfile {
  name?: string;
  rulesVersion?: string;
  rulesText?: string;
  screen?: {
    prompt?: string;
    contextLimit?: number;
    output?: 'full' | 'short';
    think?: boolean;
    gatedThink?: boolean;
  };
  judge?: { prompt?: string };
  sample?: Partial<SampleRates>;
  budget?: Partial<EvalBudget>;
  thresholds?: Partial<EvalThresholds>;
  caps?: Record<string, number>;
  policy?: PolicyConfig;
}

export interface ResolvedEvalProfile {
  name: string;
  rulesVersion: string;
  rulesText: string;
  screen: {
    prompt: string;
    contextLimit: number;
    output: 'full' | 'short';
    think: boolean;
    gatedThink: boolean;
  };
  judge: { prompt?: string };
  sample: SampleRates;
  budget: EvalBudget;
  thresholds: EvalThresholds;
  caps: Record<string, number>;
  policy: ResolvedPolicy;
}

export interface EvalProfileDigest {
  name: string;
  rulesVersion: string;
  fingerprint: string;
  rulesTextHash: string;
  screenPromptHash: string;
  judgePromptHash: string;
  judgePromptOverridden: boolean;
}

export interface EvalTruth {
  shouldSend?: boolean;
  impact?: Impact;
  notify?: boolean;
  notifyDerived: boolean;
  rule?: string;
  rulesVersion?: string;
}

export type PredictedImpact = Impact | 'skipped' | 'degraded';

export interface EvalPrediction {
  path: string;
  skipReason?: string;
  cutStage: string;
  screenCalled: boolean;
  screen?: ScreenResult;
  screenVerdict?: ScreenVerdict;
  screenDegraded: boolean;
  judgeCalled: boolean;
  judge?: JudgeResult;
  judgeDegraded: boolean;
  budgetBlocked: boolean;
  sampled?: boolean;
  finalRule?: RuleId;
  finalSeverity?: Severity;
  finalConfidence?: number;
  finalImpact?: PredictedImpact;
  finalImpactSource?: string;
  finalAction?: string;
  finalChannel?: Channel;
  wouldNotify: boolean;
  predictedShouldSend?: boolean;
  /** 变化对比用：pipeline/screen 是否送审，judge 是否判到非 none */
  flagged: boolean;
  degraded: boolean;
  reason?: string;
}

export interface EvalRow {
  id: string;
  stage: EvalStage;
  source: string;
  stratum: string;
  weight: number;
  text: string;
  labels: NormalizedLabels;
  truth: EvalTruth;
  coverage: EvalCoverage;
  predicted: EvalPrediction;
  meta: Record<string, unknown>;
}

export interface EvalScreenCall {
  text: string;
  context: string[];
  think: boolean;
  timeoutMs?: number;
}

export interface EvalAdapters {
  screen(item: EvalDatasetItem, call: EvalScreenCall): Promise<ScreenResult>;
  judge(item: EvalDatasetItem, input: JudgeInput): Promise<JudgeResult>;
}

export interface RunEvaluationOptions {
  stage: EvalStage;
  profile: ResolvedEvalProfile;
  config: GuardConfig;
  adapters: EvalAdapters;
}

export interface SendCounts {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
}

export interface NotifyMetrics {
  truthKnown: number;
  derivedTruth: number;
  falseTruth: number;
  falsePositive: number;
  ratePct: number | null;
  missed: number;
  missedRatePct: number | null;
}

export interface EvalMetrics {
  stage: EvalStage;
  rows: number;
  weightTotal: number;
  labels: {
    shouldSend: number;
    impact: number;
    shouldNotify: number;
    notifyDerived: number;
    rule: number;
  };
  coverage: {
    complete: number;
    insufficient: number;
    byText: Record<string, number>;
    byContext: Record<string, number>;
    byImages: Record<string, number>;
    labelEvidenceInsufficient: number;
  };
  shouldSend: {
    raw: SendCounts;
    weighted: SendCounts;
    missedRatePct: number | null;
    extraRatePct: number | null;
    wastedPerThousand: number | null;
    cutStages: Record<string, number>;
  } | null;
  impact: {
    confusion: Record<string, Record<string, number>>;
    groupRisk: {
      n: number;
      reachedJudge: number;
      correct: number;
      notified: number;
      missed: number;
      degraded: number;
      reachedJudgePct: number | null;
      correctPct: number | null;
      notifiedPct: number | null;
      missedPct: number | null;
    };
    harm: { n: number; correct: number; recallPct: number | null };
    notify: NotifyMetrics;
  } | null;
  judge: { called: number; degraded: number; degradedPct: number | null };
  screen: {
    called: number;
    clean: number;
    suspicious: number;
    unknown: number;
    degraded: number;
  };
  budgetBlocked: number;
  sampling: { notSampled: number; byVerdict: Record<string, number> };
  paths: Record<string, number>;
  cutStages: Record<string, number>;
  failures: {
    screenDegraded: number;
    screenUnknown: number;
    judgeDegraded: number;
    skipped: number;
    mediaOnly: number;
    recordOnly: number;
  };
}

export interface EvalDiffRow {
  id: string;
  text: string;
  direction: 'suspiciousToPass' | 'passToSuspicious';
  cause: '规则变更' | '纠错' | '新漏检' | '新误报' | '证据不足' | '未分类';
  baseline: { flagged: boolean; cutStage: string; finalImpact?: string; finalRule?: string };
  current: { flagged: boolean; cutStage: string; finalImpact?: string; finalRule?: string };
  truth: EvalTruth;
}

export interface EvalDiff {
  stage: EvalStage;
  baselineProfile: { name?: string; rulesVersion?: string; fingerprint?: string };
  currentProfile: { name?: string; rulesVersion?: string; fingerprint?: string };
  common: number;
  onlyBaseline: number;
  onlyCurrent: number;
  profileChanged: { rulesVersion: boolean; fingerprint: boolean };
  suspiciousToPass: EvalDiffRow[];
  passToSuspicious: EvalDiffRow[];
}

export interface EvalReportMeta {
  profile?: { name?: string; rulesVersion?: string; fingerprint?: string };
  [key: string]: unknown;
}

export interface EvalReportLike {
  schema?: number;
  stage: EvalStage;
  meta?: EvalReportMeta;
  rows: EvalRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function reqString(value: unknown, where: string): string {
  if (typeof value !== 'string') throw new Error(`${where} 必须是字符串`);
  return value;
}

function optString(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${where} 必须是字符串`);
  return value;
}

function reqNumber(value: unknown, where: string): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) throw new Error(`${where} 必须是数字`);
  return n;
}

function reqInt(value: unknown, where: string): number {
  const n = reqNumber(value, where);
  if (!Number.isInteger(n)) throw new Error(`${where} 必须是整数`);
  return n;
}

function optBool(value: unknown, where: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${where} 必须是布尔值`);
  return value;
}

function optNumber(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  return reqNumber(value, where);
}

function normalizeEvent(raw: unknown, line: number): MessageEvent {
  if (!isRecord(raw)) throw new Error(`第 ${line} 行 event 必须是对象`);
  const where = `第 ${line} 行 event`;
  const messageRaw = raw['message'] ?? raw['raw_message'];
  if (messageRaw === undefined) throw new Error(`${where} 缺少 message（或 raw_message）`);
  let message: string | MessageSegment[];
  if (typeof messageRaw === 'string') {
    message = messageRaw;
  } else if (Array.isArray(messageRaw)) {
    message = messageRaw.map((seg) => {
      if (!isRecord(seg)) throw new Error(`${where} message 段必须是对象`);
      return {
        type: reqString(seg['type'], `${where} message 段的 type`),
        data: isRecord(seg['data']) ? seg['data'] : {},
      };
    });
  } else {
    throw new Error(`${where} message 必须是字符串或段数组`);
  }
  const userId = reqInt(raw['user_id'], `${where} user_id`);
  const senderRaw = isRecord(raw['sender']) ? raw['sender'] : {};
  const sender: MessageEvent['sender'] = {
    user_id: senderRaw['user_id'] === undefined ? userId : reqInt(senderRaw['user_id'], `${where} sender.user_id`),
    nickname:
      typeof senderRaw['nickname'] === 'string'
        ? senderRaw['nickname']
        : typeof raw['nickname'] === 'string'
          ? raw['nickname']
          : String(userId),
  };
  if (typeof senderRaw['card'] === 'string') sender.card = senderRaw['card'];
  if (typeof senderRaw['role'] === 'string') sender.role = senderRaw['role'];

  const event: MessageEvent = {
    post_type: 'message',
    message_type: raw['message_type'] === 'private' ? 'private' : 'group',
    time: reqInt(raw['time'], `${where} time`),
    self_id: raw['self_id'] === undefined ? 0 : reqInt(raw['self_id'], `${where} self_id`),
    message_id: reqInt(raw['message_id'], `${where} message_id`),
    user_id: userId,
    message,
    sender,
  };
  if (raw['group_id'] !== undefined) event.group_id = reqInt(raw['group_id'], `${where} group_id`);
  const rawMessage = typeof raw['raw_message'] === 'string' ? raw['raw_message'] : typeof message === 'string' ? message : undefined;
  if (rawMessage !== undefined) event.raw_message = rawMessage;
  return event;
}

function normalizeContextItem(raw: unknown, line: number, index: number): ContextItem {
  if (!isRecord(raw)) throw new Error(`第 ${line} 行 context[${index}] 必须是对象`);
  const where = `第 ${line} 行 context[${index}]`;
  const messageIdRaw = raw['messageId'] ?? raw['message_id'];
  const userIdRaw = raw['userId'] ?? raw['user_id'];
  const messageId = reqInt(messageIdRaw, `${where} messageId`);
  const userId = reqInt(userIdRaw, `${where} userId`);
  const text = reqString(raw['text'], `${where} text`);
  const imagesRaw = raw['images'];
  if (imagesRaw !== undefined && !Array.isArray(imagesRaw)) throw new Error(`${where} images 必须是数组`);
  const images = Array.isArray(imagesRaw) ? imagesRaw.map((v, i) => reqString(v, `${where} images[${i}]`)) : [];
  const item: ContextItem = {
    messageId,
    userId,
    nickname: typeof raw['nickname'] === 'string' ? raw['nickname'] : String(userId),
    time: reqInt(raw['time'], `${where} time`),
    text,
    images,
    isTarget: false,
  };
  if (raw['ocrText'] !== undefined) item.ocrText = reqString(raw['ocrText'], `${where} ocrText`);
  const forwardRaw = raw['forwardIds'];
  if (forwardRaw !== undefined) {
    if (!Array.isArray(forwardRaw)) throw new Error(`${where} forwardIds 必须是数组`);
    item.forwardIds = forwardRaw.map((v, i) => reqString(v, `${where} forwardIds[${i}]`));
  }
  return item;
}

function normalizeLabels(raw: unknown, line: number): NormalizedLabels {
  if (raw === undefined || raw === null) return { note: '', source: '' };
  if (!isRecord(raw)) throw new Error(`第 ${line} 行 labels 必须是对象`);
  const where = `第 ${line} 行 labels`;
  const impactRaw = raw['impact'] ?? raw['verdict'];
  let impact: Impact | undefined;
  if (impactRaw !== undefined && impactRaw !== null) {
    if (typeof impactRaw !== 'string') throw new Error(`${where} impact/verdict 必须是字符串`);
    if (impactRaw.trim() !== '') {
      const parsed = parseVerdict(impactRaw);
      if (parsed === null) throw new Error(`${where} 不认识的人工结论：${impactRaw}`);
      impact = parsed;
    }
  }
  const severityRaw = raw['severity'];
  let severity: number | undefined;
  if (severityRaw !== undefined && severityRaw !== null) {
    severity = reqInt(severityRaw, `${where} severity`);
    if (severity < 0 || severity > 3) throw new Error(`${where} severity 只能在 0..3`);
  }
  const extraRaw = raw['extraRules'];
  if (extraRaw !== undefined && !Array.isArray(extraRaw)) throw new Error(`${where} extraRules 必须是数组`);
  const extraRules = Array.isArray(extraRaw)
    ? extraRaw.map((v, i) => reqString(v, `${where} extraRules[${i}]`))
    : undefined;
  const shouldSend = optBool(raw['shouldSend'], `${where} shouldSend`);
  const shouldNotify = optBool(raw['shouldNotify'], `${where} shouldNotify`);
  const evidenceSufficient = optBool(raw['evidenceSufficient'], `${where} evidenceSufficient`);
  const rule = optString(raw['rule'], `${where} rule`);
  const rulesVersion = optString(raw['rulesVersion'], `${where} rulesVersion`);

  const out: NormalizedLabels = {
    note: typeof raw['note'] === 'string' ? raw['note'] : '',
    source: typeof raw['source'] === 'string' ? raw['source'] : '',
  };
  if (rulesVersion !== undefined) out.rulesVersion = rulesVersion;
  if (shouldSend !== undefined) out.shouldSend = shouldSend;
  if (rule !== undefined) out.rule = rule;
  if (extraRules !== undefined) out.extraRules = extraRules;
  if (impact !== undefined) out.impact = impact;
  if (severity !== undefined) out.severity = severity;
  if (shouldNotify !== undefined) out.shouldNotify = shouldNotify;
  if (evidenceSufficient !== undefined) out.evidenceSufficient = evidenceSufficient;
  return out;
}

function normalizeCoverageInput(raw: unknown, line: number): EvalCoverageInput {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new Error(`第 ${line} 行 coverage 必须是对象`);
  const textValues = new Set(['full', 'summary', 'missing']);
  const contextValues = new Set(['full', 'partial', 'missing', 'not_applicable']);
  const imageValues = new Set(['none', 'refs_only', 'available', 'partial', 'unknown']);
  const out: EvalCoverageInput = {};
  if (raw['text'] !== undefined) {
    if (typeof raw['text'] !== 'string' || !textValues.has(raw['text'])) {
      throw new Error(`第 ${line} 行 coverage.text 非法：${String(raw['text'])}`);
    }
    out.text = raw['text'] as TextCoverage;
  }
  if (raw['context'] !== undefined) {
    if (typeof raw['context'] !== 'string' || !contextValues.has(raw['context'])) {
      throw new Error(`第 ${line} 行 coverage.context 非法：${String(raw['context'])}`);
    }
    out.context = raw['context'] as ContextCoverage;
  }
  if (raw['images'] !== undefined) {
    if (typeof raw['images'] !== 'string' || !imageValues.has(raw['images'])) {
      throw new Error(`第 ${line} 行 coverage.images 非法：${String(raw['images'])}`);
    }
    out.images = raw['images'] as ImageCoverage;
  }
  return out;
}

function normalizeScreenResult(raw: unknown, where: string): ScreenResult {
  if (!isRecord(raw)) throw new Error(`${where} 必须是对象`);
  const verdict = raw['verdict'];
  if (verdict !== 'clean' && verdict !== 'suspicious' && verdict !== 'unknown') {
    throw new Error(`${where}.verdict 非法：${String(verdict)}`);
  }
  if (typeof raw['degraded'] !== 'boolean') throw new Error(`${where}.degraded 必须是布尔值`);
  const out: ScreenResult = { verdict, degraded: raw['degraded'] };
  if (typeof raw['rule'] === 'string') out.rule = raw['rule'] as RuleId;
  const score = optNumber(raw['score'], `${where}.score`);
  if (score !== undefined) out.score = score;
  const detail = optString(raw['detail'], `${where}.detail`);
  if (detail !== undefined) out.detail = detail;
  const evidence = optString(raw['evidence'], `${where}.evidence`);
  if (evidence !== undefined) out.evidence = evidence;
  const reason = optString(raw['reason'], `${where}.reason`);
  if (reason !== undefined) out.reason = reason;
  return out;
}

function normalizeJudgeResult(raw: unknown, where: string): JudgeResult {
  if (!isRecord(raw)) throw new Error(`${where} 必须是对象`);
  if (typeof raw['degraded'] !== 'boolean') throw new Error(`${where}.degraded 必须是布尔值`);
  const severity = reqInt(raw['severity'], `${where}.severity`);
  if (severity < 0 || severity > 3) throw new Error(`${where}.severity 只能在 0..3`);
  const confidence = reqNumber(raw['confidence'], `${where}.confidence`);
  if (confidence < 0 || confidence > 1) throw new Error(`${where}.confidence 只能在 0..1`);
  const rule = reqString(raw['rule'], `${where}.rule`);
  const reason = typeof raw['reason'] === 'string' ? raw['reason'] : '';
  const out: JudgeResult = {
    severity: severity as Severity,
    confidence,
    reason,
    rule: rule as RuleId,
    degraded: raw['degraded'],
  };
  if (Array.isArray(raw['extraRules'])) {
    out.extraRules = raw['extraRules']
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v as RuleId);
  }
  if (typeof raw['span'] === 'string') out.span = raw['span'];
  if (typeof raw['raw'] === 'string') out.raw = raw['raw'];
  if (raw['impact'] !== undefined) {
    if (typeof raw['impact'] !== 'string') throw new Error(`${where}.impact 必须是字符串`);
    const values = new Set(['none', 'atmosphere', 'harm', 'groupRisk']);
    if (values.has(raw['impact'])) out.impact = raw['impact'] as Impact;
  }
  return out;
}

function normalizeRecorded(raw: unknown, line: number): EvalRecorded {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new Error(`第 ${line} 行 recorded 必须是对象`);
  const out: EvalRecorded = {};
  if (raw['screen'] !== undefined) out.screen = normalizeScreenResult(raw['screen'], `第 ${line} 行 recorded.screen`);
  if (raw['gated'] !== undefined) out.gated = normalizeScreenResult(raw['gated'], `第 ${line} 行 recorded.gated`);
  if (raw['judge'] !== undefined) out.judge = normalizeJudgeResult(raw['judge'], `第 ${line} 行 recorded.judge`);
  return out;
}

function normalizeFixtures(raw: unknown, line: number): EvalFixtures {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new Error(`第 ${line} 行 fixtures 必须是对象`);
  const out: EvalFixtures = {};
  if (raw['ocr'] !== undefined) {
    const ocr = raw['ocr'];
    if (!isRecord(ocr)) throw new Error(`第 ${line} 行 fixtures.ocr 必须是对象`);
    if (!Array.isArray(ocr['texts']) || !ocr['texts'].every((v) => typeof v === 'string')) {
      throw new Error(`第 ${line} 行 fixtures.ocr.texts 必须是字符串数组`);
    }
    if (typeof ocr['engine'] !== 'string') throw new Error(`第 ${line} 行 fixtures.ocr.engine 必须是字符串`);
    if (typeof ocr['ms'] !== 'number' || !Number.isFinite(ocr['ms'])) {
      throw new Error(`第 ${line} 行 fixtures.ocr.ms 必须是数字`);
    }
    if (typeof ocr['degraded'] !== 'boolean') throw new Error(`第 ${line} 行 fixtures.ocr.degraded 必须是布尔值`);
    const fixture: EvalOcrFixture = {
      texts: [...(ocr['texts'] as string[])],
      engine: ocr['engine'],
      ms: ocr['ms'],
      degraded: ocr['degraded'],
    };
    if (typeof ocr['detail'] === 'string') fixture.detail = ocr['detail'];
    out.ocr = fixture;
  }
  if (raw['forward'] !== undefined) {
    if (!isRecord(raw['forward'])) throw new Error(`第 ${line} 行 fixtures.forward 必须是对象`);
    out.forward = { ...raw['forward'] };
  }
  return out;
}

function resolveCoverage(args: {
  input: EvalCoverageInput;
  labels: NormalizedLabels;
  contextProvided: boolean;
  context: ContextItem[];
  replyId?: number;
  media: boolean;
}): EvalCoverage {
  const text = args.input.text ?? 'full';
  let context = args.input.context ?? (args.contextProvided ? 'full' : 'missing');
  if (
    args.input.context === undefined &&
    context === 'full' &&
    args.replyId !== undefined &&
    !args.context.some((it) => it.messageId === args.replyId)
  ) {
    context = 'partial';
  }
  const images = args.input.images ?? (args.media ? 'refs_only' : 'none');
  const reasons: string[] = [];
  if (text === 'summary') reasons.push('原文只有摘要（非全文）');
  if (text === 'missing') reasons.push('缺少原文');
  if (context === 'partial') reasons.push('上下文不完整');
  if (context === 'missing') reasons.push('缺少上下文');
  if (images === 'refs_only' || images === 'partial' || images === 'unknown') reasons.push('图片或转发内容未核实');
  if (args.labels.evidenceSufficient === false) reasons.push('人工标注称证据不足');
  const equivalent =
    text === 'full' &&
    (context === 'full' || context === 'not_applicable') &&
    (images === 'none' || images === 'available');
  return {
    text,
    context,
    images,
    equivalent,
    sufficient: equivalent && args.labels.evidenceSufficient !== false,
    reasons,
  };
}

/** 解析并校验离线评测数据集 JSONL。出错带行号，不做静默跳过。 */
export function parseEvalDataset(text: string): EvalDatasetItem[] {
  const items: EvalDatasetItem[] = [];
  const ids = new Set<string>();
  const lines = text.split(/\r?\n/);
  const channels = new Set(['keyword', 'link', 'screen', 'gated', 'report', 'sample']);
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i].trim();
    if (lineText === '') continue;
    const line = i + 1;
    let raw: unknown;
    try {
      raw = JSON.parse(lineText);
    } catch (err) {
      throw new Error(`第 ${line} 行不是合法 JSON：${errText(err)}`);
    }
    if (!isRecord(raw)) throw new Error(`第 ${line} 行必须是 JSON 对象`);
    if (raw['schema'] !== undefined && raw['schema'] !== EVAL_SCHEMA) {
      throw new Error(`第 ${line} 行 schema=${String(raw['schema'])}，本工具只认 ${EVAL_SCHEMA}`);
    }
    const idRaw = raw['id'];
    if (typeof idRaw !== 'string' || idRaw.trim() === '') throw new Error(`第 ${line} 行缺少非空 id`);
    const id = idRaw.trim();
    if (ids.has(id)) throw new Error(`第 ${line} 行 id 重复：${id}`);
    const event = normalizeEvent(raw['event'], line);
    const contextProvided = raw['context'] !== undefined;
    if (contextProvided && !Array.isArray(raw['context'])) throw new Error(`第 ${line} 行 context 必须是数组`);
    const context = Array.isArray(raw['context'])
      ? raw['context'].map((v, j) => normalizeContextItem(v, line, j))
      : [];
    if (context.some((it) => it.messageId === event.message_id)) {
      throw new Error(`第 ${line} 行 context 不应包含目标消息 ${event.message_id}`);
    }
    const labels = normalizeLabels(raw['labels'], line);
    const coverageInput = normalizeCoverageInput(raw['coverage'], line);
    const recorded = normalizeRecorded(raw['recorded'], line);
    const fixtures = normalizeFixtures(raw['fixtures'], line);

    let weight = 1;
    if (raw['weight'] !== undefined) {
      const w = reqNumber(raw['weight'], `第 ${line} 行 weight`);
      if (w <= 0) throw new Error(`第 ${line} 行 weight 必须大于 0`);
      weight = w;
    }
    const source = typeof raw['source'] === 'string' && raw['source'].trim() !== '' ? raw['source'].trim() : 'unknown';
    const stratum = typeof raw['stratum'] === 'string' && raw['stratum'].trim() !== '' ? raw['stratum'].trim() : 'unknown';
    let channel: Channel | undefined;
    if (raw['channel'] !== undefined) {
      if (typeof raw['channel'] !== 'string' || !channels.has(raw['channel'])) {
        throw new Error(`第 ${line} 行 channel 非法：${String(raw['channel'])}`);
      }
      channel = raw['channel'] as Channel;
    }
    const parsed = extractMessage(event.message, event.raw_message);
    const media = parsed.images.length > 0 || parsed.forwardIds.length > 0;
    const coverage = resolveCoverage({
      input: coverageInput,
      labels,
      contextProvided,
      context,
      replyId: parsed.replyId,
      media,
    });
    const meta = isRecord(raw['meta']) ? { ...raw['meta'] } : {};
    const item: EvalDatasetItem = {
      id,
      source,
      stratum,
      weight,
      event,
      context,
      labels,
      coverage,
      recorded,
      fixtures,
      text: parsed.text,
      meta,
    };
    if (channel !== undefined) item.channel = channel;
    items.push(item);
    ids.add(id);
  }
  return items;
}

export function resolveProfile(cfg: GuardConfig, raw?: EvalProfile): ResolvedEvalProfile {
  const baseSample = cfg.judge.sample ?? DEFAULT_SAMPLE_RATES;
  const sample: SampleRates = raw?.sample === undefined ? baseSample : { ...baseSample, ...raw.sample };
  const baseThresholds = cfg.guard.thresholds;
  const thresholds: EvalThresholds = {
    redline: raw?.thresholds?.redline ?? baseThresholds.redline,
    normal: raw?.thresholds?.normal ?? baseThresholds.normal,
    remind: raw?.thresholds?.remind ?? baseThresholds.remind ?? 0.6,
  };
  const baseBudget = cfg.guard.budget;
  const budget: EvalBudget = {
    daily: raw?.budget?.daily ?? baseBudget.daily,
    perGroup: raw?.budget?.perGroup ?? baseBudget.perGroup,
    groupDaily: raw?.budget?.groupDaily ?? { ...baseBudget.groupDaily },
  };
  const basePolicy = cfg.guard.policy ?? DEFAULT_POLICY;
  const policy: ResolvedPolicy = {
    groupRisk: raw?.policy?.groupRisk ?? basePolicy.groupRisk ?? DEFAULT_POLICY.groupRisk,
    harm: raw?.policy?.harm ?? basePolicy.harm ?? DEFAULT_POLICY.harm,
    atmosphere: raw?.policy?.atmosphere ?? basePolicy.atmosphere ?? DEFAULT_POLICY.atmosphere,
  };
  const screenRaw = raw?.screen ?? {};
  const contextLimit = screenRaw.contextLimit ?? 10;
  if (!Number.isInteger(contextLimit) || contextLimit < 0) {
    throw new Error(`评测 profile screen.contextLimit 必须是非负整数，收到 ${String(contextLimit)}`);
  }
  if (screenRaw.output !== undefined && screenRaw.output !== 'full' && screenRaw.output !== 'short') {
    throw new Error(`评测 profile screen.output 只能是 full 或 short，收到 ${String(screenRaw.output)}`);
  }
  const profile: ResolvedEvalProfile = {
    name: raw?.name ?? 'v1-baseline',
    rulesVersion: raw?.rulesVersion ?? 'v1',
    rulesText: raw?.rulesText ?? cfg.guard.rulesText,
    screen: {
      prompt: screenRaw.prompt ?? SYSTEM_PROMPT,
      contextLimit,
      output: screenRaw.output === 'short' ? 'short' : 'full',
      think: screenRaw.think ?? false,
      gatedThink: screenRaw.gatedThink ?? true,
    },
    judge: {},
    sample,
    budget,
    thresholds,
    caps: raw?.caps ?? cfg.guard.caps,
    policy,
  };
  if (raw?.judge?.prompt !== undefined) profile.judge.prompt = raw.judge.prompt;
  return profile;
}

export function profileDigest(profile: ResolvedEvalProfile): EvalProfileDigest {
  const judgePrompt = profile.judge.prompt ?? buildSystemPrompt(profile.rulesText);
  return {
    name: profile.name,
    rulesVersion: profile.rulesVersion,
    fingerprint: fingerprint({
      rulesText: profile.rulesText,
      screen: {
        prompt: profile.screen.prompt,
        contextLimit: profile.screen.contextLimit,
        output: profile.screen.output,
        think: profile.screen.think,
        gatedThink: profile.screen.gatedThink,
      },
      judgePrompt,
      sample: profile.sample,
      budget: profile.budget,
      thresholds: profile.thresholds,
      caps: profile.caps,
      policy: profile.policy,
    }),
    rulesTextHash: fingerprint(profile.rulesText),
    screenPromptHash: fingerprint(profile.screen.prompt),
    judgePromptHash: fingerprint(judgePrompt),
    judgePromptOverridden: profile.judge.prompt !== undefined,
  };
}

function truthOf(labels: NormalizedLabels, policy: ResolvedPolicy): EvalTruth {
  let notify = labels.shouldNotify;
  let notifyDerived = false;
  if (notify === undefined && labels.impact !== undefined) {
    const impact = labels.impact;
    notify = impact !== 'none' && policy[impact].notify === 'instant';
    notifyDerived = true;
  }
  const truth: EvalTruth = { notifyDerived };
  if (labels.shouldSend !== undefined) truth.shouldSend = labels.shouldSend;
  if (labels.impact !== undefined) truth.impact = labels.impact;
  if (notify !== undefined) truth.notify = notify;
  if (labels.rule !== undefined) truth.rule = labels.rule;
  if (labels.rulesVersion !== undefined) truth.rulesVersion = labels.rulesVersion;
  return truth;
}

function nicknameOf(ev: MessageEvent): string {
  const card = ev.sender?.card;
  if (typeof card === 'string' && card.trim() !== '') return card.trim();
  const nick = ev.sender?.nickname;
  if (typeof nick === 'string' && nick.trim() !== '') return nick.trim();
  return String(ev.user_id);
}

function targetContextOf(ev: MessageEvent): ContextItem {
  const parsed = extractMessage(ev.message, ev.raw_message);
  const item: ContextItem = {
    messageId: ev.message_id,
    userId: ev.user_id,
    nickname: nicknameOf(ev),
    time: ev.time,
    text: parsed.text,
    images: parsed.images,
    forwardIds: parsed.forwardIds,
    isTarget: true,
  };
  return item;
}

function priorRing(item: EvalDatasetItem): RingBuffer {
  const ring = new RingBuffer(30);
  for (const c of item.context) ring.push({ ...c, images: [...c.images], isTarget: false });
  return ring;
}

function ringWithTarget(item: EvalDatasetItem): RingBuffer {
  const ring = priorRing(item);
  ring.push(targetContextOf(item.event));
  return ring;
}

/** 与 pipeline.scanTextFor 同口径：目标正文 + 被引用原文（引用在环里时） */
function scanTextOf(item: EvalDatasetItem, ring: RingBuffer): string {
  const parsed = extractMessage(item.event.message, item.event.raw_message);
  if (parsed.replyId === undefined) return parsed.text;
  const quoted = ring.around(parsed.replyId, 0, 0);
  if (quoted.length === 0) return parsed.text;
  const parts: string[] = [];
  if (parsed.text.length > 0) parts.push(parsed.text);
  for (const q of quoted) if (q.text.length > 0) parts.push(q.text);
  return parts.join(' ');
}

function buildScreenCall(item: EvalDatasetItem, profile: ResolvedEvalProfile): EvalScreenCall {
  const ring = ringWithTarget(item);
  return {
    text: scanTextOf(item, ring),
    context: ring.recent(10).map((it) => it.text),
    think: profile.screen.think,
  };
}

function buildJudgeInput(item: EvalDatasetItem, profile: ResolvedEvalProfile, cfg: GuardConfig): JudgeInput {
  const ring = ringWithTarget(item);
  const target = targetContextOf(item.event);
  const context: ContextItem[] = ring
    .recent(10)
    .map((it) => ({ ...it, isTarget: it.messageId === target.messageId }));
  if (!context.some((it) => it.isTarget)) context.push({ ...target });
  context.sort((a, b) => a.time - b.time);
  const text = scanTextOf(item, ring);
  const found = scan(text, cfg.guard.keywords, { linkWhitelist: cfg.guard.linkWhitelist });
  const channel: Channel =
    item.channel ??
    (found.mustJudge
      ? found.hits.some((h) => h.mustJudge && h.kind !== 'link')
        ? 'keyword'
        : 'link'
      : 'sample');
  return {
    channel,
    target,
    context,
    rulesText: profile.rulesText,
    keywordHits: found.hits,
  };
}

function degradedScreen(reason: string): ScreenResult {
  return { verdict: 'unknown', degraded: true, detail: reason };
}

function degradedJudge(reason: string): JudgeResult {
  return { severity: 0, confidence: 0, reason, rule: 'OTHER', degraded: true };
}

function skipReasonOf(item: EvalDatasetItem, cfg: GuardConfig): 'exempt' | 'exemptPhrase' | 'casualCao' | undefined {
  const ev = item.event;
  const parsed = extractMessage(ev.message, ev.raw_message);
  if (
    isExempt(ev, {
      selfId: Number(ev.self_id),
      ownerQqs: cfg.onebot.ownerQqs,
      groupOwners: cfg.onebot.groupOwners,
      whitelist: cfg.guard.whitelist,
    })
  ) {
    return 'exempt';
  }
  if (isOnlyExemptPhrase(parsed.text, cfg.guard.exemptPhrases)) return 'exemptPhrase';
  if (isCasualCaoTalk(parsed.text)) return 'casualCao';
  return undefined;
}

function effectiveImpact(rule: RuleId, severity: Severity, impact: Impact | undefined): Impact {
  if (severity <= 0) return 'none';
  if (impact !== undefined && impact !== 'none') return impact;
  return impactOf({ rule, severity });
}

function makeBudgetSim(budget: EvalBudget): { takeBudget(groupId: number): boolean } {
  let total = 0;
  const perGroup: Record<string, number> = {};
  return {
    takeBudget(groupId: number): boolean {
      const key = String(groupId);
      const used = perGroup[key] ?? 0;
      const cap = budget.groupDaily[key] ?? budget.perGroup;
      if (total >= budget.daily) return false;
      if (used >= cap) return false;
      total += 1;
      perGroup[key] = used + 1;
      return true;
    },
  };
}

interface PipelineTrace {
  screenCalled: boolean;
  screenThink?: boolean;
  screen?: ScreenResult;
  judgeCalled: boolean;
  judge?: JudgeResult;
  budgetBlocked: boolean;
}

async function runPipelineItem(
  item: EvalDatasetItem,
  opts: RunEvaluationOptions,
  budgetSim: { takeBudget(groupId: number): boolean },
  truth: EvalTruth,
): Promise<EvalRow> {
  const { profile, config: cfg, adapters } = opts;
  const trace: PipelineTrace = { screenCalled: false, judgeCalled: false, budgetBlocked: false };

  const store = {
    takeBudget(groupId: number): boolean {
      const ok = budgetSim.takeBudget(groupId);
      if (!ok) trace.budgetBlocked = true;
      return ok;
    },
    isCooling: (): boolean => false,
    touchCooldown: (): void => undefined,
    bumpDailyCount: (): number => 1,
  } as unknown as PipelineDeps['store'];

  const screener: PipelineDeps['screener'] = {
    async screen(text, context, options) {
      trace.screenCalled = true;
      const requestedThink = options?.think === true;
      const actualThink = requestedThink ? profile.screen.gatedThink : profile.screen.think;
      trace.screenThink = actualThink;
      let result: ScreenResult;
      try {
        const call: EvalScreenCall = { text, context, think: actualThink };
        if (options?.timeoutMs !== undefined) call.timeoutMs = options.timeoutMs;
        result = await adapters.screen(item, call);
      } catch (err) {
        result = degradedScreen(`评测粗筛适配器异常：${errText(err)}`);
      }
      trace.screen = result;
      return result;
    },
  };

  const judge: PipelineDeps['judge'] = {
    async judge(input: JudgeInput): Promise<JudgeResult> {
      trace.judgeCalled = true;
      let result: JudgeResult;
      try {
        result = await adapters.judge(item, input);
      } catch (err) {
        result = degradedJudge(`评测终审适配器异常：${errText(err)}`);
      }
      trace.judge = result;
      return result;
    },
  };

  const deps: PipelineDeps = {
    store,
    rules: { table: cfg.guard.keywords, linkWhitelist: cfg.guard.linkWhitelist },
    screener,
    judge,
    rulesText: profile.rulesText,
    thresholds: profile.thresholds,
    caps: profile.caps,
    sample: profile.sample,
    ownerQqs: cfg.onebot.ownerQqs,
    groupOwners: cfg.onebot.groupOwners,
    whitelist: cfg.guard.whitelist,
    exemptPhrases: cfg.guard.exemptPhrases,
    silentSex: cfg.guard.silentSex,
    now: () => new Date(item.event.time * 1000),
  };
  if (cfg.ocr.enabled && item.fixtures.ocr !== undefined) {
    const fixture = item.fixtures.ocr;
    deps.ocr = {
      maxTextLen: cfg.ocr.maxTextLen,
      run: async () => ({
        texts: [...fixture.texts],
        engine: fixture.engine,
        ms: fixture.ms,
        degraded: fixture.degraded,
        ...(fixture.detail === undefined ? {} : { detail: fixture.detail }),
      }),
    };
  }
  if (cfg.forward.enabled && item.fixtures.forward !== undefined) {
    const fixtures = item.fixtures.forward;
    deps.forward = {
      fetch: async (id: string) => fixtures[id] ?? null,
      maxNodes: cfg.forward.maxNodes,
      maxChars: cfg.forward.maxChars,
      maxImages: cfg.forward.maxImages,
    };
  }

  const result = await handleMessage(item.event, { ring: priorRing(item) }, deps);
  const decision = result.decision;
  const record = result.record;

  let pathName = 'unknown';
  let skipReason: string | undefined;
  let cutStage = 'none';
  if (decision === null) {
    pathName = 'skipped';
    skipReason = skipReasonOf(item, cfg);
    cutStage = skipReason === undefined ? 'skip:unknown' : `skip:${skipReason}`;
  } else {
    const channel = record?.channel ?? decision.channel;
    if (channel === 'screen' && !trace.screenCalled && !trace.judgeCalled) pathName = 'mediaOnly';
    else if (channel === 'keyword' && !trace.screenCalled && !trace.judgeCalled && !trace.budgetBlocked) pathName = 'recordOnly';
    else if (channel === 'keyword') pathName = 'keyword';
    else if (channel === 'link') pathName = 'link';
    else if (channel === 'gated') pathName = 'gated';
    else if (channel === 'report') pathName = 'report';
    else pathName = channel;

    if (trace.judgeCalled) cutStage = 'none';
    else if (trace.budgetBlocked) cutStage = 'budget';
    else if (pathName === 'recordOnly') cutStage = 'recordOnly';
    else if (pathName === 'mediaOnly') cutStage = 'mediaOnly';
    else if (pathName === 'gated') {
      const verdict = trace.screen?.verdict;
      cutStage =
        verdict === 'clean' ? 'gated:clean' : verdict === 'unknown' ? 'gated:unknown' : 'gated:no-judge';
    } else if (channel === 'screen') {
      const verdict = trace.screen?.verdict;
      if (verdict === 'suspicious' || verdict === 'clean' || verdict === 'unknown') {
        cutStage = record?.sampled === true ? 'sampling:sampled-no-judge' : `sampling:${verdict}`;
      } else {
        cutStage = 'screen:no-judge';
      }
    } else {
      cutStage = 'no-judge';
    }
  }

  const degraded = decision === null ? false : decision.degraded === true;
  let finalImpact: PredictedImpact | undefined;
  if (decision === null) finalImpact = 'skipped';
  else finalImpact = degraded ? 'degraded' : (decision.impact ?? impactOf(decision));
  const wouldNotify =
    decision !== null &&
    shouldNotify(decision, profile.policy) &&
    notifyPasses(decision, profile.thresholds);

  const predicted: EvalPrediction = {
    path: pathName,
    cutStage,
    screenCalled: trace.screenCalled,
    screenDegraded: trace.screenCalled && trace.screen?.degraded === true,
    judgeCalled: trace.judgeCalled,
    judgeDegraded: trace.judgeCalled && trace.judge?.degraded === true,
    budgetBlocked: trace.budgetBlocked,
    wouldNotify,
    flagged: trace.judgeCalled,
    degraded,
  };
  if (skipReason !== undefined) predicted.skipReason = skipReason;
  if (trace.screen !== undefined) {
    predicted.screen = trace.screen;
    predicted.screenVerdict = trace.screen.verdict;
  }
  if (trace.judge !== undefined) predicted.judge = trace.judge;
  if (record?.sampled !== undefined) predicted.sampled = record.sampled;
  if (decision !== null) {
    predicted.finalRule = decision.rule;
    predicted.finalSeverity = decision.severity;
    predicted.finalConfidence = decision.confidence;
    if (finalImpact !== undefined) predicted.finalImpact = finalImpact;
    predicted.finalImpactSource = decision.impactSource;
    predicted.finalAction = decision.action;
    predicted.finalChannel = record?.channel ?? decision.channel;
    predicted.predictedShouldSend = trace.judgeCalled;
    predicted.reason = decision.reason;
  } else {
    predicted.predictedShouldSend = false;
    predicted.reason = skipReason === undefined ? '跳过（未产出判定）' : `跳过：${skipReason}`;
  }

  return {
    id: item.id,
    stage: opts.stage,
    source: item.source,
    stratum: item.stratum,
    weight: item.weight,
    text: item.text,
    labels: item.labels,
    truth,
    coverage: item.coverage,
    predicted,
    meta: item.meta,
  };
}

async function runScreenItem(item: EvalDatasetItem, opts: RunEvaluationOptions, truth: EvalTruth): Promise<EvalRow> {
  const call = buildScreenCall(item, opts.profile);
  let result: ScreenResult;
  try {
    result = await opts.adapters.screen(item, call);
  } catch (err) {
    result = degradedScreen(`评测粗筛适配器异常：${errText(err)}`);
  }
  const flagged = result.verdict === 'suspicious';
  const predicted: EvalPrediction = {
    path: 'screen',
    cutStage: `screen:${result.verdict}`,
    screenCalled: true,
    screen: result,
    screenVerdict: result.verdict,
    screenDegraded: result.degraded,
    judgeCalled: false,
    judgeDegraded: false,
    budgetBlocked: false,
    wouldNotify: false,
    predictedShouldSend: flagged,
    flagged,
    degraded: result.degraded,
    reason: result.detail ?? result.reason ?? '',
  };
  return {
    id: item.id,
    stage: opts.stage,
    source: item.source,
    stratum: item.stratum,
    weight: item.weight,
    text: item.text,
    labels: item.labels,
    truth,
    coverage: item.coverage,
    predicted,
    meta: item.meta,
  };
}

async function runJudgeItem(item: EvalDatasetItem, opts: RunEvaluationOptions, truth: EvalTruth): Promise<EvalRow> {
  const input = buildJudgeInput(item, opts.profile, opts.config);
  let result: JudgeResult;
  try {
    result = await opts.adapters.judge(item, input);
  } catch (err) {
    result = degradedJudge(`评测终审适配器异常：${errText(err)}`);
  }
  const impact = result.degraded
    ? ('degraded' as const)
    : effectiveImpact(result.rule, result.severity, result.impact);
  const wouldNotify =
    !result.degraded &&
    impact !== 'degraded' &&
    shouldNotify({ rule: result.rule, severity: result.severity, impact }, opts.profile.policy) &&
    notifyPasses(
      { rule: result.rule, severity: result.severity, confidence: result.confidence },
      opts.profile.thresholds,
    );
  const flagged = !result.degraded && impact !== 'none';
  const predicted: EvalPrediction = {
    path: 'judge',
    cutStage: 'none',
    screenCalled: false,
    screenDegraded: false,
    judgeCalled: true,
    judge: result,
    judgeDegraded: result.degraded,
    budgetBlocked: false,
    finalRule: result.rule,
    finalSeverity: result.severity,
    finalConfidence: result.confidence,
    finalImpact: impact,
    finalImpactSource:
      result.severity > 0 && result.impact !== undefined && result.impact !== 'none' ? 'model' : 'rule',
    finalAction: 'none',
    finalChannel: input.channel,
    wouldNotify,
    flagged,
    degraded: result.degraded,
    reason: result.reason,
  };
  return {
    id: item.id,
    stage: opts.stage,
    source: item.source,
    stratum: item.stratum,
    weight: item.weight,
    text: item.text,
    labels: item.labels,
    truth,
    coverage: item.coverage,
    predicted,
    meta: item.meta,
  };
}

export async function runEvaluation(
  items: EvalDatasetItem[],
  opts: RunEvaluationOptions,
): Promise<{ rows: EvalRow[]; metrics: EvalMetrics; metricsComplete: EvalMetrics }> {
  const budgetSim = makeBudgetSim(opts.profile.budget);
  const rows: EvalRow[] = [];
  for (const item of items) {
    const truth = truthOf(item.labels, opts.profile.policy);
    try {
      if (opts.stage === 'pipeline') rows.push(await runPipelineItem(item, opts, budgetSim, truth));
      else if (opts.stage === 'screen') rows.push(await runScreenItem(item, opts, truth));
      else rows.push(await runJudgeItem(item, opts, truth));
    } catch (err) {
      throw new Error(`评测样本 ${item.id} 失败：${errText(err)}`);
    }
  }
  const metrics = computeMetrics(rows, opts.stage);
  const metricsComplete = computeMetrics(
    rows.filter((r) => r.coverage.sufficient),
    opts.stage,
  );
  return { rows, metrics, metricsComplete };
}

function pct(part: number, whole: number): number | null {
  if (!(whole > 0)) return null;
  return Math.round((part / whole) * 10000) / 100;
}

function countBy(rows: EvalRow[], pick: (r: EvalRow) => string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const key = pick(r);
    if (key === undefined) continue;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

export function computeMetrics(rows: EvalRow[], stage: EvalStage): EvalMetrics {
  const weightTotal = rows.reduce((sum, r) => sum + r.weight, 0);

  const labels = {
    shouldSend: rows.filter((r) => r.truth.shouldSend !== undefined).length,
    impact: rows.filter((r) => r.truth.impact !== undefined).length,
    shouldNotify: rows.filter((r) => r.labels.shouldNotify !== undefined).length,
    notifyDerived: rows.filter((r) => r.truth.notifyDerived).length,
    rule: rows.filter((r) => r.truth.rule !== undefined).length,
  };

  const coverage = {
    complete: rows.filter((r) => r.coverage.sufficient).length,
    insufficient: rows.filter((r) => !r.coverage.sufficient).length,
    byText: countBy(rows, (r) => r.coverage.text),
    byContext: countBy(rows, (r) => r.coverage.context),
    byImages: countBy(rows, (r) => r.coverage.images),
    labelEvidenceInsufficient: rows.filter((r) => r.labels.evidenceSufficient === false).length,
  };

  let shouldSend: EvalMetrics['shouldSend'] = null;
  if (stage !== 'judge') {
    const raw: SendCounts = { tp: 0, fp: 0, fn: 0, tn: 0 };
    const weighted: SendCounts = { tp: 0, fp: 0, fn: 0, tn: 0 };
    const cutStages: Record<string, number> = {};
    for (const r of rows) {
      if (r.truth.shouldSend === undefined || r.predicted.predictedShouldSend === undefined) continue;
      const truth = r.truth.shouldSend;
      const pred = r.predicted.predictedShouldSend;
      const key: keyof SendCounts = truth ? (pred ? 'tp' : 'fn') : pred ? 'fp' : 'tn';
      raw[key] += 1;
      weighted[key] += r.weight;
      if (truth && !pred) {
        const cut = r.predicted.cutStage;
        cutStages[cut] = (cutStages[cut] ?? 0) + 1;
      }
    }
    shouldSend = {
      raw,
      weighted,
      missedRatePct: pct(weighted.fn, weighted.tp + weighted.fn),
      extraRatePct: pct(weighted.fp, weighted.fp + weighted.tn),
      wastedPerThousand: weightTotal > 0 ? Math.round((weighted.fp / weightTotal) * 1000 * 100) / 100 : null,
      cutStages,
    };
  }

  let impact: EvalMetrics['impact'] = null;
  if (stage !== 'screen') {
    const confusion: Record<string, Record<string, number>> = {};
    for (const r of rows) {
      if (r.truth.impact === undefined || r.predicted.finalImpact === undefined) continue;
      const truth = r.truth.impact;
      const pred = r.predicted.finalImpact;
      if (confusion[truth] === undefined) confusion[truth] = {};
      confusion[truth][pred] = (confusion[truth][pred] ?? 0) + 1;
    }

    const riskRows = rows.filter(
      (r) => r.truth.impact === 'groupRisk' && r.predicted.finalImpact !== undefined,
    );
    const riskWeight = riskRows.reduce((s, r) => s + r.weight, 0);
    const riskReached = riskRows.filter((r) => r.predicted.judgeCalled);
    const riskCorrect = riskRows.filter((r) => r.predicted.finalImpact === 'groupRisk');
    const riskNotified = riskRows.filter((r) => r.predicted.wouldNotify);
    const riskMissed = riskRows.filter((r) => r.predicted.finalImpact !== 'groupRisk');
    const riskDegraded = riskRows.filter((r) => r.predicted.finalImpact === 'degraded');
    const wsum = (list: EvalRow[]) => list.reduce((s, r) => s + r.weight, 0);

    const harmRows = rows.filter((r) => r.truth.impact === 'harm' && r.predicted.finalImpact !== undefined);
    const harmCorrect = harmRows.filter((r) => r.predicted.finalImpact === 'harm');

    const notifyRows = rows.filter(
      (r) => r.truth.notify !== undefined && r.predicted.finalImpact !== undefined,
    );
    const falseTruth = notifyRows.filter((r) => r.truth.notify === false);
    const falsePositive = falseTruth.filter((r) => r.predicted.wouldNotify);
    const trueNotify = notifyRows.filter((r) => r.truth.notify === true);
    const missedNotify = trueNotify.filter((r) => !r.predicted.wouldNotify);

    impact = {
      confusion,
      groupRisk: {
        n: riskRows.length,
        reachedJudge: riskReached.length,
        correct: riskCorrect.length,
        notified: riskNotified.length,
        missed: riskMissed.length,
        degraded: riskDegraded.length,
        reachedJudgePct: pct(wsum(riskReached), riskWeight),
        correctPct: pct(wsum(riskCorrect), riskWeight),
        notifiedPct: pct(wsum(riskNotified), riskWeight),
        missedPct: pct(wsum(riskMissed), riskWeight),
      },
      harm: {
        n: harmRows.length,
        correct: harmCorrect.length,
        recallPct: pct(wsum(harmCorrect), wsum(harmRows)),
      },
      notify: {
        truthKnown: notifyRows.length,
        derivedTruth: rows.filter((r) => r.truth.notifyDerived).length,
        falseTruth: falseTruth.length,
        falsePositive: falsePositive.length,
        ratePct: pct(wsum(falsePositive), wsum(falseTruth)),
        missed: missedNotify.length,
        missedRatePct: pct(wsum(missedNotify), wsum(trueNotify)),
      },
    };
  }

  const judgeCalled = rows.filter((r) => r.predicted.judgeCalled);
  const judgeDegraded = judgeCalled.filter((r) => r.predicted.judgeDegraded);
  const screenCalled = rows.filter((r) => r.predicted.screenCalled);
  const screenVerdicts = screenCalled.map((r) => r.predicted.screenVerdict);
  const notSampled = rows.filter((r) => r.predicted.sampled === false);

  return {
    stage,
    rows: rows.length,
    weightTotal: Math.round(weightTotal * 10000) / 10000,
    labels,
    coverage,
    shouldSend,
    impact,
    judge: {
      called: judgeCalled.length,
      degraded: judgeDegraded.length,
      degradedPct: pct(judgeDegraded.length, judgeCalled.length),
    },
    screen: {
      called: screenCalled.length,
      clean: screenVerdicts.filter((v) => v === 'clean').length,
      suspicious: screenVerdicts.filter((v) => v === 'suspicious').length,
      unknown: screenVerdicts.filter((v) => v === 'unknown').length,
      degraded: screenCalled.filter((r) => r.predicted.screenDegraded).length,
    },
    budgetBlocked: rows.filter((r) => r.predicted.budgetBlocked).length,
    sampling: {
      notSampled: notSampled.length,
      byVerdict: countBy(notSampled, (r) => r.predicted.screenVerdict),
    },
    paths: countBy(rows, (r) => r.predicted.path),
    cutStages: countBy(rows, (r) => r.predicted.cutStage),
    failures: {
      screenDegraded: rows.filter((r) => r.predicted.screenDegraded).length,
      screenUnknown: rows.filter((r) => r.predicted.screenVerdict === 'unknown').length,
      judgeDegraded: judgeDegraded.length,
      skipped: rows.filter((r) => r.predicted.path === 'skipped').length,
      mediaOnly: rows.filter((r) => r.predicted.path === 'mediaOnly').length,
      recordOnly: rows.filter((r) => r.predicted.path === 'recordOnly').length,
    },
  };
}

/** 对比两份同阶段评测报告：只读 rows 中的 id/truth/predicted/coverage/text。 */
export function compareReports(current: EvalReportLike, baseline: EvalReportLike): EvalDiff {
  if (current.schema !== EVAL_SCHEMA) throw new Error(`当前报告 schema=${String(current.schema)}，不是本工具的报告`);
  if (baseline.schema !== EVAL_SCHEMA) throw new Error(`基线报告 schema=${String(baseline.schema)}，不是本工具的报告`);
  if (current.stage !== baseline.stage) {
    throw new Error(`两份报告阶段不同：当前 ${current.stage}，基线 ${baseline.stage}`);
  }
  if (!Array.isArray(current.rows) || !Array.isArray(baseline.rows)) throw new Error('报告 rows 必须是数组');

  const baseById = new Map<string, EvalRow>();
  for (const row of baseline.rows) baseById.set(row.id, row);
  const currentIds = new Set<string>();
  const suspiciousToPass: EvalDiffRow[] = [];
  const passToSuspicious: EvalDiffRow[] = [];
  let common = 0;

  for (const row of current.rows) {
    currentIds.add(row.id);
    const base = baseById.get(row.id);
    if (base === undefined) continue;
    common += 1;
    if (row.predicted.flagged === base.predicted.flagged) continue;
    const direction = base.predicted.flagged ? 'suspiciousToPass' : 'passToSuspicious';
    const truthFlag =
      current.stage === 'judge'
        ? row.truth.impact === undefined
          ? null
          : row.truth.impact !== 'none'
        : row.truth.shouldSend === undefined
          ? null
          : row.truth.shouldSend;

    let cause: EvalDiffRow['cause'];
    if (!row.coverage.sufficient || !base.coverage.sufficient) {
      cause = '证据不足';
    } else if (truthFlag === null) {
      cause = '未分类';
    } else {
      const baseCorrect = base.predicted.flagged === truthFlag;
      const currentCorrect = row.predicted.flagged === truthFlag;
      if (currentCorrect && !baseCorrect) {
        const truthRules = row.truth.rulesVersion;
        const baseRules = baseline.meta?.profile?.rulesVersion;
        cause = truthRules !== undefined && baseRules !== undefined && truthRules !== baseRules ? '规则变更' : '纠错';
      } else if (!currentCorrect && baseCorrect) {
        cause = base.predicted.flagged && !row.predicted.flagged ? '新漏检' : '新误报';
      } else {
        cause = '未分类';
      }
    }
    const diffRow: EvalDiffRow = {
      id: row.id,
      text: row.text,
      direction,
      cause,
      baseline: {
        flagged: base.predicted.flagged,
        cutStage: base.predicted.cutStage,
        ...(base.predicted.finalImpact === undefined ? {} : { finalImpact: base.predicted.finalImpact }),
        ...(base.predicted.finalRule === undefined ? {} : { finalRule: base.predicted.finalRule }),
      },
      current: {
        flagged: row.predicted.flagged,
        cutStage: row.predicted.cutStage,
        ...(row.predicted.finalImpact === undefined ? {} : { finalImpact: row.predicted.finalImpact }),
        ...(row.predicted.finalRule === undefined ? {} : { finalRule: row.predicted.finalRule }),
      },
      truth: row.truth,
    };
    if (direction === 'suspiciousToPass') suspiciousToPass.push(diffRow);
    else passToSuspicious.push(diffRow);
  }

  let onlyBaseline = 0;
  for (const id of baseById.keys()) if (!currentIds.has(id)) onlyBaseline += 1;

  const bProfile = baseline.meta?.profile ?? {};
  const cProfile = current.meta?.profile ?? {};
  return {
    stage: current.stage,
    baselineProfile: {
      ...(bProfile.name === undefined ? {} : { name: bProfile.name }),
      ...(bProfile.rulesVersion === undefined ? {} : { rulesVersion: bProfile.rulesVersion }),
      ...(bProfile.fingerprint === undefined ? {} : { fingerprint: bProfile.fingerprint }),
    },
    currentProfile: {
      ...(cProfile.name === undefined ? {} : { name: cProfile.name }),
      ...(cProfile.rulesVersion === undefined ? {} : { rulesVersion: cProfile.rulesVersion }),
      ...(cProfile.fingerprint === undefined ? {} : { fingerprint: cProfile.fingerprint }),
    },
    common,
    onlyBaseline,
    onlyCurrent: current.rows.length - common,
    profileChanged: {
      rulesVersion: bProfile.rulesVersion !== cProfile.rulesVersion,
      fingerprint: bProfile.fingerprint !== cProfile.fingerprint,
    },
    suspiciousToPass,
    passToSuspicious,
  };
}

export function isWithinDir(dir: string, target: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/** 明细含原文/身份信息，默认禁止写进同步工作区；只有合成测试可显式放行。 */
export function assertSafeOutputPath(outPath: string, projectRoot: string, allowInside = false): void {
  if (allowInside) return;
  if (isWithinDir(projectRoot, outPath)) {
    throw new Error(
      `离线评测明细含原文/身份信息，默认不能写进工作区（同步目录）：${outPath}。` +
        '请改用非同步的本地路径；仅合成测试可加 --allow-inside-project。',
    );
  }
}
