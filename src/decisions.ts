import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Impact, RuleId, Severity, ViolationRecord } from './guard/types.ts';
import { impactOf } from './guard/level.ts';

/**
 * 判定库（SQLite，方案 §18，2026-11-27）：把「有结论的判定」和「人工结论」放进一个可查询的库里。
 *
 * 第一版刻意**不进运行时热路径**：守卫照常写 violations.jsonl，这里只由离线脚本导入，
 * 对线上零风险。运行时代码一个字节都不 import 本模块。
 *
 * 为什么是 Node 自带的 node:sqlite：不加依赖（与「唯一运行时依赖 ws」一致）。
 * 为什么不用它自带的全文索引做检索：FTS5 的默认分词把整句汉字当成一个词，
 * 实测「中文」搜不到「测试中文全文索引」——所以库只负责存，检索仍是 cases.ts 的 BM25。
 *
 * 用 Node 22.x 打开本模块时会多一行「实验特性」警告，不影响使用。
 */

/** 库结构版本：改表结构时 +1，并在 openDecisionDb 里写清怎么迁移旧库 */
export const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 一条有结论的判定一行。字段对应 guard/types.ts 的 ViolationRecord（下划线命名）。
-- 只有「送过云端终审且拿到可信结论」的记录才进来（见 hasVerdict）；本地只记录的留在 violations.jsonl。
CREATE TABLE IF NOT EXISTS decisions (
  group_id        INTEGER NOT NULL,
  message_id      INTEGER NOT NULL,
  ts              TEXT    NOT NULL,
  user_id         INTEGER NOT NULL,
  nickname        TEXT    NOT NULL,
  channel         TEXT    NOT NULL,
  rule            TEXT    NOT NULL,
  extra_rules     TEXT    NOT NULL,
  severity        INTEGER NOT NULL,
  impact          TEXT,
  -- 后果级出处（2026-12-01）：model = 终审直接判的，rule = impactOf 兜底算的。
  -- 不叫 impact_source，那个名字在 effective_cases 视图里表示「人工 / 模型」。
  impact_from     TEXT,
  confidence      REAL    NOT NULL,
  reason          TEXT    NOT NULL,
  keywords        TEXT    NOT NULL,
  action          TEXT    NOT NULL,
  cooled_down     INTEGER NOT NULL,
  degraded        INTEGER NOT NULL,
  sampled         INTEGER,
  sample_roll     REAL,
  sample_rate     REAL,
  hint_rule       TEXT,
  screen_score    REAL,
  screen_evidence TEXT,
  screen_reason   TEXT,
  span            TEXT,
  text            TEXT    NOT NULL,
  imported_at     TEXT    NOT NULL,
  PRIMARY KEY (group_id, message_id)
);
CREATE INDEX IF NOT EXISTS decisions_ts ON decisions (ts);
CREATE INDEX IF NOT EXISTS decisions_rule_severity ON decisions (rule, severity);
CREATE INDEX IF NOT EXISTS decisions_impact ON decisions (impact);

-- 人工结论。口径沿用 标定-四档-*.csv 的最后两列（人工档位 / 人工备注），键同为 群号 + 消息ID。
CREATE TABLE IF NOT EXISTS labels (
  group_id    INTEGER NOT NULL,
  message_id  INTEGER NOT NULL,
  verdict     TEXT    NOT NULL,
  note        TEXT    NOT NULL DEFAULT '',
  source      TEXT    NOT NULL,
  labeled_at  TEXT    NOT NULL,
  PRIMARY KEY (group_id, message_id)
);

-- 生效判例：有人工结论用人工的，否则用模型的。阶段 2 的判例索引从这里生成。
CREATE VIEW IF NOT EXISTS effective_cases AS
SELECT
  d.group_id, d.message_id, d.ts, d.channel, d.text, d.rule, d.severity, d.confidence, d.reason,
  COALESCE(l.verdict, d.impact, 'none') AS impact,
  CASE WHEN COALESCE(l.verdict, d.impact, 'none') = 'none' THEN 'neg' ELSE 'pos' END AS kind,
  CASE WHEN l.message_id IS NULL THEN 'model' ELSE 'human' END AS impact_source,
  l.note AS note
