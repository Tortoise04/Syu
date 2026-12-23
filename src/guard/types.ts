/**
 * 守卫管线的共享契约。由调度方维护，各模块只读不改：
 * 模块需要额外类型就在自己的文件里定义，不要往这里加。
 * 这里只有类型，没有运行时代码。
 */

/** 两个版本的存储并集；运行时必须用对应版本的白名单解析。 */
export type RuleId =
  | 'R1'
  | 'R2'
  | 'REDLINE'
  | 'R3'
  | 'R4'
  | 'R5'
  | 'R6'
  | 'R7'
  | 'R8'
  | 'R9'
  | 'R10'
  | 'R11'
  | 'OTHER';

/**
 * 处置强度，见方案第 4 节：0 只记录 / 1 轻 / 2 中 / 3 重。
 * 2026-11-27 起只表示「内容多重」，不再直接决定通知——通知看 Impact 与 guard.policy。
 */
export type Severity = 0 | 1 | 2 | 3;

/**
 * 后果级（2026-11-27 用户拍板「命名用后果」，不按罪名）。
 * 判定只回答「发生了什么」；要不要通知由 guard.policy 决定，两件事分开。
 *
 * 2026-12-01 起改由终审直接判（方案 §21）：400 条人工标注里，按条款 + 强度算出来的
 * 后果级只有 26.8% 与人工一致——同一句「我艹死你」两条都判 3 档，一条该算氛围、
 * 一条该算伤人，纯函数物理上分不开。条款只作兜底。
 */
export type Impact = 'none' | 'atmosphere' | 'harm' | 'groupRisk';

/**
 * 这个后果级是谁定的（2026-12-01）：
 * - model：终审在结论里直接给的，主路径。
 * - rule：模型没给 / 解析失败 / 判定降级时，由 level.ts 的 impactOf(rule, severity) 兜底算的。
 * 不写进记录就没法把「模型判的」与「规则算的」分开统计，评测会混。
 */
export type ImpactSource = 'model' | 'rule';

/** 为什么送审。冷却只压 action，不压送审；预算才压一切（举报除外） */
export type Channel = 'keyword' | 'link' | 'screen' | 'gated' | 'report' | 'sample';

/** 本地粗筛三态。unknown 是「没筛成」，不是「干净」，不允许被当成 clean 放行 */
export type ScreenVerdict = 'clean' | 'suspicious' | 'unknown';

export interface ScreenResult {
  verdict: ScreenVerdict;
  /** 只有 suspicious 时有意义：粗筛猜的条款 */
  rule?: RuleId;
  /** 0..1，粗筛自报的可疑度，仅供参考，不参与判定 */
  score?: number;
  detail?: string;
  /** 模型给出的逐字违规片段（A 举证式提示词才有；空 = 没举证） */
  evidence?: string;
  /** 模型给的一句话理由 */
  reason?: string;
  /** true = 降级模式（本地模型没开/超时/报错），必须同时体现在判定记录里 */
  degraded: boolean;
}

/** 一条消息的上下文快照；判定只读快照，不回读环形缓冲 */
export interface ContextItem {
  coverageGaps?: string[];
  /** 与 images 逐项对应，避免跨包拼接。 */
  imageSources?: string[];
  quote?: string;
  messageId: number;
  userId: number;
  nickname: string;
  /** 秒级时间戳（OneBot 的 time 字段） */
  time: number;
  /** 归一化正文，图片段占位为 [image] */
  text: string;
  /** 本条消息里的图片（URL 或 base64，由 judge 决定怎么拼） */
  images: string[];
  /** 合并转发的 id（方案 §25）；内容要另调 get_forward_msg 展开 */
  forwardIds?: string[];
  /** 图片 OCR 认出来的文字（方案 §24）；没跑 OCR 或没认出来就没有这个字段 */
  ocrText?: string;
  /** 被举报/被追问的那条 */
  isTarget: boolean;
}

export interface KeywordHit {
  rule: RuleId;
  /** 命中的词，保留原始大小写便于日志核对 */
  word: string;
  /** alarm = 报警词（炸群/喊停），直通云但不预设条款，rule 落成 OTHER 由终审定；
   *  hint = 低精度词/软报警词，命中只强制过本地粗筛，不直通云；
   *  gated = 需本地确认的词（如 731/垃圾），命中先跑带思考的本地确认，可疑才送云 */
  kind: 'redline' | 'rule' | 'link' | 'flood' | 'alarm' | 'hint' | 'gated';
  /** false = 命中但要记录不送审（例：允许的群内交易词 出号/收号/代练/代充） */
  mustJudge: boolean;
}

export interface JudgeInput {
  channel: Channel;
  target: ContextItem;
  /** 时间升序，含 target */
  context: ContextItem[];
  /** 群规原文 */
  rulesText: string;
  /** 同一 message_id 的所有关键词命中已合并，一次送审 */
  keywordHits: KeywordHit[];
}

