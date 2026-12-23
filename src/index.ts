import path from 'node:path';
import { watch } from 'node:fs';
import { loadConfig } from './config.ts';
import { log, setLogLevel } from './log.ts';
import { OneBotClient } from './onebot/client.ts';
import { prepareConsoleHandoff } from './console/handoff.ts';
import { StateStore } from './state.ts';
import { RingBuffer } from './guard/rules.ts';
import { prepareRuntime, stampRecord, fingerprint } from './guard/runtime.ts';
import { observePipeline } from './guard/perf.ts';
import { openObserver } from './guard/observer.ts';
import { IMPACT_TITLES, impactOf, shouldNotify } from './guard/level.ts';
import { handleMessage, handleReport, notifyPasses, thresholdFor } from './guard/pipeline.ts';
import { appendViolation } from './guard/record.ts';
import { createDigest, digestSubscriptions } from './guard/digest.ts';
import { sendDigestPart, executeAction, notifyOwners, replyToOperator, ruleTitle } from './guard/action.ts';
import type { ActionDeps } from './guard/action.ts';
import { isSelfTestCommand, runSelfTest, RUNNING_VERSION } from './guard/selftest.ts';
import type { SelfTestContext } from './guard/selftest.ts';
import { localIso } from './guard/sent.ts';
import { Collector } from './collect.ts';
import { PrivateInbox, inboxSubmission } from './inbox.ts';
import { recordLearned, LEARN_FILE } from './guard/learn.ts';
import type { InboxRecord } from './inbox.ts';
import type { PipeContext, PipeResult } from './guard/pipeline.ts';
import type { MessageEvent, MessageSegment, OneBotEvent } from './onebot/types.ts';
import type { ViolationRecord } from './guard/types.ts';

/**
 * M2b：判定链路 + 动作链路接线（豁免 → 关键词/链接 → @举报 → 粗筛 → 终审 → 档位 → 记录 → 动作）。
 * 先落 data/violations.jsonl，再动手；发送的唯一出口是 src/guard/action.ts（这里不直接调 send_*）。
 * dryRun 默认 true：不显式关掉就只打日志，一条消息都不发。
 */

const RING_CAP = 30;

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (err) {
  console.error('配置加载失败：', err instanceof Error ? err.message : err);
  process.exit(1);
}

setLogLevel(config.logLevel);
let guardGroups = new Set(config.onebot.groupIds);

const store = new StateStore({
  file: path.join(config.dataDir, 'state.json'),
  budgetDaily: config.guard.budget.daily,
  budgetPerGroup: config.guard.budget.perGroup,
  groupDaily: config.guard.budget.groupDaily,
});
try {
  await store.init();
} catch (err) {
  // 状态起不来也要继续跑：判定照常，只是预算与冷却只在内存里
  log.error('状态初始化失败（继续运行，预算与冷却不落盘）', err);
}

const observer = await openObserver(process.env.SYU_OBSERVE_DIR?.trim() || process.env.SYU_DIGEST_DIR?.trim(),
  config.dataDir, msg => log.warn(`[observe] ${msg}`));

/** 原始群消息落盘（方案 §3.3）：默认关；开了就每条都写，失败只打日志 */
let collector = new Collector({ enabled: config.collect.enabled, dir: config.collect.dir });

/** 私聊收件箱（2026-11-01 拍板）：只收主人私聊原文，不判定、不花预算 */
let inbox = new PrivateInbox({ enabled: config.inbox.enabled, dir: config.inbox.dir });

/** 运维通道名单：主人 + 群主等额外收件人（方案 §4 的 #test 权限） */
let operators = Array.from(
  new Set([...config.onebot.ownerQqs, ...config.notify.adminQqs].filter((qq) => Number.isFinite(qq) && qq > 0)),
);
const startedAt = Date.now();

/** 每群一个环：上下文不能跨群串味 */
const rings = new Map<number, RingBuffer>();
function pipeCtx(groupId: number): PipeContext {
  let ring = rings.get(groupId);
  if (ring === undefined) {
    ring = new RingBuffer(RING_CAP);
    rings.set(groupId, ring);
  }
  return { ring };
}

