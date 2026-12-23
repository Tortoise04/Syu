import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { addCounts, classifyRecord, emptyCounts, MISS_LABELS, readJsonl, ruleVersion } from '../stats.ts';
import type { StatsRow, PeriodCounts } from '../stats.ts';
import { ruleTitle } from './action.ts';
import { IMPACT_TITLES, impactOf } from './level.ts';
import { localIso } from './sent.ts';
import type { Impact, RuleId, Severity } from './types.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const renderer = path.join(root, 'scripts', 'digest_docx.py');
const dayOf = (date: Date) => localIso(date).slice(0, 10);
const validId = (n: number) => Number.isSafeInteger(n) && n > 0;
// 只认明确订阅，不能把空配置或非法项解释成全部受守群。
export function digestSubscriptions(raw: string | undefined): Set<number> {
  const ids = (raw ?? '').trim().split(/[,，]/).map(s => s.trim());
  if (!ids.every(id => /^[1-9]\d*$/.test(id) && validId(Number(id)))) return new Set();
  return new Set(ids.map(Number));
}

export function dueDay(now: Date): string | undefined {
  if (now.getHours() * 60 + now.getMinutes() < 570) return;
  return dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12));
}

function safe(value: unknown, max: number): string {
  const s = String(value ?? '').replace(/[\ud800-\udfff]/gu, '�').normalize('NFKC')
    .replace(/\[at:[^\]]*(?:\]|$)/gi, '@成员').replace(/(?:https?|file|base64):\/\/\S+|data:image\/\S+/gi, '[链接]')
    .replace(/\d{5,}/g, '[号码]').replace(/[\x00-\x1f\ufffe\uffff]/gu, ' ').trim();
  return Array.from(s).slice(0, max).join('');
}

type Entry = { severity: number; cells: string[] };
export type Report = {
  day: string; group: number; counts: PeriodCounts; rows: Entry[]; attention: string;
  summary: string; alerts: string[];
  /** 待人工复核/覆盖不完整的记录数：均不算「已确认正常」。 */
  pending: { total: number; manualReview: number; coverageGaps: number };
};

