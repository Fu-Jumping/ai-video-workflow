// E4 测试 —— 差异引擎纯函数：锚点唯一性、自动区块禁区、新全文生成、行级 diff、路径安全解析。
import { describe, expect, it } from "vitest";
import {
  autoZoneRanges,
  buildProposedContent,
  computeLineDiff,
  findAnchorOccurrences,
  locateAnchor,
  safeResolveProjectPath,
  summarizeLineDiff,
} from "../src/service/project/diff-engine.js";

const STAMP_HASH = "a".repeat(64);

/** 构造带自动区块的内容树文档（区块约定与 CLI content-assemble 一致）。 */
function contentWithAutoBlock(): string {
  return [
    "# 镜头总表文档",
    "",
    "<!-- avw:auto:start name=镜头总表 -->",
    "自动内容第一行",
    "自动内容第二行",
    "<!-- avw:auto:end name=镜头总表 -->",
    "",
    "人工备注：开场节奏偏慢。",
    "",
  ].join("\n");
}

describe("锚点定位与唯一性", () => {
  it("恰好出现一次时返回唯一命中（下标、行号、上下文）", () => {
    const content = "第一行\n目标锚点行\n第三行";
    const location = locateAnchor(content, "目标锚点行", "替换后", "内容/x.md");
    expect(location.ok).toBe(true);
    if (location.ok) {
      expect(location.occurrence.start).toBe(4);
      expect(location.occurrence.end).toBe(9);
      expect(location.occurrence.line).toBe(2);
      expect(location.occurrence.context).toBe("目标锚点行");
    }
  });

  it("未找到返回 anchor_not_found（occurrences 为空数组）", () => {
    const location = locateAnchor("正文", "不存在的锚点", "x", "内容/x.md");
    expect(location).toMatchObject({
      ok: false,
      issue: { code: "anchor_not_found", occurrences: [] },
    });
  });

  it("多处出现返回 anchor_not_unique，附每处行号与上下文", () => {
    const content = "重复行\n中间\n重复行";
    const location = locateAnchor(content, "重复行", "x", "内容/x.md");
    expect(location).toMatchObject({
      ok: false,
      issue: {
        code: "anchor_not_unique",
        occurrences: [
          { line: 1, context: "重复行" },
          { line: 3, context: "重复行" },
        ],
      },
    });
  });

  it("空锚点返回 empty_anchor", () => {
    expect(locateAnchor("正文", "", "x", "a.md")).toMatchObject({
      ok: false,
      issue: { code: "empty_anchor" },
    });
  });

  it("findAnchorOccurrences 列出全部出现位置", () => {
    expect(findAnchorOccurrences("甲乙甲", "甲").map((o) => o.start)).toEqual([0, 2]);
    expect(findAnchorOccurrences("正文", "无")).toEqual([]);
  });
});

describe("自动区块禁区", () => {
  it("锚点落入 avw:auto 区块 → anchor_in_auto_block（附区块名）", () => {
    const content = contentWithAutoBlock();
    const location = locateAnchor(content, "自动内容第二行", "x", "内容/总表.md");
    expect(location).toMatchObject({
      ok: false,
      issue: { code: "anchor_in_auto_block", blockName: "镜头总表" },
    });
  });

  it("锚点在人工区块与自由正文 → 放行", () => {
    const content = [
      "<!-- avw:manual:start name=人工摘要 -->",
      "人工写的摘要。",
      "<!-- avw:manual:end name=人工摘要 -->",
      "",
      "自由正文锚点。",
    ].join("\n");
    expect(locateAnchor(content, "人工写的摘要。", "x", "a.md").ok).toBe(true);
    expect(locateAnchor(content, "自由正文锚点。", "x", "a.md").ok).toBe(true);
  });

  it("文件头 avw:auto:hash 戳行也是禁区", () => {
    const stampLine = `<!-- avw:auto:hash=${STAMP_HASH} -->`;
    const content = `${stampLine}\n正文首行\n锚点行`;
    const zones = autoZoneRanges(content, "a.md");
    expect(zones[0]).toMatchObject({ blockName: "文件级哈希戳", start: 0 });
    expect(locateAnchor(content, stampLine, "x", "a.md")).toMatchObject({
      ok: false,
      issue: { code: "anchor_in_auto_block", blockName: "文件级哈希戳" },
    });
    expect(locateAnchor(content, "正文首行", "x", "a.md").ok).toBe(true);
    expect(locateAnchor(content, "锚点行", "x", "a.md").ok).toBe(true);
  });

  it("新文包含区块标记样式 → new_text_in_auto_block（防伪造自动区块）", () => {
    const content = "锚点行";
    expect(
      locateAnchor(content, "锚点行", "<!-- avw:auto:start name=镜头总表 -->", "a.md"),
    ).toMatchObject({ ok: false, issue: { code: "new_text_in_auto_block" } });
    expect(locateAnchor(content, "锚点行", "普通替换文本", "a.md").ok).toBe(true);
  });

  it("无区块标记的普通文件不做禁区限制", () => {
    expect(autoZoneRanges("普通文件\n锚点", "a.md")).toEqual([]);
  });
});