const client = new OneBotClient({
  wsUrl: config.onebot.wsUrl,
  token: config.onebot.token,
  onReady: (info) => {
    void digestTick?.();
    log.ok(`已连上协议端，登录为 ${info.nickname}（${info.user_id}），守 ${guardGroups.size} 个群`);
    log.info(
      `M2b：动作链路已接线，dryRun=${String(config.actions.dryRun)}` +
        (config.actions.dryRun ? '（只打日志不发消息）' : '（会真的发消息）') +
        `，群内静默=${config.actions.groupSilent ? '开（群里一条都不发，只私聊）' : '关（群里会发言）'}` +
        `，每日动作上限 ${config.actions.actionDailyCap}`,
    );
  },
  onEvent: (ev) => {
    try {
      handle(ev);
    } catch (err) {
      log.error('事件处理出错（已吞掉，不退出进程）', err);
    }
  },
});

const buildRuntime = (cfg: typeof config) => prepareRuntime(cfg, RUNNING_VERSION, store, id => client.getForwardMsg(id));
let runtime = buildRuntime(config);
await observer.register(runtime.snapshot);
prepareConsoleHandoff(process.env.SYU_OBSERVE_DIR, config.console.port);
log.info(`[observe] ${runtime.snapshot.rulesVersion.toUpperCase()} 快照 ${runtime.snapshot.snapshotId} · ${observer.status()}`);

/** 动作链路的依赖：发送出口、状态、开关、接收人名单、发送流水落位；index 不自己发消息 */
const actionDeps: ActionDeps = {  client,
  store,
  actions: config.actions,
  ownerQqs: config.onebot.ownerQqs,
  adminQqs: config.notify.adminQqs,
  recipients: config.notify.recipients,
  groupRecipients: config.notify.groupRecipients,
  groupOwners: config.onebot.groupOwners,
  policy: config.guard.policy,
  dataDir: config.dataDir,
};

/**
 * 配置热加载（2026-11-02 用户拍板「热重启」）：改 config.json / .env 不用停进程。
 * 能热更的：词表、阈值、条款封顶、抽检率、群规原文、链接白名单、接收人、动作开关、
 * 通知开关、后果级通知策略、采集与私聊收件箱、粗筛/终审参数、监听群名单、日志级别。
 * 必须重启进程的：ws 地址、token、dataDir（连接与落盘路径已经绑死在启动时）。
 */
let reloading = false;

function keywordCount(guard: ReturnType<typeof loadConfig>['guard']): number {
  const table = guard.keywords;
  return (
    table.redline.length +
    table.alarm.length +
    table.softAlarm.length +
    table.recordOnly.length +
    Object.values(table.rules).reduce((n, list) => n + list.length, 0) +
    Object.values(table.hints).reduce((n, list) => n + list.length, 0)
  );
}

