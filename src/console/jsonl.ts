/**
 * 控制台读 jsonl 的三条路径（2026-12-06 事件后的改造，方案文档 §23）：
 *   readJsonlCached  —— 签名缓存：size+mtimeMs 没变就复用上次解析结果，变了才整读重解析。
 *   readJsonlTail    —— 尾部窗口读：只要最近 N 条时从文件尾读一块，不够就 ×4 扩到整文件。
 *   ConvIndex        —— 增量折叠：记住读到的字节位置，下次只读追加部分（append-only 前提，
 *                      写入口 src/guard/record.ts 的 fsp.appendFile）。
 * 三条都是被动捷径：只在请求进来时算，没有任何后台定时活；文件截断/重写（size 变小或
 * 签名变化）会自动作废重来。缓存的是解析结果，不落盘、不影响守卫写文件。
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

/** 尾读起始窗口：2MB ≈ 几千行记录，覆盖「最近 200 条」绰绰有余 */
export const TAIL_WINDOW_INITIAL = 2 * 1024 * 1024;
/** 窗口不够时的放大倍率 */
export const TAIL_WINDOW_GROW = 4;

/* ---------- 签名缓存整读 ---------- */

interface CacheEntry {
  size: number;
  mtimeMs: number;
  items: unknown[];
}

const cache = new Map<string, CacheEntry>();

/** 读 jsonl：文件不在、某行坏了都只跳过，不抛错；签名（size+mtimeMs）没变就复用上次解析结果 */
export function readJsonlCached(file: string): unknown[] {
  let size = -1;
  let mtimeMs = 0;
  try {
    const st = statSync(file);
    size = st.size;
    mtimeMs = st.mtimeMs;
  } catch {
    cache.delete(file);
    return [];
  }
  const hit = cache.get(file);
  if (hit !== undefined && hit.size === size && hit.mtimeMs === mtimeMs) return hit.items;

  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    cache.delete(file);
    return [];
  }
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      out.push(JSON.parse(trimmed) as unknown);
    } catch {
      /* 断电写了半行之类：跳过这行，别让整页挂掉 */
    }
  }
  cache.set(file, { size, mtimeMs, items: out });
  return out;
}

/** 清掉签名缓存（测试用；运行中不需要，签名变了会自动重读） */
export function clearJsonlCache(): void {
  cache.clear();
}

/* ---------- 尾部窗口读 ---------- */

/**
 * 从文件尾读 jsonl，至少凑够 minLines 条匹配行（窗口 ×4 扩，扩到整文件为止）。
 * 返回窗口内全部匹配行（可能多于 minLines，调用方自己 slice），顺序与文件一致。
 * 前提：文件只追加（record.ts 保证）；首行被窗口切开时跳过这半行。
 */
export function readJsonlTail(
  file: string,
  minLines: number,
  match?: (rec: Record<string, unknown>) => boolean,
  initialWindow = TAIL_WINDOW_INITIAL,
): Record<string, unknown>[] {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return [];
  }
  if (size === 0) return [];

  let windowBytes = Math.min(size, Math.max(1, initialWindow));
  for (;;) {
    const offset = size - windowBytes;
    const buf = Buffer.alloc(windowBytes);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buf, 0, windowBytes, offset);
    } finally {
      closeSync(fd);
    }
    let text = buf.toString('utf8');
    if (offset > 0) {
      // 窗口起点大概率落在某行中间：丢掉第一截半行
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const out: Record<string, unknown>[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const rec = JSON.parse(trimmed) as Record<string, unknown>;
        if (match === undefined || match(rec)) out.push(rec);
      } catch {
        /* 坏行跳过 */
      }
    }
    if (out.length >= minLines || offset === 0) return out;
    windowBytes = Math.min(size, windowBytes * TAIL_WINDOW_GROW);
  }
}

/* ---------- 增量折叠的会话索引 ---------- */

export interface ConvAgg {
  key: string;
  count: number;
  lastTs: string;
  lastText: string;
}

export interface ConvIndex {
  file: string;
  /** 已消费到的字节位置（总是停在某个换行之后，半行留给下次） */
  offset: number;
  map: Map<string, ConvAgg>;
}

export function createConvIndex(): ConvIndex {
  return { file: '', offset: 0, map: new Map() };
}

/** 折一行进会话表：count+1；ts 不更旧就刷新 lastTs/lastText（与原全量实现同口径） */
export function foldConv(map: Map<string, ConvAgg>, key: string, ts: string, label: string, text: string): void {
  const hit = map.get(key);
  if (hit === undefined) {
    map.set(key, { key, count: 1, lastTs: ts, lastText: label + text });
    return;
  }
  hit.count += 1;
  if (ts >= hit.lastTs) {
    hit.lastTs = ts;
    hit.lastText = label + text;
  }
}

/**
 * 把 violations.jsonl 的追加部分折进索引；返回索引里的 map（live，调用方要改先拷贝）。
 * recv 行的会话键与 convKeyOf 一致：groupId>0 归 group:<群号>，否则归 dm:<userId>。
 * 文件被截断/重写（size < offset）或换文件：清零重来。
 */
export function updateConvIndex(index: ConvIndex, file: string): Map<string, ConvAgg> {
  let size = -1;
  try {
    size = statSync(file).size;
  } catch {
    /* 文件不在：按空处理 */
  }
  if (index.file !== file || size < index.offset) {
    index.file = file;
    index.offset = 0;
    index.map = new Map();
  }
  if (size <= index.offset) return index.map;

  const len = size - index.offset;
  const buf = Buffer.alloc(len);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buf, 0, len, index.offset);
  } finally {
    closeSync(fd);
  }
  // 只消费到最后一个换行为止；写了一半的行留给下次
  let cut = -1;
  for (let i = len - 1; i >= 0; i -= 1) {
    if (buf[i] === 0x0a) {
      cut = i;
      break;
    }
  }
  if (cut < 0) return index.map;
  index.offset += cut + 1;

  for (const line of buf.subarray(0, cut + 1).toString('utf8').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof rec.messageId !== 'number') continue;
    const gid = typeof rec.groupId === 'number' ? rec.groupId : 0;
    const userId = typeof rec.userId === 'number' ? rec.userId : 0;
    const key = gid > 0 ? 'group:' + gid : 'dm:' + userId;
    foldConv(index.map, key, typeof rec.ts === 'string' ? rec.ts : '', '收到：', typeof rec.text === 'string' ? rec.text : '');
  }
  return index.map;
}
