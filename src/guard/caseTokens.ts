/**
 * 判例检索的分词与文本归一化。
 *
 * 只放纯函数，不碰 fs / config —— 建库脚本（scripts/build-case-index.mjs）和
 * 在线检索（cases.ts）必须调用同一份实现，否则索引和查询的分词口径会漂移，
 * 表现为「明明库里有这条，就是检索不到」。
 */

/** 群消息里的占位符归一化：@某人 是有意义的信号，图片只说明有图。 */
export function normalizeCaseText(raw: string): string {
  return raw
    .replace(/\[at:\d+\]/g, ' 提及某人 ')
    .replace(/\[image[^\]]*\]/g, ' 图片消息 ')
    .replace(/\s+/g, ' ')
    .trim();
}

const RE_HAN = /[\u4e00-\u9fff]+/g;
const RE_ALNUM = /[a-zA-Z0-9]+/g;
/** emoji 与其它扩展象形符号。纯 emoji 消息若不分词，检索会永远返回空。 */
const RE_EMOJI = /\p{Extended_Pictographic}/gu;

/**
 * 中文按相邻 2-gram 切（不引词典：语料里全是短句和网感词，分词器反而切坏），
 * 英文数字按词，emoji 每颗单独成 token。
 */
export function tokenizeCase(text: string): string[] {
  const t = normalizeCaseText(text);
  const out: string[] = [];

  for (const run of t.match(RE_HAN) ?? []) {
    if (run.length === 1) {
      out.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2));
  }
  for (const w of t.match(RE_ALNUM) ?? []) out.push(w.toLowerCase());
  for (const e of t.match(RE_EMOJI) ?? []) out.push(e);

  return out;
}