async function reloadConfig(reason: string): Promise<string> {
  if (reloading) return '热加载正在进行，稍后再试';
  reloading = true;
  try {
    let next: ReturnType<typeof loadConfig>;
    try {
      next = loadConfig();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[reload] ${reason}：新配置没过校验，继续用旧配置 —— ${msg}`);
      return `配置有问题，没切换（继续用旧的）：\n${msg}`;
    }

    if ((next.guard.rulesVersion ?? 'v1') !== runtime.snapshot.rulesVersion) {
      return '拒绝热切群规版本：排空现有任务并重启后再切换。当前版本保持不变。';
    }
    const needRestart: string[] = [];
    if (next.onebot.wsUrl !== config.onebot.wsUrl) needRestart.push('ONEBOT_WS_URL');
    if (next.onebot.token !== config.onebot.token) needRestart.push('ONEBOT_TOKEN');
    if (next.dataDir !== config.dataDir) needRestart.push('dataDir');

    // StateStore 的额度、OneBot 和数据目录都在启动时绑定，不能把尚未生效的值记入快照。
    if (fingerprint(next.guard.budget) !== fingerprint(config.guard.budget)) needRestart.push('guard.budget');
    next.dataDir = config.dataDir;
    next.guard.budget = config.guard.budget;
    next.onebot.wsUrl = config.onebot.wsUrl;
    next.onebot.token = config.onebot.token;
    let candidate: typeof runtime;
    try {
      candidate = buildRuntime(next);
      await observer.register(candidate.snapshot);
    } catch {
      log.warn('[reload] 运行快照准备失败，保留原配置');
      return '运行快照准备失败，未切换配置';
    }
    // 此后到 config = next 之间没有 await，不会有事件看见半套判据。
    runtime = candidate;

    actionDeps.actions = next.actions;
    actionDeps.ownerQqs = next.onebot.ownerQqs;
    actionDeps.adminQqs = next.notify.adminQqs;
    actionDeps.recipients = next.notify.recipients;
    actionDeps.groupRecipients = next.notify.groupRecipients;
    actionDeps.groupOwners = next.onebot.groupOwners;
    actionDeps.policy = next.guard.policy;

    collector = new Collector({ enabled: next.collect.enabled, dir: next.collect.dir });
    inbox = new PrivateInbox({ enabled: next.inbox.enabled, dir: next.inbox.dir });
    operators = Array.from(
      new Set([...next.onebot.ownerQqs, ...next.notify.adminQqs].filter((qq) => Number.isFinite(qq) && qq > 0)),
    );
    guardGroups = new Set(next.onebot.groupIds);
    setLogLevel(next.logLevel);
    config = next;
    log.info(`[observe] ${runtime.snapshot.rulesVersion.toUpperCase()} 快照 ${runtime.snapshot.snapshotId} · ${observer.status()}`);

    log.ok(
      `[reload] ${reason}：配置已生效（词表 ${keywordCount(next.guard)} 词，阈值 redline ${next.guard.thresholds.redline} / remind ${next.guard.thresholds.remind ?? 0.6} / normal ${next.guard.thresholds.normal}，dryRun=${String(next.actions.dryRun)}，守 ${guardGroups.size} 个群）`,
    );
    let text =
      `热加载成功（${reason}）· ${runtime.snapshot.rulesVersion.toUpperCase()} 快照 ${runtime.snapshot.snapshotId}：\n` +
      `词表 ${keywordCount(next.guard)} 词、阈值 redline ${next.guard.thresholds.redline} / remind ${next.guard.thresholds.remind ?? 0.6} / normal ${next.guard.thresholds.normal}\n` +
      `dryRun=${String(next.actions.dryRun)}，动作上限 ${next.actions.actionDailyCap}/天，守 ${guardGroups.size} 个群\n` +
      `粗筛 ${next.screen.enabled ? '开' : '关'}（超时 ${next.screen.timeoutMs}ms）、终审 ${next.judge.model}（超时 ${next.judge.timeoutMs}ms）`;
    if (needRestart.length > 0) {
      text += `\n注意：${needRestart.join('、')} 变了，这类配置必须重启进程才生效（本次没动）`;
      log.warn(`[reload] ${needRestart.join('、')} 变了，需要重启进程才生效`);
    }
    return text;
  } finally {
    reloading = false;
  }
}

/** 文件变更 → 防抖 900ms 热加载；Syncthing 半截写入会校验失败，保持旧配置即可 */
let reloadTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleReload(reason: string): void {
  if (reloadTimer !== undefined) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = undefined;
    void reloadConfig(reason);
  }, 900);
}

function startConfigWatcher(): void {
  const root = process.cwd();
  const watched = [path.join(root, 'config.json'), path.join(root, '.env')];
  for (const file of watched) {
    try {
      watch(file, { persistent: false }, () => scheduleReload(`文件变更：${path.basename(file)}`));
    } catch (err) {
      log.warn(`[reload] 盯不住 ${file}（${err instanceof Error ? err.message : String(err)}），只能靠 #test reload 手动热加载`);
    }
  }
  // 学到的词写在 dataDir，文件变了也要立刻生效
  try {
    watch(config.dataDir, { persistent: false }, (event, filename) => {
      if (filename === null || filename === LEARN_FILE) scheduleReload(`文件变更：${LEARN_FILE}`);
    });
  } catch (err) {
    log.warn(`[reload] 盯不住 data 目录（${err instanceof Error ? err.message : String(err)}），学到的词要等下次热加载才生效`);
  }
}

/** 非文本段一律压成 [type] 占位，日志与送审看到的是同一份文本 */
function plainText(message: string | MessageSegment[]): string {
  if (typeof message === 'string') return message;
  return message
    .map((seg) => {
      if (seg.type === 'text') {
        const t = seg.data.text;
        return typeof t === 'string' ? t : '';
      }
      return `[${seg.type}]`;
    })
    .join('');
}

/** @机器人（at 段目标是自己）或正文以 /举报 开头 */
function isReportEvent(msg: MessageEvent): boolean {
  const selfId = String(client.selfId);
  const atToken = `[CQ:at,qq=${selfId}]`;
  if (Array.isArray(msg.message)) {
    for (const seg of msg.message) {
      if (seg.type !== 'at') continue;
      const qq = seg.data.qq;
      if (qq !== undefined && String(qq) === selfId) return true;
    }
  } else if (msg.message.includes(atToken)) {
    return true;
  }
  if (typeof msg.raw_message === 'string' && msg.raw_message.includes(atToken)) return true;
  return plainText(msg.message).trimStart().startsWith('/举报');
}

