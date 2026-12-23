// M4.4 离线评测工具自测：node scripts/test-eval-offline.mjs
// 只用合成数据与假 fetch，不读写项目 data/，不连模型、QQ、云端。
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVAL_SCHEMA,
  assertSafeOutputPath,
  compareReports,
  computeMetrics,
  parseEvalDataset,
  profileDigest,
  resolveProfile,
  runEvaluation,
} from '../src/eval.ts';
import { Judge, buildSystemPrompt } from '../src/guard/judge.ts';
import { Screener, SYSTEM_PROMPT, parseShortScreenOutput } from '../src/guard/screen.ts';
import { DEFAULT_SILENT_SEX } from '../src/guard/silentSex.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
process.env.NO_COLOR = '1';

const cfg = {
  onebot: { ownerQqs: [99999], groupOwners: {} },
  guard: {
    keywords: {
      redline: ['违禁词'],
      alarm: [],
      softAlarm: [],
      rules: { R3: [], R4: [], R5: [], R6: [], R7: [], R8: [], R9: [], R10: [], R11: [] },
      hints: { R3: [], R4: [], R5: [], R6: [], R7: [], R8: [], R9: [], R10: [], R11: [] },
      gated: { R3: [], R4: ['垃圾'], R5: [], R6: [], R7: [], R8: [], R9: [], R10: [], R11: [] },
      recordOnly: ['出号'],
    },
    thresholds: { redline: 0.6, normal: 0.75, remind: 0.6 },
    budget: { daily: 100, perGroup: 100, groupDaily: {} },
    linkWhitelist: [],
    rulesText: '测试群规原文',
    caps: {},
    policy: {
      groupRisk: { notify: 'instant' },
      harm: { notify: 'digest' },
      atmosphere: { notify: 'none' },
    },
    whitelist: [],
    exemptPhrases: ['草死你'],
    silentSex: DEFAULT_SILENT_SEX,
  },
  screen: {
    enabled: true,
    baseUrl: 'http://127.0.0.1:11434',
    model: 'mock',
    timeoutMs: 8000,
    gatedTimeoutMs: 30000,
  },
  judge: {
    baseUrl: 'https://cloud.invalid/v1',
    model: 'mock',
    apiKey: 'test-key',
    maxTokens: 256,
    timeoutMs: 20000,
    sample: { suspicious: 1, clean: 0, unknown: 0 },
  },
  ocr: { enabled: true, timeoutMs: 4000, maxImages: 2, minBytes: 4096, dailyCap: 10, maxTextLen: 40 },
  forward: { enabled: true, maxNodes: 30, maxChars: 2000, maxImages: 2 },
};

let seq = 0;
function rawItem(id, text, options = {}) {
  const userId = options.userId ?? 456;
  const messageId = options.messageId ?? ++seq;
  const message = options.message ?? text;
  const event = {
    group_id: options.groupId ?? 123,
    user_id: userId,
    message_id: messageId,
    time: options.time ?? 1700000000 + seq,
    self_id: 1,
    message,
    sender: {
      user_id: userId,
      nickname: options.nickname ?? '测试',
      ...(options.role ? { role: options.role } : {}),
    },
  };
  const out = { id, event };
  if (options.context !== undefined) out.context = options.context;
  if (options.coverage !== undefined) out.coverage = options.coverage;
  if (options.labels !== undefined) out.labels = options.labels;
  if (options.recorded !== undefined) out.recorded = options.recorded;
  if (options.fixtures !== undefined) out.fixtures = options.fixtures;
  if (options.weight !== undefined) out.weight = options.weight;
  return out;
}

function parse(items) {
  return parseEvalDataset(items.map((it) => JSON.stringify(it)).join('\n'));
}

function ok(severity, confidence, rule, impact, extra = {}) {
  return {
    severity,
    confidence,
    reason: '合成终审：' + rule,
    rule,
    degraded: false,
    ...(impact === undefined ? {} : { impact }),
    ...extra,
  };
}

function expectThrow(fn, pattern, name) {
  assert.throws(fn, pattern, name);
}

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
    console.log('       ' + (err instanceof Error ? err.message : String(err)).split('\n').slice(0, 8).join('\n       '));
  }
}

