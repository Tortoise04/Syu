// M4.2 + M4.3 交接测试：仅合成数据与系统临时目录，不启动进程或读取业务配置。
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareRuntime, makeSnapshot, stampRecord } from '../src/guard/runtime.ts';
import { openObserver } from '../src/guard/observer.ts';
import { observePipeline } from '../src/guard/perf.ts';
import { reports } from '../src/guard/digest.ts';
import { appendViolation } from '../src/guard/record.ts';
import { RUNNING_VERSION, runSelfTest } from '../src/guard/selftest.ts';
import { openDecisionDb, importViolationRecords } from '../src/decisions.ts';
import { handleMessage } from '../src/guard/pipeline.ts';
import { RingBuffer } from '../src/guard/rules.ts';

const base = await fs.mkdtemp(path.join(os.tmpdir(),'syu-version-'));
const dataDir = path.join(base,'fixture');
const obs = path.join(base,'syu-observe');
const tag = '隐私哨兵';
const cfg = {dataDir,guard:{keywords:{redline:[],rules:{},gated:{},recordOnly:[]}, exemptPhrases:[],linkWhitelist:[],rulesText:tag,
  thresholds:{normal:0.75,redline:0.8},caps:{},budget:{daily:10,perGroup:2,groupDaily:{876543210:3}},policy:{}},
  onebot:{ownerQqs:[876543210],groupOwners:{},token:tag},notify:{enabled:true,recipients:[876543210]},actions:{dryRun:true},
  screen:{enabled:true,model:'mock',baseUrl:'http://model.invalid',timeoutMs:8000,gatedTimeoutMs:30000},
  judge:{model:'mock',baseUrl:'https://cloud.invalid',apiKey:tag,timeoutMs:20000,maxTokens:256,sample:{clean:0,suspicious:1,unknown:0}},
  ocr:{enabled:false},forward:{enabled:false}};