function logDecision(rec: ViolationRecord): void {
  const flags: string[] = [];
  if (rec.degraded) flags.push('降级');
  if (rec.cooledDown) flags.push('冷却');
  const tail = flags.length > 0 ? ` ${flags.join('/')}` : '';
  const why = rec.reason.length > 0 ? ` —— ${rec.reason}` : '';
  log.info(
    `[judge] 群${rec.groupId} 用户${rec.userId} 条款${rec.rule} 档${rec.severity} 置信${rec.confidence.toFixed(2)} 动作${rec.action}${tail}${why}`,
  );
}

async function runPipeline(msg: MessageEvent, asReport: boolean): Promise<void> {
  const groupId = Number(msg.group_id ?? 0);
  const ctx = pipeCtx(groupId);
  const { deps, snapshot } = runtime;
  const policy = config.guard.policy;
  // 在途 V2 使用进入时的判据。发送时还要复查当前权限，不能热加载后把旧材料交给新收件人。
  const delivery = snapshot.rulesVersion === 'v2' ? { ...actionDeps } : actionDeps;
  const initialNotify = config.notify;
  const res: PipeResult = await observePipeline(snapshot.snapshotId, observer.emit,
    () => asReport ? handleReport(msg, ctx, deps) : handleMessage(msg, ctx, deps));
  const rec = res.record && stampRecord(res.record, snapshot);
  const decision = res.decision;
  if (decision === null || rec === undefined) return;
  // 先落盘再动手：记录是证据，动作是可失败的外部调用
  await appendViolation(config.dataDir, rec);
  logDecision(rec);
  if (!guardGroups.has(groupId)) return;

  // 举报受理后的拆词（2026-11-02 用户拍板）：云端除了档位还指回「哪句话惹的祸」，
  // 判到 1 档以上就收进 data/learned-keywords.json（只进 hints：强制本地粗筛、不直通云），
  // 写完立刻热加载，下一条同样的消息就命中；私聊回主人一句「收了什么」。
  if (snapshot.rulesVersion === 'v1' && rec.channel === 'report' && rec.severity >= 1 && typeof rec.span === 'string') {
    const table = deps.rules.table;
    const taken = [
      ...table.redline,
      ...(table.alarm ?? []),
      ...(table.softAlarm ?? []),
      ...table.recordOnly,
      ...Object.values(table.rules).flat(),
      ...Object.values(table.hints ?? {}).flat(),
      ...Object.values(table.gated ?? {}).flat(),
    ];
    const learned = await recordLearned(config.dataDir, {
      span: rec.span,
      rule: rec.rule,
      groupId,
      userId: rec.userId,
      messageId: rec.messageId,
      ts: rec.ts,
      taken,
    });
    if (learned.added) {
      await reloadConfig('举报拆词入库');
      for (const qq of config.onebot.ownerQqs) {
        const tierText =
          learned.tier === 'direct'
            ? 'direct：命中直接送云'
            : 'gated：先本地确认，确认可疑才送云';
        await replyToOperator(
          actionDeps,
          qq,
          `已收词「${learned.word}」→ ${learned.rule}（${tierText}；要删就删 ${path.join(config.dataDir, LEARN_FILE)}）`,
        );
      }
    } else {
      log.debug(`[learn] 没收词「${learned.word}」：${learned.reason}`);
    }
  }

  // 通知钩子（2026-11-27 用户拍板，取代历次「秒杀级」口径）：
  // 后果级为「炸群」且策略表配了即时通知才私聊；氛围、伤人一律只记录（level.ts 的 shouldNotify）。
  // 判 0 档不再算炸群级——旧口径对红线 / R11 不看档位，「游戏语境，非开盒」这种 0 档记录也被报成秒杀。
  // 2026-11-25 的决定不变：报警词命中本身不触发私聊，终审不是炸群级就只记录。
  // 只私聊、不进群；dryRun 时只打日志。
  if (!guardGroups.has(groupId)) return;
  const alarmHit = decision.hits.some((hit) => hit.kind === 'alarm');
  const instant = shouldNotify(decision, policy);
  const noticeWhy = instant ? `判定到${IMPACT_TITLES[decision.impact]}级（${ruleTitle(rec.rule, rec.rulesVersion)}）` : undefined;
  if (alarmHit && !instant) {
    log.info(
      `[action] 群${groupId} 消息${rec.messageId} 报警词命中但后果级是「${IMPACT_TITLES[decision.impact ?? impactOf(decision)]}」（${rec.rule} ${rec.severity} 档），只记录不通知`,
    );
  }
  // 置信度门槛（2026-11-13 用户拍板）：通知与出手同一口径，低于档位门槛只记录、不私聊。
  // 原来 2 档以上的通知不看置信度，出现「群里不出手、私聊却照发」的错位。
  if (noticeWhy !== undefined && !notifyPasses(rec, deps.thresholds)) {
    log.info(
      `[action] 群${groupId} 消息${rec.messageId} 置信度 ${rec.confidence.toFixed(2)} < 门槛 ${thresholdFor(rec.rule, rec.severity, deps.thresholds)}，不通知（${noticeWhy}）`,
    );
  } else if (noticeWhy !== undefined && decision.action === 'escalate') {
    // 3 级：群内警示 + 私聊证据已经发给同一批收件人，不再补第二条通知（2026-11-02 修重复私聊）
    log.info(
      `[action] 群${groupId} 消息${rec.messageId} 3 级证据已私聊同一批收件人，跳过通知（${noticeWhy}）`,
    );
  } else if (noticeWhy !== undefined) {
    if (snapshot.rulesVersion === 'v2' && initialNotify !== config.notify) {
      log.warn('[action] 在途复查期间配置已更新，取消旧快照私聊；已保留判定记录');
      return;
    }
    const notice = await notifyOwners(delivery, {
      why: noticeWhy,
      decision,
      target: rec,
      groupId,
      live: config.notify.enabled,
    });
    if (notice.failures > 0) {
      log.error(`[action] 群${groupId} 消息${rec.messageId} 通知${noticeWhy} 有 ${notice.failures} 条没发出去（不重试）`);
    }
  }

  // reporterId 只留给日志排查：举报通道不再私聊举报人（2026-11-04 用户拍板）
  if (!guardGroups.has(groupId)) return;
  // V2 只给管理提供线索；不自动公开警告、禁言或重复私聊。
  if (snapshot.rulesVersion === 'v2') return;
  const report = await executeAction(delivery, decision, rec, groupId, Number(msg.user_id));
  if (report.failures > 0) {
    log.error(
      `[action] 群${groupId} 消息${rec.messageId} 有 ${report.failures} 条没发出去（不重试，只记日志）` +
        (report.fallback ? '，已群内 @主人 兜底' : ''),
    );
  }
}

