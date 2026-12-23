// 生成 M4.5 个人标准盲标页（真实数据只写 D 盘非同步目录）：
//   node scripts/gen-m45-user-annotate.mjs
//
// 输入：
//   D:\Syu\samples\m45-eval\curated\curated-cases-v2.jsonl
//   D:\Syu\samples\SyuEvalResults\r1-20261215-{A,B,C,D,E10,E3,E2,E0}.json
//   D:\Syu\samples\SyuEvalResults\r2-20261215-E10-S2.1.json
//   D:\Syu\samples\SyuEvalResults\r3-20261215-E10-S2.2-a.json
//
// 输出（同目录，均不进共享区）：
//   m45-user-annotate-20261215.html       盲标页，只有消息/上下文/你的选择
//   m45-user-annotate-20261215-map.json   随机序号 -> 原始样本 ID
//   m45-model-predictions-20261215.js      模型结果，页面完成 140 条后才加载
//
// 页面数据不含旧标签、旧人工结论、v1 规则或模型判断；模型结果单独文件、完成前不加载。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { embedJson } from '../src/embedJson.ts';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LOCAL = path.resolve('D:/Syu');
const CURATED = path.join(LOCAL, 'samples', 'm45-eval', 'curated', 'curated-cases-v2.jsonl');
const OUT_DIR = path.join(LOCAL, 'samples', 'm45-eval', 'labels');
const REPORT_DIR = path.join(LOCAL, 'samples', 'SyuEvalResults');
const TEMPLATE = path.join(ROOT, 'scripts', 'm45-user-annotate-page.html');
const BATCH = 'm45-user-20261215';
const MODEL_FILE = 'm45-model-predictions-20261215.js';
const HTML_FILE = 'm45-user-annotate-20261215.html';
const MAP_FILE = 'm45-user-annotate-20261215-map.json';

const PROFILES = [
  { id: 'A', name: 'A · S1 双路径思考', file: 'r1-20261215-A.json' },
  { id: 'B', name: 'B · 关 gated 思考', file: 'r1-20261215-B.json' },
  { id: 'C', name: 'C · S2 完整', file: 'r1-20261215-C.json' },
  { id: 'D', name: 'D · S2 短输出', file: 'r1-20261215-D.json' },
  { id: 'E-10', name: 'E-10 · prior 10', file: 'r1-20261215-E10.json' },
  { id: 'E-3', name: 'E-3', file: 'r1-20261215-E3.json' },
  { id: 'E-2', name: 'E-2', file: 'r1-20261215-E2.json' },
  { id: 'E-0', name: 'E-0', file: 'r1-20261215-E0.json' },
  { id: 'S2.1', name: 'S2.1', file: 'r2-20261215-E10-S2.1.json' },
  { id: 'S2.2', name: 'S2.2', file: 'r3-20261215-E10-S2.2-a.json' },
];

function hashKey(key) {
  return crypto.createHash('sha256').update(BATCH + ':' + key).digest('hex');
}

function fmtTime(t) {
  if (!t) return '';
  const d = new Date((Number(t) + 8 * 3600) * 1000);
  return d.toISOString().slice(5, 16).replace('T', ' ');
}

function nickOf(seg, nickById) {
  const qq = seg && seg.data ? String(seg.data.qq ?? '') : '';
  if (qq === 'all') return '全体成员';
  return nickById[qq] || '群友';
}

