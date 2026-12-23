/**
 * 图片 OCR（方案 §24，2026-12-12）。
 *
 * 为什么要它：2026-12-11 22:24:52 的广告截图把域名拆成 `y r 9 9 8 . c c`
 * 并把「网址」写成「往纸」，纯文本规则一个字都碰不到。这里把图里的字认出来，
 * 归一化后交给现有判定链（关键词/链接 → 本地粗筛 → 可疑送云），不改判定口径。
 *
 * 边界：只认字，不做视觉理解（露点、二维码仍是盲区）；引擎失败一律按 degraded 上报，
 * 由 pipeline 回落到「纯图只记录」，绝不在这里判 clean。
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface OcrBatchResult {
  /** 每张图认出来的原始文字（未归一化；调用方用 normalizeOcrText 处理） */
  texts: string[];
  /** 识别失败或空白项被省略后，仍可追溯每段文字的原图。 */
  sourceIndices?: number[];
  engine: string;
  ms: number;
  /** true = 有图没认成（超时/取图失败/引擎报错/日上限），调用方要体现出来 */
  degraded: boolean;
  detail?: string;
}

export interface OcrRunnerOptions {
  /** 单张图（含 PowerShell 启动）的超时 */
  timeoutMs: number;
  /** 一条消息最多认几张 */
  maxImages: number;
  /** 小于这个字节数直接跳过（表情包/小图标） */
  minBytes: number;
  /** 每天最多认多少张（进程内计数，跨日重置） */
  dailyCap: number;
  /** 默认 scripts/ocr-win.ps1 */
  scriptPath?: string;
  /** 测试注入时钟 */
  now?: () => Date;
}

/** 归一化后超过这个字节数的文本仍可长，但记录只留前 200 字（record.ts 统一截断） */
const CACHE_MAX = 500;
const FETCH_TIMEOUT_MS = 3000;