// 1) 数据集校验、标签与覆盖
await test('数据集校验、标签口径与覆盖判定', async () => {
  const items = parse([
    rawItem('full', '正常聊天', {
      context: [],
      coverage: { text: 'full', context: 'full', images: 'none' },
      labels: { verdict: '氛围', shouldSend: false, shouldNotify: false, rulesVersion: 'v2' },
    }),
    rawItem('summary', '摘', { coverage: { text: 'summary' } }),
    rawItem('image', '', {
      message: [{ type: 'image', data: { url: 'http://example.invalid/a.png' } }],
      context: [],
    }),
    rawItem('reply', '[CQ:reply,id=555] 回复', { context: [] }),
    rawItem('noEvidence', '可判文本', {
      context: [],
      labels: { impact: '炸群', evidenceSufficient: false },
    }),
  ]);
  assert.equal(items.length, 5);
  const byId = new Map(items.map((it) => [it.id, it]));
  assert.equal(byId.get('full').labels.impact, 'atmosphere');
  assert.equal(byId.get('full').coverage.sufficient, true);
  assert.equal(byId.get('summary').coverage.text, 'summary');
  assert.equal(byId.get('summary').coverage.context, 'missing');
  assert.equal(byId.get('summary').coverage.equivalent, false);
  assert.ok(byId.get('summary').coverage.reasons.some((r) => r.includes('摘要')));
  assert.ok(byId.get('summary').coverage.reasons.some((r) => r.includes('上下文')));
  assert.equal(byId.get('image').coverage.images, 'refs_only');
  assert.equal(byId.get('image').coverage.equivalent, false);
  assert.equal(byId.get('reply').coverage.context, 'partial');
  assert.equal(byId.get('noEvidence').labels.impact, 'groupRisk');
  assert.equal(byId.get('noEvidence').coverage.equivalent, true);
  assert.equal(byId.get('noEvidence').coverage.sufficient, false);

  expectThrow(() => parse([rawItem('dup', 'a'), rawItem('dup', 'b')]), /id 重复/, '重复 id');
  expectThrow(
    () => parse([rawItem('bad', 'a', { coverage: { text: 'maybe' } })]),
    /coverage\.text 非法/,
    '非法覆盖枚举',
  );
  expectThrow(
    () => parse([rawItem('badLabel', 'a', { labels: { impact: '看不懂' } })]),
    /不认识的人工结论/,
    '非法人工结论',
  );
  const noMessage = rawItem('badEvent', 'x');
  delete noMessage.event.message;
  expectThrow(() => parse([noMessage]), /缺少 message/, '缺少消息正文');
  expectThrow(
    () => parseEvalDataset(JSON.stringify(rawItem('x', 'a')).replace('"x"', 'bad')),
    /JSON|id|event/,
    '非法 JSON 行',
  );
  const withRecorded = parse([
    rawItem('rec', 'a', {
      context: [],
      recorded: {
        screen: { verdict: 'suspicious', degraded: false, rule: 'R4', score: 0.8, evidence: 'a', reason: 'x' },
        judge: ok(2, 0.9, 'R4', 'harm'),
      },
    }),
  ]);
  assert.equal(withRecorded[0].recorded.screen.verdict, 'suspicious');
  assert.equal(withRecorded[0].recorded.judge.impact, 'harm');
});

