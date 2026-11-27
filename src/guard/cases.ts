/**
 * 相似判例检索（BM25，单机暴力扫）。
 *
 * 用途：终审之前，从本群历史判定里捞出最像的 3 条，塞进 prompt 当参照，
 * 让「同一类话上次怎么判的」这件事有个锚。
 *
 * 为什么不是向量库：语料 2 千条 / 索引 600 KB / 单次检索毫秒级，上一套
 * 向量服务是纯负担。真正需要向量的是「同义不同词」的场景，而这一层
 * 已经在 prompt 里由模型自己补了——先证明 BM25 不够，再加向量。
 *
 * 索引由 scripts/build-case-index.mjs 生成，本模块只读不写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { tokenizeCase } from './caseTokens.ts';

export type CaseDoc = {
  idx: number;
  kind: 'pos' | 'neg';
  rule: string;
  severity: number;
  confidence: number;
  len: number;
};

export type CaseIndex = {
  meta: { docs: number; avgdl: number; k1: number; b: number; builtAt: string };
  docs: CaseDoc[];
  postings: Record<string, Array<[number, number]>>;
  texts: string[];
};

export type CaseHit = {
  idx: number;
  text: string;
  kind: 'pos' | 'neg';
  rule: string;
  severity: number;
  confidence: number;
  /** 相对 top1 归一化后的分值，0-1；用来判断「这次检索到底靠不靠谱」 */
  score: number;
  rawScore: number;
};

export type SearchOptions = {
  topK?: number;
  /** 低于 top1 × minRatio 的结果直接丢，默认 0.35 */
  minRatio?: number;
};

const DEFAULT_TOP_K = 3;
const DEFAULT_MIN_RATIO = 0.35;

/** 读索引。文件缺失或损坏返回 null —— 调用方据此退化为「没有参照」，绝不抛错拖垮判定链路。 */
/**
 * 判例索引目录：环境变量 SYU_CASE_INDEX 优先，未设置时是 `<dataDir>/case-index`。
 *
 * 为什么要能覆盖：索引里的 cases.jsonl 含违规原话，不能留在同步盘上
 * （方案 §18：含原文的件走 D 盘本地，不进共享目录）。dataDir 本身照旧。
 */
export function resolveCaseIndexDir(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (env.SYU_CASE_INDEX ?? '').trim();
  return fromEnv === '' ? path.join(dataDir, 'case-index') : path.resolve(fromEnv);
}

export function loadCaseIndex(dir: string): CaseIndex | null {
  const indexPath = path.join(dir, 'bm25.json');
  const casesPath = path.join(dir, 'cases.jsonl');
  try {
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as Omit<CaseIndex, 'texts'>;
    const texts = fs
      .readFileSync(casesPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line).text as string);
    if (texts.length !== index.docs.length) return null;
    return { ...index, texts };
  } catch {
    return null;
  }
}

function idf(df: number, n: number): number {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

/**
 * 检索相似判例。查询分词为空（纯符号、纯空白）时直接返回空数组 ——
 * 返回「最像的几条」比返回空更危险：模型会把不相干的判例当依据。
 *
 * 关于「同类优先」：曾经实现过同 rule 加权（1.15 倍），实测无效 ——
 * 稀类查询下同类占比 R7 108/121 → 109/121、R11 29/33 → 29/33，
 * 因为 BM25 分数差是数量级的，乘一个温和系数改不动排名；
 * 而且终审时新消息还没有 rule（rule 是待判结果不是输入），
 * 没有调用方传得进来。故删除，不保留未验证的开关。
 */
export function searchCases(index: CaseIndex, query: string, opts: SearchOptions = {}): CaseHit[] {
  const topK = opts.topK ?? DEFAULT_TOP_K;
  const minRatio = opts.minRatio ?? DEFAULT_MIN_RATIO;
  const { docs, postings, meta, texts } = index;

  const qTokens = tokenizeCase(query);
  if (qTokens.length === 0) return [];

  const { k1, b, avgdl } = meta;
  const scores = new Map<number, number>();

  for (const tok of qTokens) {
    const list = postings[tok];
    if (!list) continue;
    const w = idf(list.length, docs.length);
    for (const [docIdx, tfv] of list) {
      const doc = docs[docIdx];
      const norm = 1 - b + (b * doc.len) / avgdl;
      const s = (w * (tfv * (k1 + 1))) / (tfv + k1 * norm);
      scores.set(docIdx, (scores.get(docIdx) ?? 0) + s);
    }
  }

  if (scores.size === 0) return [];

  const ranked = [...scores.entries()].sort((a, b2) => b2[1] - a[1]);
  const top1 = ranked[0][1];
  if (top1 <= 0) return [];

  return ranked
    .filter(([, s]) => s >= top1 * minRatio)
    .slice(0, topK)
    .map(([docIdx, s]) => {
      const doc = docs[docIdx];
      return {
        idx: docIdx,
        text: texts[docIdx],
        kind: doc.kind,
        rule: doc.rule,
        severity: doc.severity,
        confidence: doc.confidence,
        score: Number((s / top1).toFixed(3)),
        rawScore: Number(s.toFixed(3)),
      };
    });
}

/**
 * 拼成 prompt 片段。空数组返回空串 —— 调用方据此不插这一段，
 * 而不是插一句「没有找到相似判例」（那等于告诉模型这里少东西，会诱发它自己编）。
 */
export function formatCasesBlock(hits: CaseHit[]): string {
  if (hits.length === 0) return '';

  const lines = hits.map((h, i) => {
    const tail =
      h.kind === 'neg'
        ? '这一类最终没有被判违规'
        : `${h.rule} · ${h.severity} 级${h.confidence > 0 ? ` · 置信 ${h.confidence}` : ''}`;
    return `${i + 1}. 「${h.text}」 —— ${tail}`;
  });

  return [
    '【本群历史里相似的说法，当时是这样判的（只作参照，不要照抄结论）】',
    ...lines,
    '',
  ].join('\n');
}