/** One stream per source, regardless of the number of groups. Only yesterday's violations are retained. */
export async function reports(dataDir: string, day: string, groups: number[]): Promise<Map<number, Report>> {
  const buckets = new Map(groups.map(group => [group, {
    counts: emptyCounts(), versions: {v1:0, v2:0, unknown:0},
    pending: {total:0, manualReview:0, coverageGaps:0},
    events: new Map<number | string, StatsRow>(), failed: 0, unknown: 0,
  }]));
  const alerts: string[] = [];
  for (const source of ['violations', 'sent']) {
    let broken = false;
    try {
      for await (const rec of readJsonl(path.join(dataDir, source + '.jsonl'))) {
        if (!rec || typeof rec.ts !== 'string') { broken = true; continue; }
        if (rec.ts.slice(0, 10) !== day) continue;
        const b = buckets.get(Number(rec.groupId));
        if (!b) continue;
        if (source === 'sent') {
          if (rec.scope !== 'private' || !['notify','escalate'].includes(String(rec.kind))) continue;
          if (rec.ok === true) b.counts.notify++;
          else b.failed++;
          continue;
        }
        b.counts.records++;
        b.versions[ruleVersion(rec)]++;
        // 待核与覆盖缺口是两类独立标记：同一行都可能有，总数按行去重。
        const manual = rec.manualReview === true;
        const gaps = Array.isArray(rec.coverageGaps)
          ? rec.coverageGaps.filter((g: unknown) => typeof g === 'string' && g.trim() !== '').length : 0;
        if (manual) b.pending.manualReview++;
        if (gaps > 0) b.pending.coverageGaps++;
        if (manual || gaps > 0) b.pending.total++;
        const cls = classifyRecord(rec);
        if (cls.bucket === 'unknown') { b.unknown++; continue; }
        addCounts(b.counts, rec, cls);
        if (cls.bucket !== 'judged' || ![1,2,3].includes(Number(rec.severity))) continue;
        const id = Number(rec.messageId);
        const key = Number.isSafeInteger(id) && id !== 0 ? id : `line${b.counts.records}`;
        // 同一事件多次判定保留后果最重的证据，记录与档位总数仍和看板对账。
        const prior = b.events.get(key);
        if (!prior || rank(rec) >= rank(prior)) b.events.set(key, rec);
      }
    } catch { alerts.push((source === 'sent' ? '发送' : '判定') + '流水不可读，计数可能不完整'); }
    if (broken) alerts.push(`${source} 源有坏行，已跳过`);
  }
  const output = new Map<number, Report>();
  for (const [group, b] of buckets) {
    const c = b.counts;
    const warnings = [...alerts];
    if (b.unknown) warnings.push(`未分类 ${b.unknown} 条`);
    if (!c.records && !alerts.length) warnings.push('昨日无任何判定记录，请检查机器人是否在线');
    const people = new Map<number, number>();
    let risk = 0, harm = 0;
    const rows = [...b.events.values()].sort((a,b) => String(a.ts).localeCompare(String(b.ts))).map(r => {
      const impact = effect(r);
      if (impact === 'groupRisk') risk++;
      if (impact === 'harm') harm++;
      const user = Number(r.userId);
      if (validId(user)) people.set(user, (people.get(user) ?? 0) + 1);
      const v = ruleVersion(r);
      // V1 缺省口径逐字不变；V2 用 V2 的短名并显式加前缀，未知版本绝不借用任何一版的条款名。
      const label = v === 'v1' ? ruleTitle(r.rule as RuleId, 'v1') : v === 'v2'
        ? 'V2 ' + ruleTitle(r.rule as RuleId, 'v2') : '版本未知';
      const ocr = safe(r.ocrText, 100);
      const content = safe(String(r.text ?? '').split('[图片文字]')[0], 200).replaceAll('[image]', '[图片]').replaceAll('[forward]', '[合并转发]');
      return { severity: Number(r.severity), cells: [String(r.ts).slice(11,19), safe(r.nickname, 24), impact === 'unknown' ? '待核' : IMPACT_TITLES[impact],
        content + (ocr ? ` · 图片文字：${ocr}` : ''), label, safe(r.reason, 80)] };
    });
    const versionNote = b.versions.v2 || b.versions.unknown
      ? [`群规记录：V1 ${b.versions.v1} / V2 ${b.versions.v2} / 未知 ${b.versions.unknown}`] : [];
    if (b.versions.unknown) warnings.push('有未知版本，请核对原记录');
    if (rows.some(row => row.cells[2] === '待核')) warnings.push('有后果未标明的记录，请核对');
    if (b.pending.total) warnings.push(
      `待核 ${b.pending.total} 条（人工复核 ${b.pending.manualReview}、覆盖缺口 ${b.pending.coverageGaps}），不等同已确认正常`);
    const repeated = [...people.values()].filter(n => n >= 2).length;
    const attention = risk + harm ? `炸群风险 ${risk} 起，伤人 ${harm} 起` : warnings.length ? '数据不足，请核实' : '未发现需关注的炸群或伤人事件';
    const misses = Object.entries(MISS_LABELS).filter(([key]) => Number(c[key as keyof PeriodCounts]) > 0)
      .map(([key,label]) => `${label} ${c[key as keyof PeriodCounts]}`).join('、');
    const summary = [`【群守卫·日报】${day} 周${'日一二三四五六'[new Date(day + 'T12:00:00').getDay()]} · 群 ${group}`,
      ...versionNote, ...warnings.map(w => '⚠ ' + w), `关注：${attention}；重复违规 ${repeated} 人`,
      `记录 ${c.records} · 送审有结论 ${c.sent} · 3档 ${c.judged[3]} / 2档 ${c.judged[2]} / 1档 ${c.judged[1]}`,
      `漏审 ${c.miss}${misses ? `（${misses}）` : ''}${c.budget ? '' : ' · 预算拦截 0'}`,
      `即时私聊：成功 ${c.notify} 次，失败 ${b.failed} 次`].join('\n');
    output.set(group, { day, group, counts: c, rows, attention, summary, alerts: warnings, pending: { ...b.pending } });
  }
  return output;
}
function effect(r: StatsRow): Impact | 'unknown' {
  if (Object.hasOwn(IMPACT_TITLES, String(r.impact))) return r.impact as Impact;
  if (ruleVersion(r) !== 'v1') return 'unknown';
  return impactOf({rule: r.rule as RuleId, severity: r.severity as Severity});
}
function rank(r: StatsRow) {
  const e = effect(r);
  // 待核不能排在「无违规」之后被同消息的已确认正常记录覆盖掉。
  const weight = e === 'unknown' ? 0.5 : ['none','atmosphere','harm','groupRisk'].indexOf(e);
  return weight * 4 + Number(r.severity);
}

export async function renderDoc(python: string, report: Report, file: string) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(python, ['-X', 'utf8', renderer, file], { windowsHide: true, timeout: 45000, stdio: ['pipe','ignore','ignore'] });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error('Word 渲染失败')));
    child.stdin.end(JSON.stringify(report));
  });
}

interface Options {
  dir: string; owner: number; dataDir: string; python: string;
  groups: () => number[]; allowed: (group: number, owner: number) => boolean;
  send: (owner: number, part: 'text' | 'file', payload: string) => Promise<void>;
  render?: typeof renderDoc;
  warn: (message: string) => void;
}
type State = { part: 'prepare' | 'text' | 'file' | 'done'; attempts: number; next: number; pending?: boolean; summary?: string; attached?: boolean };

