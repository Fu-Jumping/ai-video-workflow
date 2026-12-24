// 文档目录（TOC）：从 Markdown 源里抽标题，给阅读器做「文章目录」。
// 只认 ATX 标题（# ~ ######），必须跳过围栏代码块里的 #（代码里的注释不是标题）；
// 行号是源文件 1 基行号，与 MarkdownView lineNumbers 给出的 data-document-line 对齐，
// 因此点击目录不必给标题造 id，直接按行号找块，也能落在同一位置。
export interface OutlineEntry {
  /** 标题层级 1–6。 */
  level: number;
  /** 去掉行内标记后的纯文本（表格里显示用）。 */
  text: string;
  /** 源文档 1 基行号。 */
  line: number;
}

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})[ \t]*$/u;
const ATX = /^\s{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u;

/** 去掉行内 Markdown 标记，只留人读的标题文字。 */
function plainInline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/[*_~]/gu, "")
    .replace(/<[^>]*>/gu, "")
    .trim();
}

/** 抽出标题大纲（按出现顺序，含源行号）；无标题时返回空数组。 */
export function markdownOutline(content: string): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let fence: { char: string; length: number } | null = null;
  content.split(/\r?\n/u).forEach((raw, index) => {
    if (fence !== null) {
      const closeMatch = raw.match(FENCE_CLOSE);
      if (
        closeMatch !== null
        && closeMatch[1]![0] === fence.char
        && closeMatch[1]!.length >= fence.length
      ) {
        fence = null;
      }
      return;
    }
    const openMatch = raw.match(FENCE_OPEN);
    if (openMatch !== null) {
      const marker = openMatch[1]!;
      const char = marker[0]!;
      const info = openMatch[2] ?? "";
      if (char === "~" || !info.includes("`")) {
        fence = { char, length: marker.length };
        return;
      }
    }
    const match = raw.match(ATX);
    if (match === null) return;
    // 「#### ###」这种只有井号的标题按空标题处理（CommonMark 里它是标题闭合序列）。
    if (/^[ 	]*#+[ 	]*$/u.test(match[2]!)) return;
    const text = plainInline(match[2]!);
    if (text.length === 0) return;
    entries.push({ level: match[1]!.length, text, line: index + 1 });
  });
  return entries;
}