/** `#test` 的回复出口：只私聊回发起人；runSelfTest 返回 null（不是命令/没权限）时一个字都不发 */
async function answerSelfTest(senderId: number, text: string, groupId: number): Promise<void> {
  const ctx: SelfTestContext = {
    text,
    senderId,
    startedAt,
    config,
    store,
    deps: runtime.deps,
    snapshot: runtime.snapshot,
    observation: observer.status(),
    rings,
    operators,
    collect: { enabled: collector.enabled, dir: collector.dir, lines: collector.lines },
    screen: { enabled: config.screen.enabled, degraded: runtime.screener.degraded },
    selfId: client.selfId,
    online: client.online,
    reload: () => reloadConfig('手动 #test reload'),
  };
  const reply = await runSelfTest(ctx);
  if (reply === null) return;
  log.info(`[selftest] ${senderId} 的 #test 已私聊回复（${reply.length} 字，群${groupId}）`);
  await replyToOperator(actionDeps, senderId, reply);
}

/**
 * 私聊收件箱（用户 2026-11-01 拍板「私聊只收不判」）：
 * 只收 OWNER_QQ 名单里的人，原文落 D 盘并回一行回执；其他人私聊静默丢弃。
 * 不判定、不进 collect、不写 violations、不花云预算。
 */