export interface JudgeResult {
  manualReview?: boolean;
  severity: Severity;
  /** 0..1 */
  confidence: number;
  reason: string;
  /** 只信枚举值；模型给了非法值已归 OTHER，且 OTHER 不进当日条款计数 */
  rule: RuleId;
  /** 模型原始输出尾部，排障用 */
  raw?: string;
  /** true = 没拿到有效终审（网络/超时/非 JSON/预算），按「只记录不动手」处理 */
  degraded: boolean;
  /**
   * 后果级（2026-12-01）：终审直接判。没给 = 走 level.ts 的 impactOf 兜底，
   * 不能把「模型说有」和「模型没说」混成同一个值。
   */
  impact?: Impact;
  /** 同一判定里额外命中的条款，写进同一条记录 */
  extraRules?: RuleId[];
  /** 导致判定的最短原话片段（云端拆词，2026-11-02）：举报受理后据它补词表 */
  span?: string;
}

/**
 * 最终动作。none 也包括「判定成立但被冷却压在只记录」的情况。
 * notify（2026-11-02）：色情静默档——群里一个字不发，只私聊收件人。
 */
export type ActionTaken = 'none' | 'remind' | 'warn' | 'escalate' | 'mute' | 'notify';

export interface Decision {
  rulesVersion?: 'v1' | 'v2';
  channel: Channel;
  rule: RuleId;
  severity: Severity;
  confidence: number;
  action: ActionTaken;
  reason: string;
  hits: KeywordHit[];
  degraded: boolean;
  /** 被冷却拦住、只记录没动作 */
  cooledDown: boolean;
  /** 后果级：none / atmosphere 氛围 / harm 伤人 / groupRisk 炸群（终审直判，兜底见 level.ts） */
  impact: Impact;
  /** 这个 impact 是模型判的还是规则兜底算的（2026-12-01） */
  impactSource: ImpactSource;
}

/** violations.jsonl 一行一条，判 0 级的也写 */
export interface ViolationRecord {
  /** 二次确认只记结果，不保存前文或额外模型响应；clear 仅代表本地减审，非终审结论。 */
  localConfirm?: { policy: string; result: import('./v2-confirm.ts').ConfirmResult; ms: number };
  reviewShadow?: { wouldJudge: true; sampleRoll: number; sampleRate: number };
  manualReview?: boolean;
  coverageGaps?: string[];
  /** 旧流水无版本按 v1 解读，不能把新快照补写给历史记录。 */
  rulesVersion?: 'v1' | 'v2';
  snapshotId?: string;
  /** 本地 ISO 时间 */
  ts: string;
  groupId: number;
  userId: number;
  nickname: string;
  messageId: number;
  channel: Channel;
  /** 原文摘要，最长 200 字 */
  text: string;
  /**
   * 图片 OCR 认出来的文字（方案 §24，2026-12-12）：最长 200 字。
   * 只有走过 OCR 的图片消息才有；和 text 分开，读的一侧能分清「原文」和「图里认出来的」。
   */
  ocrText?: string;
  rule: RuleId;
  extraRules: RuleId[];
  severity: Severity;
  /**
   * 后果级（2026-11-27）：只在强度 ≥ 1 时写；没有这个字段就是 none（无违规）。
   * 老记录没有它，读的时候按缺省处理。
   */
  impact?: Impact;
  /**
   * 后果级出处（2026-12-01）：model = 终审判的，rule = impactOf 兜底算的。
   * 老记录没有这个字段，一律视为 rule —— 那时候确实全是算出来的。
   */
  impactSource?: ImpactSource;
  confidence: number;
  reason: string;
  keywords: string[];
  action: ActionTaken;
  cooledDown: boolean;
  degraded: boolean;
  /** 是否被抽中送云端终审；没走抽检的通道（必判/举报/只记录词）不写这个字段 */
  sampled?: boolean;
  /** 抽签结果 [0,1)，配合 sampleRate 可事后复算「为什么这条没送云」 */
  sampleRoll?: number;
  /** 本条适用的抽检率 */
  sampleRate?: number;
  /**
   * 粗筛当时猜的条款（只在走了粗筛、没进终审的记录里写）。
   * 和 rule 分开：rule 是「判定结论的条款」，hintRule 是「8B 的猜测」，
   * 混在一起会让控制台把猜测显示成判定（2026-11-01 假 R5/R9 的根源）。
   */
  hintRule?: RuleId;
  /** 粗筛自报的可疑度 0..1，仅供参考 */
  screenScore?: number;
  /** 粗筛给出的逐字证据片段（A 举证式提示词；空 = 没举证） */
  screenEvidence?: string;
  /** 粗筛给的一句话理由 */
  screenReason?: string;
  /** 云端拆出的「导致判定的最短原话」（举报受理后据它补词表，2026-11-02） */
  span?: string;
  /** 真正发出去的那条文案（动作层填；dryRun 或没动手时留空） */
  sentText?: string;
}
