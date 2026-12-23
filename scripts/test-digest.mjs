// Offline fixtures only. No real log files, network, credentials or live OneBot.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDigest, digestSubscriptions, dueDay, reports } from '../src/guard/digest.ts';
import { inboxSubmission } from '../src/inbox.ts';
import { runSelfTest, RUNNING_VERSION } from '../src/guard/selftest.ts';
import { sendDigestPart } from '../src/guard/action.ts';

const dir = await fs.mkdtemp(path.join(os.tmpdir(),'syu-digest-test-'));
const dataDir = path.join(dir,'logs');
const now = new Date(2099,0,1,9,30);
const day = '2098-12-31';
const ts = day + 'T19:45:23+08:00';
const row = { ts,groupId:11, userId:12, messageId:101, nickname:'示例',rule:'R4', severity:2,impact:'harm',channel:'keyword',text:'[at:11111] 示例 https://example.org/test',reason:'示例判定' };
const sent = { ts,groupId:11,scope:'private',kind:'notify',ok:true };
const write = (file,rows) => fs.writeFile(path.join(dataDir,file+'.jsonl'),rows.map(x => JSON.stringify(x)).join('\n'));
const calls = [], warnings = [];
const opts = { dir,dataDir,owner:33,python:process.env.SYU_DIGEST_PYTHON || 'python',groups:()=>[11],allowed:(g,o)=>g===11 && o===33,
  warn:m=>warnings.push(m),send:async (o,part,payload)=>{ calls.push(part); assert.equal(o,33); if (part==='file') assert.ok((await fs.stat(payload)).size>1000); } };
try {
  assert.equal(dueDay(new Date(2099,0,1,9,29)),undefined);
  assert.equal(dueDay(now),day);
  await fs.mkdir(dataDir);
  await write('violations',[row,row,{...row,messageId:102,impact:'groupRisk',severity:1}, {...row,groupId:22,nickname:'其他群'}, {...row,ts:'2099-01-01T01:00:00'}]);
  await write('sent',[sent,sent,{...sent,ok:false},{...sent,groupId:22},{...sent,kind:'digest'}]);
  for (const raw of [undefined, '', '11,', '0', '11,invalid', '1e2']) assert.equal(digestSubscriptions(raw).size,0);
  assert.deepEqual([...digestSubscriptions('11, 11，22')],[11,22]);
  for (const msg of ['普通消息', '[CQ:file,name=report.docx]', [{type:'file',data:{name:'#收录.docx'}}],
    [{type:'image',data:{}}], [{type:'text',data:{text:'下载完成'}}], [{type:'forward',data:{}}]]) {
    assert.equal(inboxSubmission(msg),null);
  }
  assert.deepEqual(inboxSubmission(' #收录 样本'),{});
  assert.deepEqual(inboxSubmission([{type:'text',data:{text:'#收录'}},{type:'image',data:{}}]),{});
  assert.equal(inboxSubmission('[CQ:forward,id=abc]').forwardId,'abc');
  assert.equal(inboxSubmission([{type:'forward',data:{id:123}}]).forwardId,'123');
  const ctx = {senderId:33, operators:[33], startedAt:now.getTime(), text:'#test version'};
  const reply = await runSelfTest(ctx);
  assert.match(RUNNING_VERSION,/^v\d{4}\.\d+\.\d+\.\d+ · [0-9a-f]{12}$/);
  assert.ok(reply.includes(RUNNING_VERSION) && reply.includes('PID '+process.pid));
  assert.equal(await runSelfTest({...ctx,text:'#test 版本'}),reply);
  assert.equal(await runSelfTest({...ctx,senderId:12}),null);
  console.log('PASS 私聊收件过滤、版本权限及运行指纹：'+RUNNING_VERSION);
  const batch=await reports(dataDir,day,[11,22,44]);
  const r=batch.get(11);
  assert.equal(r.counts.records,3); assert.equal(r.rows.length,2);
  assert.match(r.summary,/炸群风险 1 起，伤人 1 起；重复违规 1 人/);
  assert.match(r.summary,/成功 2 次，失败 1 次/);
  assert.doesNotMatch(JSON.stringify(r.rows),/其他群|11111|example.org/);
  assert.match(batch.get(44).summary,/无任何判定记录/);
  assert.match((await reports(path.join(dir,'absent'),day,[11])).get(11).summary,/流水不可读/);
  await createDigest({...opts,allowed:()=>false})(now);
  await createDigest({...opts,dir:process.cwd()})(now);
  assert.deepEqual(calls,[]);
  const emptyCalls=[];
  let renders=0;
  const subscribed=digestSubscriptions('44,88');
  const emptyOpts={...opts,groups:()=>[...subscribed],allowed:g=>[11,22,44].includes(g),
    render:async()=>{renders++;},send:async(o,part,text)=>{emptyCalls.push({o,part,text});}};
  await createDigest(emptyOpts)(now);
  await createDigest(emptyOpts)(now);
  assert.equal(renders,0); assert.equal(emptyCalls.length,1);
  assert.equal(emptyCalls[0].part,'text'); assert.equal(emptyCalls[0].o,33);
  assert.match(emptyCalls[0].text,/群 44.*\n.*无任何判定记录/);
  assert.doesNotMatch(emptyCalls[0].text,/附件|明细生成失败/);
  console.log('PASS 订阅交集、零记录仅发一次文字、不调用渲染');
  const tick=createDigest(opts);
  await Promise.all([tick(now),tick(now)]);
  await createDigest(opts)(now);
  assert.deepEqual(calls,['text','file'],warnings.join(';'));
  let attempts=0;
  const scenario=(owner,send)=>({...opts,owner,allowed:()=>true,send,render:async(_,__,file)=>fs.writeFile(file,'fixture')});
  const retry=scenario(44,async (_,part)=>{
    calls.push(part);
    if(part==='file' && !attempts++) throw Error('API 失败 retcode=1');
  });
  await createDigest(retry)(now); await createDigest(retry)(now);
  await createDigest(retry)(new Date(+now+61000));
  assert.deepEqual(calls.slice(2),['text','file','file']);
  const unknown=scenario(55,async()=>{ calls.push('timeout'); throw Error('timeout'); });
  await createDigest(unknown)(now); await createDigest(unknown)(new Date(+now+61000));
  assert.equal(calls.filter(x=>x==='timeout').length,1);
  let fallback='';
  await createDigest({...scenario(66, async (_,part,text)=>{fallback=text;}),render:async()=>{throw Error('no python');}})(now);
  assert.match(fallback,/明细生成失败/);
  let api;
  await sendDigestPart({call:async(...args)=>{api=args;}},33,'file','/test/2098-12-31-11-33.docx');
  assert.equal(api[0],'upload_private_file'); assert.equal(api[1].user_id,33);
  assert.equal(api[1].name,'群守卫判定明细-2098-12-31-11.docx');
  console.log('PASS 日期、按群去重、脱敏、通知、零记录、缺源、授权、目录隔离、Word 生成回读、并发和重启、分阶段重试、不确定回执、生成降级、上传参数');
} finally {
  const real=await fs.realpath(dir);
  if (path.dirname(real)===await fs.realpath(os.tmpdir()) && path.basename(real).startsWith('syu-digest-test-')) await fs.rm(real,{recursive:true});
}
