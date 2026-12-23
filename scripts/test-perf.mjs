// node scripts/test-perf.mjs：合成消息、假返回，既不读配置，也不发真实请求。
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { observePipeline } from '../src/guard/perf.ts';
import { handleMessage, handleReport } from '../src/guard/pipeline.ts';
import { Screener, SYSTEM_PROMPT } from '../src/guard/screen.ts';
import { RingBuffer } from '../src/guard/rules.ts';

const original = globalThis.fetch;
const requests = [];
const clean = { verdict: 'clean', score: 0 };
const content = '隐私哨兵';
const snap = 'a1234567890bcdef';
function reply(value = clean, stats = {}) {
  return Response.json({message: {content: JSON.stringify(value), thinking: content}, ...stats});
}
let answer = () => reply();
globalThis.fetch = async (url, init) => {
  requests.push({url, body: JSON.parse(init.body)});
  return answer();
};
after(() => { globalThis.fetch = original; });

const options = { baseUrl: 'http://model.invalid', model: 'fake', enabled: true, timeoutMs: 8000 };
const screener = new Screener(options);
const event = message => ({ post_type: 'message', message_type: 'group', group_id: 80123, self_id: 80124,
  user_id: 80125, message_id: 80126, sender: { nickname: content, user_id: 80125 }, message, time: 99 });
const result = {severity: 0, confidence: 1, rule: 'OTHER', reason: content, degraded: false};
function invoke(message, deps = {}, handle = handleMessage) {
  return handle(event(message), { ring: new RingBuffer(30) }, {
    screener, rules: {table: {redline: ['强制词'], rules: {}, gated: {R4: ['确认词']}, recordOnly: []}, linkWhitelist: []},
    thresholds: {redline: 0.6, normal: 0.75}, sample: {clean: 0, unknown: 0, suspicious: 1},
    judge: {judge: async () => result}, rulesText: content,
    store: {takeBudget: () => true, isCooling: () => false}, now: () => new Date(1234567890), ...deps,
  });
}
async function collect(run, id = snap) {
  const rows = [];
  const value = await observePipeline(id, row => rows.push(row), run);
  for (const row of rows) {
    assert.match(row.ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/);
    assert.ok(Number.isFinite(row.ms) && row.ms >= 0 && row.inflight >= 1);
    assert.equal(row.snapshotId, id);
    for (const v of Object.values(row)) if (typeof v === 'string') assert.doesNotMatch(v, /隐私哨兵|8012[3-6]/);
    assert.equal(Object.hasOwn(row, 'messageId'), false);
  }
  assert.equal(rows.at(-1).stage, 'pipeline');
  return { rows, value, pipeline: rows.at(-1), stages: rows.map(r => r.stage) };
}

test('普通粗筛：请求、结果不变；只输出长度、脱敏枚举与可用数值', async () => {
  const calls = requests.length;
  answer = () => reply(clean, { load_duration: 1200000, prompt_eval_duration: 2000000,
    eval_duration: 3300000, prompt_eval_count: 22, eval_count: 0 });
  const plain = await invoke(content);
  const seen = await collect(() => invoke(content));
  assert.deepEqual(seen.value, plain);
  assert.equal(requests.length, calls + 2);
  assert.deepEqual(requests.at(-1), requests.at(-2));
  assert.deepEqual(seen.stages, ['screen','pipeline']);
  const row = seen.rows[0];
  const body = requests.at(-1).body;
  assert.equal(body.messages[0].content, SYSTEM_PROMPT);
  assert.equal(row.inputChars, body.messages[1].content.length);
  assert.deepEqual([body.think, row.think, row.contextCount, row.verdict, row.outcome], [false,false,1,'clean','ok']);
  assert.deepEqual([row.loadMs,row.promptMs,row.generateMs,row.promptTokens,row.generatedTokens], [1.2,2,3.3,22,0]);
  assert.equal(seen.pipeline.channel,'screen');
  assert.equal(seen.pipeline.sampled,false);
  assert.equal(seen.pipeline.judgeCalled,false);
});

test('gated 思考和闸门；截断后的真实上下文；非法响应计数不伪造零', async () => {
  answer = () => reply({verdict:'suspicious', rule:'R4', score:0.9, reason:content},
    {eval_duration: -1, prompt_eval_count: content, eval_count: 1.1});
  const { rows, stages } = await collect(() => invoke('确认词'));
  assert.deepEqual(stages,['gated','pipeline']);
  const [row] = rows;
  assert.equal(requests.at(-1).body.think,true);
  assert.deepEqual([row.think,row.gateDowngraded,row.verdict,row.outcome], [true,true,'clean','ok']);
  assert.deepEqual([row.loadMs,row.generateMs,row.promptTokens,row.generatedTokens], [undefined,undefined,undefined,undefined]);
  const long = await collect(() => screener.screen('x'.repeat(1400), ['', ...Array(15).fill('y'.repeat(500))]));
  assert.equal(long.rows[0].contextCount,10);
  assert.equal(long.rows[0].inputChars,requests.at(-1).body.messages[1].content.length);
});