FROM decisions d
LEFT JOIN labels l ON l.group_id = d.group_id AND l.message_id = d.message_id;
`;

const IMPACTS: ReadonlySet<string> = new Set<Impact>(['none', 'atmosphere', 'harm', 'groupRisk']);

/** 旧四档的人工档位 → 后果级（方案 §18 的映射；目前没有真实数据走过它） */
const OLD_TIER: Readonly<Record<string, Impact>> = {
  '0': 'none',
  '1': 'atmosphere',
  '2': 'harm',
  '3': 'groupRisk',
};

/** 人工结论的中文写法 → 后果级 */
const VERDICT_NAMES: Readonly<Record<string, Impact>> = {
  none: 'none',
  atmosphere: 'atmosphere',
  harm: 'harm',
  grouprisk: 'groupRisk',
  无违规: 'none',
  氛围: 'atmosphere',
  伤人: 'harm',
  炸群: 'groupRisk',
};

/**
 * 把人工写的结论收成后果级：认英文（none / atmosphere / harm / groupRisk）、
 * 中文（无违规 / 氛围 / 伤人 / 炸群）、以及旧四档的 0 / 1 / 2 / 3。不认识返回 null。
 */
export function parseVerdict(raw: string): Impact | null {
  const key = raw.trim();
  if (key === '') return null;
  const named = VERDICT_NAMES[key.toLowerCase()];
  if (named !== undefined) return named;
  return OLD_TIER[key] ?? null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const optStr = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const tri = (v: unknown): number | null => (v === true ? 1 : v === false ? 0 : null);
const jsonArr = (v: unknown): string => (Array.isArray(v) ? JSON.stringify(v.map(String)) : '[]');

/**
 * 字符串入库再读回来之后的样子：孤立的半个代理对（U+D800–DFFF 里落单的那一半）会变成替换字符 U+FFFD。
 * 来源：record.ts 按 200 个 UTF-16 单元截断原文，可能把 emoji 切成两半（实测全库约万分之一行）。
 * 入库时这个转换由 SQLite 完成，这里只是把它写成可测的函数——建库脚本逐字段核对时按它比，
 * 否则这类行会被误报成「库与源文件不一致」。
 *
 * 故意用循环不用正则：「高位分支 | 低位分支」的交替写法在 Node 24 的非 unicode 模式下不可靠
 * （2026-11-27 实测：高位分支单独能匹配，放进交替里就不匹配了）。
 */
export function dbText(value: unknown): string {
  const s = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1]; // 完整的一对：原样保留
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += s[i];
    }
  }
  return out;
}

function hasScreenClues(rec: Partial<ViolationRecord>): boolean {
  return (
    rec.hintRule !== undefined ||
    rec.screenScore !== undefined ||
    rec.screenEvidence !== undefined ||
    rec.screenReason !== undefined
  );
}

/**
 * 这条记录算不算「有结论」：送过云端终审，且拿到了可信结论。
 *
 * - 降级（没拿到结论）不算。
 * - 置信度不大于 0 不算。
 * - sampled = true：抽中送云（粗筛 / 抽检 / gated 通道），算。
 * - sampled = false：抽了签没送，不算。
 * - sampled 没写：词表直送 / 链接 / 举报通道算；但带粗筛线索字段的是「本地确认 clean」那类只记录行，不算。
 *   （recordOnly 词与纯图片的置信度是 0，已被上面挡掉。）
 *
 * 这条口径在 17 万行真实记录上核对过（方案 §18）：sampled=false 而置信度 > 0 的行理由全是「未抽中终审」。
 */
export function hasVerdict(rec: Partial<ViolationRecord>): boolean {
  if (rec.degraded === true) return false;
  if (!(Number(rec.confidence) > 0)) return false;
  if (rec.sampled === true) return true;
  if (rec.sampled !== undefined) return false;
  return !hasScreenClues(rec);
}

/** 后果级：记录里已有就用记录里的（判定当时算的），没有就按现口径回填；强度 0 为空 */
function rowImpact(rec: Partial<ViolationRecord>, severity: number): string | null {
  if (severity <= 0) return null;
  const recorded = rec.impact;
  if (recorded !== undefined && recorded !== 'none' && IMPACTS.has(recorded)) return recorded;
  return impactOf({ rule: (rec.rule ?? 'OTHER') as RuleId, severity: severity as Severity });
}

/**
 * 后果级出处（2026-12-01）：记录里写了 model 就是终审判的，否则一律 rule。
 * 老记录没有这个字段——那时候的 impact 全是 impactOf 算出来的，所以默认 rule 是对的。
 * 强度 0 没有 impact，出处也就不写。
 */
function rowImpactFrom(rec: Partial<ViolationRecord>, severity: number): string | null {
  if (severity <= 0) return null;
  return rec.impactSource === 'model' ? 'model' : 'rule';
}

/**
 * 库文件默认位置：环境变量 `SYU_DB` 优先（`.env` 里的也算，脚本启动时先 `process.loadEnvFile`），
 * 否则 `<root>/data/db/guard.db`。
 *
 * 为什么允许挪走：`data/` 是 Syncthing 双向同步目录，库文件正在写的时候被对面拷走，
 * 副本可能是半截的。含违规原文的库按 AGENTS.md §3 应落 D 盘本地。
 */
export function resolveDbPath(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (env.SYU_DB ?? '').trim();
  return path.resolve(root, fromEnv === '' ? path.join('data', 'db', 'guard.db') : fromEnv);
}

/**
 * 打开（必要时新建）判定库并建好表。`:memory:` 也行（测试用）。
 *
 * 日志模式固定为 DELETE、不用 WAL：WAL 会带出 -wal / -shm 两个旁文件，库被拷走时就可能缺数据；
 * DELETE 模式下它始终是单个自包含文件。
 */
export function openDecisionDb(file: string): DatabaseSync {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.prepare('PRAGMA journal_mode = DELETE').get();
  db.exec(SCHEMA);
  // 老库补列（2026-12-01）：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，
  // 这里显式补，否则在旧库上导入会因为「没有 impact_from 这一列」整批回滚。
  const cols = db.prepare('PRAGMA table_info(decisions)').all().map((r) => String(r['name']));
  if (!cols.includes('impact_from')) db.exec('ALTER TABLE decisions ADD COLUMN impact_from TEXT');
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    'schema_version',
    String(SCHEMA_VERSION),
  );
  return db;
}

export type ImportStats = {
  /** 读到的合法 JSON 行 */
  seen: number;
  /** 新插入的判定 */
  inserted: number;
  /** 同一主键已存在、被这一条覆盖的判定 */
  updated: number;
  /** 降级：送了但没拿到结论 */
  degraded: number;
  /** 本地只记录：没送云 */
  local: number;
  /** 缺群号 / 消息号，进不了库 */
  badRow: number;
};

const UPSERT_DECISION = `
INSERT INTO decisions (
  group_id, message_id, ts, user_id, nickname, channel, rule, extra_rules, severity, impact, impact_from, confidence,
  reason, keywords, action, cooled_down, degraded, sampled, sample_roll, sample_rate,
  hint_rule, screen_score, screen_evidence, screen_reason, span, text, imported_at
) VALUES (
  ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?, ?
)
ON CONFLICT(group_id, message_id) DO UPDATE SET
  ts = excluded.ts, user_id = excluded.user_id, nickname = excluded.nickname, channel = excluded.channel,
  rule = excluded.rule, extra_rules = excluded.extra_rules, severity = excluded.severity, impact = excluded.impact,
  impact_from = excluded.impact_from,
  confidence = excluded.confidence, reason = excluded.reason, keywords = excluded.keywords,
  action = excluded.action, cooled_down = excluded.cooled_down, degraded = excluded.degraded,
  sampled = excluded.sampled, sample_roll = excluded.sample_roll, sample_rate = excluded.sample_rate,
  hint_rule = excluded.hint_rule, screen_score = excluded.screen_score, screen_evidence = excluded.screen_evidence,
  screen_reason = excluded.screen_reason, span = excluded.span, text = excluded.text, imported_at = excluded.imported_at
