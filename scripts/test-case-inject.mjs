// 判例段注入自测：node scripts/test-case-inject.mjs
// 起一个假端点接住终审请求，直接看 prompt 里到底有没有【相似判例】，以及不传索引时是否零变化。
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { Judge } from '../src/guard/judge.ts';
import { resolveCaseIndexDir } from '../src/guard/cases.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const DATA = path.join(ROOT, 'data');

try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // 没有 .env：只用进程环境变量
}

/** 起一个只回一条合法结论的假端点，把收到的 request body 存下来 */
async function withStub(fn) {
  let captured = null;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      captured = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  severity: 0,
                  confidence: 0.9,
                  reason: '测试',
                  rule: 'OTHER',
                  extraRules: [],
                  span: '',
                }),
              },
            },
          ],
        }),
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  // 探活：先自己打一次，确认端口真的通了（Node 的 fetch failed 不带 cause 时无从排查）
  try {
    const probe = await fetch(`http://127.0.0.1:${port}/ping`, { method: 'POST', body: '{}' });
    await probe.text();
  } catch (e) {
    console.error(`探活失败 port=${port}:`, e.message, e.cause?.code ?? e.cause?.message ?? '');
    throw e;
  }
  try {
    return await fn(port, () => captured);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function makeInput(text) {
  const target = {
    messageId: 1,
    userId: 10001,
    nickname: '测试者',
    time: Math.floor(Date.now() / 1000),
    text,
    images: [],
    isTarget: true,
  };
  return { channel: 'report', target, context: [target], rulesText: '群规原文占位', keywordHits: [] };
}

/** 从 content（string 或 parts 数组）里取纯文本 */
function textOf(content) {
  if (typeof content === 'string') return content;
  return content
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

const probes = [
  { text: '你个傻逼会不会玩', want: '脏话' },
  { text: '加群 123456789 代练代打', want: '广告' },
];

// ---------- 1. 传了索引目录：prompt 里必须出现判例段 ----------
await withStub(async (port, getBody) => {
  const judge = new Judge({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test-key',
    model: 'stub',
    maxTokens: 256,
    timeoutMs: 5000,
    caseIndexDir: resolveCaseIndexDir(DATA),
  });

  for (const probe of probes) {
    const result = await judge.judge(makeInput(probe.text));
    assert.equal(result.degraded, false, `终审被判定为降级：${result.reason}`);
    const userText = textOf(getBody().messages[1].content);
    assert.match(userText, /本群历史里相似的说法/, `「${probe.text}」的 prompt 里没有判例段`);
    assert.match(userText, /只作参照/, '判例段缺少防照抄提示');
    console.log(`✓ 「${probe.text}」注入判例段，长度 ${userText.length}`);
    // 打印第一条的判例段，人工看格式
    if (probe === probes[0]) {
      const seg = userText.slice(userText.indexOf("【本群历史"), userText.indexOf('请按群规判定'));
      console.log(seg.trim().split('\n').map((l) => `    ${l}`).join('\n'));
    }
  }
});

// ---------- 2. 不传索引目录：prompt 必须与改造前完全一致（零回归） ----------
await withStub(async (port, getBody) => {
  const judge = new Judge({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test-key',
    model: 'stub',
    maxTokens: 256,
    timeoutMs: 5000,
  });
  await judge.judge(makeInput('你个傻逼会不会玩'));
  const userText = textOf(getBody().messages[1].content);
  assert.doesNotMatch(userText, /本群历史里相似的说法/, '不传索引时仍然注入了判例段');
  console.log('✓ 不传 caseIndexDir 时 prompt 不含判例段（行为未变）');
});

// ---------- 3. 索引目录不存在：必须静默退化，不能拖垮终审 ----------
await withStub(async (port, getBody) => {
  const judge = new Judge({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test-key',
    model: 'stub',
    maxTokens: 256,
    timeoutMs: 5000,
    caseIndexDir: path.join(DATA, '__does_not_exist__'),
  });
  const result = await judge.judge(makeInput('你个傻逼会不会玩'));
  assert.equal(result.degraded, false, '索引缺失把终审拖成降级了');
  const userText = textOf(getBody().messages[1].content);
  assert.doesNotMatch(userText, /本群历史里相似的说法/);
  console.log('✓ 索引目录缺失时静默退化，终审照常');
});

console.log('\n✓ 全过（3 项）');
