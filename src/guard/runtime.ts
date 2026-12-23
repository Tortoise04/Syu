import { createHash } from 'node:crypto';
import type { GuardConfig } from '../config.ts';
import type { PipelineDeps } from './pipeline.ts';
import { localIso } from './sent.ts';
import { DEFAULT_SAMPLE_RATES } from './sample.ts';
import { loadV2Assets, v2Keywords } from './v2-policy.ts';
import { parseV2Screen, parseV2Judge, V2_RULES } from './v2-parser.ts';
import { CONFIRM_TIMEOUT_MS, V2_CONFIRM_POLICY } from './v2-confirm.ts';
import { Screener, SYSTEM_PROMPT } from './screen.ts';
import { Judge, buildSystemPrompt } from './judge.ts';
import { OcrRunner } from './ocr.ts';
import { resolveCaseIndexDir } from './cases.ts';
import type { ViolationRecord } from './types.ts';

// 对象属性顺序不影响指纹；词表数组保留顺序（匹配优先级可能不同）。
export function fingerprint(value: unknown): string {
  const json = JSON.stringify(value, (_, v) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
  });
  return createHash('sha256').update(json).digest('hex').slice(0, 16);
}

// 只允许已知格式的模型标识进入运行档案，地址、路径及其他自定义值只记摘要。
function modelName(s: string): string {
  return /^[a-z0-9][a-z0-9_.:-]{0,79}$/i.test(s) && !/\d{6}|^sk-/i.test(s) ? s : `custom-${fingerprint(s)}`;
}

export function makeSnapshot(cfg: GuardConfig, code: string, caseId: string, now = new Date()) {
  const { guard, screen, judge } = cfg;
  const assets = guard.rulesVersion === 'v2' ? loadV2Assets() : undefined;
  const thresholds = guard.thresholds;
  const sample = judge.sample ?? DEFAULT_SAMPLE_RATES;
  // 不序列化完整配置：群组/账户映射、路径、端点与凭据绝不进入指纹或快照。
  const policy = {
    thresholds, caps: assets ? {} : guard.caps, notify: guard.policy, sample, notifyEnabled: cfg.notify.enabled,
    ...(assets ? { coreReserve:'1/15', automaticActions:false,
      localConfirm:{ policy:V2_CONFIRM_POLICY, timeoutMs:CONFIRM_TIMEOUT_MS, concurrency:1 } } : {}),
    actions: cfg.actions, daily: guard.budget.daily, perGroup: guard.budget.perGroup,
    overrides: Object.values(guard.budget.groupDaily).sort((a,b) => a-b),
  };
  const content = {
    schema: 1, code, rulesVersion: guard.rulesVersion ?? 'v1',
    ruleIds: assets ? V2_RULES.filter(r => r !== 'REDLINE') : ['R3','R4','R5','R6','R7','R8','R9','R10','R11'],
    ruleId: fingerprint(assets?.rules ?? guard.rulesText.trim()),
    wordsId: fingerprint({ table:assets ? v2Keywords(guard.keywords) : guard.keywords, exempt:guard.exemptPhrases, silent:assets ? null : guard.silentSex, links:guard.linkWhitelist }),
    policyId: fingerprint(policy), policy, caseId,
    screen: { version:assets ? 'S2.3-C' : 'S1', prompt:fingerprint(assets?.screen ?? SYSTEM_PROMPT), enabled:screen.enabled, model:modelName(screen.model),
      timeoutMs:screen.timeoutMs, gatedTimeoutMs:screen.gatedTimeoutMs, think:false, gatedThink:!assets },
    judge: { version:assets ? 'J2.1' : 'J1', prompt:fingerprint(assets?.judge ?? buildSystemPrompt('')), model:modelName(judge.model),
      timeoutMs:judge.timeoutMs, maxTokens:judge.maxTokens },
    ocr:cfg.ocr, forward:cfg.forward,
  };
  return { ...content, snapshotId:fingerprint(content), appliedAt:localIso(now) };
}
export type RuleSnapshot = ReturnType<typeof makeSnapshot>;

export function snapshotText(s: RuleSnapshot, storage: string): string {
  return [
    `群规：${s.rulesVersion.toUpperCase()} · 判定条款 ${s.ruleIds.join(' ')} · 独立红线`,
    `群规指纹：${s.ruleId} · 词表：${s.wordsId}`,
    `粗筛：${s.screen.version} ${s.screen.model} · ${s.screen.prompt}（${s.screen.enabled ? `普通关思考 ${s.screen.timeoutMs}ms / gated ${s.screen.gatedThink ? '开' : '关'}思考 ${s.screen.gatedTimeoutMs}ms` : '关闭'}）`,
    `终审：${s.judge.version} ${s.judge.model} · ${s.judge.prompt} · 模型构建未知`,
    `策略：${s.policyId} · 判例：${s.caseId}`,
    `快照：${s.snapshotId} · ${storage}`,
    `配置生效：${s.appliedAt.slice(0,19).replace('T',' ')}`,
  ].join('\n');
}

/** 每次加载创建整套判据，只有实时状态、协议连接跨版共享。不要就地改旧 deps。 */
export function prepareRuntime(cfg: GuardConfig, code: string, store: PipelineDeps['store'],
  fetchForward: NonNullable<PipelineDeps['forward']>['fetch']) {
  const { guard, onebot, forward } = cfg;
  const assets = guard.rulesVersion === 'v2' ? loadV2Assets() : undefined;
  const screener = new Screener(assets ? { ...cfg.screen, systemPrompt:assets.screen, parseScreen:parseV2Screen } : cfg.screen);
  const judge = new Judge(assets ? { ...cfg.judge, systemPrompt:assets.judge, parseJudge:parseV2Judge }
    : { ...cfg.judge, caseIndexDir:resolveCaseIndexDir(cfg.dataDir) });
  const runner = new OcrRunner(cfg.ocr);
  const deps: PipelineDeps = {
    rulesVersion: guard.rulesVersion, gatedTimeoutMs: cfg.screen.gatedTimeoutMs,
    store, screener, judge, rules:{ table:assets ? v2Keywords(guard.keywords) : guard.keywords, linkWhitelist:guard.linkWhitelist },
    rulesText:assets?.rules ?? guard.rulesText, thresholds:guard.thresholds, caps:assets ? {} : guard.caps, ownerQqs:onebot.ownerQqs,
    groupOwners:onebot.groupOwners, sample:cfg.judge.sample, whitelist:guard.whitelist,
    exemptPhrases:guard.exemptPhrases, silentSex:guard.silentSex,
    ocr:cfg.ocr.enabled ? { maxTextLen:cfg.ocr.maxTextLen, run:images => runner.run(images) } : undefined,
    forward:forward.enabled ? { fetch:fetchForward, maxNodes:forward.maxNodes, maxChars:forward.maxChars, maxImages:forward.maxImages } : undefined,
  };
  return { deps, screener, snapshot:makeSnapshot(cfg, code, judge.caseFingerprint()) };
}

export function stampRecord(record: ViolationRecord, snapshot: RuleSnapshot): ViolationRecord {
  return { ...record, rulesVersion:snapshot.rulesVersion, snapshotId:snapshot.snapshotId };
}
