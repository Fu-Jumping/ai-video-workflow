// 轮 B 壳测试 —— NDJSON 逐行馈送器（聊天流桥接的切行底座）：
// 单块多行、跨块半行、空行/CRLF、flush 收尾残留。
import { describe, expect, it } from "vitest";

import { createNdjsonLineFeed } from "../electron/ndjson-line-feed.js";

describe("NDJSON 逐行馈送器", () => {
  it("单块多行：一次 push 吐出全部完整行，空行丢弃", () => {
    const feed = createNdjsonLineFeed();
    expect(feed.push('{"a":1}\n\n{"b":2}\n')).toEqual(['{"a":1}', '{"b":2}']);
    expect(feed.flush()).toEqual([]);
  });

  it("跨块半行：半行缓冲到下一块才吐出（含事件行被 TCP 分包的情形）", () => {
    const feed = createNdjsonLineFeed();
    expect(feed.push('{"type":"run-st')).toEqual([]);
    expect(feed.push('art"}\n{"type":"pin')).toEqual(['{"type":"run-start"}']);
    expect(feed.push('g"}\n')).toEqual(['{"type":"ping"}']);
    expect(feed.flush()).toEqual([]);
  });

  it("CRLF 与首尾空白：按行 trim 后吐出", () => {
    const feed = createNdjsonLineFeed();
    expect(feed.push('  {"a":1}\r\n{"b":2}\r\n')).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("flush 收尾：无换行的残留半行在 flush 时吐出；空缓冲 flush 为空", () => {
    const feed = createNdjsonLineFeed();
    expect(feed.push('{"a":1}\n{"tail":')).toEqual(['{"a":1}']);
    expect(feed.flush()).toEqual(['{"tail":']);
    expect(feed.flush()).toEqual([]);
  });
});
