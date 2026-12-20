// @vitest-environment jsdom
// 临时 UI 修补阶段 · 子代理 D：MarkdownView 渲染口径、安全边界与块级行锚点测试。
// 只覆盖 DOM 结构能证明的事实；窄窗口的真实排版由主对话真机窗口烟测覆盖（jsdom 无布局/媒体查询）。
import "@testing-library/jest-dom/vitest";

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { analyzeExternalUrl, MarkdownView } from "../../src/ui/components/ui/markdown-view.js";
import { installDesktopStub, resetUiState } from "./helpers.js";

beforeEach(() => {
  resetUiState();
});

afterEach(() => {
  cleanup();
  resetUiState();
});

/** 全要素样例：标题、段落、强调/强音、链接、有序/无序列表、引用、行内代码、代码块、GFM 表格、分隔线、删除线、任务列表。 */
const fullMarkdown = [
  "# 一级标题",
  "",
  "## 二级标题",
  "",
  "### 三级标题",
  "",
  "#### 四级标题",
  "",
  "##### 五级标题",
  "",
  "###### 六级标题",
  "",
  "正文段落，含**加粗**、*斜体*与~~删除线~~，还有 [安全链接](https://example.com/doc) 与 `行内代码`。",
  "",
  "> 引用一句话",
  "",
  "- 无序一",
  "- 无序二",
  "",
  "1. 有序一",
  "2. 有序二",
  "",
  "```ts",
  "const answer = 42;",
  "```",
  "",
  "| 列一 | 列二 |",
  "| --- | --- |",
  "| A1 | B1 |",
  "| A2 | B2 |",
  "",
  "---",
  "",
  "- [x] 已完成任务",
  "- [ ] 未完成任务",
].join("\n");

/**
 * 块锚点样例（行号即数组下标 + 1，写在注释里便于对照）：
 * 1 h1 / 3 p（3-4 行软换行合成一段）/ 6 ul 与首个 li / 7 第二个 li / 9 blockquote /
 * 11 pre（代码块 11-13 行）/ 15 table 与表头 tr / 17 表体 tr / 19 hr。
 */
const anchoredMarkdown = [
  /* 1 */ "# 一级标题",
  /* 2 */ "",
  /* 3 */ "段落第一行，",
  /* 4 */ "段落第二行。",
  /* 5 */ "",
  /* 6 */ "- 列表项一",
  /* 7 */ "- 列表项二",
  /* 8 */ "",
  /* 9 */ "> 引用一句话",
  /* 10 */ "",
  /* 11 */ "```ts",
  /* 12 */ "const answer = 42;",
  /* 13 */ "```",
  /* 14 */ "",
  /* 15 */ "| 列一 | 列二 |",
  /* 16 */ "| --- | --- |",
  /* 17 */ "| A1 | B1 |",
  /* 18 */ "",
  /* 19 */ "---",
].join("\n");