// 2) 运行时注入点：默认不变、候选覆盖、短输出严格解析
await test('Screener/Judge 默认口径不变且候选注入生效', async () => {
  const origFetch = globalThis.fetch;
  const captured = [];
  let content = '{"verdict":"suspicious","rule":"R4","score":0.9,"evidence":"证据","reason":"理由"}';
  let openAiContent =
    '{"severity":1,"confidence":0.8,"impact":"atmosphere","reason":"测试","rule":"R4","extraRules":[],"span":""}';
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
    captured.push({ url: String(url), body });
    if (String(url).includes('/api/chat')) {
      return new Response(JSON.stringify({ message: { content } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: openAiContent }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    const base = new Screener({
      baseUrl: 'http://127.0.0.1:11434',
      model: 'mock',
      enabled: true,
      timeoutMs: 1000,
    });
    const baseResult = await base.screen('目标文本', ['a', 'b', 'c']);
    assert.equal(baseResult.verdict, 'suspicious');
    assert.equal(captured[0].body.messages[0].content, SYSTEM_PROMPT);
    assert.match(captured[0].body.messages[1].content, /- a/);

    const custom = new Screener({
      baseUrl: 'http://127.0.0.1:11434',
      model: 'mock',
      enabled: true,
      timeoutMs: 1000,
      systemPrompt: 'CUSTOM_SCREEN_PROMPT',
      contextLimit: 2,
    });
    await custom.screen('目标', ['a', 'b', 'c']);
    assert.equal(captured[1].body.messages[0].content, 'CUSTOM_SCREEN_PROMPT');
    assert.match(captured[1].body.messages[1].content, /- b/);
    assert.match(captured[1].body.messages[1].content, /- c/);
    assert.doesNotMatch(captured[1].body.messages[1].content, /- a/);

    content = '{"risk":true,"category":"abuse","evidence":"骂人"}';
    const short = new Screener({
      baseUrl: 'http://127.0.0.1:11434',
      model: 'mock',
      enabled: true,
      timeoutMs: 1000,
      outputFormat: 'short',
      systemPrompt: 'SHORT_PROMPT',
    });
    const shortResult = await short.screen('这是骂人话', []);
    assert.equal(shortResult.verdict, 'suspicious');
    assert.equal(shortResult.evidence, '骂人');
    assert.equal(shortResult.degraded, false);
    assert.equal(captured[2].body.messages[0].content, 'SHORT_PROMPT');

    content = '{"risk":true,"category":"abuse","evidence":"不存在"}';
    const badEvidence = await short.screen('这是骂人话', []);
    assert.equal(badEvidence.verdict, 'unknown');
    assert.equal(badEvidence.degraded, true);

    content = '{"risk":false}';
    const clean = await short.screen('正常聊天', []);
    assert.equal(clean.verdict, 'clean');
    assert.equal(clean.degraded, false);

    const parsedShort = parseShortScreenOutput('{"risk":true,"category":"R4","evidence":"目标"}', '目标消息');
    assert.equal(parsedShort.ok, true);
    assert.equal(parsedShort.result.rule, 'R4');
    assert.equal(parseShortScreenOutput('{"risk":"no"}', 'x').ok, false);

    const input = {
      channel: 'screen',
      target: {
        messageId: 1,
        userId: 2,
        nickname: '某人',
        time: 1700000000,
        text: '目标文本',
        images: [],
        isTarget: true,
      },
      context: [],
      rulesText: '规则原文',
      keywordHits: [],
    };
    const judgeBase = new Judge({
      baseUrl: 'https://cloud.invalid/v1',
      apiKey: 'test-key',
      model: 'mock',
      maxTokens: 256,
      timeoutMs: 1000,
    });
    const judged = await judgeBase.judge(input);
    assert.equal(judged.severity, 1);
    assert.equal(captured[5].body.messages[0].content, buildSystemPrompt('规则原文'));

    const judgeCustom = new Judge({
      baseUrl: 'https://cloud.invalid/v1',
      apiKey: 'test-key',
      model: 'mock',
      maxTokens: 256,
      timeoutMs: 1000,
      systemPrompt: 'CUSTOM_JUDGE_PROMPT',
    });
    await judgeCustom.judge(input);
    assert.equal(captured[6].body.messages[0].content, 'CUSTOM_JUDGE_PROMPT');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// 3) 完整管线回放：分支、抽样、预算、降级、无网络、无生产写入
await test('完整管线回放分支与指标', async () => {
  const origFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error('离线评测不应联网');
  };
  try {
    const items = parse([
      rawItem('exempt', '违禁词', {
        userId: 99999,
        context: [],
        labels: { shouldSend: false, impact: 'none', shouldNotify: false },
      }),
      rawItem('recordOnly', '出号', {
        context: [],
        labels: { shouldSend: false, impact: 'none', shouldNotify: false },
      }),
      rawItem('direct', '违禁词 出售', {
        context: [],
        labels: { shouldSend: true, impact: 'groupRisk', shouldNotify: true },
        recorded: { judge: ok(3, 0.95, 'REDLINE', 'groupRisk') },
      }),
      rawItem('screenSent', '普通可疑', {
        context: [],
        labels: { shouldSend: true, impact: 'harm', shouldNotify: false },
        recorded: {
          screen: { verdict: 'suspicious', degraded: false, rule: 'R4', score: 0.8, evidence: '可疑', reason: '像风险' },
          judge: ok(2, 0.9, 'R4', 'harm'),
        },
      }),
      rawItem('screenClean', '今天天气不错', {
        context: [],
        labels: { shouldSend: false, impact: 'none', shouldNotify: false },
        recorded: { screen: { verdict: 'clean', degraded: false, score: 0.05 } },
      }),
      rawItem('screenUnknown', '普通文本', {
        context: [],
        labels: { shouldSend: true, impact: 'atmosphere', shouldNotify: false },
        recorded: { screen: { verdict: 'unknown', degraded: true, detail: '合成超时' } },
      }),
      rawItem('gatedSent', '垃圾', {
        context: [],
        labels: { shouldSend: true, impact: 'atmosphere', shouldNotify: false },
        recorded: {
          gated: { verdict: 'suspicious', degraded: false, rule: 'R4', score: 0.7, evidence: '垃圾', reason: '确认可疑' },
          judge: ok(1, 0.9, 'R4', 'atmosphere'),
        },
      }),
      rawItem('gatedClean', '垃圾', {
        context: [],
        labels: { shouldSend: false, impact: 'none', shouldNotify: false },
        recorded: { gated: { verdict: 'clean', degraded: false, score: 0.1 } },
      }),
      rawItem('media', '', {
        message: [{ type: 'image', data: { url: 'http://example.invalid/a.png' } }],
        context: [],
        labels: { shouldSend: false, impact: 'none', shouldNotify: false },
      }),
    ]);
    let screenCalls = 0;
    let judgeCalls = 0;
    const adapters = {
      async screen(item, call) {
        screenCalls += 1;
        const rec = call.think ? item.recorded.gated : item.recorded.screen;
        assert.ok(rec, '缺少合成粗筛结果：' + item.id);
        return structuredClone(rec);
      },
      async judge(item, input) {
        judgeCalls += 1;
        assert.ok(item.recorded.judge, '缺少合成终审结果：' + item.id);
        assert.equal(input.rulesText, cfg.guard.rulesText);
        return structuredClone(item.recorded.judge);
      },
    };
    const profile = resolveProfile(cfg, { sample: { suspicious: 1, clean: 0, unknown: 0 } });
    const result = await runEvaluation(items, { stage: 'pipeline', profile, config: cfg, adapters });
    const row = (id) => result.rows.find((r) => r.id === id);
    assert.equal(row('exempt').predicted.path, 'skipped');
    assert.equal(row('exempt').predicted.skipReason, 'exempt');
    assert.equal(row('exempt').predicted.judgeCalled, false);
    assert.equal(row('recordOnly').predicted.path, 'recordOnly');
    assert.equal(row('recordOnly').predicted.cutStage, 'recordOnly');
    assert.equal(row('direct').predicted.path, 'keyword');
    assert.equal(row('direct').predicted.judgeCalled, true);
    assert.equal(row('direct').predicted.finalImpact, 'groupRisk');
    assert.equal(row('direct').predicted.wouldNotify, true);
    assert.equal(row('screenSent').predicted.path, 'screen');
    assert.equal(row('screenSent').predicted.finalImpact, 'harm');
    assert.equal(row('screenSent').predicted.wouldNotify, false);
    assert.equal(row('screenClean').predicted.cutStage, 'sampling:clean');
    assert.equal(row('screenClean').predicted.judgeCalled, false);
    assert.equal(row('screenUnknown').predicted.cutStage, 'sampling:unknown');
    assert.equal(row('screenUnknown').predicted.finalImpact, 'degraded');
    assert.equal(row('screenUnknown').predicted.degraded, true);
    assert.equal(row('gatedSent').predicted.path, 'gated');
    assert.equal(row('gatedSent').predicted.judgeCalled, true);
    assert.equal(row('gatedClean').predicted.cutStage, 'gated:clean');
    assert.equal(row('gatedClean').predicted.judgeCalled, false);
    assert.equal(row('media').predicted.path, 'mediaOnly');
    assert.equal(row('media').coverage.sufficient, false);

    assert.equal(screenCalls, 5);
    assert.equal(judgeCalls, 3);
    assert.equal(networkCalls, 0);

    const m = result.metrics;
    assert.deepEqual(m.shouldSend.raw, { tp: 3, fp: 0, fn: 1, tn: 5 });
    assert.equal(m.shouldSend.cutStages['sampling:unknown'], 1);
    assert.equal(m.impact.groupRisk.n, 1);
    assert.equal(m.impact.groupRisk.correct, 1);
    assert.equal(m.impact.groupRisk.notified, 1);
    assert.equal(m.impact.groupRisk.missed, 0);
    assert.equal(m.impact.harm.n, 1);
    assert.equal(m.impact.harm.recallPct, 100);
    assert.equal(m.impact.notify.falsePositive, 0);
    assert.equal(m.impact.notify.missed, 0);
    assert.equal(m.judge.called, 3);
    assert.equal(m.judge.degraded, 0);
    assert.equal(m.screen.called, 5);
    assert.equal(m.screen.suspicious, 2);
    assert.equal(m.screen.clean, 2);
    assert.equal(m.screen.unknown, 1);
    assert.equal(m.screen.degraded, 1);
    assert.equal(m.sampling.notSampled, 2);
    assert.equal(m.failures.mediaOnly, 1);
    assert.equal(m.failures.recordOnly, 1);
    assert.equal(m.failures.skipped, 1);
    assert.equal(result.metricsComplete.rows, 8);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test('预算模拟跨样本消耗且拦截不冒充结论', async () => {
  const items = parse([
    rawItem('kw1', '违禁词 一', {
      context: [],
      labels: { shouldSend: true, impact: 'groupRisk', shouldNotify: true },
      recorded: { judge: ok(3, 0.95, 'REDLINE', 'groupRisk') },
    }),
    rawItem('kw2', '违禁词 二', {
      context: [],
      labels: { shouldSend: true, impact: 'groupRisk', shouldNotify: true },
      recorded: { judge: ok(3, 0.95, 'REDLINE', 'groupRisk') },
    }),
  ]);
  let judgeCalls = 0;
  const profile = resolveProfile(cfg, { budget: { daily: 1, perGroup: 1, groupDaily: {} } });
  const result = await runEvaluation(items, {
    stage: 'pipeline',
    profile,
    config: cfg,
    adapters: {
      async screen() {
        throw new Error('不应进入粗筛');
      },
      async judge(item) {
        judgeCalls += 1;
        return structuredClone(item.recorded.judge);
      },
    },
  });
  assert.equal(judgeCalls, 1);
  assert.equal(result.rows[0].predicted.judgeCalled, true);
  assert.equal(result.rows[1].predicted.budgetBlocked, true);
  assert.equal(result.rows[1].predicted.cutStage, 'budget');
  assert.equal(result.rows[1].predicted.finalImpact, 'degraded');
  assert.equal(result.metrics.budgetBlocked, 1);
  assert.equal(result.metrics.shouldSend.raw.fn, 1);
  assert.equal(result.metrics.shouldSend.cutStages['budget'], 1);
});

await test('粗筛与终审单阶段评测', async () => {
  const items = parse([
    rawItem('s1', '普通可疑', {
      context: [],
      labels: { shouldSend: true, impact: 'harm', shouldNotify: false },
      recorded: { screen: { verdict: 'suspicious', degraded: false } },
    }),
    rawItem('s2', '正常聊天', {
      context: [],
      labels: { shouldSend: false, impact: 'none', shouldNotify: false },
      recorded: { screen: { verdict: 'clean', degraded: false } },
    }),
  ]);
  const profile = resolveProfile(cfg);
  const screenResult = await runEvaluation(items, {
    stage: 'screen',
    profile,
    config: cfg,
    adapters: {
      async screen(item, call) {
        assert.match(call.text, /普通可疑|正常聊天/);
        return structuredClone(item.recorded.screen);
      },
      async judge() {
        throw new Error('screen 阶段不应调终审');
      },
    },
  });
  assert.equal(screenResult.metrics.shouldSend.raw.tp, 1);
  assert.equal(screenResult.metrics.shouldSend.raw.tn, 1);
  assert.equal(screenResult.metrics.impact, null);

  const judgeItems = parse([
    rawItem('j1', '某条消息', {
      context: [],
      labels: { shouldSend: true, impact: 'harm', shouldNotify: false },
      recorded: { judge: ok(2, 0.9, 'R4', 'harm') },
    }),
  ]);
  const judgeResult = await runEvaluation(judgeItems, {
    stage: 'judge',
    profile,
    config: cfg,
    adapters: {
      async screen() {
        throw new Error('judge 阶段不应调粗筛');
      },
      async judge(item, input) {
        assert.equal(input.rulesText, cfg.guard.rulesText);
        return structuredClone(item.recorded.judge);
      },
    },
  });
  assert.equal(judgeResult.metrics.shouldSend, null);
  assert.equal(judgeResult.metrics.impact.harm.correct, 1);
  assert.equal(judgeResult.rows[0].predicted.finalImpact, 'harm');
});

// 4) 指标权重与报告对比
await test('权重指标与两份报告的变化明细', async () => {
  const baseRow = (over) => {
    const base = {
      id: 'x',
      stage: 'pipeline',
      source: 'test',
      stratum: 's',
      weight: 1,
      text: 't',
      labels: { note: '', source: '' },
      truth: { notifyDerived: false },
      coverage: { text: 'full', context: 'full', images: 'none', equivalent: true, sufficient: true, reasons: [] },
      predicted: {
        path: 'screen',
        cutStage: 'none',
        screenCalled: true,
        screenDegraded: false,
        judgeCalled: false,
        judgeDegraded: false,
        budgetBlocked: false,
        wouldNotify: false,
        flagged: false,
        degraded: false,
      },
      meta: {},
    };
    return {
      ...base,
      ...over,
      labels: { ...base.labels, ...(over.labels ?? {}) },
      truth: { ...base.truth, ...(over.truth ?? {}) },
      coverage: { ...base.coverage, ...(over.coverage ?? {}) },
      predicted: { ...base.predicted, ...(over.predicted ?? {}) },
    };
  };
  const weightedRows = [
    baseRow({
      id: 'w1',
      weight: 3,
      truth: { shouldSend: true },
      predicted: { predictedShouldSend: true, cutStage: 'none' },
    }),
    baseRow({
      id: 'w2',
      weight: 1,
      truth: { shouldSend: true },
      predicted: { predictedShouldSend: false, cutStage: 'budget' },
    }),
    baseRow({
      id: 'w3',
      weight: 1,
      truth: { shouldSend: false },
      predicted: { predictedShouldSend: true, cutStage: 'none' },
    }),
    baseRow({
      id: 'w4',
      weight: 1,
      truth: { shouldSend: false },
      predicted: { predictedShouldSend: false, cutStage: 'none' },
    }),
  ];
  const m = computeMetrics(weightedRows, 'pipeline');
  assert.deepEqual(m.shouldSend.raw, { tp: 1, fp: 1, fn: 1, tn: 1 });
  assert.deepEqual(m.shouldSend.weighted, { tp: 3, fp: 1, fn: 1, tn: 1 });
  assert.equal(m.shouldSend.missedRatePct, 25);
  assert.equal(m.shouldSend.extraRatePct, 50);
  assert.equal(m.shouldSend.wastedPerThousand, 166.67);
  assert.equal(m.shouldSend.cutStages.budget, 1);

  const report = (profile, rows) => ({
    schema: EVAL_SCHEMA,
    stage: 'pipeline',
    meta: { profile },
    rows,
  });
  const flipRow = (id, truth, basePred, curPred, coverage = true, truthRules = 'v1') => [
    baseRow({
      id,
      truth: { ...truth, ...(truthRules === undefined ? {} : { rulesVersion: truthRules }) },
      coverage: { sufficient: coverage, equivalent: coverage },
      predicted: { ...basePred, cutStage: basePred.cutStage ?? 'none' },
    }),
    baseRow({
      id,
      truth: { ...truth, ...(truthRules === undefined ? {} : { rulesVersion: truthRules }) },
      coverage: { sufficient: coverage, equivalent: coverage },
      predicted: { ...curPred, cutStage: curPred.cutStage ?? 'none' },
    }),
  ];
  const pairs = [
    flipRow('newmiss', { shouldSend: true }, { flagged: true }, { flagged: false, cutStage: 'budget' }),
    flipRow('fix', { shouldSend: false }, { flagged: true }, { flagged: false }),
    flipRow('rulechange', { shouldSend: true }, { flagged: false }, { flagged: true }, true, 'v2'),
    flipRow('newfp', { shouldSend: false }, { flagged: false }, { flagged: true }),
    flipRow('evidence', { shouldSend: true }, { flagged: true }, { flagged: false }, false),
  ];
  const baselineRows = [...pairs.map((p) => p[0]), baseRow({ id: 'onlyBase', truth: { shouldSend: false } })];
  const currentRows = pairs.map((p) => p[1]);
  const diff = compareReports(
    report({ name: 'cur', rulesVersion: 'v2', fingerprint: 'bbb' }, currentRows),
    report({ name: 'base', rulesVersion: 'v1', fingerprint: 'aaa' }, baselineRows),
  );
  assert.equal(diff.common, 5);
  assert.equal(diff.onlyBaseline, 1);
  assert.equal(diff.onlyCurrent, 0);
  assert.equal(diff.profileChanged.rulesVersion, true);
  assert.equal(diff.suspiciousToPass.length, 3);
  assert.equal(diff.passToSuspicious.length, 2);
  const cause = (id) =>
    [...diff.suspiciousToPass, ...diff.passToSuspicious].find((r) => r.id === id)?.cause;
  assert.equal(cause('newmiss'), '新漏检');
  assert.equal(cause('fix'), '纠错');
  assert.equal(cause('rulechange'), '规则变更');
  assert.equal(cause('newfp'), '新误报');
  assert.equal(cause('evidence'), '证据不足');
  expectThrow(
    () => compareReports(report({}, currentRows), { ...report({}, baselineRows), stage: 'screen' }),
    /阶段不同/,
    '阶段不同不能对比',
  );
});

// 5) 输出路径与 profile 摘要
await test('输出路径守卫与 profile 摘要不泄原文', async () => {
  expectThrow(
    () => assertSafeOutputPath(path.join(ROOT, 'tmp-eval.json'), ROOT, false),
    /不能写进工作区/,
    '拒绝写进工作区',
  );
  assert.doesNotThrow(() => assertSafeOutputPath(path.join(ROOT, 'tmp-eval.json'), ROOT, true));
  assert.doesNotThrow(() => assertSafeOutputPath(path.join(os.tmpdir(), 'syu-eval-test.json'), ROOT, false));

  const base = resolveProfile(cfg);
  assert.equal(base.rulesText, cfg.guard.rulesText);
  assert.equal(base.screen.prompt, SYSTEM_PROMPT);
  assert.equal(base.screen.contextLimit, 10);
  assert.equal(base.screen.output, 'full');
  assert.equal(base.screen.think, false);
  assert.equal(base.screen.gatedThink, true);
  assert.equal(base.rulesVersion, 'v1');

  const secret = resolveProfile(cfg, {
    name: '秘密候选',
    rulesVersion: 'v2',
    rulesText: '秘密群规',
    screen: { prompt: '秘密提示', output: 'short' },
    judge: { prompt: '秘密终审' },
  });
  const digest = profileDigest(secret);
  const blob = JSON.stringify(digest);
  for (const raw of ['秘密群规', '秘密提示', '秘密终审']) {
    assert.equal(blob.includes(raw), false, `摘要不应包含原文：${raw}`);
  }
  assert.equal(digest.judgePromptOverridden, true);
  assert.equal(digest.rulesVersion, 'v2');
  assert.match(digest.fingerprint, /^[a-f0-9]{16}$/);
});

console.log(`\n${failures.length === 0 ? '全部通过' : failures.length + ' 项失败'}：${passed}/${passed + failures.length} 组`);
if (failures.length > 0) {
  for (const f of failures) console.log(`FAIL ${f.name}: ${f.err instanceof Error ? f.err.stack ?? f.err.message : String(f.err)}`);
  process.exitCode = 1;
}
