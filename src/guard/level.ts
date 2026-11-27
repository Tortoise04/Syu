import type { Decision, Impact } from './types.ts';

/** 后果级的中文名：私聊文案、日志都用这一份，别处不要再拼 */
export const IMPACT_TITLES: Record<Impact, string> = {
  none: '无违规',
  atmosphere: '氛围',
  harm: '伤人',
  groupRisk: '炸群',
};

/** 通知方式：instant 即时私聊；digest 进日报；none 不通知 */
export type NotifyMode = 'instant' | 'digest' | 'none';

export type ImpactPolicy = {
  notify: NotifyMode;
};

/** 三个后果级各一条；缺哪一级用 DEFAULT_POLICY 的（config.json 可以只写要改的那级） */
export type PolicyConfig = Partial<Record<Exclude<Impact, 'none'>, ImpactPolicy>>;

export type ResolvedPolicy = Required<PolicyConfig>;

/**
 * 默认策略（方案 §4，2026-11-27 用户拍板）：
 * - 炸群：即时私聊叫醒主人。
 * - 伤人：进日报。日报还没做，在 shouldNotify 里等同不通知。
 * - 氛围：不通知，只记录。
 */
export const DEFAULT_POLICY: ResolvedPolicy = {
  groupRisk: { notify: 'instant' },
  harm: { notify: 'digest' },
  atmosphere: { notify: 'none' },
};

/**
 * 后果级（2026-11-27 用户拍板）：只看条款与强度，不看置信度、不看冷却。
 *
 * - 强度 0 一律 none：判 0 档就是没违规。旧口径对红线 / R11 不看档位，
 *   「游戏语境，非开盒」这种 0 档记录只要置信度够就被当成秒杀通知出去。
 * - 炸群：红线、R11（开盒人肉）、R3 的 3 档（猎奇 / 性别对立 / 时政键政 / 731 娱乐化）。
 * - 伤人：R4 的 2 档以上（针对具体群友的辱骂 / 威胁）；R7 归这里但不即时通知（2026-11-18 的决定）。
 * - 氛围：其余全部。
 *
 * 纯函数：历史记录只要有 rule 与 severity 就能重算，重放脚本与测试都靠它。
 */
export function impactOf(decision: Pick<Decision, 'rule' | 'severity'>): Impact {
  if (decision.severity <= 0) return 'none';
  const rule = decision.rule;
  if (rule === 'REDLINE' || rule === 'R11') return 'groupRisk';
  if (rule === 'R3' && decision.severity === 3) return 'groupRisk';
  if (rule === 'R7') return 'harm';
  if (rule === 'R4' && decision.severity >= 2) return 'harm';
  return 'atmosphere';
}

/**
 * 这条判定要不要即时私聊（证据私聊与通知私聊共用这一个口径）。
 * 只有后果级配了 instant 才算；digest 等同不通知（日报未做）。
 * 置信度门槛不在这里管——那是 index.ts 的 notifyPasses，两道闸各管各的。
 */
export function shouldNotify(
  decision: Pick<Decision, 'rule' | 'severity'>,
  policy: PolicyConfig = DEFAULT_POLICY,
): boolean {
  const impact = impactOf(decision);
  if (impact === 'none') return false;
  return (policy[impact] ?? DEFAULT_POLICY[impact]).notify === 'instant';
}
