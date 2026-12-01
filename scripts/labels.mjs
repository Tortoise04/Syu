// 人工标签：node scripts/labels.mjs <命令> […]
//
//   stats                                 库里有多少判定、标签
//   export-batch [--size=300] [--out=<csv>] [--force]
//                                         从库里抽一批待标的，写成标注页要的 CSV
//   set <群号> <消息ID> <结论> [备注]       写一条人工结论
//   import-csv <csv 路径>                 导入标注页导出的 CSV（按列名取：群号 / 消息ID / 人工档位 或 人工结论 / 人工备注）
//   list [--limit=20]                     最近写入的人工结论
//
// 结论认三种写法：中文（无违规 / 氛围 / 伤人 / 炸群）、英文（none / atmosphere / harm / groupRisk）、
// 旧四档（0 / 1 / 2 / 3，对应 无违规 / 氛围 / 伤人 / 炸群）。
//
// 人工结论的用途（方案 §18、§19）：判例以它为准，覆盖模型的结论。库里没有这条判定时结论也会存下，
// 但不进生效判例（会提示「库里没有这条判定」）。
//
// 默认库取环境变量 SYU_DB（.env 里可写），未设置时落到 <仓库>/data/db/guard.db；--db=<路径> 可覆盖。
// export-batch 只读库；其余命令只写 labels 表，不动 decisions。
// 批次 CSV 含违规原文，默认落在 data/labels/（不进 git）。
import path from 'node:path';
import fs from 'node:fs';
import {
  openDecisionDb,
  setLabel,
  importLabelsCsv,
  parseVerdict,
  dbStats,
  listLabels,
  pickLabelBatch,
  toCsvRow,
  resolveDbPath,
  DEFAULT_BATCH_SIZE,
} from '../src/decisions.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // 没有 .env：只用进程环境变量
}
const argv = process.argv.slice(2);
const flag = (name) => argv.find((a) => a.startsWith('--' + name + '='));
const dbArg = flag('db');
const DB = dbArg === undefined ? resolveDbPath(ROOT) : path.resolve(ROOT, dbArg.slice(5));
const limitArg = flag('limit');
const LIMIT = limitArg === undefined ? 20 : Number(limitArg.slice(8)) || 20;
const positional = argv.filter((a) => !a.startsWith('--'));
const [cmd, ...args] = positional;

const NAMES = { none: '无违规', atmosphere: '氛围', harm: '伤人', groupRisk: '炸群' };
const fmt = (m) => Object.entries(m).sort().map(([k, v]) => `${k}: ${v}`).join(' / ');
const pad2 = (n) => String(n).padStart(2, '0');
const localYmd = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;

function die(message) {
  console.error(message);
  process.exit(1);
}

function needDb() {
  if (!fs.existsSync(DB)) die(`还没有库：${DB}（先跑 node scripts/build-db.mjs）`);
}