test('超时、HTTP、网络与非法格式不混淆，不重试，不记录失败内容', async () => {
  for (const [factory, expected] of [
    [() => { throw new DOMException(content,'TimeoutError'); }, 'timeout'],
    [() => new Response(content,{status:503}), 'http'],
    [() => { throw Error(content); }, 'error'],
    [() => new Response(content), 'invalid'],
    [() => reply({score:0, verdict:content}), 'invalid'],
    [() => reply({verdict:'clean'}), 'invalid'],
  ]) {
    answer = factory;
    const n = requests.length;
    const { rows, value, pipeline } = await collect(() => invoke(content));
    assert.equal(requests.length,n+1);
    assert.equal(rows[0].outcome,expected);
    assert.equal(rows[0].verdict,'unknown');
    assert.equal(pipeline.degraded,true);
    assert.equal(value.record.degraded,true);
  }
});

test('豁免、禁用、预算拦截、未配置终审、无预处理时不虚报调用', async () => {
  const n = requests.length;
  const exempt = await collect(() => invoke(content,{ownerQqs:[80125]}));
  assert.deepEqual(exempt.stages,['pipeline']);
  assert.equal(exempt.pipeline.skipped,true);
  const disabled = await collect(() => invoke(content,{screener:new Screener({...options,enabled:false})}));
  assert.deepEqual(disabled.stages,['pipeline']);
  const budget = await collect(() => invoke('强制词',{store:{takeBudget:()=>false}}));
  assert.deepEqual(budget.stages,['pipeline']);
  assert.equal(budget.pipeline.budgetBlocked,true);
  const missing = await collect(() => invoke('强制词',{judge:{judge:async()=>({...result, degraded:true,reason:'终审未配置：缺少 API key'})}}));
  assert.deepEqual(missing.stages,['pipeline']);
  assert.equal(missing.pipeline.judgeCalled,false);
  const report = await collect(() => invoke(content,{},handleReport));
  assert.deepEqual(report.stages,['judge','pipeline']);
  assert.equal(report.rows[0].channel,'report');
  assert.equal(report.pipeline.judgeCalled,true);
  assert.equal(requests.length,n);
});

test('转发按包、OCR 按批、终审按逻辑调用；异常沿原管线降级', async () => {
  const forward = { maxChars: 200, maxNodes: 20, maxImages: 2, fetch: async id => id === 'one' ? null :
    {messages:[{sender:{nickname:content},message:[{type:'image',data:{file:content}}]}]} };
  const message = ['one','two'].map(id => ({type:'forward',data:{id}}));
  const ocr = {maxTextLen:100,run:async()=>({texts:['强制词'],degraded:false})};
  const judge = {judge:async()=>({...result,degraded:true,reason:`终审 HTTP 429: ${content}`})};
  const seen = await collect(() => invoke(message,{forward,ocr,judge}));
  assert.deepEqual(seen.stages,['forward','forward','ocr','judge','pipeline']);
  assert.deepEqual(seen.rows.map(r=>r.outcome),['unknown','ok','ok','http','unknown']);
  const image = [{type:'image',data:{file:content}}];
  const bad = await collect(() => invoke(image,{ocr:{...ocr,run:async()=>{throw Error('OCR 超时'+content);}}}));
  assert.deepEqual(bad.stages,['ocr','pipeline']);
  assert.equal(bad.rows[0].outcome,'timeout');
  const fail = await collect(() => invoke('强制词',{judge:{judge:async()=>{throw Error(content);}}}));
  assert.equal(fail.rows[0].outcome,'error');
  assert.equal(fail.value.decision.degraded,true);
});

test('并发反序完成不串快照、同阶段含自身、异常后释放计数', async () => {
  const first = Promise.withResolvers();
  let count = 0;
  answer = () => ++count === 1 ? first.promise : reply();
  const a = collect(() => screener.screen(content,[]));
  const b = await collect(() => screener.screen(content,[]),'b1234567890bcdef');
  first.reject(new Error(content));
  const resultA = await a;
  assert.deepEqual(resultA.rows.map(r=>r.inflight),[1,1]);
  assert.deepEqual(b.rows.map(r=>r.inflight),[2,2]);
  assert.equal(resultA.rows[0].outcome,'error');
  assert.equal(b.rows[0].outcome,'ok');
  const next = await collect(() => screener.screen(content,[]));
  assert.deepEqual(next.rows.map(r=>r.inflight),[1,1]);
});

test('同步及异步写入失败不影响判定；原异常原样返回，管线只执行一次', async () => {
  answer = () => reply();
  for (const broken of [()=>{throw Error(content);}, async()=>{throw Error(content); }]) {
    const n = requests.length;
    const value = await observePipeline(snap,broken,()=>invoke(content));
    assert.equal(value.record.channel,'screen');
    assert.equal(requests.length,n+1);
  }
  const originalError = Error(content);
  const rows=[];
  await assert.rejects(observePipeline(content,r=>rows.push(r),async()=>{throw originalError;}),e=>e===originalError);
  assert.equal(rows[0].snapshotId,'unknown');
  assert.equal(rows[0].outcome,'error');
  assert.doesNotMatch(JSON.stringify(rows),/隐私哨兵/);
  assert.equal((await collect(()=>invoke(content))).pipeline.inflight,1);
});
