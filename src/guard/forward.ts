/**
 * 合并转发展开（方案 §25，2026-12-12）。
 *
 * 为什么：QQ 的合并转发在消息里只是一个 `[forward]` 占位符，内容是另一个消息包，
 * 要调 OneBot 的 get_forward_msg 才拿得到。广告/拉人常走转发，不展开就是纯盲区。
 *
 * 边界：只展开一层（转发里套转发仍留 `[forward]` 占位）；节点数、字数、图片数都有上限；
 * 任何形状不认识都返回空数组，由调用方回落，不抛异常、不丢原消息。
 */
import { extractMessage } from './rules.ts';
import { normalizeOcrText } from './ocr.ts';
import type { MessageSegment } from '../onebot/types.ts';

export interface ForwardNode {
  nickname: string;
  text: string;
  images: string[];
}

export interface ForwardRenderOptions {
  /** 最多渲染多少条节点 */
  maxNodes: number;
  /** 渲染文本的字数上限（含昵称） */
  maxChars: number;
}

export interface ForwardRender {
  /** 形如 `[转发3条] A：xxx ｜ B：yyy`；没有任何可读内容时是空串 */
  text: string;
  /** 节点里带的图片（去重，未截断，由调用方决定要不要 OCR/送云） */
  images: string[];
  total: number;
  shown: number;
  truncated: boolean;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function idText(v: unknown): string {
  return typeof v === 'number' ? String(v) : str(v);
}

/**
 * 解析 get_forward_msg 的返回。兼容两种常见形状：
 * - `{ messages: [ { sender, message: [段], time } ] }`（NapCat / OneBot v11 直出）
 * - `{ messages: [ { type: 'node', data: { nickname, content: [段], time } } ] }`（node 包装）
 * 也接受直接是数组的情况。认不出的节点跳过。
 */
export function parseForwardNodes(raw: unknown): ForwardNode[] {
  const root = asRecord(raw);
  let list: unknown[] = [];
  if (root !== null) list = asArray(root.messages).length > 0 ? asArray(root.messages) : asArray(root.message);
  if (list.length === 0 && Array.isArray(raw)) list = raw;

  const nodes: ForwardNode[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const wrapper = asRecord(rec.data) ?? {};
    const sender = asRecord(rec.sender) ?? asRecord(wrapper.sender) ?? {};

    const nickname =
      str(sender['nickname']) ||
      str(sender['card']) ||
      str(rec['nickname']) ||
      str(wrapper['nickname']) ||
      str(wrapper['name']) ||
      idText(sender['user_id']) ||
      idText(wrapper['user_id']) ||
      '匿名';

    const body: unknown = rec['message'] ?? wrapper['content'] ?? wrapper['message'] ?? rec['content'];
    let text = '';
    let images: string[] = [];
    try {
      const parsed = extractMessage(
        body as string | MessageSegment[],
        typeof rec['raw_message'] === 'string' ? rec['raw_message'] : undefined,
      );
      text = parsed.text;
      images = parsed.images;
    } catch {
      // 形状不认识就当纯文本节点，仍然参与判定，不整条丢
      text = typeof body === 'string' ? body : '';
      images = [];
    }
    nodes.push({ nickname, text: text === '' ? '' : normalizeOcrText(text), images });
  }
  return nodes;
}

/** 把节点摊平成一段可判定文本，同时收集图片；超限截断并标记 */
export function renderForward(nodes: ForwardNode[], opts: ForwardRenderOptions): ForwardRender {
  const maxNodes = Math.max(1, opts.maxNodes);
  const maxChars = Math.max(50, opts.maxChars);
  const images: string[] = [];
  const parts: string[] = [];
  let chars = 0;
  let shown = 0;
  let truncated = false;

  for (const node of nodes) {
    for (const img of node.images) if (!images.includes(img)) images.push(img);

    if (shown >= maxNodes) {
      truncated = true;
      break;
    }
    const body = node.text.trim();
    if (body === '' && node.images.length === 0) continue;

    const line = `${node.nickname}：${body === '' ? '[图片]' : body}`;
    if (chars + line.length > maxChars) {
      const remain = maxChars - chars;
      if (remain > 10) parts.push(line.slice(0, remain) + '…');
      truncated = true;
      break;
    }
    parts.push(line);
    chars += line.length + 3; // 3 = 分隔符「 ｜ 」的余量
    shown += 1;
  }

  const text = parts.length === 0 ? '' : `[转发${nodes.length}条] ${parts.join(' ｜ ')}`;
  return { text, images, total: nodes.length, shown, truncated };
}
