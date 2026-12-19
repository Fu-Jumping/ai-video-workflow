// @vitest-environment jsdom
// 临时 UI 修补阶段 · 子代理 D：DocumentReader（Markdown 正文）阅读、行定位与 DocumentDiffReader 差异测试。
// 原有用例的语义全部保留并适配 Markdown 时代：软换行合段后不再用逐行纯文本节点定位，
// 改为对阅读区整体断言文本；差异阅读器（DocumentDiffReader）行为未变，原用例原样保留。
import "@testing-library/jest-dom/vitest";

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { DocumentReader, DocumentDiffReader } from "../../src/ui/components/workspace/document-reader.js";
import type { LineDiffEntry } from "../../src/ui/lib/workbench-contracts.js";

const entries: LineDiffEntry[] = [
  { kind: "context", text: Array.from({ length: 9 }, (_, i) => `开头上下文${i + 1}`).join("\n"), count: 9, beforeLine: 1, afterLine: 1 },
  { kind: "removed", text: "旧动作", count: 1, beforeLine: 10 },
  { kind: "added", text: "新动作", count: 1, afterLine: 10 },
  { kind: "context", text: Array.from({ length: 12 }, (_, i) => `中间上下文${i + 1}`).join("\n"), count: 12, beforeLine: 11, afterLine: 11 },
  { kind: "added", text: "第二处新动作", count: 1, afterLine: 23 },
  { kind: "context", text: "收尾未改正文\n最后一行", count: 2, beforeLine: 23, afterLine: 24 },
];

/**
 * 正文夹具（行号即下标 + 1，focusLine 用例复用）：
 * 1 h1 / 3 p（3-4 行软换行合成一段）/ 6 ul 与首个 li / 7 第二个 li /
 * 9 table 与表头 tr / 11 表体 tr / 13 p 末行。
 */
const markdownDocument = [
  /* 1 */ "# 第二镜分镜",
  /* 2 */ "",
  /* 3 */ "开场推门，热气扑面。",
  /* 4 */ "镜头缓缓推进。",
  /* 5 */ "",
  /* 6 */ "- 景别：中景",
  /* 7 */ "- 机位：平视",
  /* 8 */ "",
  /* 9 */ "| 项 | 值 |",
  /* 10 */ "| --- | --- |",
  /* 11 */ "| 时长 | 4 秒 |",
  /* 12 */ "",
  /* 13 */ "末行收束。",
].join("\n");

// jsdom 不实现 scrollIntoView：先装空桩，再用 spy 记录「被滚动的是哪个元素」。
let scrollSpy: MockInstance<typeof Element.prototype.scrollIntoView>;

beforeEach(() => {
  Element.prototype.scrollIntoView = function scrollIntoViewStub(): void {};
  scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");
});