async function ingestPrivate(msg: MessageEvent, senderId: number): Promise<void> {
  if (!config.inbox.enabled) return;
  if (!config.onebot.ownerQqs.includes(senderId)) return;
  const submission = inboxSubmission(msg.message);
  if (!submission) return;

  const nickname = msg.sender?.card || msg.sender?.nickname || String(senderId);
  const text = plainText(msg.message);
  const segments = Array.isArray(msg.message) ? msg.message : [];
  const rec: InboxRecord = {
    ts: localIso(new Date()),
    userId: senderId,
    nickname,
    messageId: Number(msg.message_id),
    segTypes: segments.map((seg) => seg.type),
    text,
    raw: typeof msg.raw_message === 'string' ? msg.raw_message : text,
    message: msg.message,
  };

  // 合并转发在消息里只有一个 id，内容要单独取；取不到就只留原始段（原文不丢，内容可能过期）
  if (submission.forwardId) {
    const expanded = await client.getForwardMsg(submission.forwardId);
    if (expanded !== null) rec.forward = expanded;
  }

  const seq = inbox.append(rec);
  log.info(
    `[inbox] 已存主人私聊 1 条（今天第 ${seq} 条，${rec.segTypes.join('+') || 'text'}）`,
  );
  await replyToOperator(actionDeps, senderId, `已收录 · 今日第 ${seq} 条`);
  log.info(`[inbox] 回执 → ${senderId}（今天第 ${seq} 条）`);
}

function handle(ev: OneBotEvent): void {
  if (config.mock) log.debug(`原始事件 ${JSON.stringify(ev)}`);
  if (ev.post_type !== 'message') return;
  const msg: MessageEvent = ev;
  const senderId = Number(msg.sender?.user_id ?? msg.user_id);
  const text = plainText(msg.message);

  // 私聊只认 #test（运维通道）与收件箱；不判定、不回复其他人
  if (msg.message_type === 'private') {
    if (senderId === client.selfId) return;
    // 私聊诊断（2026-11-02）：只记来源、身份和是不是命令，不记正文——
    // 出过一次「回执到底发给了谁」对不上的疑问，靠这行反查。
    const fromOwner = config.onebot.ownerQqs.includes(senderId);
    const isCmd = isSelfTestCommand(text);
    log.info(
      `[private] 收到私聊 发送者=${senderId} 消息ID=${Number(msg.message_id) || 0} 主人=${fromOwner ? '是' : '否'} 命令=${isCmd ? '是' : '否'}`,
    );
    if (isCmd) {
      void answerSelfTest(senderId, text, 0).catch((err: unknown) => {
        log.error('#test 处理出错（已吞掉，不退出进程）', err);
      });
      return;
    }
    void ingestPrivate(msg, senderId).catch((err: unknown) => {
      log.error('私聊收件出错（已吞掉，不退出进程）', err);
    });
    return;
  }

  if (msg.message_type !== 'group' || msg.group_id === undefined) return;
  if (senderId === client.selfId) return;
  if (!guardGroups.has(Number(msg.group_id))) return;
  if (client.isDuplicate(Number(msg.message_id))) return;

  const nickname = msg.sender?.card || msg.sender?.nickname || String(senderId);
  const groupId = Number(msg.group_id);
  // 这行的格式与位置都不动；判定在其后异步跑，不拖慢收消息
  log.recv(groupId, senderId, nickname, text);

  // `#test` 必须在管线之前拦下（方案 §6）：不 push 环、不落 collect、不写 violations、群里不回话
  if (isSelfTestCommand(text)) {
    void answerSelfTest(senderId, text, groupId).catch((err: unknown) => {
      log.error('#test 处理出错（已吞掉，不退出进程）', err);
    });
    return;
  }

  // 采集钩子：守卫群里每条真实消息落一行（只排队落盘，不阻塞判定）
  collector.append({
    ts: localIso(new Date()),
    groupId,
    userId: senderId,
    nickname,
    messageId: Number(msg.message_id),
    role: msg.sender?.role ?? 'member',
    text,
    segTypes: Array.isArray(msg.message) ? msg.message.map((seg) => seg.type) : ['text'],
    raw: typeof msg.raw_message === 'string' ? msg.raw_message : text,
  });

  const asReport = isReportEvent(msg);
  runPipeline(msg, asReport).catch((err: unknown) => {
    // 单条消息炸了不能带走进程；appendViolation 在判定之后才动盘，不会写半条记录
    log.error('判定链路出错（已吞掉，不退出进程）', err);
  });
}

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  log.info(`收到 ${signal}，断开协议端并落盘状态`);
  client.close();
  try {
    await store.flush();
  } catch (err) {
    log.error('退出前状态落盘失败', err);
  }
  try {
    await collector.flush();
  } catch (err) {
    log.error('退出前采集队列没排干', err);
  }
  try {
    await inbox.flush();
  } catch (err) {
    log.error('退出前私聊收件队列没排干', err);
  }
  await observer.flush();
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

