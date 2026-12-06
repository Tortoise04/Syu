/**
 * 把数据嵌进 <script type="application/json"> 之前要防两件事（标注页与看板共用，2026-12-06）：
 * - 原文里的 `</script>` 会提前结束数据标签；
 * - U+2028 / U+2029 在旧的 JS 解析里是换行。
 */
export function embedJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
