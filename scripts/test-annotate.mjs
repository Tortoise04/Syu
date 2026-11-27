// 标注页生成自测：node scripts/test-annotate.mjs
// 用小份夹具 CSV 走一遍「CSV → 页面」，不读 data/、不联网。退出码 0 = 全过。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { itemsFromCsv, buildAnnotatePage, embedJson } from './gen-annotate.mjs';
import { toCsvRow } from '../src/decisions.ts';

process.env.NO_COLOR = '1';

const failures = [];
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  PASS ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.log('  FAIL ' + name);
    console.log('       ' + (err instanceof Error ? err.message : String(err)).split('\n').slice(0, 6).join('\n       '));
  }
}

const DATA_OPEN = '<script id="data" type="application/json">';
const template = fs.readFileSync(fileURLToPath(new URL('./annotate-page.html', import.meta.url)), 'utf8');
const header = ['编号', '现判档位', '时间', '群号', 'QQ', '昵称', '消息ID', '原话', '条款', '置信度', '通道', '判定理由', '是否送云', '模型后果级', '人工档位', '人工备注'];
// 与 labels.mjs export-batch 写出的格式一致：UTF-8 BOM、CRLF
const csvText =
  '\ufeff' +
  [
    toCsvRow(header),
    toCsvRow([1, 3, '2026-11-20T10:00:00+08:00', 20001, 30001, '小明', 501, '带 </script><script>alert(1)</script> 的原话', 'R3', 0.9, 'screen', '模型理由', '是', '炸群', '', '']),
    toCsvRow([2, 0, '2026-11-20T10:01:00+08:00', 20001, 30002, '小红', 502, '普通, 原话', 'OTHER', 0.8, 'keyword', '', '否', '无违规', '', '']),
  ].join('\r\n') +
  '\r\n';

const embedded = (html) => {
  const start = html.indexOf(DATA_OPEN) + DATA_OPEN.length;
  return { start, end: html.indexOf('</script>', start), text: html.slice(start, html.indexOf('</script>', start)) };
};

await test('1) itemsFromCsv：按列名取值，BOM 不进表头，是否送云转成 Y', () => {
  const { items } = itemsFromCsv(csvText, '待标-20261127.csv');
  assert.equal(items.length, 2);
  assert.equal(items[0].id, 1);
  assert.equal(items[0].t, '3');
  assert.equal(items[0].mid, '501');
  assert.equal(items[0].rule, 'R3');
  assert.equal(items[0].c, '0.9');
  assert.equal(items[0].sent, 'Y');
  assert.equal(items[0].imp, '炸群');
  assert.equal(items[0].why, '模型理由');
  assert.equal(items[1].sent, '', '「否」不带 Y');
  assert.equal(items[1].x, '普通, 原话', '引号里的逗号不切列');
});

await test('1b) 缺列就报错并点名', () => {
  assert.throws(() => itemsFromCsv('编号,时间,群号\n1,2026,20001\n', 'x.csv'), /找不到列：现判档位、QQ、昵称、消息ID、原话、条款、置信度/);
  assert.throws(() => itemsFromCsv('', 'x.csv'), /CSV 是空的/);
});

await test('2) buildAnnotatePage：内嵌数据能原样解析回来', () => {
  const html = buildAnnotatePage(csvText, '待标-20261127.csv', template);
  const data = JSON.parse(embedded(html).text);
  assert.equal(data.source, '待标-20261127.csv');
  assert.deepEqual(data.items, itemsFromCsv(csvText, '待标-20261127.csv').items);
  assert.equal(data.items[0].x, '带 </script><script>alert(1)</script> 的原话', '原话一个字符不改');
});

await test('3) 防提前闭合：原话里的 </script> 不会结束数据段，页面脚本标签数不变', () => {
  const html = buildAnnotatePage(csvText, '待标-20261127.csv', template);
  assert.equal((html.match(/<script/g) || []).length, (template.match(/<script/g) || []).length, '标签数与模板一致');
  assert.equal(/<\/script><script>alert/.test(html), false, '原话里的标签被转义');
  assert.equal(embedJson({ a: '</SCRIPT>' }), '{"a":"\\u003c/SCRIPT>"}');
  assert.equal(JSON.parse(embedJson({ a: '\u2028\u2029' })).a, '\u2028\u2029');
});

await test('4) 页面逻辑仍是合法脚本，四个按钮是新文案', () => {
  const html = buildAnnotatePage(csvText, '待标-20261127.csv', template);
  const logic = html.slice(html.indexOf('<script>', embedded(html).end) + '<script>'.length, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new Function(logic), '页面脚本语法要能过');
  for (const label of ['<span>无违规</span>', '<span>氛围</span>', '<span>伤人</span>', '<span>炸群</span>']) assert.ok(html.includes(label), '缺按钮 ' + label);
  assert.ok(logic.includes("TIER_NAME = ['无违规', '氛围', '伤人', '炸群']"));
  for (const old of ['略过', '私聊+封杀', '标定 · 四档', '标定-人工-']) assert.equal(html.includes(old), false, '旧文案还在：' + old);
  assert.ok(logic.includes('人工档位,人工备注'), '导出的列名要能被 import-csv 认');
  assert.equal(/(?:src|href)="https?:\/\//.test(html), false, '单文件，不引外部资源');
});

await test('5) 模板不是页面时直接报错，不产出半截文件', () => {
  assert.throws(() => buildAnnotatePage(csvText, 'x.csv', '<html></html>'), /找不到数据段/);
  assert.throws(() => buildAnnotatePage(csvText, 'x.csv', DATA_OPEN + '{}'), /没有闭合/);
});

if (failures.length === 0) {
  console.log('');
  console.log('全部通过：' + passed + ' 条');
  process.exit(0);
}
console.log('');
console.log('失败 ' + failures.length + ' 条');
process.exit(1);