if (cmd === 'stats') {
  needDb();
  const db = openDecisionDb(DB);
  const s = dbStats(db);
  console.log(`库：${DB}`);
  console.log(`  decisions ${s.decisions} 行（强度 ${fmt(s.bySeverity)}），时间 ${s.firstTs ?? '—'} .. ${s.lastTs ?? '—'}`);
  console.log(`  后果级 ${fmt(s.byImpact)}`);
  console.log(`  人工标签 ${s.labels} 条（覆盖了模型结论的 ${s.humanOverridden} 条）；生效判例 pos ${s.effective.pos} / neg ${s.effective.neg}`);
} else if (cmd === 'list') {
  needDb();
  const db = openDecisionDb(DB);
  const rows = listLabels(db, LIMIT);
  if (rows.length === 0) {
    console.log('还没有人工标签。');
  } else {
    for (const r of rows) {
      const head = r.ts === null ? '（库里没有这条判定）' : `${String(r.ts).slice(0, 19)} ${r.rule} ${r.severity} 档`;
      const note = r.note === '' ? '' : `｜${r.note}`;
      console.log(`群${r.groupId} 消息${r.messageId}  ${head}  模型:${NAMES[r.modelImpact ?? 'none']} → 人工:${NAMES[r.verdict]}${note}`);
    }
  }
} else if (cmd === 'export-batch') {
  needDb();
  const sizeArg = flag('size');
  const size = sizeArg === undefined ? DEFAULT_BATCH_SIZE : Number(sizeArg.slice(7));
  if (!Number.isInteger(size) || size < 0) die('--size 要是非负整数');
  const outArg = flag('out');
  const out = outArg === undefined ? path.join(ROOT, 'data', 'labels', `待标-${localYmd(new Date())}.csv`) : path.resolve(process.cwd(), outArg.slice(6));
  // --impacts=harm:60,groupRisk:40 → 定向抽（不分给其它层），用于第二轮补样
  const impactsArg = flag('impacts');
  let quotas;
  if (impactsArg !== undefined) {
    quotas = {};
    for (const part of impactsArg.slice(10).split(',')) {
      const [name, num] = part.split(':');
      const key = parseVerdict((name ?? '').trim());
      const n = Number((num ?? '').trim());
      if (key === null) die(`--impacts 里的层名不认识：${name}（认 none / atmosphere / harm / groupRisk，也认中文）`);
      if (!Number.isInteger(n) || n < 0) die(`--impacts 里的条数要是非负整数：${part}`);
      quotas[key] = n;
    }
    if (Object.keys(quotas).length === 0) die('--impacts 至少要写一层');
  }
  // --rule=R4,R11 → 只抽这些条款（补漏报样本时用）
  const ruleArg = flag('rule');
  const rules = ruleArg === undefined ? undefined : ruleArg.slice(7).split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  if (rules !== undefined && rules.length === 0) die('--rule 至少要写一个条款');
  // 页面把进度按「批次名」存在浏览器里；覆盖同名文件会让已经点过的进度对不上，所以默认不覆盖
  if (fs.existsSync(out) && !argv.includes('--force')) {
    die(`已存在 ${out}。换一个 --out，或确认这一批没标过再加 --force 覆盖。`);
  }
  const db = openDecisionDb(DB);
  const rows = pickLabelBatch(db, quotas === undefined ? { size, rules } : { quotas, rules });
  if (rows.length === 0) die('库里没有待标的判定了。');
  const header = ['编号', '现判档位', '时间', '群号', 'QQ', '昵称', '消息ID', '原话', '条款', '置信度', '通道', '判定理由', '是否送云', '模型后果级', '人工档位', '人工备注'];
  const lines = [
    toCsvRow(header),
    ...rows.map((r, i) =>
      toCsvRow([i + 1, r.severity, r.ts, r.groupId, r.userId, r.nickname, r.messageId, r.text, r.rule, r.confidence, r.channel, r.reason, r.sampled ? '是' : '否', NAMES[r.impact], '', '']),
    ),
  ];
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // 带 BOM：用 Excel 直接打开中文不乱码；parseCsv 会把它去掉
  fs.writeFileSync(out, '\ufeff' + lines.join('\r\n') + '\r\n', 'utf8');
  const by = {};
  for (const r of rows) by[NAMES[r.impact]] = (by[NAMES[r.impact]] || 0) + 1;
  const bySev = {};
  for (const r of rows) bySev[r.severity] = (bySev[r.severity] || 0) + 1;
  console.log(`待标批次：${out}`);
  console.log(`  ${rows.length} 条（${quotas === undefined ? '炸群级全收，其余均分' : '定向：' + Object.entries(quotas).map(([k, v]) => `${NAMES[k]} ${v}`).join('、')}）：${Object.entries(by).map(([k, v]) => `${k} ${v}`).join('、')}`);
  // 整批同档 = 标了也算不出差异（2026-12-01 用户要求：全 0 档的批次不要塞给他）
  console.log(`  档位分布：${[0, 1, 2, 3].map((s) => `${s} 档 ${bySev[s] || 0}`).join('、')}${Object.keys(bySev).length === 1 ? '  ← 整批同档，没有区分度，换一批' : ''}`);
  console.log(`  下一步：node scripts/gen-annotate.mjs "${out}"`);
} else if (cmd === 'set') {
  needDb();
  const groupId = Number(args[0]);
  const messageId = Number(args[1]);
  const verdict = args[2] === undefined ? null : parseVerdict(args[2]);
  if (!Number.isInteger(groupId) || !Number.isInteger(messageId)) die('用法：labels.mjs set <群号> <消息ID> <结论> [备注]');
  if (verdict === null) die(`不认识的结论「${args[2] ?? ''}」：认 无违规/氛围/伤人/炸群、none/atmosphere/harm/groupRisk、或 0/1/2/3`);
  const note = args.slice(3).join(' ');
  const db = openDecisionDb(DB);
  const result = setLabel(db, { groupId, messageId, verdict, note, source: 'cli' });
  console.log(
    result === 'applied'
      ? `已写入：群${groupId} 消息${messageId} → ${NAMES[verdict]}${note === '' ? '' : `（${note}）`}，判例以人工结论为准。`
      : `已写入：群${groupId} 消息${messageId} → ${NAMES[verdict]}。注意：库里没有这条判定，它不进生效判例。`,
  );
} else if (cmd === 'import-csv') {
  needDb();
  const file = args[0];
  if (file === undefined) die('用法：labels.mjs import-csv <csv 路径>');
  const abs = path.resolve(process.cwd(), file);
  if (!fs.existsSync(abs)) die(`找不到 CSV：${abs}`);
  const db = openDecisionDb(DB);
  const stats = importLabelsCsv(db, fs.readFileSync(abs, 'utf8'), `csv:${path.basename(abs)}`);
  console.log(`${path.basename(abs)}：数据行 ${stats.rows}，写入 ${stats.labeled} 条人工结论`);
  const skipped = Object.entries(stats.skipped);
  if (skipped.length > 0) console.log(`  跳过 ${skipped.map(([why, n]) => `${why} ${n}`).join('、')}`);
  if (stats.labeled > 0) console.log(`  库里现在：人工标签 ${dbStats(db).labels} 条`);
} else {
  console.log('用法：node scripts/labels.mjs stats | export-batch [--size=300] [--out=<csv>] [--force] | set <群号> <消息ID> <结论> [备注] | import-csv <csv 路径> | list [--limit=20]');
  console.log(`默认库：${path.relative(ROOT, DB) || DB}`);
  process.exit(cmd === undefined ? 0 : 1);
}
