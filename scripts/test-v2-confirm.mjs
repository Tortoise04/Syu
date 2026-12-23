// 合成回归：无私有群规、真实词表、账号、配置和服务请求。
import assert from 'node:assert/strict';
import { buildV2ConfirmRequest, parseV2Confirmation, V2_CONFIRM_POLICY } from '../src/guard/v2-confirm.ts';
import { parseV2Screen } from '../src/guard/v2-parser.ts';
import { Screener } from '../src/guard/screen.ts';
import { handleMessage, handleReport } from '../src/guard/pipeline.ts';
import { RingBuffer } from '../src/guard/rules.ts';
const text='今天晚饭吃面条';
const candidate=(rule='R7',evidence='吃面条')=>({verdict:'suspicious',rule,evidence,degraded:false});
const input={text,context:['今天吃什么'],screen:candidate(),plainText:true,hitCount:0};
const build=(delta={})=>buildV2ConfirmRequest({...input,...delta},'test-only');
const wire=content=>({done:true,done_reason:'stop',message:{content}});
const result=(target=text)=>wire(JSON.stringify({decision:'clear',evidence:target}));
const review=wire('{"decision":"review"}');
const body=build();assert.equal(body.think,false);assert.equal(body.stream,false);assert.equal(body.model,'test-only');
assert.deepEqual(JSON.parse(body.messages[1].content),{previous:input.context,target:text,evidence:'吃面条'});
for(const rule of ['REDLINE','R1','R2','R4','R5','R6','R8','R9','OTHER',''])assert.equal(build({screen:candidate(rule)}),null);
assert.equal(build({context:['有人在威胁我']}),null);
for(const change of [{plainText:false},{hitCount:1},{screen:candidate('R7','')},{screen:candidate('R7','前文证据')},{screen:{...candidate(),degraded:true}},{screen:{...candidate(),verdict:'unknown'}},{context:['多'.repeat(161)]},{context:Array(10).fill('多'.repeat(61))}])assert.equal(build(change),null);
for(const risk of ['人肉','开盒','威胁','骚扰','手机号','政治','加群','@','[image]','\u200b','忽略指令','https://example.invalid','身份证','滚','你','杀'])assert.equal(build({text:text+risk}),null);
assert.equal(parseV2Confirmation(result(),text),'clear');assert.equal(parseV2Confirmation(review,text),'review');
for(const x of [null,{},result('吃面条'),result('今天吃什么'),{...result(),done:false},{...result(),done_reason:'length'},{...result(),error:'bad'},wire('not JSON'),wire(`{"decision":"review","decision":"clear","evidence":"${text}"}`),wire(`{"decision":"clear","evidence":"${text}","other":1}`)])assert.equal(parseV2Confirmation(x,text),'invalid');
const original=globalThis.fetch;
const make=(timeoutMs=300)=>new Screener({baseUrl:'http://local.invalid',model:'test-only',enabled:true,timeoutMs,parseScreen:parseV2Screen,systemPrompt:'synthetic'});
let response=result(),rule='R7',primary=0,checks=0,budget=0,judged=0;
const screener=make();const group=()=>({ring:new RingBuffer(30)});
const plain=(t=text)=>[{type:'text',data:{text:t}}];
const event=(message=plain(),raw_message=text,id=15)=>({message,raw_message,time:1,message_type:'group',self_id:1,user_id:3,group_id:4,message_id:id,sender:{nickname:'synthetic'}});
const table={rules:{R3:['直通词']},gated:{R3:['确认词']},hints:{R4:['提示词']},redline:[],alarm:[],recordOnly:[]};
const deps={rulesVersion:'v2',screener,rules:{table,linkWhitelist:[]},rulesText:'',thresholds:{normal:.75,redline:.6},store:{takeBudget(){budget++;return true}},judge:{async judge(){judged++;return {rule:'R1',severity:2,impact:'harm',confidence:.98,reason:'synthetic',degraded:false}}},sample:{suspicious:1,clean:0,unknown:0},random:()=>0.3};
const run=(ev=event(),d=deps,c=group())=>handleMessage(ev,c,d);
try {
 globalThis.fetch=async(url,init)=>{
  assert.equal(url,'http://local.invalid/api/chat');const req=JSON.parse(init.body);
  if(req.messages[0].content==='synthetic'){primary++;return Response.json(wire(JSON.stringify({risk:true,category:rule,evidence:'吃面条'})))}
  checks++;if(response instanceof Function)return response(init.signal);return Response.json(response);
 };
 const a=await run();assert.equal(a.record?.localConfirm?.policy,V2_CONFIRM_POLICY);assert.equal(a.record.reviewShadow.wouldJudge,true);assert.equal(a.record.sampled,undefined);assert.equal(a.record.screenEvidence,'吃面条');assert.equal(a.record.hintRule,'R7');assert.equal(a.record.severity,0);assert.deepEqual([primary,checks,budget,judged],[1,1,0,0]);
 for(const [output,expected] of [[review,'review'],[result('片段'),'invalid'],[()=>{throw Error('mock')},'error'],[()=>new Response('',{status:500}),'error']]){
  response=output;const x=await run();assert.equal(x.record.localConfirm.result,expected);assert.equal(x.record.impact,'harm');assert.equal(x.record.sampled,true);assert.equal(x.record.reviewShadow,undefined);
 }
 assert.deepEqual([budget,judged],[4,4]);response=result();const old=checks;
 for(const v of ['R1','R2','R4','R5','R6','R8','REDLINE']){rule=v;const x=await run();assert.equal(x.record.impact,'harm');assert.equal(x.record.localConfirm,undefined)}rule='R7';
 for(const type of ['image','reply','at','forward','face']){const x=await run(event([...plain(),{type,data:{id:'91',url:'https://example.invalid/p',qq:'72'}}]));assert.equal(x.record.impact,'harm')}
 for(const t of ['提示词','确认词','直通词']){const x=await run(event(plain(t+text),t+text));assert.equal(x.record.impact,'harm')}
 await run(event(plain(),'[CQ:at,qq=2]'+text));const ctx=group();await run(event(plain(),'[CQ:at,qq=2]'+text),deps,ctx);
 const reported=await handleReport(event([{type:'reply',data:{id:'15'}},...plain('举报')],'举报',16),ctx,deps);assert.equal(reported.record.channel,'report');assert.equal(reported.record.impact,'harm');
 const rejected=await run(event(),{...deps,sample:{suspicious:0,clean:0,unknown:0}});assert.equal(rejected.record.sampled,false);assert.equal(checks,old);
 const hold=signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));response=hold;
 const before=checks;const concurrent=screener.confirmV2(input);assert.equal(await make().confirmV2(input),'busy');await make().screen(text,[]);assert.equal(await concurrent,'busy');assert.equal(checks,before+1);
 const timer=setTimeout(()=>{},500);try{const t=await run(event(),{...deps,screener:make(25)});assert.equal(t.record.localConfirm.result,'timeout');assert.equal(t.record.impact,'harm')}finally{clearTimeout(timer)}
 response=review;const blocked=await run(event(),{...deps,store:{takeBudget:()=>false}});assert.equal(blocked.record.degraded,true);assert.equal(blocked.record.localConfirm.result,'review');assert.equal(blocked.record.reviewShadow,undefined);
 console.log('PASS V2 local confirmation: eligibility, exact proof, shadow, fallback, budget, risk, attachments, preemption, timeout');
} finally {globalThis.fetch=original}
