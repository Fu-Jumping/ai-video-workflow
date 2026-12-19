// 轮 B 壳 —— NDJSON 逐行馈送器：聊天流桥接（startChatStream）把字节块切成完整行用。
// 纯字符串操作、无依赖；半行缓冲到下一块，flush 收尾（正常 NDJSON 以换行结束，flush 一般为空）。

/** 逐行馈送器：push 喂块返回本次凑齐的完整行（已 trim、空行丢弃）；flush 吐出残留半行（若有）。 */
export interface NdjsonLineFeed {
  push(chunk: string): string[];
  flush(): string[];
}

export function createNdjsonLineFeed(): NdjsonLineFeed {
  let buffer = "";
  const takeLines = (includeTail: boolean): string[] => {
    const lines: string[] = [];
    for (;;) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) break;
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) lines.push(line);
    }
    if (includeTail) {
      const tail = buffer.trim();
      buffer = "";
      if (tail.length > 0) lines.push(tail);
    }
    return lines;
  };
  return {
    push: (chunk: string) => {
      buffer += chunk;
      return takeLines(false);
    },
    flush: () => takeLines(true),
  };
}
