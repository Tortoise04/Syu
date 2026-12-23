/**
 * 判定记录的统计口径（方案 §22，2026-12-06）：把 violations.jsonl 的每一行归到互斥的一类，再按日 / 周 / 月汇总。
 *
 * 只读 data/ 下的两个文件，不依赖守卫的判定实现，也不碰判定库。命令行 `scripts/stats.mjs` 与控制台的
 * 看板和日报共用分类、计数；不依赖守卫运行状态。
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import readline from 'node:readline';
import { embedJson } from './embedJson.ts';

/** 一行判定记录（或发出记录）：只按字段名取值，不要求字段齐全 */
export type StatsRow = Record<string, unknown>;

/** 只记录词的理由是 pipeline.ts 里写死的一句 */
const RECORD_ONLY_REASON = '允许的群内交易词，只记录';

export const PASS_LABELS: Record<string, string> = {
  screenClean: '粗筛判干净',
  forwardEmpty: '转发展开后无文字',
  image: '纯图片',
  gatedClean: '本地确认判干净',
  recordOnly: '只记录词',
};

/** 漏审小类，顺序就是看板上的顺序；名字与 PeriodCounts 里的计数字段同名 */
export const MISS_LABELS: Record<string, string> = {
  notSampled: '粗筛可疑·没抽中',
  budget: '预算用完被拦',
  gatedTimeout: '本地确认超时',
  screenTimeout: '粗筛失败·未复检',
  ocrFailed: '图片识别失败',
  forwardFailed: '转发未展开',
  judgeFailed: '送审了但终审失败',
};

/** 「预算用完被拦」再按被拦前走到哪一步分 */
export const ORIGIN_LABELS: Record<string, string> = {
  keyword: '关键词 / 链接',
  gated: '本地确认可疑后',
  screenSuspicious: '粗筛可疑',
  screenClean: '粗筛干净（抽中复核）',
  screenUnknown: '粗筛没判成',
  other: '其他',
};

// 老行没有版本标签，按 V1 解释；V2 仅提供读侧兼容，不启用新判定。
export const V2_TITLES: Record<string,string> = {
  R1:'人身攻击与开盒', R2:'对立与时政评议', R4:'违规传播与严重猎奇', R5:'超限色情与现实骚扰',
  R6:'过度质询隐私', R7:'圈子宣传', R8:'角色拉踩', REDLINE:'安全红线', OTHER:'其他',
};
export function ruleVersion(r: StatsRow): 'v1' | 'v2' | 'unknown' {
  if (r.rulesVersion == null || r.rulesVersion === 'v1') return 'v1';
  return r.rulesVersion === 'v2' ? 'v2' : 'unknown';
}
function ruleKey(r: StatsRow): string {
  const v = ruleVersion(r), rule = String(r.rule);
  if (v === 'v1') return Object.hasOwn(RULE_LABELS, rule) && !rule.includes(':') ? rule : 'OTHER';
  return v === 'v2' ? 'v2:' + (Object.hasOwn(V2_TITLES, rule) ? rule : 'OTHER') : 'unknown:OTHER';
}
export const RULE_ORDER: string[] = ['REDLINE', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'OTHER',
  ...Object.keys(V2_TITLES).map(r => `v2:${r}`), 'unknown:OTHER'];
export const RULE_LABELS: Record<string, string> = {
  REDLINE: '红线',
  R3: '第3条', R4: '第4条', R5: '第5条', R6: '第6条', R7: '第7条',
  R8: '第8条', R9: '第9条', R10: '第10条', R11: '第11条',
  OTHER: '通用条款',
  ...Object.fromEntries(Object.entries(V2_TITLES).map(([k,v]) => [`v2:${k}`, `V2 ${v}`])),
  'unknown:OTHER':'版本未知',
};
export const IMPACT_LABELS: Record<string, string> = { atmosphere: '氛围', harm: '伤人', groupRisk: '炸群' };
export const CHANNEL_LABELS: Record<string, string> = {
  keyword: '关键词', link: '链接', screen: '粗筛', gated: '本地确认', report: '举报', sample: '粗筛没判成·抽中复检',
};

const DATA_OPEN = '<script id="data" type="application/json">';

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

export interface RecordClass {
  bucket: 'pass' | 'miss' | 'judged' | 'unknown';
  kind: string;
  origin?: string;
}

/**
 * 一条记录归到哪一类。顺序有讲究：预算与降级的记录档位都是 0、理由都是代码写的，先认它们；
 * 认不出的才是「送审有结论」。
 */