function within(parent: string, child: string) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
/** 目录必须事先在同步区外建好；只允许写自己的子目录，不跟随已有目录链接。 */
export async function localDir(dir: string, dataDir: string, child: 'syu-digest' | 'syu-observe' = 'syu-digest') {
  if (!path.isAbsolute(dir)) throw Error('日报要求绝对路径');
  const base = await fs.realpath(dir);
  const project = await fs.realpath(root);
  const forbidden = [project, path.resolve(dataDir)];
  if (path.basename(path.dirname(project)).toLowerCase() === 'share') forbidden.push(path.dirname(project));
  if (forbidden.some(d => within(d,base)) || /[\\/]desktop[\\/]share(?:[\\/]|$)/i.test(base)) throw Error('日报目录不能在共享区');
  const folder = path.join(base,child);
  await fs.mkdir(folder,{recursive:true});
  if ((await fs.lstat(folder)).isSymbolicLink()) throw Error('日报目录不能是链接');
  return folder;
}
async function expire(dir: string, now: Date) {
  const cutoff = dayOf(new Date(now.getFullYear(),now.getMonth(),now.getDate()-30));
  for (const entry of await fs.readdir(dir,{withFileTypes:true})) {
    if (entry.isFile() && /^\d{4}-\d{2}-\d{2}-\d+-\d+\.(?:json|docx)(?:\.tmp)?$/.test(entry.name) && entry.name.slice(0,10) < cutoff) {
      await fs.unlink(path.join(dir,entry.name));
    }
  }
}

export function createDigest(opts: Options) {
  let busy = false, lastCleanup = '';
  const finished = new Set<string>();
  return async function tick(now = new Date()) {
    const day = dueDay(now);
    if (!day || busy || !validId(opts.owner)) return;
    const groups = [...new Set(opts.groups())].filter(g => validId(g) && opts.allowed(g,opts.owner) && !finished.has(`${day}-${g}`));
    if (!groups.length) return;
    busy = true;
    try {
      const dir = await localDir(opts.dir,opts.dataDir);
      if (lastCleanup !== day) { await expire(dir,now); lastCleanup = day; finished.clear(); }
      let batch: Map<number, Report> | undefined;
      for (const group of groups) {
        const key = `${day}-${group}`;
        const prefix = path.join(dir, `${key}-${opts.owner}`);
        const stateFile = prefix + '.json', doc = prefix + '.docx';
        try {
          let state: State = { part:'prepare', attempts:0, next:0 };
          const persist = async () => {
            await fs.writeFile(stateFile+'.tmp',JSON.stringify(state),{mode:0o600});
            await fs.rename(stateFile+'.tmp',stateFile);
          };
          try { state = JSON.parse(await fs.readFile(stateFile,'utf8')); }
          catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
          if (state.pending || state.part === 'done' || state.attempts >= 3) {
            if (state.pending) opts.warn('日报有未确认回执，请人工核对');
            finished.add(key); continue;
          }
          if (state.next > now.getTime()) continue;
          if (state.part === 'prepare') {
            batch ??= await reports(opts.dataDir,day,groups);
            const report = batch.get(group)!;
            state.summary = report.summary;
            if (report.counts.records > 0) {
              try {
                await (opts.render ?? renderDoc)(opts.python,report,doc+'.tmp');
                await fs.rename(doc+'.tmp',doc);
                state.attached = true;
                state.summary += '\n明细见随后附件';
              } catch {
                opts.warn('日报明细生成失败，请检查 Python 和 python-docx');
                state.summary += '\n明细生成失败，请检查服务器';
              }
            }
            state.part = 'text';
          }
          while (state.part === 'text' || state.part === 'file') {
            const part = state.part;
            if (!state.summary || (part === 'file' && !(await fs.lstat(doc)).isFile())) throw Error('日报状态异常');
            if (!opts.allowed(group,opts.owner)) break;
            state.pending = true;
            state.attempts++;
            await persist();
            if (!opts.allowed(group,opts.owner)) { state.pending = false; state.attempts--; await persist(); break; }
            try { await opts.send(opts.owner,part,part === 'text' ? state.summary : doc); }
            catch (e) {
              // 只有明确拒绝才重试；断线或超时可能已送达。
              if (e instanceof Error && /^(API 失败 retcode=|未连接到协议端)/.test(e.message)) {
                state.pending = false; state.next = Math.max(now.getTime(),Date.now()) + 60000;
                await persist();
                opts.warn(state.attempts >= 3 ? '日报发送重试耗尽' : '日报发送被拒，稍后重试');
              } else { opts.warn('日报发送结果不明，已停止重试'); finished.add(key); }
              break;
            }
            state = { ...state, pending:false, next:0, attempts:0, part: part === 'text' && state.attached ? 'file' : 'done' };
            await persist();
            if (state.part === 'done') finished.add(key);
          }
        } catch { opts.warn('日报状态或文件不可用，请核对本地目录'); }
      }
    } catch { opts.warn('日报目录不可用，请检查独立本地目录和权限'); }
    finally { busy = false; }
  };
}