function renderTarget(event, context) {
  const nickById = {};
  for (const c of context || []) {
    if (c && c.userId !== undefined && c.nickname) nickById[String(c.userId)] = String(c.nickname);
  }
  const sender = event && event.sender ? event.sender : {};
  if (sender.user_id !== undefined && sender.nickname) nickById[String(sender.user_id)] = String(sender.nickname);

  let text = '';
  let quoteId = null;
  let hasImage = false;
  let hasForward = false;
  const msg = event ? event.message : '';
  if (typeof msg === 'string') {
    text = msg;
  } else if (Array.isArray(msg)) {
    for (const seg of msg) {
      if (!seg || typeof seg !== 'object') continue;
      const data = seg.data || {};
      if (seg.type === 'text') text += String(data.text ?? '');
      else if (seg.type === 'image') { text += '[图片]'; hasImage = true; }
      else if (seg.type === 'forward') { text += '[转发]'; hasForward = true; }
      else if (seg.type === 'face') text += '[表情]';
      else if (seg.type === 'at') text += '@' + nickOf(seg, nickById);
      else if (seg.type === 'reply') {
        const n = Number(data.id);
        if (Number.isFinite(n)) quoteId = n;
      } else if (seg.type === 'json' || seg.type === 'xml') text += '[卡片]';
      else if (seg.type === 'record') text += '[语音]';
      else if (seg.type === 'video') text += '[视频]';
      else if (seg.type === 'file') text += '[文件]';
      else text += '[消息]';
    }
  }
  // 归一化显示：保留原文，只把占位符换成更易读的字样。
  hasImage = hasImage || /\[image\]|\[图片\]|\[图片文字\]/.test(text);
  hasForward = hasForward || /\[forward\]|\[转发/.test(text);
  text = text
    .replace(/\[image\]/g, '[图片]')
    .replace(/\[forward\]/g, '[转发]')
    .replace(/\[at:(\d+)\]/g, function (_, id) { return '@' + (nickById[id] || '群友'); })
    .replace(/\[at:all\]/g, '@全体成员');

  let quote = null;
  let quoteWho = null;
  let quoteMissing = false;
  if (quoteId !== null) {
    const hit = (context || []).find(function (c) { return Number(c.messageId) === quoteId; });
    if (hit) { quote = hit.text || ''; quoteWho = hit.nickname || ''; }
    else quoteMissing = true;
  }
  return { text: text.trim(), quote, quoteWho, quoteMissing, hasImage, hasForward };
}

function trimForPage(s) {
  const text = String(s == null ? '' : s).trim();
  return text.length > 1200 ? text.slice(0, 1200) + '…' : text;
}

function buildCasePage(item) {
  const event = item.event;
  const context = Array.isArray(item.context) ? item.context : [];
  const rendered = renderTarget(event, context);
  const sender = event && event.sender ? event.sender : {};
  const ctx = context
    .slice()
    .sort(function (a, b) { return (Number(a.time) || 0) - (Number(b.time) || 0); })
    .map(function (c) {
      const raw = String(c.text || '');
      return {
        w: String(c.nickname || '群友'),
        t: fmtTime(c.time),
        x: trimForPage(raw.replace(/\[image\]/g, '[图片]').replace(/\[forward\]/g, '[转发]')),
      };
    });
  let ctxImg = false;
  for (const c of context) {
    if (/\[image\]|\[图片\]|\[图片文字\]/.test(String(c.text || ''))) { ctxImg = true; break; }
  }
  return {
    key: item.id,
    i: 0,
    w: String(sender.nickname || '群友'),
    t: fmtTime(event && event.time),
    x: trimForPage(rendered.text),
    q: rendered.quote ? trimForPage(rendered.quote) : null,
    qw: rendered.quoteWho || null,
    qm: rendered.quoteMissing || false,
    img: !!rendered.hasImage,
    fwd: !!rendered.hasForward,
    ctxImg,
    c: ctx,
  };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function main() {
  if (!fs.existsSync(CURATED)) throw new Error('缺精选数据：' + CURATED);
  if (!fs.existsSync(TEMPLATE)) throw new Error('缺模板：' + TEMPLATE);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const items = [];
  for (const line of fs.readFileSync(CURATED, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const item = JSON.parse(line);
    if (!item.id || !item.event) continue;
    items.push(buildCasePage(item));
  }
  if (!items.length) throw new Error('没有可标注的样本');
  items.forEach(function (it) { it._h = hashKey(it.key); });
  items.sort(function (a, b) { return a._h.localeCompare(b._h); });
  items.forEach(function (it, idx) { it.i = idx + 1; });

  const pageItems = items.map(function (it) {
    return {
      id: it.i, w: it.w, t: it.t, x: it.x,
      q: it.q, qw: it.qw, qm: it.qm,
      img: it.img, fwd: it.fwd, ctxImg: it.ctxImg, c: it.c,
    };
  });
  const keyToPage = new Map(items.map(function (it) { return [it.key, it.i]; }));
  const map = {
    batch: BATCH,
    generatedAt: new Date().toISOString(),
    source: path.basename(CURATED),
    total: items.length,
    items: items.map(function (it) { return { id: it.i, key: it.key }; }),
  };

  const template = fs.readFileSync(TEMPLATE, 'utf8');
  const OPEN = '<script id="data" type="application/json">';
  const start = template.indexOf(OPEN) + OPEN.length;
  const end = template.indexOf('</script>', start);
  if (start < OPEN.length || end < 0) throw new Error('模板缺少数据段');
  const data = {
    title: '群聊管理 · 个人标准标注',
    batch: BATCH,
    modelScript: MODEL_FILE,
    items: pageItems,
  };
  const html = template.slice(0, start) + embedJson(data) + template.slice(end);
  const htmlPath = path.join(OUT_DIR, HTML_FILE);
  fs.writeFileSync(htmlPath, html, 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, MAP_FILE), JSON.stringify(map, null, 2) + '\n', 'utf8');

  const profiles = [];
  const warnings = [];
  for (const p of PROFILES) {
    const rp = path.join(REPORT_DIR, p.file);
    if (!fs.existsSync(rp)) { warnings.push('缺模型结果：' + p.file); continue; }
    const report = readJson(rp);
    const verdicts = {};
    const evidenceMismatch = [];
    for (const row of report.rows || []) {
      const pid = keyToPage.get(row.id);
      if (!pid) continue;
      const s = row.predicted && row.predicted.screen ? row.predicted.screen : {};
      verdicts[String(pid)] = s.verdict || 'unknown';
      if (String(s.detail || '').includes('证据无法在目标消息中核对')) evidenceMismatch.push(pid);
    }
    const p95 = report.timings && report.timings.screen && report.timings.screen.latencyMs
      ? Math.round(report.timings.screen.latencyMs.p95)
      : null;
    profiles.push({ id: p.id, name: p.name, verdicts, evidenceMismatch, p95Ms: p95 });
  }
  const modelJs = 'window.M45_MODELS = ' + JSON.stringify({
    generatedAt: new Date().toISOString(),
    profiles,
  }) + ';\n';
  fs.writeFileSync(path.join(OUT_DIR, MODEL_FILE), modelJs, 'utf8');

  console.log('标注页：' + htmlPath);
  console.log('样本 ' + items.length + ' 条；模型 ' + profiles.length + ' 个版本（' + MODEL_FILE + '）');
  console.log('序号映射：' + path.join(OUT_DIR, MAP_FILE));
  for (const w of warnings) console.log('  ' + w);
  console.log('打开方式：把 HTML 传到手机/本机，用系统浏览器打开；完成 140 条后才会加载同目录的模型结果文件。');
}

main();