export function classifyRecord(rec: StatsRow): RecordClass {
  const reason = text(rec.reason);
  if (reason.startsWith('预算耗尽')) return { bucket: 'miss', kind: 'budget', origin: budgetOrigin(rec) };
  if (reason.startsWith('本地粗筛降级')) return { bucket: 'miss', kind: 'screenTimeout' };
  if (rec.channel === 'gated' && reason.startsWith('本地确认降级')) return { bucket: 'miss', kind: 'gatedTimeout' };
  if (rec.channel === 'screen' && rec.sampled === undefined) {
    if (reason.startsWith('转发消息展开失败') || reason.startsWith('转发消息未展开')) return { bucket: 'miss', kind: 'forwardFailed' };
    if (reason.startsWith('转发消息展开后无可判文字')) {
      return rec.degraded === true ? { bucket: 'miss', kind: 'ocrFailed' } : { bucket: 'pass', kind: 'forwardEmpty' };
    }
    if (rec.degraded === true && reason.startsWith('纯图片')) return { bucket: 'miss', kind: 'ocrFailed' };
  }
  if (rec.degraded === true) return { bucket: 'miss', kind: 'judgeFailed' };
  if (reason.startsWith('粗筛 clean')) return { bucket: 'pass', kind: 'screenClean' };
  if (reason.startsWith('纯图片')) return { bucket: 'pass', kind: 'image' };
  if (reason.startsWith('本地确认 clean')) return { bucket: 'pass', kind: 'gatedClean' };
  if (reason === RECORD_ONLY_REASON) return { bucket: 'pass', kind: 'recordOnly' };
  if (reason.startsWith('粗筛 suspicious')) {
    return rec.sampled === true ? { bucket: 'judged', kind: 'suspicious' } : { bucket: 'miss', kind: 'notSampled' };
  }
  // 必判（关键词 / 链接）、举报、本地确认可疑、抽中复检：没有抽签字段的通道直接就是送审
  const sent = rec.sampled === true || rec.channel === 'keyword' || rec.channel === 'link'
    || rec.channel === 'report' || rec.channel === 'gated';
  if (sent) return { bucket: 'judged', kind: 'concluded' };
  return { bucket: 'unknown', kind: 'unclassified' };
}

type OriginKey = 'keyword' | 'gated' | 'screenSuspicious' | 'screenClean' | 'screenUnknown' | 'other';

/** 预算把谁拦下了：按通道与是否抽中推断被拦前走到哪一步 */
function budgetOrigin(rec: StatsRow): OriginKey {
  if (rec.channel === 'keyword' || rec.channel === 'link') return 'keyword';
  if (rec.channel === 'gated') return 'gated';
  if (rec.channel === 'sample') return 'screenUnknown';
  // 粗筛通道：抽中签才去取预算。抽中率现在是「可疑全送、干净 0」，所以抽中的按可疑算；
  // 以后若把干净抽检率调高，这一类会混进少量「干净但抽中」的记录。
  if (rec.channel === 'screen') return rec.sampled === true ? 'screenSuspicious' : 'screenClean';
  return 'other';
}

/** 粗筛标了可疑：没抽中的、可疑后被预算拦的、可疑送审的 */
function isSuspicious(rec: StatsRow, cls: RecordClass): boolean {
  if (cls.bucket === 'miss' && cls.kind === 'notSampled') return true;
  if (cls.bucket === 'miss' && cls.kind === 'budget' && cls.origin === 'screenSuspicious') return true;
  return cls.bucket === 'judged' && rec.channel === 'screen' && rec.sampled === true;
}

/** 粗筛没判成（超时 / 报错）的全部：不管后来有没有抽中复检 */
function isScreenUnknown(rec: StatsRow, cls: RecordClass): boolean {
  if (cls.bucket === 'miss' && cls.kind === 'screenTimeout') return true;
  if (cls.bucket === 'miss' && cls.kind === 'budget' && cls.origin === 'screenUnknown') return true;
  return rec.channel === 'sample';
}

/** 一个周期（日 / 周 / 月）的全部计数 */
export interface PeriodCounts {
  records: number;
  pass: number;
  screenClean: number;
  image: number;
  gatedClean: number;
  recordOnly: number;
  /** 粗筛标了要看：没抽中 + 可疑后被预算拦 + 可疑送审 */
  suspicious: number;
  /** 送到云端并拿到结论 */
  sent: number;
  /** 下标是档位 0–3 */
  judged: number[];
  miss: number;
  notSampled: number;
  budget: number;
  gatedTimeout: number;
  screenTimeout: number;
  ocrFailed: number;
  forwardFailed: number;
  forwardEmpty: number;
  judgeFailed: number;
  budgetOrigin: Record<OriginKey, number>;
  /** 粗筛没判成（超时 / 报错）的全部 */
  screenUnknown: number;
  byChannel: Record<string, number>;
  /** 只统计 1–3 档 */
  byRule: Record<string, number>;
  byImpact: Record<string, number>;
  /** 实际发给主人的私聊条数 */
  notify: number;
}

