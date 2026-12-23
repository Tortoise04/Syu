// Node 24: node scripts/test-perf-summary.mjs。仅在系统临时目录生成合成 JSONL。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./perf-summary.mjs', import.meta.url));
const parent = await realpath(tmpdir());
const dir = await mkdtemp(join(parent, 'syu-perf-fixtures-'));
const privateText = '绝不能回显的原文和账号';
const day = '2096-02-29', next = '2096-03-01';
const a = 'abcd000012345678', b = 'ffff000012345678';
const file = date => join(dir, `perf-${date}.jsonl`);
const at = t => `${day}T${t}+08:00`;
const row = (changes = {}) => ({ts:at('18:00:00.000'), snapshotId:a, stage:'screen', outcome:'ok', ms:10, inflight:1,
  text:privateText, nickname:privateText, userId:123456789, reason:privateText, ...changes});

function run(args, status = 0) {
  // 故意让复核机与日志时区不同。测试的是实际 CLI、退出码和输出，非测试专用调用路径。
  const p = spawnSync(process.execPath, [cli, ...args], {encoding:'utf8', windowsHide:true, env:{...process.env,TZ:'UTC'}});
  if (p.error) throw p.error;
  const out = p.stdout + p.stderr;
  assert.equal(p.status,status,out);
  assert.ok(!out.includes(privateText) && !out.includes(dir) && !out.includes('123456789'), '不可回显任意原文、路径或账号');
  return out;
}

