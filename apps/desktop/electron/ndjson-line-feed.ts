// 轮 B 壳 —— NDJSON 逐行馈送器：聊天流桥接（startChatStream）把字节块切成完整行用。
// 纯字符串操作、无依赖；半行缓冲到下一块，flush 收尾（正常 NDJSON 以换行结束，flush 一般为空）。

/** 逐行馈送器：push 喂块返回本次凑齐的完整行（已 trim、空行丢弃）；flush 吐出残留半行（若有）。 */
export interface NdjsonLineFeed {
  push(chunk: string): string[];
  flush(): string[];
}

export const DEFAULT_MAX_NDJSON_BUFFER_CHARS = 8 * 1024 * 1024;

export interface NdjsonLineFeedOptions {
  maxBufferChars?: number;
}

export function createNdjsonLineFeed(options: NdjsonLineFeedOptions = {}): NdjsonLineFeed {
  const maxBufferChars =
    typeof options.maxBufferChars === "number" && Number.isFinite(options.maxBufferChars) && options.maxBufferChars > 0
      ? Math.floor(options.maxBufferChars)
      : DEFAULT_MAX_NDJSON_BUFFER_CHARS;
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
      if (buffer.length + chunk.length > maxBufferChars) {
        buffer = "";
        throw new Error(`NDJSON 行缓冲区超过上限（${maxBufferChars} 字符），已中止缓冲以防止内存溢出。`);
      }
      buffer += chunk;
      return takeLines(false);
    },
    flush: () => takeLines(true),
  };
}