describe("MarkdownView · 渲染口径", () => {
  it("标题、段落、强调、强音、链接、列表、引用、代码、表格、分隔线、删除线、任务列表都渲染为对应元素", () => {
    render(<MarkdownView content={fullMarkdown} />);
    const root = screen.getByTestId("markdown-view");
    expect(root).toHaveClass("markdown-view");

    // 标题层级
    expect(within(root).getByRole("heading", { level: 1 })).toHaveTextContent("一级标题");
    expect(within(root).getByRole("heading", { level: 2 })).toHaveTextContent("二级标题");
    expect(within(root).getByRole("heading", { level: 3 })).toHaveTextContent("三级标题");
    expect(within(root).getByRole("heading", { level: 4 })).toHaveTextContent("四级标题");
    expect(within(root).getByRole("heading", { level: 5 })).toHaveTextContent("五级标题");
    expect(within(root).getByRole("heading", { level: 6 })).toHaveTextContent("六级标题");
    expect(root.querySelector("p")).toHaveTextContent("正文段落");

    // 强调、强音、GFM 删除线
    expect(within(root).getByText("加粗").tagName).toBe("STRONG");
    expect(within(root).getByText("斜体").tagName).toBe("EM");
    expect(within(root).getByText("删除线").tagName).toBe("DEL");

    // 链接渲染为带二次确认弹窗的 button（无 <a>）
    const link = within(root).getByText("安全链接");
    expect(link.tagName).toBe("BUTTON");
    expect(link).toHaveAttribute("type", "button");
    expect(link).toHaveClass("markdown-link");
    expect(link).toHaveAttribute("data-markdown-link", "https://example.com/doc");
    expect(link).toHaveAttribute("title", "https://example.com/doc");
    expect(root.querySelectorAll("a")).toHaveLength(0);

    // 列表：两个无序列表（普通 + 任务列表）与一个有序列表
    expect(root.querySelectorAll("ul")).toHaveLength(2);
    expect(root.querySelectorAll("ol")).toHaveLength(1);
    expect(within(root).getAllByRole("listitem")).toHaveLength(6);

    // 引用
    expect(root.querySelector("blockquote")).toHaveTextContent("引用一句话");

    // 行内代码（不在 pre 内）与代码块
    const inlineCode = root.querySelector("p code");
    expect(inlineCode).toHaveTextContent("行内代码");
    expect(inlineCode!.closest("pre")).toBeNull();
    const pre = root.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre!.querySelector("code")).toHaveTextContent("const answer = 42;");
    expect(pre!.querySelector("code")).toHaveClass("language-ts");

    // GFM 表格：两列表头 + 两行表体
    const table = within(root).getByRole("table");
    expect(within(table).getAllByRole("columnheader")).toHaveLength(2);
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(within(table).getAllByRole("cell")).toHaveLength(4);
    expect(table).toHaveTextContent("A1");
    expect(table).toHaveTextContent("B2");

    // 分隔线
    expect(root.querySelectorAll("hr")).toHaveLength(1);

    // GFM 任务列表：两个 checkbox，勾选状态与文本都在
    const boxes = root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toBeChecked();
    expect(boxes[0]).toBeDisabled();
    expect(boxes[1]).not.toBeChecked();
    expect(within(root).getByText("已完成任务")).toBeInTheDocument();
    expect(within(root).getByText("未完成任务")).toBeInTheDocument();
  });
});

