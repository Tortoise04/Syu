// 控制台 jsonl 读取自测：node scripts/test-console-jsonl.mjs
// 覆盖 2026-12-06 事件后改造的三条读路径（src/console/jsonl.ts）：
//   签名缓存整读 / 尾部窗口读 / 增量折叠会话索引。
// 夹具放临时目录；最后拿真实 data/violations.jsonl 做全量对拍（文件不在就跳过）。
// 退出码 0 = 全过。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearJsonlCache,
  createConvIndex,
  foldConv,
  readJsonlCached,
  readJsonlTail,
  updateConvIndex,
} from '../src/console/jsonl.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'syu-jsonl-'));

let passed = 0;
function ok(name) {
  passed += 1;
  console.log('  ok ' + name);
}

function writeLines(file, lines) {
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

/* ---------- 1. 签名缓存 ---------- */
{
  const f = path.join(tmp, 'cache.jsonl');
  writeLines(f, [{ a: 1 }, { a: 2 }]);
  const first = readJsonlCached(f);
  assert.equal(first.length, 2);
  const second = readJsonlCached(f);
  assert.equal(second, first, '签名没变应返回同一份缓存（同一引用）');
  ok('签名没变 → 复用缓存');

  fs.appendFileSync(f, JSON.stringify({ a: 3 }) + '\n', 'utf8');
  const third = readJsonlCached(f);
  assert.equal(third.length, 3, '追加后 size 变了应重读');
  assert.notEqual(third, first);
  ok('追加 → size 变化触发重读');

  // 同 size 改写内容 + mtime 变化 → 也要重读
  const raw = fs.readFileSync(f, 'utf8').replace('"a":3', '"a":9');
  fs.writeFileSync(f, raw, 'utf8');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(f, future, future);
  const fourth = readJsonlCached(f);
  assert.equal(fourth[2].a, 9, 'mtime 变了应重读');
  ok('同 size 但 mtime 变 → 重读');

  fs.unlinkSync(f);
  assert.deepEqual(readJsonlCached(f), [], '文件删掉返回空');
  ok('文件删除 → 空数组');
  clearJsonlCache();
}

/* ---------- 2. 尾部窗口读 ---------- */
{
  const f = path.join(tmp, 'tail.jsonl');
  const lines = [];
  for (let n = 0; n < 100; n += 1) lines.push({ messageId: n + 1, groupId: 1, ts: '2026-12-06T00:00:' + String(n).padStart(2, '0') });
  writeLines(f, lines);

  // 小窗口（200 字节≈2 行）要 10 条 → 自动扩窗；返回升序、末尾是最新行
  const tail = readJsonlTail(f, 10, undefined, 200);
  assert.ok(tail.length >= 10 && tail.length < 100, '窗口应扩大但没读全文件，实得 ' + tail.length);
  assert.equal(tail[tail.length - 1].messageId, 100);
  assert.ok(tail[0].messageId < tail[tail.length - 1].messageId, '顺序与文件一致');
  ok('尾读扩窗凑够 minLines，顺序正确');

  // match 过滤：只要 10 的倍数，minLines=5 → 扩窗凑满至少 5 条，末尾顶到文件尾
  const tens = readJsonlTail(f, 5, (rec) => rec.messageId % 10 === 0, 200);
  assert.ok(tens.length >= 5, '至少凑满 minLines 条匹配');
  assert.equal(tens[tens.length - 1].messageId, 100, '窗口末尾顶到文件最后一行');
  assert.ok(tens.every((r) => r.messageId % 10 === 0), '全部都是匹配行');
  assert.ok(tens.every((r, i) => i === 0 || r.messageId > tens[i - 1].messageId), '升序');
  ok('match 过滤时按匹配数凑窗');

  // minLines 超过全文件匹配数 → 扩到整文件返回全部
  const all = readJsonlTail(f, 999, (rec) => rec.messageId % 10 === 0, 200);
  assert.equal(all.length, 10);
  ok('窗口扩到整文件为止');

  assert.deepEqual(readJsonlTail(path.join(tmp, 'nope.jsonl'), 5), [], '文件不在返回空');
  ok('文件不在 → 空数组');

  // 真实数据对拍：尾读 200 条 === 全量读的最后 200 条（messageId 序列）
  const realFile = path.join(repoRoot, 'data', 'violations.jsonl');
  if (fs.existsSync(realFile)) {
    const t0 = Date.now();
    const tailReal = readJsonlTail(realFile, 200, (rec) => typeof rec.messageId === 'number');
    const tailIds = tailReal.slice(-200).map((r) => r.messageId);
    const tailMs = Date.now() - t0;

    const t1 = Date.now();
    clearJsonlCache();
    const full = readJsonlCached(realFile).filter((r) => typeof r.messageId === 'number');
    const fullIds = full.slice(-200).map((r) => r.messageId);
    const fullMs = Date.now() - t1;

    assert.deepEqual(tailIds, fullIds, '尾读与全量读的最后 200 条必须一致');
    console.log(`    （真实文件 ${(fs.statSync(realFile).size / 1048576).toFixed(0)}MB：尾读 ${tailMs}ms vs 全量 ${fullMs}ms）`);
    ok('真实数据：尾读 200 条与全量一致');
  }
}

/* ---------- 3. 增量折叠会话索引 ---------- */
{
  const f = path.join(tmp, 'conv.jsonl');
  writeLines(f, [
    { messageId: 1, groupId: 100, userId: 11, ts: '2026-12-06T01:00:00', text: '甲1' },
    { messageId: 2, groupId: 100, userId: 12, ts: '2026-12-06T01:01:00', text: '甲2' },
    { messageId: 3, groupId: 200, userId: 13, ts: '2026-12-06T01:02:00', text: '乙1' },
  ]);
  const idx = createConvIndex();
  let map = updateConvIndex(idx, f);
  assert.equal(map.get('group:100').count, 2);
  assert.equal(map.get('group:200').count, 1);
  assert.equal(map.get('group:100').lastText, '收到：甲2');
  ok('首轮全量折叠');

  // 增量追加：只读新行，结果与全量重算一致
  fs.appendFileSync(f, JSON.stringify({ messageId: 4, groupId: 100, userId: 11, ts: '2026-12-06T01:03:00', text: '甲3' }) + '\n', 'utf8');
  map = updateConvIndex(idx, f);
  assert.equal(map.get('group:100').count, 3);
  assert.equal(map.get('group:100').lastText, '收到：甲3');
  ok('追加后增量折叠正确');

  // 半行（没换行结尾）不消费；补全后才计入
  const partial = JSON.stringify({ messageId: 5, groupId: 200, userId: 14, ts: '2026-12-06T01:04:00', text: '乙2' });
  fs.appendFileSync(f, partial, 'utf8');
  map = updateConvIndex(idx, f);
  assert.equal(map.get('group:200').count, 1, '半行不能计入');
  fs.appendFileSync(f, '\n', 'utf8');
  map = updateConvIndex(idx, f);
  assert.equal(map.get('group:200').count, 2, '补全换行后计入');
  ok('半行留到补全后再折叠');

  // 截断/重写 → 索引重置重算
  writeLines(f, [{ messageId: 9, groupId: 300, userId: 15, ts: '2026-12-06T02:00:00', text: '丙1' }]);
  map = updateConvIndex(idx, f);
  assert.equal(map.size, 1);
  assert.equal(map.get('group:300').count, 1);
  ok('文件截断 → 索引重置');

  // ts 不更新则不覆盖 lastText
  const m2 = new Map();
  foldConv(m2, 'group:1', '2026-12-06T03:00:00', '收到：', '新');
  foldConv(m2, 'group:1', '2026-12-06T02:00:00', '收到：', '旧');
  assert.equal(m2.get('group:1').lastText, '收到：新');
  assert.equal(m2.get('group:1').count, 2);
  ok('foldConv：更旧的 ts 不覆盖 lastText');
}

/* ---------- 4. 真实数据：增量折叠 vs 朴素全量聚合 对拍 ---------- */
{
  const realFile = path.join(repoRoot, 'data', 'violations.jsonl');
  if (fs.existsSync(realFile)) {
    const idx = createConvIndex();
    const t0 = Date.now();
    const incr = updateConvIndex(idx, realFile);
    const firstMs = Date.now() - t0;

    // 朴素全量：整读 + 逐行聚合（独立实现当裁判）
    const naive = new Map();
    for (const line of fs.readFileSync(realFile, 'utf8').split('\n')) {
      const t = line.trim();
      if (t === '') continue;
      let rec;
      try { rec = JSON.parse(t); } catch { continue; }
      if (typeof rec.messageId !== 'number') continue;
      const gid = typeof rec.groupId === 'number' ? rec.groupId : 0;
      const key = gid > 0 ? 'group:' + gid : 'dm:' + (typeof rec.userId === 'number' ? rec.userId : 0);
      foldConv(naive, key, typeof rec.ts === 'string' ? rec.ts : '', '收到：', typeof rec.text === 'string' ? rec.text : '');
    }
    assert.deepEqual([...incr.entries()].sort(), [...naive.entries()].sort(), '增量折叠必须与全量聚合完全一致');
    ok(`真实数据：增量折叠 === 全量聚合（首轮 ${firstMs}ms，${naive.size} 个会话）`);

    const t1 = Date.now();
    updateConvIndex(idx, realFile);
    const againMs = Date.now() - t1;
    assert.ok(againMs < 100, '无追加时增量更新应近乎零成本，实际 ' + againMs + 'ms');
    ok(`无追加时再问一次：${againMs}ms`);
  } else {
    console.log('  （跳过真实数据对拍：data/violations.jsonl 不在）');
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} 条全过`);