afterEach(() => {
  cleanup();
  scrollSpy.mockRestore();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

/** 取出唯一一次 scrollIntoView 的目标元素；调用次数不对直接让用例失败。 */
function scrollTarget(): Element {
  expect(scrollSpy).toHaveBeenCalledTimes(1);
  const context = scrollSpy.mock.contexts[0];
  expect(context).toBeInstanceOf(Element);
  return context as Element;
}

describe("完整文档与差异共用阅读", () => {
  it("正文滚动区有明确名称且可用键盘聚焦，全文首线、末行与多个块都在", () => {
    render(<DocumentReader documentKey="keyboard-reader" title="第二镜分镜" content={markdownDocument} />);
    const reader = screen.getByRole("region", { name: "第二镜分镜阅读区" });
    expect(reader).toHaveAttribute("tabindex", "0");
    reader.focus();
    expect(reader).toHaveFocus();
    expect(reader).toHaveTextContent("开场推门，热气扑面。");
    expect(reader).toHaveTextContent("末行收束。");
    expect(reader).toHaveTextContent("机位：平视");
  });

  it("无标题时阅读区名称回退为「文档正文阅读区」", () => {
    render(<DocumentReader documentKey="default-name" content={markdownDocument} />);
    const reader = screen.getByRole("region", { name: "文档正文阅读区" });
    expect(reader).toHaveAttribute("tabindex", "0");
    expect(screen.getByTestId("document-reader")).toBe(reader);
    reader.focus();
    expect(reader).toHaveFocus();
  });

  it("正文以 Markdown 语义元素呈现：标题、列表、表格各自成元素且无外链锚点", () => {
    render(<DocumentReader documentKey="semantics" content={markdownDocument} />);
    const reader = screen.getByTestId("document-reader");
    expect(within(reader).getByRole("heading", { level: 1 })).toHaveTextContent("第二镜分镜");
    expect(within(reader).getAllByRole("listitem")).toHaveLength(2);
    const table = within(reader).getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getAllByRole("columnheader")).toHaveLength(2);
    expect(within(table).getAllByRole("cell")).toHaveLength(2);
    expect(table).toHaveTextContent("时长");
    // MarkdownView 挂在 article.document-prose 内
    expect(reader.querySelector("article.document-prose [data-testid='markdown-view']")).not.toBeNull();
    // 阅读区没有任何可导航锚点
    expect(reader.querySelectorAll("a[href]")).toHaveLength(0);
  });

  it("文档内的链接不产生指向本地文件的锚点", () => {
    render(
      <DocumentReader
        documentKey="safe-links"
        content={"参考 [本地记录](file:///C:/secret/记录.md) 与 [安全外链](https://example.com/doc)。"}
      />,
    );
    const reader = screen.getByTestId("document-reader");
    expect(reader.textContent).toContain("本地记录");
    expect(reader.textContent).toContain("安全外链");
    expect(reader.querySelectorAll("a[href]")).toHaveLength(0);
    const targets = [...reader.querySelectorAll("[data-markdown-link]")].map((node) => node.getAttribute("data-markdown-link") ?? "");
    expect(targets).toEqual(["https://example.com/doc"]);
    expect(targets.filter((value) => /^(?:javascript|file|data):/iu.test(value))).toHaveLength(0);
  });

  it("正文可读到末行，按文档隔离滚动并在返回时恢复", () => {
    const view = render(<DocumentReader documentKey="project-a/storyboard/shot-1" title="分镜" content={markdownDocument} />);
    expect(screen.getByTestId("document-reader")).toHaveTextContent("末行收束。");
    const reader = screen.getByTestId("document-reader");
    reader.scrollTop = 125;
    fireEvent.scroll(reader);
    view.rerender(<DocumentReader documentKey="project-a/storyboard/shot-2" content="第二镜" />);
    expect(reader.scrollTop).toBe(0);
    view.rerender(<DocumentReader documentKey="project-a/storyboard/shot-1" title="分镜" content={markdownDocument} />);
    expect(reader.scrollTop).toBe(125);
    view.rerender(<DocumentReader documentKey="project-b/storyboard/shot-1" content="另一个项目" />);
    expect(reader.scrollTop).toBe(0);
  });
});

describe("DocumentReader · focusLine 行定位", () => {
  it("精确命中块起始行时滚动到该块", () => {
    render(<DocumentReader documentKey="focus-exact" content={markdownDocument} focusLine={3} />);
    const target = scrollTarget();
    expect(target.tagName).toBe("P");
    expect(target).toHaveAttribute("data-document-line", "3");
    expect(scrollSpy).toHaveBeenCalledWith({ block: "center" });
  });

  it("同一起始行的嵌套块取文档序首个（ul 先于 li）", () => {
    render(<DocumentReader documentKey="focus-nested" content={markdownDocument} focusLine={6} />);
    const target = scrollTarget();
    expect(target.tagName).toBe("UL");
    expect(target).toHaveAttribute("data-document-line", "6");
  });

  it("目标行落在块内（软换行）时回退到不大于目标行的最近锚点", () => {
    render(<DocumentReader documentKey="focus-inner" content={markdownDocument} focusLine={4} />);
    const target = scrollTarget();
    expect(target.tagName).toBe("P");
    expect(target).toHaveAttribute("data-document-line", "3");
  });

  it("目标行为空行时同样回退到最近的前一个锚点", () => {
    render(<DocumentReader documentKey="focus-blank-5" content={markdownDocument} focusLine={5} />);
    expect(scrollTarget()).toHaveAttribute("data-document-line", "3");

    cleanup();
    scrollSpy.mockClear();
    render(<DocumentReader documentKey="focus-blank-8" content={markdownDocument} focusLine={8} />);
    const second = scrollTarget();
    expect(second.tagName).toBe("LI");
    expect(second).toHaveAttribute("data-document-line", "7");
  });

  it("目标行在首个锚点之前时回退到第一个锚点", () => {
    render(<DocumentReader documentKey="focus-before-first" content={"\n\n# 迟到的标题\n\n正文。"} focusLine={1} />);
    const target = scrollTarget();
    expect(target.tagName).toBe("H1");
    expect(target).toHaveAttribute("data-document-line", "3");
  });

  it("容器内没有任何锚点时不崩溃、也不发起滚动", () => {
    render(<DocumentReader documentKey="focus-no-anchor" content="" focusLine={5} />);
    expect(screen.getByTestId("document-reader")).toBeInTheDocument();
    expect(screen.getByTestId("document-reader").querySelectorAll("[data-document-line]")).toHaveLength(0);
    expect(scrollSpy).not.toHaveBeenCalled();
  });
});

describe("DocumentDiffReader 差异阅读（行为不得因 Markdown 接线回归）", () => {
  it("全文包含首尾所有上下文且每行只渲染一次，不重复相邻改动段", () => {
    render(<DocumentDiffReader entries={entries} fullMode />);
    expect(screen.getByTestId("diff-full")).toHaveTextContent("开头上下文1");
    expect(screen.getByText("最后一行")).toBeInTheDocument();
    expect(screen.getAllByText("中间上下文6")).toHaveLength(1);
    expect(screen.getAllByText("新动作")).toHaveLength(1);
  });

  it("展开真实插入被省略的上下文，保留改动定位且不重复中间区域", () => {
    const scroll = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ top: 20 } as DOMRect);
    render(<DocumentDiffReader entries={entries} fullMode={false} />);
    expect(screen.queryByText("开头上下文1")).not.toBeInTheDocument();
    const gaps = screen.getAllByRole("button", { name: /展开 \d+ 行/ });
    fireEvent.click(gaps[0]!);
    expect(screen.getByText("开头上下文1")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: /展开 \d+ 行/ })[0]!);
    expect(screen.getByText("中间上下文6")).toBeInTheDocument();
    expect(screen.getAllByText("中间上下文6")).toHaveLength(1);
    expect(screen.getByText("新动作")).toBeInTheDocument();
    scroll.mockRestore();
  });

  it("在滚动容器内展开前文后，按原改动行的位移补偿 scrollTop", () => {
    render(<div data-testid="scroll-owner" style={{ overflowY: "auto" }}><DocumentDiffReader entries={entries} fullMode={false} /></div>);
    const owner = screen.getByTestId("scroll-owner");
    owner.scrollTop = 130;
    const anchor = owner.querySelector('[data-diff-index="7"]')!;
    const rectangle = vi.spyOn(anchor, "getBoundingClientRect").mockReturnValueOnce({ top: 50 } as DOMRect).mockReturnValue({ top: 250 } as DOMRect);
    fireEvent.click(screen.getAllByRole("button", { name: /展开 \d+ 行/ })[0]!);
    expect(owner.scrollTop).toBe(330);
    expect(owner.querySelector('[data-diff-index="7"]')).toBe(anchor);
    rectangle.mockRestore();
  });
});