describe("新全文生成", () => {
  it("锚点替换且其余内容原样保留", () => {
    const content = "第一段\n旧文本\n第三段";
    expect(buildProposedContent(content, "旧文本", "新文本")).toBe("第一段\n新文本\n第三段");
  });

  it("非唯一锚点前置不满足时抛错", () => {
    expect(() => buildProposedContent("重复\n重复", "重复", "x")).toThrow(/恰好 1 次/);
    expect(() => buildProposedContent("正文", "不存在", "x")).toThrow(/出现 0 次/);
  });
});

describe("行级 diff", () => {
  it("输出 added/removed/context 条目并带正确行号", () => {
    const entries = computeLineDiff("甲\n乙\n丙\n", "甲\n乙改\n丙\n丁\n");
    expect(entries).toEqual([
      { kind: "context", text: "甲", beforeLine: 1, afterLine: 1, count: 1 },
      { kind: "removed", text: "乙", beforeLine: 2, count: 1 },
      { kind: "added", text: "乙改", afterLine: 2, count: 1 },
      { kind: "context", text: "丙", beforeLine: 3, afterLine: 3, count: 1 },
      { kind: "added", text: "丁", afterLine: 4, count: 1 },
    ]);
    expect(summarizeLineDiff(entries)).toEqual({ added: 2, removed: 1, context: 2 });
  });

  it("完全相同的内容返回单一 context 条目", () => {
    const entries = computeLineDiff("甲\n乙", "甲\n乙");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "context", count: 2 });
    expect(summarizeLineDiff(entries)).toEqual({ added: 0, removed: 0, context: 2 });
  });

  it("空文件到有内容为纯 added", () => {
    expect(computeLineDiff("", "甲\n乙\n")).toEqual([
      { kind: "added", text: "甲\n乙", afterLine: 1, count: 2 },
    ]);
  });

  it("CRLF 文件按原始内容做替换且 diff 行数正确", () => {
    const before = "甲\r\n乙\r\n";
    const after = buildProposedContent(before, "乙", "乙改");
    expect(after).toBe("甲\r\n乙改\r\n");
    expect(summarizeLineDiff(computeLineDiff(before, after))).toEqual({ added: 1, removed: 1, context: 1 });
  });
});

describe("路径安全解析", () => {
  const root = "E:\\tmp\\proj";

  it("项目内相对路径放行（正斜杠也接受）", () => {
    expect(safeResolveProjectPath(root, "内容/场-001/镜头.md")).toMatchObject({ ok: true });
  });

  it("拒绝绝对路径与盘符写法", () => {
    expect(safeResolveProjectPath(root, "E:\\外部\\x.md").ok).toBe(false);
    expect(safeResolveProjectPath(root, "\\\\server\\share\\x.md").ok).toBe(false);
  });

  it("拒绝 .. 逃逸出项目根", () => {
    expect(safeResolveProjectPath(root, "../外部.md").ok).toBe(false);
    expect(safeResolveProjectPath(root, "内容/../../外部.md").ok).toBe(false);
  });

  it("拒绝空路径与指向项目根本身", () => {
    expect(safeResolveProjectPath(root, "  ").ok).toBe(false);
    expect(safeResolveProjectPath(root, ".").ok).toBe(false);
  });

  it("A1-13: projectRoot 含正斜杠或小写盘符时不误拒合法相对路径", () => {
    const forwardRoot = process.platform === "win32" ? "E:/tmp/proj" : "/tmp/proj";
    expect(safeResolveProjectPath(forwardRoot, "01_概念策划/剧本.md")).toMatchObject({ ok: true });
    if (process.platform === "win32") {
      expect(safeResolveProjectPath("e:\\tmp\\proj", "01_概念策划/剧本.md")).toMatchObject({ ok: true });
      expect(safeResolveProjectPath("e:/tmp/proj/", "01_概念策划/剧本.md")).toMatchObject({ ok: true });
      expect(safeResolveProjectPath("e:/tmp/proj", "../outside.md").ok).toBe(false);
    }
  });
});