const orig = globalThis.fetch;
const snapshot = (c, when) => makeSnapshot(c,RUNNING_VERSION,'none',when);
const runtime = c => prepareRuntime(c,RUNNING_VERSION,{takeBudget:()=>false,isCooling:()=>false},async()=>null);
const warn = [];
try {
  process.env.SYU_CASE_INDEX = path.join(base,'absent-cases');
  await fs.mkdir(dataDir);
  const first = snapshot(cfg,new Date(0));
  const other = structuredClone(cfg);
  other.judge.apiKey = 'not-the-same'; other.onebot.ownerQqs = []; other.guard.thresholds = {redline:0.8,normal:0.75};
  assert.equal(snapshot(other).snapshotId,first.snapshotId);
  assert.doesNotMatch(JSON.stringify(first),/隐私哨兵|876543210|invalid|apiKey|baseUrl/);
  for (const mutate of [c=>c.guard.rulesText+='a',c=>c.screen.timeoutMs++,c=>c.guard.keywords.redline.push('abc'),
    c=>c.judge.sample.clean++,c=>c.actions.dryRun=false,c=>c.guard.thresholds.normal++]) {
    const next = structuredClone(cfg); mutate(next); assert.notEqual(snapshot(next).snapshotId,first.snapshotId);
  }
  const ctx = {operators:[23],senderId:23,text:'#test version',snapshot:first,startedAt:Date.now(),observation:'本地观测'};
  const answer = await runSelfTest(ctx);
  assert.ok(answer.includes(first.snapshotId) && answer.includes('V1') && answer.includes(RUNNING_VERSION));
  assert.doesNotMatch(answer,/隐私哨兵|876543210|invalid/);
  assert.equal(await runSelfTest({...ctx,senderId:18}),null);
  console.log('PASS 1 版本权限、敏感字段排除、稳定指纹与配置差异',RUNNING_VERSION);

  const out = await openObserver(base,dataDir,m=>warn.push(m));
  let live = runtime(cfg);
  await out.register(live.snapshot);
  let release;
  const block = new Promise(resolve=>{release=resolve});
  globalThis.fetch = async () => { await block; return Response.json({message:{content:'{"verdict":"clean","score":0}'}}); };
  const ev = {group_id:12,message_type:'group',self_id:13,user_id:14,message_id:15,message:tag,sender:{nickname:tag,user_id:14},time:1};
  const run = async ({deps,snapshot:s}) => {
    const result = await observePipeline(s.snapshotId,out.emit,()=>handleMessage(ev,{ring:new RingBuffer(30)},deps));
    const row = stampRecord(result.record,s);
    await appendViolation(dataDir,row);
    return row;
  };
  const prior = run(live);
  other.guard.keywords.redline.push(tag);
  live = runtime(other);
  await out.register(live.snapshot);
  const recent = await run(live);
  assert.match(recent.reason,/预算耗尽/);
  release();
  const old = await prior;
  assert.equal(old.snapshotId,first.snapshotId);
  assert.notEqual(recent.snapshotId,old.snapshotId);
  assert.equal(old.rule,'OTHER');
  assert.equal(old.rulesVersion,'v1');
  await out.flush();
  const files = await fs.readdir(obs);
  const recorded = (await Promise.all(files.map(f=>fs.readFile(path.join(obs,f),'utf8')))).join('');
  assert.doesNotMatch(recorded,/隐私哨兵|876543210|invalid|messageId|userId|groupId|apiKey/);
  const all = recorded.trim().split('\n').map(JSON.parse);
  assert.equal(all.filter(x=>x.schema===1).length,2);
  assert.equal(all.filter(x=>x.stage==='pipeline').length,2);
  assert.equal(all.find(x=>x.stage==='screen').snapshotId,first.snapshotId);
  assert.equal(all.find(x=>x.budgetBlocked).snapshotId,recent.snapshotId);
  assert.match(out.status(),/缺失 0/);
  console.log('PASS 2 热更在途隔离、预算拦截、判定流水与性能快照关联');

  const example = {ts:'2099-01-01T12:00:00+08:00',groupId:6,userId:7,rule:'R7',channel:'keyword',severity:2,confidence:1};
  const examples = [undefined,'v1','v2','v9'].map((rulesVersion,i)=>({...example,messageId:i+1,rulesVersion}));
  for (const row of examples) await appendViolation(dataDir,row);
  await fs.writeFile(path.join(dataDir,'sent.jsonl'),'');
  const report = (await reports(dataDir,'2099-01-01',[6])).get(6);
  assert.deepEqual(report.counts.byRule,{R7:2,'v2:R7':1,'unknown:OTHER':1});
  assert.match(report.summary,/V1 2 \/ V2 1 \/ 未知 1/);
  assert.equal(report.rows[0].cells[4],report.rows[1].cells[4]);
  assert.equal(report.rows[2].cells[4],'V2 圈子宣传');
  assert.equal(report.rows[2].cells[2],'待核');
  const db = openDecisionDb(path.join(base,'test.db'));
  try { const stats=importViolationRecords(db,examples); assert.equal(stats.inserted,2); assert.equal(stats.badRow,2); }
  finally { db.close(); }
  console.log('PASS 3 无标签旧行、同号条款分版、未知后果隔离、V1 判例库防混入');

  assert.equal(warn.length,0);
  const disabled = await openObserver(dataDir,dataDir,m=>warn.push(m));
  assert.match(disabled.status(),/仅内存/);
  await fs.rename(obs,path.join(base,'fixture-old'));
  await assert.rejects(out.register(first),/快照/);
  assert.equal(await observePipeline(first.snapshotId,out.emit,async()=>42),42);
  await out.flush();
  assert.match(out.status(),/缺失 1/);
  console.log('PASS 4 目录隔离、索引写失败阻止切换、性能写失败不影响业务');
} finally {
  globalThis.fetch=orig;
  if (path.dirname(base)===path.resolve(os.tmpdir()) && /^syu-version-[a-z0-9]+$/i.test(path.basename(base))) await fs.rm(base,{recursive:true,force:true});
}