log.info(
  `守卫机器人启动（${RUNNING_VERSION} · PID ${process.pid}，dryRun=${String(config.actions.dryRun)}），连 ${config.onebot.wsUrl}，守 ${guardGroups.size} 个群`,
);
const sampleRates = config.judge.sample;
log.info(
  sampleRates === undefined
    ? '送云抽样：config.json 未配 judge.sample → suspicious 全送、clean 不抽、unknown 按时间（0–8 点 0.01，其余 0.05）'
    : `送云抽样：suspicious=${sampleRates.suspicious} clean=${sampleRates.clean} unknown=${sampleRates.unknown === undefined ? '按时间' : sampleRates.unknown}`,
);
log.info(
  collector.enabled
    ? `原始流落盘：开启 → ${collector.dir}\\YYYYMMDD.jsonl（含原文与群号，仅服务器 D 盘）`
    : '原始流落盘：关闭（config.json 的 collect.enabled=false）',
);
log.info(`运维通道（#test）：${operators.join('、') || '（未配置）'}`);
log.info(
  inbox.enabled
    ? `私聊收件箱：开启 → ${inbox.dir}\\YYYYMMDD.jsonl（只收 ${config.onebot.ownerQqs.join('、') || '（未配置）'}，不判定）`
    : '私聊收件箱：关闭（config.json 的 inbox.enabled=false）',
);
const capEntries = Object.entries(config.guard.caps);
log.info(
  capEntries.length > 0
    ? `条款封顶：${capEntries.map(([rule, cap]) => `${rule} 封 ${cap} 档`).join('、')}（照常送云，只压档位）`
    : '条款封顶：未配置（所有条款按终审档位出手）',
);
const policy = config.guard.policy;
log.info(
  `通知策略：炸群=${policy.groupRisk.notify} 伤人=${policy.harm.notify} 氛围=${policy.atmosphere.notify}（只有即时那一级会私聊；强度 0 一律不通知）`,
);
const boundGroupCount = Object.keys(config.onebot.groupOwners).length;
log.info(
  boundGroupCount > 0
    ? `按群定向：${boundGroupCount} 个群有专属接收人（${Object.keys(config.onebot.groupOwners).join('、')}），其余群回退全局 OWNER_QQ`
    : '按群定向：未配置 GUARD_GROUP_OWNERS，全部群用全局 OWNER_QQ',
);
startConfigWatcher();
log.info('配置热加载：已盯住 config.json / .env / data/learned-keywords.json（改完 1 秒内生效，也可 #test reload）');
// 日报按本机环境显式启用；每次发送前重查热加载后的授权与开关。
const digestOwner = Number(process.env.SYU_DIGEST_OWNER);
const digestDir = process.env.SYU_DIGEST_DIR?.trim();
const digestGroups = digestSubscriptions(process.env.SYU_DIGEST_GROUPS);
const digestTick = process.env.SYU_DIGEST_ENABLED === '1' && digestDir && digestGroups.size > 0 && config.onebot.ownerQqs.includes(digestOwner)
  ? createDigest({
      dir: digestDir, owner: digestOwner, dataDir: config.dataDir,
      python: process.env.SYU_DIGEST_PYTHON?.trim() || 'python',
      groups: () => [...digestGroups],
      allowed: (group, owner) => digestGroups.has(group) && client.online && guardGroups.has(group) && config.onebot.ownerQqs.includes(owner)
        && config.notify.enabled && !config.actions.dryRun,
      send: (owner, part, payload) => sendDigestPart(client, owner, part, payload),
      warn: message => log.warn(`[digest] ${message}`),
    }) : undefined;
if (digestTick) {
  setInterval(() => { void digestTick(); }, 30000).unref();
  const active = [...digestGroups].filter(g => guardGroups.has(g)).length;
  log.info(`[digest] 已订阅 ${digestGroups.size} 个群，其中受守 ${active} 个；09:30 起在线检查，受通知及干跑开关约束`);
  if (active < digestGroups.size) log.warn('[digest] 已忽略不在守卫名单内的订阅群');
} else if (process.env.SYU_DIGEST_ENABLED === '1') log.warn('[digest] 日报停用，请检查 SYU_DIGEST_GROUPS、独立目录及主人授权');
client.connect();
