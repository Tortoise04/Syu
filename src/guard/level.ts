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
 * 后果级兜底（2026-11-27 立，2026-12-01 降为兜底，见方案 §21）。
 *
 * 主路径是终审在结论里直接给 impact —— 400 条人工标注证明，按条款 + 强度算出来的
 * 后果级只有 26.8% 与人工一致（判炸群的 244 条里只有 37 条真是炸群）。同一句
 * 「我艹死你」两条都是 3 档，一条该算氛围、一条该算伤人，这个函数物理上分不开，
 * 因为它没有上下文。
 *
 * 什么时候用它：模型没给 impact、给了非法值、或判定降级（拿不到结论）。这时候
 * 宁可要个粗的兜底，也不要把 0 档记录当「模型说没问题」。
 *
 * 兜底口径：
 * - 强度 0 一律 none：判 0 档就是没违规。旧口径对红线 / R11 不看档位，
 *   「游戏语境，非开盒」这种 0 档记录只要置信度够就被当成秒杀通知出去。
 * - 炸群：红线、R11（开盒人肉）、R3 的 3 档（猎奇 / 性别对立 / 时政键政 / 731 娱乐化）。
 * - 伤人：R4 的 2 档以上（针对具体群友的辱骂 / 威胁）。
 * - 氛围：其余全部，含 R7 —— 2026-12-01 用户拍板，400 条标注里 R7 的 24 条全部被标氛围
 *   （作废 2026-11-18 的「R7 归伤人」）。
 *
 * 纯函数：历史记录只要有 rule 与 severity 就能重算，重放脚本与测试都靠它。
 */
export function impactOf(decision: Pick<Decision, 'rule' | 'severity'>): Impact {
  if (decision.severity <= 0) return 'none';
  const rule = decision.rule;
  if (rule === 'REDLINE' || rule === 'R11') return 'groupRisk';
  if (rule === 'R3' && decision.severity === 3) return 'groupRisk';
  if (rule === 'R4' && decision.severity >= 2) return 'harm';
  return 'atmosphere';
}

/**
 * 这条判定要不要即时私聊（证据私聊与通知私聊共用这一个口径）。
 * 只有后果级配了 instant 才算；digest 等同不通知（日报未做）。
 * 置信度门槛不在这里管——那是 index.ts 的 notifyPasses，两道闸各管各的。
 *
 * 用判定自己的 impact（终审判的），只有缺失时才回落到 impactOf。
 */
export function shouldNotify(
  decision: Pick<Decision, 'rule' | 'severity'> & { impact?: Impact },
  policy: PolicyConfig = DEFAULT_POLICY,
): boolean {
  const impact = decision.impact ?? impactOf(decision);
  if (impact === 'none') return false;
  return (policy[impact] ?? DEFAULT_POLICY[impact]).notify === 'instant';
}