export interface PeriodRow extends PeriodCounts {
  key: string;
  label: string;
}

/** 明细只留看板要显示的字段，原文照抄不改 */
export interface DetailItem {
  t: string;
  x: string;
  w: string;
  [key: string]: unknown;
}

export interface StatsData {
  generatedAt: string;
  from: string;
  to: string;
  range: { first: string; last: string };
  total: number;
  badLines: number;
  /** 分不进任何一类的记录：理由开头 → 条数 */
  unknown: [string, number][];
  notifyCounted: number;
  periods: { day: PeriodRow[]; week: PeriodRow[]; month: PeriodRow[] };
  details: { d: string; miss: DetailItem[]; viol: DetailItem[] }[];
}

export function emptyCounts(): PeriodCounts {
  return {
    records: 0,
    pass: 0,
    screenClean: 0,
    image: 0,
    gatedClean: 0,
    recordOnly: 0,
    suspicious: 0,
    sent: 0,
    judged: [0, 0, 0, 0],
    miss: 0,
    notSampled: 0,
    budget: 0,
    gatedTimeout: 0,
    screenTimeout: 0,
    ocrFailed: 0,
    forwardFailed: 0,
    forwardEmpty: 0,
    judgeFailed: 0,
    budgetOrigin: { keyword: 0, gated: 0, screenSuspicious: 0, screenClean: 0, screenUnknown: 0, other: 0 },
    screenUnknown: 0,
    byChannel: {},
    byRule: {},
    byImpact: {},
    notify: 0,
  };
}

/** 小类名与计数字段同名，直接加一；名字对不上（不该发生）就不加，由自检发现 */
function bumpNamed(c: PeriodCounts, kind: string): void {
  if (!Object.prototype.hasOwnProperty.call(c, kind)) return;
  (c as unknown as Record<string, number>)[kind] += 1;
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/** 把一条记录的归类记进一份计数 */
export function addCounts(c: PeriodCounts, rec: StatsRow, cls: RecordClass): void {
  if (cls.bucket === 'pass') {
    c.pass += 1;
    bumpNamed(c, cls.kind);
  } else if (cls.bucket === 'miss') {
    c.miss += 1;
    bumpNamed(c, cls.kind);
    if (cls.kind === 'budget') c.budgetOrigin[(cls.origin ?? 'other') as OriginKey] += 1;
  } else if (cls.bucket === 'judged') {
    const raw = Number(rec.severity);
    const sev = Number.isInteger(raw) && raw >= 0 && raw <= 3 ? raw : 0;
    c.sent += 1;
    c.judged[sev] += 1;
    bump(c.byChannel, text(rec.channel) || 'other');
    if (sev >= 1) {
      bump(c.byRule, ruleKey(rec));
      const impact = text(rec.impact);
      if (impact !== '' && impact !== 'none') bump(c.byImpact, impact);
    }
  }
  if (isSuspicious(rec, cls)) c.suspicious += 1;
  if (isScreenUnknown(rec, cls)) c.screenUnknown += 1;
}

/** 'YYYY-MM-DD' → 所在周的周一 */
export function weekKey(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const t = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
  const dow = (new Date(t).getUTCDay() + 6) % 7;
  return new Date(t - dow * 86_400_000).toISOString().slice(0, 10);
}

function detailItem(rec: StatsRow): DetailItem {
  return {
    t: text(rec.ts).slice(11, 16),
    g: rec.groupId,
    n: rec.nickname,
    x: text(rec.text),
    r: ruleVersion(rec) === 'v1' ? rec.rule : ruleKey(rec),
    s: rec.severity,
    i: rec.impact,
    c: rec.confidence,
    w: text(rec.reason),
    sr: rec.screenReason,
    ch: rec.channel,
    k: rec.keywords,
  };
}

/** 周期标签：日 / 周 / 月各一种写法 */
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const pad2 = (n: number): string => String(n).padStart(2, '0');
function dayLabel(d: string): string {
  const dt = new Date(`${d}T00:00:00`);
  return `${d.slice(5)} 周${WEEKDAYS[(dt.getDay() + 6) % 7] ?? ''}`;
}
function weekLabel(w: string): string {
  const [y, m, d] = w.split('-').map(Number);
  const end = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + 6));
  return `${w.slice(5).replace('-', '/')} 起（至 ${pad2(end.getUTCMonth() + 1)}/${pad2(end.getUTCDate())}）`;
}
function monthLabel(mo: string): string {
  return `${mo.slice(0, 4)} 年 ${Number(mo.slice(5))} 月`;
}