describe("DocumentReader · 文章目录", () => {
  // 三个层级各一处，行号与源文档对齐（1 / 5 / 9）。
  const outlineDocument = [
    /* 1 */ "# 一份长文档",
    /* 2 */ "",
    /* 3 */ "开场正文。",
    /* 4 */ "",
    /* 5 */ "## 分节一",
    /* 6 */ "",
    /* 7 */ "分节一的正文。",
    /* 8 */ "",
    /* 9 */ "### 小节一·一",
    /* 10 */ "",
    /* 11 */ "收尾。",
  ].join("\n");

  it("按标题层级列出目录，未展开的文档只有一处标题时不出现目录", () => {
    render(<DocumentReader documentKey="outline" content={outlineDocument} />);
    const toc = screen.getByTestId("document-toc");
    expect(toc).toHaveAttribute("aria-label", "文章目录");
    const links = within(toc).getAllByRole("button");
    expect(links.map((link) => link.textContent)).toEqual(["一份长文档", "分节一", "小节一·一"]);
    expect(links.map((link) => link.dataset.level)).toEqual(["1", "2", "3"]);

    cleanup();
    render(<DocumentReader documentKey="one-heading" content={markdownDocument} />);
    expect(screen.queryByTestId("document-toc")).toBeNull();
  });

  it("点目录切到对应小节：滚动定位不越界（jsdom 下归零）并高亮该条", () => {
    render(<DocumentReader documentKey="outline-click" content={outlineDocument} />);
    const toc = screen.getByTestId("document-toc");
    const [, firstSection] = within(toc).getAllByRole("button");

    fireEvent.click(firstSection!);

    expect(screen.getByTestId("document-reader").scrollTop).toBe(0);
    expect(firstSection).toHaveAttribute("data-active", "true");
    expect(within(toc).getAllByRole("button").filter((link) => link.dataset.active === "true")).toHaveLength(1);
  });
});