try {
  assert.match(run(['--help']), /--hours=18-23/);
  assert.match(run([],2), /用法/);
  for (const args of [['--hours=23-1'],['--hours=18-24'],['--hours=0-1','--hours=1-2'],
    ['--from=2095-02-29'],['--to=2096-2-28'],[`--from=${next}`,`--to=${day}`],[`--unknown=${privateText}`]]) {
    assert.match(run([dir,...args],2), /参数无效/);
  }
  assert.match(run([join(dir,privateText)],1), /读取失败/);
  await writeFile(join(dir,'unrelated.jsonl'),JSON.stringify(row()));
  await writeFile(file('2096-02-30'),privateText);
  assert.match(run([dir]), /无数据：未找到/);
  console.log('PASS 1 参数、日期校验、缺目录、过滤无关文件、空目录和错误脱敏');

  const rows = [
    row({ts:at('17:59:59.999'),inflight:99}),
    row({think:false,contextCount:0,inputChars:100,loadMs:0,promptMs:1.25,generateMs:8,promptTokens:40,generatedTokens:0}),
    row({ts:at('18:00:59.900'),ms:100,outcome:'timeout',inflight:3,think:false,contextCount:2,inputChars:200}),
    row({ts:at('18:01:00.001'),ms:30,think:false,gateDowngraded:true,loadMs:null,promptMs:3,promptTokens:60,generatedTokens:5}),
    row({ts:at('18:02:00.001'),ms:20,outcome:'http'}),
    row({ts:at('23:59:59.999'),ms:2,stage:'gated',think:true,outcome:'unknown'}),
    row({stage:'ocr',outcome:'error'}),row({stage:'forward',outcome:'invalid'}),row({stage:'judge',outcome:privateText}),
    row({stage:'pipeline',channel:'gated',budgetBlocked:true}), row({stage:'pipeline',skipped:true}),
    row({stage:'pipeline',channel:privateText,degraded:true,judgeCalled:true}),
    row({snapshotId:b,ms:750}),row({snapshotId:privateText,ms:25}),
    row({ms:-1}),row({ms:null}),row({inflight:0}),row({ts:at('24:00:00')}),row({ts:next+'T00:00:00+08:00'}),
    row({stage:privateText}),row({snapshotId:''}),row({outcome:null}),null,
  ];
  const source = '\ufeff' + rows.map(r => JSON.stringify(r)).join('\r\n') + '\r\n\r\n{' + privateText;
  await writeFile(file(day), source);
  await writeFile(file(next),Array.from({length:100}, (_,i) => JSON.stringify(row({ts:next+'T18:00:00+08:00',ms:100-i}))).join('\n'));
  const out = run([dir,`--from=${day}`,`--to=${next}`,'--hours=18-23']);
  assert.ok(out.includes(`${day}｜入选阶段行 13，时段外 1，坏行 10`));
  assert.ok(out.includes('合计：入选阶段行 113，坏行 10'));
  assert.ok(out.includes('排队时间未知'));
  const first = out.split(`【${day} · 快照 ${a}】`)[1].split('【')[0];
  assert.ok(first.includes('screen｜样本 4，成功 2，失败 2，超时率 25.00%'));
  assert.ok(first.includes('全请求 20/100/100；成功 10/30/30'));
  assert.ok(first.includes('timeout=1 http=1 invalid=0 error=0 unknown=0 其他=0'));
  assert.ok(first.includes(`峰值并发 3；分钟到达峰值 2 (${day} 18:00)；分钟完成峰值 2 (${day} 18:01)`));
  assert.ok(first.includes(`分钟完成峰值 1 (${next} 00:00)`));
  assert.ok(first.includes('gated｜样本 1，成功 0，失败 1'));
  assert.ok(first.includes('全请求 2/2/2；成功 —'));
  assert.match(first,/ocr｜.*\n.*error=1/);
  assert.match(first,/forward｜.*\n.*invalid=1/);
  assert.match(first,/gated｜.*\n.*unknown=1/);
  assert.match(first,/judge｜.*\n.*其他=1/);
  assert.ok(first.includes('pipeline｜样本 3'));
  assert.ok(first.includes('gated=1') && first.includes('跳过=1') && first.includes('其他/未标记=1'));
  assert.ok(first.includes('降级 1，预算拦截 1，调用终审 1'));
  assert.ok(out.includes(`【${day} · 快照 ${b}】\n  screen｜样本 1`));
  assert.ok(out.includes('快照 非标准-'));
  assert.ok(out.includes(`【${next} · 快照 ${a}】\n  screen｜样本 100`));
  assert.ok(out.includes('全请求 50/95/99；成功 50/95/99'));
  console.log('PASS 2 六阶段分组、跨日峰值、两套分位数、并发、各类失败、分母、坏行和脱敏');

  assert.ok(first.includes('思考 开 0 / 关 3 / 未知 1；证据闸门降级 1'));
  assert.ok(first.includes('上下文条数 总 2 均 1 (n=2)；输入字符 总 300 均 150 (n=2)'));
  assert.ok(first.includes('加载 0/0/0 (n=1)；输入处理 1.25/3/3 (n=2)；生成 8/8/8 (n=1)'));
  assert.ok(first.includes('输入 token 总 100 均 50 (n=2)；生成 token 总 5 均 2.5 (n=2)'));
  assert.ok(first.includes('输入 token —；生成 token —'));
  console.log('PASS 3 思考、上下文、Ollama 部分可用、零值与缺失区分');

  const oneHour = run([dir,`--to=${day}`,'--hours=23-23']);
  assert.ok(oneHour.includes('入选阶段行 1，时段外 13，坏行 10'));
  assert.ok(!oneHour.includes('screen｜'));
  assert.ok(run([dir,`--from=${next}`]).includes('合计：入选阶段行 100，坏行 0'));
  assert.ok(run([dir,'--hours=0-0']).includes('无数据：所选时段没有有效样本'));
  await writeFile(file('2096-03-02'), JSON.stringify(row({ts:'2096-03-02T12:00:00.000+08:00', snapshotId:'unknown'})));
  assert.match(run([dir,'--from=2096-03-02']), /快照 未知（unknown）/);
  assert.equal(await readFile(file(day),'utf8'),source,'汇总不能修改源文件');
  console.log('PASS 4 开始日及本地小时闭区间、无匹配记录、源文件未修改');
} finally {
  const real = await realpath(dir);
  assert.ok(dirname(real) === parent && basename(real).startsWith('syu-perf-fixtures-'));
  await rm(real, {recursive:true});
}