const ASCII_CHAR = /^[A-Za-z0-9]$/;
const ASCII_PUNCT = /^[.:/\\@_\-=?&%#+~!]$/;
const ZERO_WIDTH = /[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g;
/** 汉字（含扩展 A / 兼容区）：Windows OCR 会在每个汉字之间插空格 */
const CJK = '\\u3400-\\u9fff\\uf900-\\ufaff';
const CJK_GAP = new RegExp(`([${CJK}])\\s+(?=[${CJK}])`, 'g');

/**
 * OCR 文本专用归一化（只用于 OCR 通道，不动普通文字）：
 * - NFKC：全角字母/数字/标点转半角
 * - `。｡．` → `.`（OCR 常把点认成句号）
 * - 单个 ASCII 字符之间的空格折叠：`y r 9 9 8 . c c` → `yr998.cc`
 * - 汉字之间的空格去掉：Windows OCR 输出「不 是 你」，不折叠的话关键词一个都命中不了
 * - 再补一刀「点两侧的空格」：`yr998 . cc` → `yr998.cc`
 * 英文单词之间的空格保留，中文词组不受影响。
 */
export function normalizeOcrText(raw: string): string {
  if (typeof raw !== 'string') return '';
  let s = raw.normalize('NFKC');
  s = s.replace(ZERO_WIDTH, '');
  s = s.replace(/[。｡．]/g, '.');
  const lines = s.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    let normalized = joinSplitAscii(line);
    normalized = normalized.replace(CJK_GAP, '$1');
    normalized = normalized.replace(/(?<=[A-Za-z0-9])\s*\.\s*(?=[A-Za-z0-9])/g, '.');
    normalized = normalized.replace(/[ \t]+/g, ' ').trim();
    if (normalized !== '') out.push(normalized);
  }
  return out.join('\n');
}

/** 把「逐字加空格」的 ASCII 串接回去；遇到中文/多字符 token 就断开 */
function joinSplitAscii(line: string): string {
  const tokens = line.split(/\s+/).filter((t) => t !== '');
  if (tokens.length <= 1) return line.trim();
  const joined: string[] = [];
  let prevSplit = false;
  for (const tok of tokens) {
    const single = tok.length === 1 && (ASCII_CHAR.test(tok) || ASCII_PUNCT.test(tok));
    if (single && prevSplit) joined[joined.length - 1] += tok;
    else joined.push(tok);
    prevSplit = single;
  }
  return joined.join(' ');
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function ymd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 取图：http(s) / base64:// / data: / file:// / 本地绝对路径；取不到返回 null */
async function loadImage(src: string): Promise<Buffer | null> {
  const s = src.trim();
  if (s === '') return null;
  if (s.startsWith('base64://')) return Buffer.from(s.slice('base64://'.length), 'base64');
  const dataMatch = /^data:image\/[^;]+;base64,(.*)$/s.exec(s);
  if (dataMatch !== null) return Buffer.from(dataMatch[1] ?? '', 'base64');
  if (/^https?:\/\//i.test(s)) {
    const res = await fetch(s, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`取图 HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  if (s.startsWith('file://')) return fsp.readFile(fileURLToPath(s));
  // 其余一律当路径试一次：相对路径（data/tmp/x.jpg）和 Windows 绝对路径都走这里；
  // 认不出来的（如 OneBot 的 file id）读不到就返回 null，由调用方记 degraded。
  try {
    return await fsp.readFile(s);
  } catch {
    return null;
  }
}

function powershellExe(): string {
  const root = process.env['SystemRoot'];
  if (root !== undefined && root !== '') {
    return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  return 'powershell.exe';
}

/** 调 scripts/ocr-win.ps1，结果从它写的 JSON 文件读回（避开 PS 5.1 控制台编码）。
 *  stdio 全 ignore：沙箱/受限环境里管道 stdio 会 EPERM，错误信息本来就在 JSON 里。
 */
function runWindowsOcr(scriptPath: string, imagePath: string, outPath: string, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Path', imagePath, '-Out', outPath],
      { windowsHide: true, stdio: 'ignore' },
    );
    let settled = false;
    const finish = (err: Error | null, code: number): void => {
      if (settled) return;
      settled = true;
      if (err === null) resolve(code);
      else reject(err);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`OCR 超时（${timeoutMs}ms）`), -1);
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      finish(err, -1);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(null, code ?? -1);
    });
  });
}

export class OcrRunner {
  private readonly opts: OcrRunnerOptions;
  private readonly scriptPath: string;
  private readonly now: () => Date;
  /** 图片 sha256 → 认出来的文字；同一张图被刷屏时只认一次 */
  private readonly cache = new Map<string, string>();
  private day = '';
  private used = 0;

  constructor(opts: OcrRunnerOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => new Date());
    this.scriptPath =
      opts.scriptPath ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'ocr-win.ps1');
  }

  get usedToday(): number {
    this.rollDay();
    return this.used;
  }

  async run(images: string[]): Promise<OcrBatchResult> {
    const started = Date.now();
    const texts: string[] = [];
    const sourceIndices: number[] = [];
    const details: string[] = [];
    let degraded = false;
    const picked = images.slice(0, Math.max(1, this.opts.maxImages));

    for (const [index, src] of picked.entries()) {
      let buf: Buffer | null = null;
      try {
        buf = await loadImage(src);
      } catch (err) {
        degraded = true;
        details.push(errText(err));
        continue;
      }
      if (buf === null) {
        degraded = true;
        details.push('取图失败（无法识别的地址）');
        continue;
      }
      if (buf.length < this.opts.minBytes) continue; // 表情包/小图标，不浪费 OCR

      const hash = sha256(buf);
      const cached = this.cache.get(hash);
      if (cached !== undefined) {
        if (cached.trim()) sourceIndices.push(index);
        texts.push(cached);
        continue;
      }
      if (!this.takeBudget()) {
        degraded = true;
        details.push(`日上限 ${this.opts.dailyCap} 张已满`);
        break;
      }
      try {
        const text = await this.recognize(buf);
        this.remember(hash, text);
        if (text.trim()) sourceIndices.push(index);
        texts.push(text);
      } catch (err) {
        degraded = true;
        details.push(errText(err));
      }
    }

    const out: OcrBatchResult = {
      texts: texts.filter((t) => t.trim() !== ''),
      sourceIndices,
      engine: 'windows-media-ocr',
      ms: Date.now() - started,
      degraded,
    };
    if (details.length > 0) out.detail = details.join('；');
    return out;
  }

  private rollDay(): void {
    const day = ymd(this.now());
    if (day !== this.day) {
      this.day = day;
      this.used = 0;
    }
  }

  private takeBudget(): boolean {
    this.rollDay();
    if (this.used >= this.opts.dailyCap) return false;
    this.used += 1;
    return true;
  }

  private remember(hash: string, text: string): void {
    if (this.cache.size >= CACHE_MAX) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    this.cache.set(hash, text);
  }

  /** 写临时图 → 跑 PS 脚本 → 读 JSON → 清理；任何一步失败都抛 */
  private async recognize(buf: Buffer): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'syu-ocr-'));
    const imgPath = path.join(dir, 'image.jpg');
    const outPath = path.join(dir, 'out.json');
    try {
      await fsp.writeFile(imgPath, buf);
      const code = await runWindowsOcr(this.scriptPath, imgPath, outPath, this.opts.timeoutMs);

      let raw: string;
      try {
        raw = await fsp.readFile(outPath, 'utf8');
      } catch {
        throw new Error(`OCR 没有输出（退出码 ${String(code)}）`);
      }
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== 'object') throw new Error('OCR 输出不是对象');
      const rec = parsed as Record<string, unknown>;
      if (typeof rec['error'] === 'string' && rec['error'] !== '') throw new Error(`OCR 引擎报错：${rec['error']}`);
      const text = typeof rec['text'] === 'string' ? rec['text'] : '';
      if (code !== 0 && text === '') throw new Error(`OCR 退出码 ${String(code)} 且没有文字`);
      return text;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