`;

/**
 * 把 violations.jsonl 的记录导入 decisions。幂等：同一 (群号, 消息ID) 再次出现时后一条覆盖前一条。
 * `rebuild` 先清空 decisions 再导（不动 labels）。
 * 整批在一个事务里：中途出错整批回滚，库不会停在半截。
 */
export function importViolationRecords(
  db: DatabaseSync,
  records: Iterable<unknown>,
  opts: { rebuild?: boolean; now?: () => string } = {},
): ImportStats {
  const importedAt = (opts.now ?? (() => new Date().toISOString()))();
  const stats: ImportStats = { seen: 0, inserted: 0, updated: 0, degraded: 0, local: 0, badRow: 0 };
  const exists = db.prepare('SELECT 1 AS x FROM decisions WHERE group_id = ? AND message_id = ?');
  const upsert = db.prepare(UPSERT_DECISION);

  db.exec('BEGIN');
  try {
    if (opts.rebuild === true) db.exec('DELETE FROM decisions');
    for (const raw of records) {
      if (typeof raw !== 'object' || raw === null) {
        stats.badRow += 1;
        continue;
      }
      const rec = raw as Partial<ViolationRecord>;
      stats.seen += 1;
      // 当前判例库仍属 V1。未来条款同号不同义，不能污染 V1 检索或触发旧兜底。
      if (rec.rulesVersion != null && rec.rulesVersion !== 'v1') {
        stats.badRow += 1;
        continue;
      }
      // 先落成布尔再用：下面写库还要用它；在上面直接比较 rec.degraded 会把类型收窄，后面再比就成了多余比较
      const degraded = rec.degraded === true;
      if (degraded) {
        stats.degraded += 1;
        continue;
      }
      if (!hasVerdict(rec)) {
        stats.local += 1;
        continue;
      }
      const groupId = Number(rec.groupId);
      const messageId = Number(rec.messageId);
      if (!Number.isInteger(groupId) || !Number.isInteger(messageId)) {
        stats.badRow += 1;
        continue;
      }
      const severity = Number(rec.severity) || 0;
      const known = exists.get(groupId, messageId) !== undefined;
      upsert.run(
        groupId,
        messageId,
        str(rec.ts),
        Number(rec.userId) || 0,
        str(rec.nickname),
        str(rec.channel),
        str(rec.rule),
        jsonArr(rec.extraRules),
        severity,
        rowImpact(rec, severity),
        rowImpactFrom(rec, severity),
        Number(rec.confidence) || 0,
        str(rec.reason),
        jsonArr(rec.keywords),
        str(rec.action),
        rec.cooledDown === true ? 1 : 0,
        degraded ? 1 : 0,
        tri(rec.sampled),
        optNum(rec.sampleRoll),
        optNum(rec.sampleRate),
        optStr(rec.hintRule),
        optNum(rec.screenScore),
        optStr(rec.screenEvidence),
        optStr(rec.screenReason),
        optStr(rec.span),
        str(rec.text),
        importedAt,
      );
      if (known) stats.updated += 1;
      else stats.inserted += 1;
    }
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      'last_import',
      JSON.stringify({ at: importedAt, rebuild: opts.rebuild === true, ...stats }),
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return stats;
}

export type LabelInput = {
  groupId: number;
  messageId: number;
  verdict: Impact;
  note?: string;
  /** 这条结论从哪来：`cli`、`csv:<文件名>`…… */
  source?: string;
  now?: () => string;
};

/**
 * 写一条人工结论（同一判定重复写以最后一次为准）。
 * 返回 applied = 库里有这条判定，结论已生效；orphan = 库里没有这条判定，结论存下了但不进生效判例。
 */
export function setLabel(db: DatabaseSync, label: LabelInput): 'applied' | 'orphan' {
  if (!IMPACTS.has(label.verdict)) throw new Error('不认识的人工结论：' + String(label.verdict));
  const labeledAt = (label.now ?? (() => new Date().toISOString()))();
  db.prepare(
    `INSERT INTO labels (group_id, message_id, verdict, note, source, labeled_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(group_id, message_id) DO UPDATE SET
       verdict = excluded.verdict, note = excluded.note, source = excluded.source, labeled_at = excluded.labeled_at`,
  ).run(label.groupId, label.messageId, label.verdict, label.note ?? '', label.source ?? 'cli', labeledAt);
  const hit = db
    .prepare('SELECT 1 AS x FROM decisions WHERE group_id = ? AND message_id = ?')
    .get(label.groupId, label.messageId);
  return hit === undefined ? 'orphan' : 'applied';
}

/**
 * RFC 4180 风格的 CSV 解析：双引号包裹、`""` 转义、引号内可有逗号和换行、CRLF / LF、UTF-8 BOM。
 * 返回每一行的字段数组；完全空白的行不产生记录，末尾没有换行符的最后一行也算。
 */
export function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (c !== '\r') {
      field += c;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

export type LabelImportStats = {
  /** CSV 里的数据行（不含表头与空行） */
  rows: number;
  labeled: number;
  /** 跳过的原因 → 条数 */
  skipped: Record<string, number>;
};

/**
 * 导入人工标注 CSV（标注页导出的格式：原 CSV 全部列 + 人工档位 / 人工备注）。
 * 按列名取值，不认列序号。必须有的列：群号、消息ID、人工档位（或 人工结论）；人工备注可选。
 * 人工档位为空的行是「还没标」，跳过并计数。重复导入以最后一次为准。
 */
export function importLabelsCsv(
  db: DatabaseSync,
  csvText: string,
  source: string,
  opts: { now?: () => string } = {},
): LabelImportStats {
  const stats: LabelImportStats = { rows: 0, labeled: 0, skipped: {} };
  const skip = (why: string): void => {
    stats.skipped[why] = (stats.skipped[why] ?? 0) + 1;
  };
  const rows = parseCsv(csvText);
  if (rows.length === 0) return stats;
  const header = rows[0].map((h) => h.trim());
  const col = (name: string): number => header.indexOf(name);
  const cGroup = col('群号');
  const cMsg = col('消息ID');
  const cTier = col('人工档位');
  const cVerdict = col('人工结论');
  const cNote = col('人工备注');
  if (cGroup < 0 || cMsg < 0 || (cTier < 0 && cVerdict < 0)) {
    throw new Error('CSV 表头缺少 群号 / 消息ID / 人工档位（或 人工结论）');
  }
  const labeledAt = (opts.now ?? (() => new Date().toISOString()))();
  const upsert = db.prepare(
    `INSERT INTO labels (group_id, message_id, verdict, note, source, labeled_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(group_id, message_id) DO UPDATE SET
       verdict = excluded.verdict, note = excluded.note, source = excluded.source, labeled_at = excluded.labeled_at`,
  );

  db.exec('BEGIN');
  try {
    for (const row of rows.slice(1)) {
      stats.rows += 1;
      const rawVerdict = (cVerdict >= 0 ? row[cVerdict] : row[cTier]).trim();
      if (rawVerdict === '') {
        skip('还没标');
        continue;
      }
      const verdict = parseVerdict(rawVerdict);
      if (verdict === null) {
        skip('结论不认识');
        continue;
      }
      const groupId = Number(row[cGroup].trim());
      const messageId = Number(row[cMsg].trim());
      if (!Number.isInteger(groupId) || !Number.isInteger(messageId)) {
        skip('群号或消息ID不是数字');
        continue;
      }
      upsert.run(groupId, messageId, verdict, cNote >= 0 ? row[cNote].trim() : '', source, labeledAt);
      stats.labeled += 1;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return stats;
}

/** CSV 一行：含引号 / 逗号 / 换行的字段用双引号包裹，引号写成两个（与 parseCsv 互逆） */
export function toCsvRow(cells: readonly unknown[]): string {
  return cells
    .map((cell) => {
      const s = cell === undefined || cell === null ? '' : String(cell);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    })
    .join(',');
}

export type LabelBatchRow = {
  groupId: number;
  messageId: number;
  ts: string;
  userId: number;
  nickname: string;
  channel: string;
  rule: string;
  severity: number;
  /** 模型的后果级；强度 0 为 none */
  impact: Impact;
  confidence: number;
  reason: string;
  /** 是否抽中送云 */
  sampled: boolean;
  text: string;
};

export type LabelBatchOptions = {
  /** 批次目标条数；炸群级比它还多时以炸群级全收为准 */
  size?: number;
  /** 打乱用的种子；同一种子同一批数据抽到的是同一批 */
  seed?: number;
  /**
   * 定向配额：给哪一层抽多少条。给了它就不再走「炸群全收 + 其余均分」的老口径，
   * 只按这里的数字抽（某一层不够就把该层全部收下，不去别层补）。
   * 用途：第二轮补样只缺伤人档和炸群档时，别再把名额分给已经够多的氛围类。
   */
  quotas?: Partial<Record<Impact, number>>;
  /**
   * 只抽这些条款（如 ['R4']）。用于补漏报样本：模型判无违规、但条款命中 R4 的那批，
   * 是「伤人档漏报」最直接的证据，随机抽 none 层抽不到它们。
   */
  rules?: string[];
};

export const DEFAULT_BATCH_SIZE = 300;
export const DEFAULT_BATCH_SEED = 20261127;

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * 抽一批待标的数据（方案 §19）：已经有人工结论的不进批次。
 *
 * - 炸群级全部收入：它会触发私聊，也是判例里最重的锚。
 * - 其余名额在 伤人 / 氛围 / 无违规 三层均分；某层不够的名额让给其它层。
 * - 结果顺序已打乱（固定种子），页面照这个顺序出题，不会先把答案念一遍。
 *
 * 纯查询，不写库。
 */
export function pickLabelBatch(db: DatabaseSync, opts: LabelBatchOptions = {}): LabelBatchRow[] {
  const size = Math.max(0, Math.trunc(opts.size ?? DEFAULT_BATCH_SIZE));
  const rand = seededRandom(opts.seed ?? DEFAULT_BATCH_SEED);
  const rules = opts.rules?.filter((r) => r.trim().length > 0) ?? [];
  const ruleFilter = rules.length === 0 ? '' : ` AND d.rule IN (${rules.map(() => '?').join(',')})`;
  const rows = db
    .prepare(
      `SELECT d.group_id, d.message_id, d.ts, d.user_id, d.nickname, d.channel, d.rule, d.severity,
              d.confidence, d.reason, d.sampled, d.text, COALESCE(d.impact, 'none') AS impact
       FROM decisions d
       LEFT JOIN labels l ON l.group_id = d.group_id AND l.message_id = d.message_id
       WHERE l.message_id IS NULL${ruleFilter}`,
    )
    .all(...rules) as Array<Record<string, unknown>>;

  const pools: Record<Impact, LabelBatchRow[]> = { groupRisk: [], harm: [], atmosphere: [], none: [] };
  for (const r of rows) {
    const impact = String(r['impact']) as Impact;
    const item: LabelBatchRow = {
      groupId: Number(r['group_id']),
      messageId: Number(r['message_id']),
      ts: String(r['ts']),
      userId: Number(r['user_id']),
      nickname: String(r['nickname']),
      channel: String(r['channel']),
      rule: String(r['rule']),
      severity: Number(r['severity']),
      impact,
      confidence: Number(r['confidence']),
      reason: String(r['reason']),
      sampled: r['sampled'] === 1,
      text: String(r['text']),
    };
    (pools[impact] ?? pools.none).push(item);
  }

  // 定向配额优先：只抽点名的层，不补位
  if (opts.quotas !== undefined) {
    const out: LabelBatchRow[] = [];
    for (const k of ['groupRisk', 'harm', 'atmosphere', 'none'] as Impact[]) {
      const want = Math.max(0, Math.trunc(opts.quotas[k] ?? 0));
      if (want === 0) continue;
      out.push(...shuffled(pools[k], rand).slice(0, Math.min(want, pools[k].length)));
    }
    return shuffled(out, rand);
  }

  const picked: LabelBatchRow[] = shuffled(pools.groupRisk, rand);
  const others: Impact[] = ['harm', 'atmosphere', 'none'];
  const quota: Record<string, number> = { harm: 0, atmosphere: 0, none: 0 };
  let rest = Math.max(0, size - picked.length);
  for (let i = 0; i < rest; i += 1) quota[others[i % others.length]] += 1;

  const take: Record<string, number> = {};
  let spare = 0;
  for (const s of others) {
    pools[s] = shuffled(pools[s], rand);
    take[s] = Math.min(quota[s], pools[s].length);
    spare += quota[s] - take[s];
  }
  // 某层不够的名额，轮流让给还有余量的层
  let progressed = true;
  while (spare > 0 && progressed) {
    progressed = false;
    for (const s of others) {
      if (spare === 0) break;
      if (take[s] < pools[s].length) {
        take[s] += 1;
        spare -= 1;
        progressed = true;
      }
    }
  }
  for (const s of others) picked.push(...pools[s].slice(0, take[s]));
  return shuffled(picked, rand);
}

export type DbStats = {
  decisions: number;
  bySeverity: Record<string, number>;
  byImpact: Record<string, number>;
  labels: number;
  /** 人工结论覆盖了模型结论的条数 */
  humanOverridden: number;
  effective: { pos: number; neg: number };
  firstTs: string | null;
  lastTs: string | null;
};

/** 库里的概况：给建库脚本收尾和日常查看用 */
export function dbStats(db: DatabaseSync): DbStats {
  const count = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
  const group = (sql: string): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const row of db.prepare(sql).all() as Array<{ k: string; n: number }>) out[row.k] = row.n;
    return out;
  };
  const range = db.prepare('SELECT MIN(ts) AS a, MAX(ts) AS b FROM decisions').get() as {
    a: string | null;
    b: string | null;
  };
  return {
    decisions: count('SELECT COUNT(*) AS n FROM decisions'),
    bySeverity: group('SELECT CAST(severity AS TEXT) AS k, COUNT(*) AS n FROM decisions GROUP BY severity'),
    byImpact: group("SELECT COALESCE(impact, 'none') AS k, COUNT(*) AS n FROM decisions GROUP BY impact"),
    labels: count('SELECT COUNT(*) AS n FROM labels'),
    humanOverridden: count("SELECT COUNT(*) AS n FROM effective_cases WHERE impact_source = 'human'"),
    effective: {
      pos: count("SELECT COUNT(*) AS n FROM effective_cases WHERE kind = 'pos'"),
      neg: count("SELECT COUNT(*) AS n FROM effective_cases WHERE kind = 'neg'"),
    },
    firstTs: range.a,
    lastTs: range.b,
  };
}

export type LabelRow = {
  groupId: number;
  messageId: number;
  verdict: Impact;
  note: string;
  source: string;
  labeledAt: string;
  ts: string | null;
  rule: string | null;
  severity: number | null;
  modelImpact: Impact | null;
  text: string | null;
};

/** 最近写入的人工结论，带对应判定的概况（库里没有这条判定时后面几项为空） */
export function listLabels(db: DatabaseSync, limit: number): LabelRow[] {
  const rows = db
    .prepare(
      `SELECT l.group_id, l.message_id, l.verdict, l.note, l.source, l.labeled_at,
              d.ts, d.rule, d.severity, d.impact, d.text
       FROM labels l LEFT JOIN decisions d ON d.group_id = l.group_id AND d.message_id = l.message_id
       ORDER BY l.labeled_at DESC LIMIT ?`,
    )
    .all(limit);
  return (rows as Array<Record<string, unknown>>).map((r) => ({
    groupId: Number(r['group_id']),
    messageId: Number(r['message_id']),
    verdict: r['verdict'] as Impact,
    note: String(r['note'] ?? ''),
    source: String(r['source'] ?? ''),
    labeledAt: String(r['labeled_at'] ?? ''),
    ts: (r['ts'] as string | null) ?? null,
    rule: (r['rule'] as string | null) ?? null,
    severity: r['severity'] === null ? null : Number(r['severity']),
    modelImpact: (r['impact'] as Impact | null) ?? null,
    text: (r['text'] as string | null) ?? null,
  }));
}
