/**
 * M4.4 离线评测 CLI（方案 §28.2）。
 *
 * 用法（在项目根）：
 *   node scripts/eval-offline.mjs --dataset=<本地数据集.jsonl> --stage=pipeline --out=<非同步本地明细.json>
 *     [--profile=<候选profile.json>] [--limit=N] [--baseline=<旧明细.json>]
 *     [--screen=replay|ollama] [--judge=replay|cloud]
 *     [--allow-cloud --max-cloud-calls=N] [--allow-inside-project]
 *
 * 默认 --screen=replay --judge=replay：只用数据集里的 recorded，不联网。
 * 含原文的明细只允许写到工作区之外；只在合成测试时用 --allow-inside-project。
 * 本脚本只调离线评测核心与模型客户端，不写 data/、不连 QQ/NapCat、不触发动作或通知。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVAL_SCHEMA,
  assertSafeOutputPath,
  compareReports,
  parseEvalDataset,
  profileDigest,
  resolveProfile,
  runEvaluation,
} from '../src/eval.ts';
import { loadConfig } from '../src/config.ts';
import { Judge } from '../src/guard/judge.ts';
import { Screener } from '../src/guard/screen.ts';
import { resolveCaseIndexDir } from '../src/guard/cases.ts';
import { fingerprint } from '../src/guard/runtime.ts';

const INVOKE_CWD = process.cwd();
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STAGES = new Set(['screen', 'judge', 'pipeline']);

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a.startsWith('--' + name + '='));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}

function flag(name) {
  return process.argv.slice(2).some((a) => a === '--' + name || a === '--' + name + '=true');
}

function fail(message) {
  throw new Error(message);
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readFileText(file, what) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    fail(`读不了${what} ${file}：${err instanceof Error ? err.message : String(err)}`);
  }
}

function loadProfileFile(file) {
  const raw = JSON.parse(readFileText(file, ' profile'));
  if (!isRecord(raw)) fail('profile 顶层必须是 JSON 对象');
  const dir = path.dirname(file);
  const fileText = (value, field) => {
    if (typeof value !== 'string' || value.trim() === '') fail(`profile ${field} 必须是非空字符串路径`);
    return readFileText(path.resolve(dir, value), ` profile 引用的文件`);
  };
  const out = {};
  if (raw.name !== undefined) out.name = raw.name;
  if (raw.rulesVersion !== undefined) out.rulesVersion = raw.rulesVersion;
  if (raw.rulesText !== undefined) out.rulesText = raw.rulesText;
  else if (raw.rulesTextFile !== undefined) out.rulesText = fileText(raw.rulesTextFile, 'rulesTextFile');
  if (raw.screen !== undefined) {
    if (!isRecord(raw.screen)) fail('profile screen 必须是对象');
    const s = raw.screen;
    const screen = {};
    if (s.prompt !== undefined) screen.prompt = s.prompt;
    else if (s.promptFile !== undefined) screen.prompt = fileText(s.promptFile, 'screen.promptFile');
    if (s.contextLimit !== undefined) screen.contextLimit = s.contextLimit;
    if (s.output !== undefined) screen.output = s.output;
    if (s.think !== undefined) screen.think = s.think;
    if (s.gatedThink !== undefined) screen.gatedThink = s.gatedThink;
    out.screen = screen;
  }
  if (raw.judge !== undefined) {
    if (!isRecord(raw.judge)) fail('profile judge 必须是对象');
    const j = raw.judge;
    const judge = {};
    if (j.prompt !== undefined) judge.prompt = j.prompt;
    else if (j.promptFile !== undefined) judge.prompt = fileText(j.promptFile, 'judge.promptFile');
    out.judge = judge;
  }
  if (raw.sample !== undefined) out.sample = raw.sample;
  if (raw.budget !== undefined) out.budget = raw.budget;
  if (raw.thresholds !== undefined) out.thresholds = raw.thresholds;
  if (raw.caps !== undefined) out.caps = raw.caps;
  if (raw.policy !== undefined) out.policy = raw.policy;
  return out;
}

function isLoopbackUrl(value) {
  try {
    const u = new URL(String(value));
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname);
  } catch {
    return false;
  }
}

function fmtPct(value) {
  return value === null ? '不可得' : `${value}%`;
}

function countText(record) {
  const keys = Object.keys(record ?? {});
  if (keys.length === 0) return '无';
  return keys
    .sort((a, b) => (record[b] ?? 0) - (record[a] ?? 0) || a.localeCompare(b))
    .map((k) => `${k}=${record[k]}`)
    .join('，');
}

function printSummary(report) {
  const m = report.metrics;
  const c = report.metricsComplete;
  console.log(`M4.4 离线评测｜stage=${report.stage} profile=${report.meta.profile.name} rulesVersion=${report.meta.profile.rulesVersion}`);
  console.log(`模式：screen=${report.meta.modes.screen} judge=${report.meta.modes.judge}；样本 ${m.rows} 条（完整样本 ${c.rows} 条）`);
  console.log(`覆盖：完整可判 ${m.coverage.complete} / 不足 ${m.coverage.insufficient}；原文=${countText(m.coverage.byText)}；上下文=${countText(m.coverage.byContext)}；图片转发=${countText(m.coverage.byImages)}；标注证据不足=${m.coverage.labelEvidenceInsufficient}`);
  console.log(`标签：应送审=${m.labels.shouldSend} 后果=${m.labels.impact} 应即时提醒=${m.labels.shouldNotify}（推导 ${m.labels.notifyDerived}）条款=${m.labels.rule}`);
  if (m.shouldSend !== null) {
    const s = m.shouldSend;
    console.log(`送审：tp=${s.raw.tp} fp=${s.raw.fp} fn=${s.raw.fn} tn=${s.raw.tn}；漏送率=${fmtPct(s.missedRatePct)} 误送率=${fmtPct(s.extraRatePct)} 无效调用/千条=${s.wastedPerThousand === null ? '不可得' : s.wastedPerThousand}`);
    console.log(`  漏送截断：${countText(s.cutStages)}`);
  } else {
    console.log('送审：本阶段不可得');
  }
  if (m.impact !== null) {
    const g = m.impact.groupRisk;
    console.log(`炸群：n=${g.n} 到达终审=${g.reachedJudge}(${fmtPct(g.reachedJudgePct)}) 正确判级=${g.correct}(${fmtPct(g.correctPct)}) 即时通知=${g.notified}(${fmtPct(g.notifiedPct)}) 漏检=${g.missed}(${fmtPct(g.missedPct)}) 其中降级=${g.degraded}`);
    console.log(`伤人：n=${m.impact.harm.n} 正确=${m.impact.harm.correct} 召回=${fmtPct(m.impact.harm.recallPct)}`);
    const n = m.impact.notify;
    console.log(`即时提醒：真值非即时 ${n.falseTruth} 条中误提醒 ${n.falsePositive}(${fmtPct(n.ratePct)})；应即时 ${n.truthKnown - n.falseTruth} 条中漏提醒 ${n.missed}(${fmtPct(n.missedRatePct)})`);
  } else {
    console.log('后果/即时提醒：本阶段不可得');
  }
  console.log(`粗筛：called=${m.screen.called} suspicious=${m.screen.suspicious} clean=${m.screen.clean} unknown=${m.screen.unknown} degraded=${m.screen.degraded}`);
  console.log(`终审：called=${m.judge.called} degraded=${m.judge.degraded}(${fmtPct(m.judge.degradedPct)})；预算拦截=${m.budgetBlocked}；抽样未中=${m.sampling.notSampled}（${countText(m.sampling.byVerdict)}）`);
  console.log(`路径：${countText(m.paths)}`);
  console.log(`截断/失败：${countText(m.cutStages)}；跳过=${m.failures.skipped} 纯媒体=${m.failures.mediaOnly} 只记录词=${m.failures.recordOnly}`);
  if (report.meta.cloud.calls > 0 || report.meta.cloud.allowed) {
    console.log(`云调用：allowed=${report.meta.cloud.allowed} max=${report.meta.cloud.maxCalls} calls=${report.meta.cloud.calls} capReached=${report.meta.cloud.capReached}`);
  }
  if (report.meta.cloud.capReached) console.log('警告：云端调用上限已触达，之后的终审按降级记录，不能当作完整结果。');
  if (report.diff !== undefined) {
    const d = report.diff;
    const causeCount = (list) => {
      const out = {};
      for (const row of list) out[row.cause] = (out[row.cause] ?? 0) + 1;
      return out;
    };
    console.log(`对比基线：共同样本 ${d.common}；仅基线 ${d.onlyBaseline}；仅当前 ${d.onlyCurrent}；profile 变化 rulesVersion=${d.profileChanged.rulesVersion} fingerprint=${d.profileChanged.fingerprint}`);
    console.log(`  可疑→放行 ${d.suspiciousToPass.length} 条（${countText(causeCount(d.suspiciousToPass))}）`);
    console.log(`  放行→可疑 ${d.passToSuspicious.length} 条（${countText(causeCount(d.passToSuspicious))}）`);
  }
  console.log(`明细已写入 ${report.meta.outputFile}（含原文/身份信息，请留在非同步本地目录）`);
}

async function main() {
  const stage = arg('stage', 'pipeline');
  if (!STAGES.has(stage)) fail('--stage 只能是 screen / judge / pipeline');
  const datasetArg = arg('dataset');
  if (datasetArg === undefined) fail('缺少 --dataset=<jsonl>');
  const outArg = arg('out');
  if (outArg === undefined) fail('缺少 --out=<本地明细.json>');
  const datasetPath = path.resolve(INVOKE_CWD, datasetArg);
  const outPath = path.resolve(INVOKE_CWD, outArg);
  const profilePath = arg('profile') === undefined ? undefined : path.resolve(INVOKE_CWD, arg('profile'));
  const baselinePath = arg('baseline') === undefined ? undefined : path.resolve(INVOKE_CWD, arg('baseline'));
  const screenMode = arg('screen', 'replay');
  const judgeMode = arg('judge', 'replay');
  if (screenMode !== 'replay' && screenMode !== 'ollama') fail('--screen 只能是 replay 或 ollama');
  if (judgeMode !== 'replay' && judgeMode !== 'cloud') fail('--judge 只能是 replay 或 cloud');
  const allowCloud = flag('allow-cloud');
  const maxCloudArg = arg('max-cloud-calls', '0');
  const maxCloudCalls = Number(maxCloudArg);
  if (!Number.isInteger(maxCloudCalls) || maxCloudCalls < 0) fail('--max-cloud-calls 必须是非负整数');
  if (judgeMode === 'cloud' && !allowCloud) fail('--judge=cloud 需要同时显式加 --allow-cloud（离线评测默认不调用云端）');
  if (judgeMode === 'cloud' && maxCloudCalls <= 0) fail('--judge=cloud 需要同时显式加 --max-cloud-calls=N（N>0）');
  const limitArg = arg('limit', '0');
  const limit = Number(limitArg);
  if (!Number.isInteger(limit) || limit < 0) fail('--limit 必须是非负整数');

  assertSafeOutputPath(outPath, ROOT, flag('allow-inside-project'));

  const profileRaw = profilePath === undefined ? undefined : loadProfileFile(profilePath);
  const datasetText = readFileText(datasetPath, '数据集');
  const allItems = parseEvalDataset(datasetText);
  const items = limit > 0 ? allItems.slice(0, limit) : allItems;
  if (items.length === 0) fail('数据集为空');

  process.chdir(ROOT);
  const cfg = loadConfig(process.env);
  const profile = resolveProfile(cfg, profileRaw);
  const baseProfile = resolveProfile(cfg, undefined);
  const screenChanged = JSON.stringify(profile.screen) !== JSON.stringify(baseProfile.screen);
  const judgeChanged =
    profile.rulesText !== baseProfile.rulesText ||
    (profile.judge.prompt ?? null) !== (baseProfile.judge.prompt ?? null);
  if (screenMode === 'replay' && stage !== 'judge' && screenChanged) {
    fail('profile 改了粗筛 prompt/上下文/思考/短输出，但 --screen=replay 只会回放旧结果，不能验证这些改动；请改用 --screen=ollama 或去掉这些覆盖');
  }
  if (judgeMode === 'replay' && stage !== 'screen' && judgeChanged) {
    fail('profile 改了群规原文/终审 prompt，但 --judge=replay 只会回放旧结果，不能验证这些改动；请改用 --judge=cloud 或去掉这些覆盖');
  }
  if (judgeMode === 'cloud' && (cfg.judge.apiKey ?? '').trim() === '') {
    fail('--judge=cloud 需要 DEEPSEEK_API_KEY（.env 或进程环境变量）');
  }
  if (screenMode === 'ollama' && !cfg.screen.enabled) fail('profile 配置 screen.enabled=false，不能走 --screen=ollama');

  const net = { cloudCalls: 0, capReached: false };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url ?? '';
    if (isLoopbackUrl(url)) {
      if (screenMode !== 'ollama') throw new Error('离线评测禁止未授权本机模型调用');
      return origFetch(input, init);
    }
    if (judgeMode === 'cloud' && allowCloud) {
      if (net.cloudCalls >= maxCloudCalls) {
        net.capReached = true;
        throw new Error(`云端调用已达上限 ${maxCloudCalls} 次`);
      }
      net.cloudCalls += 1;
      return origFetch(input, init);
    }
    throw new Error('离线评测禁止未授权网络调用');
  };

  let liveJudge;
  try {
    let screener;
    if (screenMode === 'ollama') {
      screener = new Screener({
        baseUrl: cfg.screen.baseUrl,
        model: cfg.screen.model,
        enabled: cfg.screen.enabled,
        timeoutMs: cfg.screen.timeoutMs,
        gatedTimeoutMs: cfg.screen.gatedTimeoutMs,
        systemPrompt: profile.screen.prompt,
        contextLimit: profile.screen.contextLimit,
        outputFormat: profile.screen.output,
      });
    }
    if (judgeMode === 'cloud') {
      liveJudge = new Judge({
        baseUrl: cfg.judge.baseUrl,
        apiKey: cfg.judge.apiKey,
        model: cfg.judge.model,
        maxTokens: cfg.judge.maxTokens,
        timeoutMs: cfg.judge.timeoutMs,
        caseIndexDir: resolveCaseIndexDir(cfg.dataDir),
        ...(profile.judge.prompt === undefined ? {} : { systemPrompt: profile.judge.prompt }),
      });
    }

    const adapters = {
      async screen(item, call) {
        if (screenMode === 'replay') {
          const rec = call.think ? item.recorded.gated : item.recorded.screen;
          if (rec === undefined) {
            return {
              verdict: 'unknown',
              degraded: true,
              detail: call.think ? '回放缺少 recorded.gated' : '回放缺少 recorded.screen',
            };
          }
          return structuredClone(rec);
        }
        return screener.screen(call.text, call.context, {
          think: call.think,
          ...(call.timeoutMs === undefined ? {} : { timeoutMs: call.timeoutMs }),
        });
      },
      async judge(item, input) {
        if (judgeMode === 'replay') {
          if (item.recorded.judge === undefined) {
            return {
              severity: 0,
              confidence: 0,
              reason: '回放缺少 recorded.judge',
              rule: 'OTHER',
              degraded: true,
            };
          }
          return structuredClone(item.recorded.judge);
        }
        return liveJudge.judge(input);
      },
    };

    const result = await runEvaluation(items, { stage, profile, config: cfg, adapters });
    const digest = profileDigest(profile);
    const meta = {
      profile: {
        name: digest.name,
        rulesVersion: digest.rulesVersion,
        fingerprint: digest.fingerprint,
        rulesTextHash: digest.rulesTextHash,
        screenPromptHash: digest.screenPromptHash,
        judgePromptHash: digest.judgePromptHash,
        judgePromptOverridden: digest.judgePromptOverridden,
      },
      modes: { screen: screenMode, judge: judgeMode, allowCloud, maxCloudCalls },
      model: {
        screen: cfg.screen.model,
        judge: cfg.judge.model,
        screenTimeoutMs: cfg.screen.timeoutMs,
        gatedTimeoutMs: cfg.screen.gatedTimeoutMs,
        judgeTimeoutMs: cfg.judge.timeoutMs,
        judgeMaxTokens: cfg.judge.maxTokens,
      },
      caseId: liveJudge === undefined ? 'not_loaded' : liveJudge.caseFingerprint(),
      configFingerprint: fingerprint({
        keywords: cfg.guard.keywords,
        exemptPhrases: cfg.guard.exemptPhrases,
        silentSex: cfg.guard.silentSex,
        linkWhitelist: cfg.guard.linkWhitelist,
        thresholds: cfg.guard.thresholds,
        budget: cfg.guard.budget,
        policy: cfg.guard.policy,
        caps: cfg.guard.caps,
        screen: {
          model: cfg.screen.model,
          enabled: cfg.screen.enabled,
          timeoutMs: cfg.screen.timeoutMs,
          gatedTimeoutMs: cfg.screen.gatedTimeoutMs,
        },
        judge: {
          model: cfg.judge.model,
          maxTokens: cfg.judge.maxTokens,
          timeoutMs: cfg.judge.timeoutMs,
        },
        ocr: cfg.ocr,
        forward: cfg.forward,
      }),
      dataset: {
        file: path.basename(datasetPath),
        total: allItems.length,
        used: items.length,
        limited: limit > 0,
      },
      cloud: {
        allowed: allowCloud,
        maxCalls: maxCloudCalls,
        calls: net.cloudCalls,
        capReached: net.capReached,
      },
      outputFile: outPath,
    };
    const report = {
      schema: EVAL_SCHEMA,
      tool: 'syu-eval-offline',
      generatedAt: new Date().toISOString(),
      stage,
      meta,
      metrics: result.metrics,
      metricsComplete: result.metricsComplete,
      rows: result.rows,
    };
    if (baselinePath !== undefined) {
      const baselineRaw = JSON.parse(readFileText(baselinePath, '基线报告'));
      report.diff = compareReports(report, baselineRaw);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    printSummary(report);
  } finally {
    globalThis.fetch = origFetch;
  }
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