describe("MarkdownView · 安全边界", () => {
  it("原始 HTML 只以文本呈现、脚本不执行、链接无导航能力且危险协议被过滤", () => {
    const globalWindow = window as Window & { __markdownXss?: string };
    delete globalWindow.__markdownXss;
    render(
      <MarkdownView
        content={[
          "# 安全样例",
          "",
          '<script>window.__markdownXss = "script";</script>',
          "",
          '<img src="x" onerror="window.__markdownXss = \'img\'">',
          "",
          "[危险链接](javascript:void(0)) 与 [本地文件](file:///C:/secret/记录.md) 与 [安全外链](https://example.com/doc)",
        ].join("\n")}
      />,
    );
    const root = screen.getByTestId("markdown-view");

    // <script>/<img onerror> 不产生真实元素，脚本没有执行
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(globalWindow.__markdownXss).toBeUndefined();
    // 原始 HTML 按转义文本呈现（内容没被渲染成节点）
    expect(root.textContent).toContain("<script>");

    // 链接一律不产生 <a href>，容器内没有任何 href 属性（无导航能力）
    expect(root.querySelectorAll("a")).toHaveLength(0);
    expect(root.querySelectorAll("[href]")).toHaveLength(0);

    // javascript:/file:/data:/vbscript: 被 urlTransform 归空 → 退化为纯文本，不挂 data-markdown-link
    expect(root.textContent).toContain("危险链接");
    expect(root.textContent).toContain("本地文件");
    const targets = [...root.querySelectorAll("[data-markdown-link]")].map((node) => node.getAttribute("data-markdown-link") ?? "");
    expect(targets).toEqual(["https://example.com/doc"]);
    expect(targets.filter((value) => /^(?:javascript|file|data|vbscript):/iu.test(value))).toHaveLength(0);
    expect(within(root).getByText("安全外链")).toHaveAttribute("data-markdown-link", "https://example.com/doc");
  });

  it("img 仅允许 avw-media: 协议，拦截外网/data/javascript 图片与内嵌凭据链接", () => {
    render(
      <MarkdownView
        content={[
          "![本地预览](avw-media://project/outputs/shot.png)",
          "![外链偷跑](https://evil.com/pixel.png)",
          "![内联图](data:image/png;base64,AAAA)",
          "[带凭据](https://user:pass@example.com/login)",
        ].join("\n\n")}
      />,
    );
    const root = screen.getByTestId("markdown-view");
    const imgs = [...root.querySelectorAll("img")];
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toHaveAttribute("src", "avw-media://project/outputs/shot.png");
    expect(root.querySelectorAll("[data-markdown-link]")).toHaveLength(0);
    expect(root.textContent).toContain("带凭据");
  });

  it("ref: 渲染为可聚焦胶囊按钮，触发 onRefClick 与自定义事件且不调用外链", () => {
    const stub = installDesktopStub();
    const onRefClick = vi.fn();
    const eventListener = vi.fn();
    window.addEventListener("avw:markdown-ref-click", eventListener);
    try {
      render(<MarkdownView content={"参见 [分镜一](ref:shot-001)"} onRefClick={onRefClick} />);
      const capsule = screen.getByRole("button", { name: "分镜一" });
      expect(capsule).toHaveClass("markdown-ref-capsule");
      expect(capsule).toHaveAttribute("data-markdown-ref", "shot-001");
      fireEvent.click(capsule);
      expect(onRefClick).toHaveBeenCalledWith("shot-001");
      expect(eventListener).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(stub.openExternalUrl).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("avw:markdown-ref-click", eventListener);
    }
  });

  it("点击外链打开二次确认弹窗：取消不打开，继续打开后调用 desktop.openExternalUrl", async () => {
    const stub = installDesktopStub();
    render(<MarkdownView content={"参见 [官方文档](https://example.com/guide?tab=1)"} />);
    const linkButton = screen.getByRole("button", { name: "官方文档" });
    fireEvent.click(linkButton);

    const dialog = screen.getByRole("dialog", { name: "打开外部网页" });
    expect(within(dialog).getByTestId("markdown-external-domain")).toHaveTextContent("example.com");
    expect(within(dialog).getByTestId("markdown-external-url")).toHaveTextContent("https://example.com/guide?tab=1");
    expect(within(dialog).queryByTestId("markdown-external-homograph-warning")).toBeNull();

    // 取消：关窗但不外跳
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(stub.openExternalUrl).not.toHaveBeenCalled();

    // 再点打开并点击 继续打开
    fireEvent.click(linkButton);
    const dialog2 = screen.getByRole("dialog", { name: "打开外部网页" });
    fireEvent.click(within(dialog2).getByRole("button", { name: "继续打开" }));
    expect(stub.openExternalUrl).toHaveBeenCalledWith("https://example.com/guide?tab=1");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("非 ASCII 同形域名与 xn-- Punycode 域名显示醒目钓鱼风险警告与真实 Punycode 域名", () => {
    installDesktopStub();
    render(<MarkdownView content={"[可疑登录](https://аpple.com/login)"} />);
    fireEvent.click(screen.getByRole("button", { name: "可疑登录" }));

    const dialog = screen.getByRole("dialog", { name: "打开外部网页" });
    const alert = within(dialog).getByRole("alert");
    expect(alert).toHaveTextContent("同形异义字钓鱼风险");
    expect(alert).toHaveTextContent("xn--pple-43d.com");
    expect(within(dialog).getByTestId("markdown-external-domain")).toHaveTextContent("xn--pple-43d.com");
  });

  it("authority 含反斜杠时与 URL 主机解析口径一致，且无 window.desktop 时确认继续打开不抛异常", () => {
    // 防止 https://evil.com\@аpple.com 利用反斜杠+@ 欺骗 rawHost 解析
    const backslashSpoof = analyzeExternalUrl("https://evil.com\\@аpple.com");
    expect(backslashSpoof).not.toBeNull();
    expect(backslashSpoof?.rawHost).toBe("evil.com");
    expect(backslashSpoof?.punycodeHost).toBe("evil.com");
    expect(backslashSpoof?.isHomographRisk).toBe(false);

    const backslashHomograph = analyzeExternalUrl("https://аpple.com\\evil.com");
    expect(backslashHomograph).not.toBeNull();
    expect(backslashHomograph?.rawHost).toBe("аpple.com");
    expect(backslashHomograph?.punycodeHost).toBe("xn--pple-43d.com");
    expect(backslashHomograph?.isHomographRisk).toBe(true);

    // 非桌面壳环境 window.desktop 为 undefined 时点击继续打开安全提示不抛错且不静默关窗
    delete (window as { desktop?: unknown }).desktop;
    render(<MarkdownView content={"[外链页面](https://example.com/safe)"} />);
    fireEvent.click(screen.getByRole("button", { name: "外链页面" }));
    const dialog = screen.getByRole("dialog", { name: "打开外部网页" });
    expect(() => fireEvent.click(within(dialog).getByRole("button", { name: "继续打开" }))).not.toThrow();
    expect(screen.getByRole("dialog", { name: "打开外部网页" })).toBeInTheDocument();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("当前环境不支持直接打开外部网页");
  });
});

describe("MarkdownView · 块级行锚点", () => {
  it("lineNumbers 缺省不输出任何 data-document-line", () => {
    render(<MarkdownView content={anchoredMarkdown} />);
    expect(screen.getByTestId("markdown-view").querySelectorAll("[data-document-line]")).toHaveLength(0);
  });

  it("lineNumbers=true 时块级元素附源文档起始行，块内行与空行不产生锚点", () => {
    render(<MarkdownView content={anchoredMarkdown} lineNumbers />);
    const root = screen.getByTestId("markdown-view");
    const anchors = [...root.querySelectorAll<HTMLElement>("[data-document-line]")];
    const tagsAt = (line: number): string[] =>
      anchors.filter((node) => node.getAttribute("data-document-line") === String(line)).map((node) => node.tagName);

    expect(tagsAt(1)).toContain("H1");
    expect(tagsAt(3)).toContain("P");
    expect(tagsAt(6)).toContain("UL");
    expect(tagsAt(6)).toContain("LI");
    expect(tagsAt(7)).toContain("LI");
    expect(tagsAt(9)).toContain("BLOCKQUOTE");
    expect(tagsAt(11)).toContain("PRE");
    expect(tagsAt(15)).toContain("TABLE");
    expect(tagsAt(15)).toContain("TR");
    expect(tagsAt(17)).toContain("TR");
    expect(tagsAt(19)).toContain("HR");

    // 段落软换行行（4）、代码块内部行（12）、空行（2/5/8/10/14/18）没有独立锚点
    for (const line of [2, 4, 5, 8, 10, 12, 14, 18]) {
      expect(tagsAt(line)).toEqual([]);
    }
  });
});

describe("MarkdownView · 窄窗口结构约束（jsdom 无布局，只断言结构）", () => {
  const longToken = `超长连续标识${"x".repeat(120)}结束`;

  it("不写固定宽度内联样式、表格留在 .markdown-view 内、长文本节点不丢", () => {
    render(
      <MarkdownView
        content={["正文开始 " + longToken, "", "| 列一 | 列二 |", "| --- | --- |", `| ${longToken} | B1 |`].join("\n")}
      />,
    );
    const root = screen.getByTestId("markdown-view");

    // 根元素与后代都不带固定宽度内联样式 / width 属性（宽度交给 .markdown-view 的 CSS 约束）
    expect(root.getAttribute("style")).toBeNull();
    for (const element of [root, ...root.querySelectorAll<HTMLElement>("*")]) {
      const style = element.getAttribute("style");
      if (style !== null) expect(style).not.toMatch(/width/u);
      expect(element.getAttribute("width")).toBeNull();
    }

    // 表格在 MarkdownView 内，且页面里没有跑到外面的表格
    const tables = document.querySelectorAll("table");
    expect(tables).toHaveLength(1);
    expect(tables[0]!.closest('[data-testid="markdown-view"]')).toBe(root);

    // 长连续文本完整保留（换行由 CSS 处理，不在渲染阶段截断）
    expect(root).toHaveTextContent(longToken);
    expect(root.querySelectorAll("td")[0]).toHaveTextContent(longToken);
  });
});