/**
 * 汇总。records / sentRecords 是异步可迭代（一行一个对象，坏行给 null）；from / to 是含端点的本地日期。
 * 返回值全部是普通对象，可直接内嵌进页面。
 */
export async function aggregate(
  records: AsyncIterable<StatsRow | null>,
  sentRecords: AsyncIterable<StatsRow | null>,
  range: { from?: string; to?: string } = {},
): Promise<StatsData> {
  const from = range.from ?? '';
  const to = range.to ?? '';
  const day = new Map<string, PeriodCounts>();
  const week = new Map<string, PeriodCounts>();
  const month = new Map<string, PeriodCounts>();
  const details = new Map<string, { miss: DetailItem[]; viol: DetailItem[] }>();
  const unknown = new Map<string, number>();
  let total = 0;
  let badLines = 0;
  let first = '';
  let last = '';
  const inRange = (d: string): boolean => (from === '' || d >= from) && (to === '' || d <= to);

  for await (const rec of records) {
    if (rec === null || typeof rec !== 'object') {
      badLines += 1;
      continue;
    }
    const d = /^\d{4}-\d{2}-\d{2}/.test(text(rec.ts)) ? text(rec.ts).slice(0, 10) : '';
    if (d === '') {
      badLines += 1;
      continue;
    }
    if (!inRange(d)) continue;
    total += 1;
    if (first === '' || d < first) first = d;
    if (d > last) last = d;

    const w = weekKey(d);
    const mo = d.slice(0, 7);
    if (!day.has(d)) day.set(d, emptyCounts());
    if (!week.has(w)) week.set(w, emptyCounts());
    if (!month.has(mo)) month.set(mo, emptyCounts());
    const targets = [day.get(d), week.get(w), month.get(mo)];
    // 记录数先把分不了类的也算上，这样各周期的记录数相加仍等于总行数
    for (const c of targets) if (c !== undefined) c.records += 1;

    const cls = classifyRecord(rec);
    if (cls.bucket === 'unknown') {
      // 这里是 Map（后面要按条数排序输出），不能用给普通对象写的 bump
      const head = text(rec.reason).slice(0, 24);
      unknown.set(head, (unknown.get(head) ?? 0) + 1);
      continue;
    }
    for (const c of targets) if (c !== undefined) addCounts(c, rec, cls);

    if (cls.bucket === 'miss' || (cls.bucket === 'judged' && Number(rec.severity) >= 1)) {
      if (!details.has(d)) details.set(d, { miss: [], viol: [] });
      const bucket = details.get(d);
      if (bucket === undefined) continue;
      const item = detailItem(rec);
      if (cls.bucket === 'miss') {
        item.k = cls.kind;
        if (cls.origin !== undefined) item.o = cls.origin;
        bucket.miss.push(item);
      } else {
        bucket.viol.push(item);
      }
    }
  }

  let sentLines = 0;
  for await (const s of sentRecords) {
    // 通知 = 发给主人的私聊（炸群级证据 notify / 旧口径的 escalate 私聊），且发送成功
    if (s === null || typeof s !== 'object' || s.scope !== 'private' || s.ok !== true) continue;
    if (s.kind !== 'notify' && s.kind !== 'escalate') continue;
    const d = text(s.ts).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !inRange(d)) continue;
    sentLines += 1;
    const dc = day.get(d);
    if (dc === undefined) continue; // 那天没有判定记录（比如范围裁掉了）：无处可记
    dc.notify += 1;
    const wc = week.get(weekKey(d));
    if (wc !== undefined) wc.notify += 1;
    const mc = month.get(d.slice(0, 7));
    if (mc !== undefined) mc.notify += 1;
  }

  const rows = (map: Map<string, PeriodCounts>, labelOf: (key: string) => string): PeriodRow[] =>
    [...map.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([key, c]) => ({ key, label: labelOf(key), ...c }));

  return {
    generatedAt: new Date().toISOString(),
    from,
    to,
    range: { first, last },
    total,
    badLines,
    unknown: [...unknown.entries()].sort((a, b) => b[1] - a[1]),
    notifyCounted: sentLines,
    periods: {
      day: rows(day, dayLabel),
      week: rows(week, weekLabel),
      month: rows(month, monthLabel),
    },
    details: [...details.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([d, v]) => ({ d, ...v })),
  };
}

