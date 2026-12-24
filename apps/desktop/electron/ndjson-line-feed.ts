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
  const overflowError = (): Error =>
    new Error(`NDJSON 行缓冲区超过上限（${maxBufferChars} 字符），已中止缓冲以防止内存溢出。`);
  return {
    push: (chunk: string) => {
      const lines: string[] = [];
      const segments = chunk.split("\n");
      if (segments.length === 1) {
        if (buffer.length + chunk.length > maxBufferChars) {
          buffer = "";
          throw overflowError();
        }
        buffer += chunk;
        return lines;
      }
      const firstRaw = buffer + segments[0]!;
      if (firstRaw.length > maxBufferChars) {
        buffer = "";
        throw overflowError();
      }
      buffer = "";
      const firstLine = firstRaw.trim();
      if (firstLine.length > 0) lines.push(firstLine);
      for (let index = 1; index < segments.length - 1; index += 1) {
        const segment = segments[index]!;
        if (segment.length > maxBufferChars) {
          buffer = "";
          throw overflowError();
        }
        const trimmed = segment.trim();
        if (trimmed.length > 0) lines.push(trimmed);
      }
      const tail = segments[segments.length - 1]!;
      if (tail.length > maxBufferChars) {
        buffer = "";
        throw overflowError();
      }
      buffer = tail;
      return lines;
    },
    flush: () => {
      const tail = buffer.trim();
      buffer = "";
      return tail.length > 0 ? [tail] : [];
    },
  };
}
