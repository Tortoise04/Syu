// 生成标注页：node scripts/gen-annotate.mjs <待标.csv> [输出.html]
//
// 把一份待标 CSV 变成单文件网页：CSS、页面逻辑、数据全部内嵌，手机没网也能点。
// 页面模板是 scripts/annotate-page.html（2026-11-27 从旧页面 标注-20261106.html 恢复，只改了文案）。
// 原来的生成脚本放在临时目录里已经找不到了，这次进仓库，照这里写的命令就能复现。
//
// 输入 CSV 一般由 `node scripts/labels.mjs export-batch` 生成；按列名取值，不认列序号。
// 点完「导出」得到的 CSV 用 `node scripts/labels.mjs import-csv` 导回库里。
//
// 退出码：0 = 生成；1 = 缺参数、CSV 缺列、模板缺失。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv } from '../src/decisions.ts';

const TEMPLATE = fileURLToPath(new URL('./annotate-page.html', import.meta.url));
const DATA_OPEN = '<script id="data" type="application/json">';

/** 页面里一条待标数据；字段名沿用旧页面（短名，省体积） */
export function itemsFromCsv(csvText, source) {
  const rows = parseCsv(csvText);
  if (rows.length === 0) throw new Error('CSV 是空的');
  const header = rows[0].map((h) => h.trim());
  const col = (name) => header.indexOf(name);
  const need = ['现判档位', '时间', '群号', 'QQ', '昵称', '消息ID', '原话', '条款', '置信度'];
  const missing = need.filter((name) => col(name) < 0);
  if (col('编号') < 0) missing.push('编号');
  if (missing.length > 0) throw new Error('CSV 里找不到列：' + missing.join('、'));
  const c = {
    id: col('编号'), t: col('现判档位'), ts: col('时间'), g: col('群号'), qq: col('QQ'), nick: col('昵称'),
    mid: col('消息ID'), x: col('原话'), rule: col('条款'), conf: col('置信度'),
    why: col('判定理由'), sent: col('是否送云'), imp: col('模型后果级'),
  };
  const items = rows.slice(1).map((r, i) => ({
    id: Number(r[c.id]) || i + 1,
    t: r[c.t].trim(),
    ts: r[c.ts].trim(),
    g: r[c.g].trim(),
    qq: r[c.qq].trim(),
    nick: r[c.nick].trim(),
    mid: r[c.mid].trim(),
    x: r[c.x],
    rule: r[c.rule].trim(),
    c: r[c.conf].trim(),
    why: c.why >= 0 ? r[c.why] : '',
    sent: c.sent >= 0 && /^(y|是)/i.test(r[c.sent].trim()) ? 'Y' : '',
    imp: c.imp >= 0 ? r[c.imp].trim() : '',
  }));
  return { generatedAt: new Date().toISOString(), source, items };
}

/** 数据放进 <script> 里要防两件事：`</script>` 提前结束标签，U+2028/2029 在旧的 JS 解析里是换行 */
export function embedJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildAnnotatePage(csvText, source, templateHtml) {
  if (typeof templateHtml !== 'string' || !templateHtml.includes(DATA_OPEN)) {
    throw new Error('模板里找不到数据段 <script id="data">');
  }
  const start = templateHtml.indexOf(DATA_OPEN) + DATA_OPEN.length;
  const end = templateHtml.indexOf('</script>', start);
  if (end < 0) throw new Error('模板里数据段没有闭合');
  return templateHtml.slice(0, start) + embedJson(itemsFromCsv(csvText, source)) + templateHtml.slice(end);
}

function main() {
  const [input, outArg] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (input === undefined) {
    console.error('用法：node scripts/gen-annotate.mjs <待标.csv> [输出.html]');
    process.exit(1);
  }
  const abs = path.resolve(process.cwd(), input);
  if (!fs.existsSync(abs)) {
    console.error(`找不到 CSV：${abs}`);
    process.exit(1);
  }
  if (!fs.existsSync(TEMPLATE)) {
    console.error(`找不到模板：${TEMPLATE}`);
    process.exit(1);
  }
  // 页面用「批次名里的 8 位数字」当浏览器本地存储的键；名字里没有日期就补一个，免得不同批次串进度
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  let source = path.basename(abs);
  if (!/\d{8}/.test(source)) source = `${source.replace(/\.csv$/i, '')}-${today}.csv`;
  const out = outArg === undefined ? path.join(path.dirname(abs), `标注-${today}.html`) : path.resolve(process.cwd(), outArg);

  let html;
  try {
    html = buildAnnotatePage(fs.readFileSync(abs, 'utf8'), source, fs.readFileSync(TEMPLATE, 'utf8'));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  fs.writeFileSync(out, html, 'utf8');
  const count = JSON.parse(html.slice(html.indexOf(DATA_OPEN) + DATA_OPEN.length, html.indexOf('</script>', html.indexOf(DATA_OPEN)))).items.length;
  console.log(`标注页：${out}`);
  console.log(`  ${count} 条，单文件 ${(html.length / 1024).toFixed(0)} KB；用手机或电脑的系统浏览器打开（微信 / QQ 内置预览不执行脚本）`);
}

// 被测试 import 时不执行
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