/**
 * 逐行读 jsonl：坏行（比如镜像同步到一半的最后一行）给 null，由 aggregate 计数。
 * 文件在第一次读取时才打开：几份读取器同时建好、小的那份先读完关闭的话，轮到它时会永远等下去。
 */
export async function* readJsonl(file: string): AsyncGenerator<StatsRow | null> {
  const rl = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    const s = line.trim();
    if (s === '') continue;
    try {
      yield JSON.parse(s) as StatsRow;
    } catch {
      yield null;
    }
  }
}

async function* noRows(): AsyncGenerator<StatsRow | null> {
  // 没有发出记录文件时用它
}

/** 把汇总结果填进看板模板（scripts/stats-page.html），产出单文件页面 */
export function buildStatsPage(data: StatsData, templateHtml: string): string {
  if (typeof templateHtml !== 'string' || !templateHtml.includes(DATA_OPEN)) {
    throw new Error('模板里找不到数据段 <script id="data">');
  }
  const payload = {
    ...data,
    labels: {
      pass: PASS_LABELS,
      miss: MISS_LABELS,
      origin: ORIGIN_LABELS,
      rule: RULE_LABELS,
      impact: IMPACT_LABELS,
      channel: CHANNEL_LABELS,
      rules: RULE_ORDER.filter((r) => r !== 'OTHER').concat('OTHER'),
    },
  };
  const start = templateHtml.indexOf(DATA_OPEN) + DATA_OPEN.length;
  const end = templateHtml.indexOf('</script>', start);
  if (end < 0) throw new Error('模板里数据段没有闭合');
  return templateHtml.slice(0, start) + embedJson(payload) + templateHtml.slice(end);
}

/** 一行文字摘要：给终端看的 */
export function summarize(c: PeriodCounts): string {
  return [
    `记录 ${c.records}`,
    `可疑 ${c.suspicious}`,
    `送审 ${c.sent}`,
    `无违规 ${c.judged[0]}`,
    `1 档 ${c.judged[1]}`,
    `2 档 ${c.judged[2]}`,
    `3 档 ${c.judged[3]}`,
    `漏审 ${c.miss}（没抽中 ${c.notSampled} / 预算拦 ${c.budget} / 确认超时 ${c.gatedTimeout} / 粗筛失败未复检 ${c.screenTimeout} / 图片识别失败 ${c.ocrFailed} / 转发未展开 ${c.forwardFailed} / 终审失败 ${c.judgeFailed}）`,
    `通知 ${c.notify}`,
  ].join('｜');
}

/** 看板的日期范围；不合法时返回 Error（文案直接给请求方看） */
export function parseStatsRange(params: URLSearchParams): { from: string; to: string } | Error {
  const from = (params.get('from') ?? '').trim();
  const to = (params.get('to') ?? '').trim();
  for (const v of [from, to]) {
    if (v !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return new Error(`日期要写成 YYYY-MM-DD：${v}`);
  }
  return { from, to };
}

export interface StatsCache {
  key: string;
  sig: string;
  html: string;
}

export interface StatsSource {
  violationsPath: string;
  sentPath: string;
  templatePath: string;
  from?: string;
  to?: string;
  /** 传了就复用：范围相同且两个源文件的大小、修改时间都没变时，直接给上一次的页面 */
  cache?: StatsCache;
}

function fileSig(file: string): string {
  try {
    const st = statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

/** 生成一页看板：现算现给，守卫不用停；每次约 1 秒（23 万行） */
export async function renderStats(src: StatsSource): Promise<{ html: string; fromCache: boolean }> {
  if (!existsSync(src.violationsPath)) throw new Error(`找不到判定记录：${src.violationsPath}`);
  const key = `${src.from ?? ''}|${src.to ?? ''}`;
  const sig = `${fileSig(src.violationsPath)}|${fileSig(src.sentPath)}`;
  const cache = src.cache;
  if (cache !== undefined && cache.key === key && cache.sig === sig) return { html: cache.html, fromCache: true };
  const sentRecords = existsSync(src.sentPath) ? readJsonl(src.sentPath) : noRows();
  const data = await aggregate(readJsonl(src.violationsPath), sentRecords, { from: src.from, to: src.to });
  const html = buildStatsPage(data, readFileSync(src.templatePath, 'utf8'));
  if (cache !== undefined) {
    cache.key = key;
    cache.sig = sig;
    cache.html = html;
  }
  return { html, fromCache: false };
}
