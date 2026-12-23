/** M4.3：只记阶段统计。上下文不持有消息、原始异常、模型响应或账号。 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { localIso } from './sent.ts';
import type { Channel, ScreenVerdict } from './types.ts';
import type { PipeResult } from './pipeline.ts';

export type PerfStage = 'screen' | 'gated' | 'ocr' | 'forward' | 'judge' | 'pipeline';
export type PerfOutcome = 'ok' | 'timeout' | 'http' | 'invalid' | 'error' | 'unknown';
export interface PerfRow {
  ts: string; // 本地开始时间；用单调时钟计时，不从系统时间相减
  snapshotId: string;
  stage: PerfStage;
  ms: number;
  inflight: number; // 本进程此阶段开始时在途量（含本次），不等于 Ollama 队列长度
  outcome: PerfOutcome;
  channel?: Channel;
  skipped?: boolean;
  degraded?: boolean;
  sampled?: boolean;
  budgetBlocked?: boolean;
  judgeCalled?: boolean;
  think?: boolean;
  contextCount?: number;
  inputChars?: number; // 实际 user 消息的 JS 字符串长度，含前文和标记，不含 system
  verdict?: ScreenVerdict;
  gateDowngraded?: boolean;
  loadMs?: number;
  promptMs?: number;
  generateMs?: number;
  promptTokens?: number;
  generatedTokens?: number;
}

type Observer = { snapshotId: string; emit: (row: PerfRow) => void; budgetBlocked: boolean; judgeCalled: boolean };
const scope = new AsyncLocalStorage<Observer>();
const active: Record<PerfStage, number> = { screen: 0, gated: 0, ocr: 0, forward: 0, judge: 0, pipeline: 0 };

/** 必须在实际调用边界内启动，并在 finally 结束；跳过的分支不得记零耗时调用。 */
export function beginStage(stage: PerfStage) {
  const owner = scope.getStore();
  if (!owner) return;
  const row: PerfRow = {
    ts: localIso(new Date()), snapshotId: owner.snapshotId, stage, ms: 0,
    inflight: ++active[stage], outcome: 'unknown',
  };
  const start = performance.now();
  return {
    row,
    end(record = true) {
      active[stage]--;
      if (!record) return;
      if (stage === 'judge') owner.judgeCalled = true;
      try {
        row.ms = Math.round((performance.now() - start) * 1000) / 1000;
        // 落盘由上层负责；同步错误、意外返回的异步拒绝都不影响判定或触发重跑。
        const pending: unknown = owner.emit(row);
        if (pending instanceof Promise) void pending.catch(() => {});
      } catch { /* 性能记录失败不打断业务 */ }
    },
  };
}

export function markBudgetBlocked(): void {
  const owner = scope.getStore();
  if (owner) owner.budgetBlocked = true;
}

/** 只输出固定枚举。OCR 与云终审有时只给出降级理由，不能用总耗时推测超时。 */
export function failedOutcome(error: unknown): PerfOutcome {
  const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (/^(?:终审|取图|粗筛) HTTP \d+/.test(detail)) return 'http';
  if ((error instanceof Error && error.name === 'TimeoutError') || /超时|\btimed?\s*out\b|\bETIMEDOUT\b/i.test(detail)) return 'timeout';
  if (error instanceof SyntaxError || /^终审(?:返回空正文|输出无法解析|被 max_tokens 截断)/.test(detail)) return 'invalid';
  return detail || error instanceof Error ? 'error' : 'unknown';
}

/** Ollama 时长以 ns 返回。缺失或非法值省略，不能以零代替未测得的指标。 */
export function readOllamaMetrics(row: PerfRow, body: Record<string, unknown> | null): void {
  if (!body) return;
  const ms = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value / 1e6 : undefined;
  const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  row.loadMs = ms(body.load_duration);
  row.promptMs = ms(body.prompt_eval_duration);
  row.generateMs = ms(body.eval_duration);
  row.promptTokens = tokens(body.prompt_eval_count);
  row.generatedTokens = tokens(body.eval_count);
}

/** 只读管线的布尔和枚举；不展开业务对象，不从 reason 推断路由。 */
function annotatePipeline(row: PerfRow, result: unknown) {
  const pipe = result as Partial<PipeResult> | null;
  const record = pipe?.record;
  if (pipe?.decision === null) row.skipped = true;
  if (!record) return;
  if (['keyword', 'link', 'screen', 'gated', 'report', 'sample'].includes(record.channel)) row.channel = record.channel;
  if (typeof record.sampled === 'boolean') row.sampled = record.sampled;
  if (typeof record.degraded === 'boolean') row.degraded = record.degraded;
  if (row.degraded) row.outcome = 'unknown';
}

export async function observePipeline<T>(snapshotId: string, emit: (row: PerfRow) => void, run: () => Promise<T>): Promise<T> {
  // 入口只接受配置快照的摘要，杜绝误传原始配置或业务标识。
  const id = /^[a-f0-9]{16}$/.test(snapshotId) ? snapshotId : 'unknown';
  const owner: Observer = { snapshotId: id, emit, budgetBlocked: false, judgeCalled: false };
  return scope.run(owner, async () => {
    const timing = beginStage('pipeline')!;
    try {
      const result = await run();
      timing.row.outcome = 'ok';
      try { annotatePipeline(timing.row, result); } catch { /* 泛型调用不要求返回 PipeResult */ }
      return result;
    } catch (err) {
      timing.row.outcome = failedOutcome(err);
      throw err;
    } finally {
      timing.row.budgetBlocked = owner.budgetBlocked;
      timing.row.judgeCalled = owner.judgeCalled;
      timing.end();
    }
  });
}
