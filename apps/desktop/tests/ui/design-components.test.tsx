// @vitest-environment jsdom
// 轮 A 界面线测试 —— 设计系统基础组件：Badge pill（含 Agent Running 脉动态）、行内 diff 行
// 三型规范、聊天消息容器两型、Checkbox、可折叠双栏容器（折叠/拖拽钳制/双击折叠）。
import "@testing-library/jest-dom/vitest";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Badge } from "../../src/ui/components/ui/badge.js";
import { Checkbox } from "../../src/ui/components/ui/checkbox.js";
import { DiffLine } from "../../src/ui/components/ui/diff-line.js";
import { SplitPane } from "../../src/ui/components/ui/split-pane.js";

afterEach(() => {
  cleanup();
});

describe("Badge pill", () => {
  it("running 变体：黑底 pill 内带白色脉动圆点，文案可读", () => {
    render(<Badge variant="running">执行中</Badge>);
    const badge = screen.getByText("执行中");
    expect(badge).toBeVisible();
    const dot = badge.querySelector(".animate-pulse-dot");
    expect(dot).not.toBeNull();
  });

  it("非 running 变体不渲染脉动圆点", () => {
    render(<Badge variant="default">待处理</Badge>);
    const badge = screen.getByText("待处理");
    expect(badge.querySelector(".animate-pulse-dot")).toBeNull();
  });
});

describe("行内 diff 行", () => {
  it("added 行：绿系背景、左侧 2px 色条、+ 标记、等宽行号", () => {
    render(<DiffLine kind="added" lineNo="24b">插入的句子</DiffLine>);
    const row = screen.getByText("插入的句子").closest("[data-kind='added']");
    expect(row).not.toBeNull();
    expect(row).toHaveClass("bg-diff-added-bg", "border-diff-added");
    expect(row).toHaveTextContent("+");
    expect(row).toHaveTextContent("24b");
  });

  it("removed 行：红系背景、- 标记、正文带删除线", () => {
    render(<DiffLine kind="removed" lineNo="24">删除的句子</DiffLine>);
    const row = screen.getByText("删除的句子").closest("[data-kind='removed']");
    expect(row).not.toBeNull();
    expect(row).toHaveClass("bg-diff-removed-bg", "border-diff-removed");
    expect(row).toHaveTextContent("-");
    expect(screen.getByText("删除的句子")).toHaveClass("line-through");
  });

  it("context 行：无正负标记、无彩色底", () => {
    render(<DiffLine kind="context" lineNo="25">上下文行</DiffLine>);
    const row = screen.getByText("上下文行").closest("[data-kind='context']");
    expect(row).not.toBeNull();
    expect(row).toHaveTextContent("25");
    expect(row?.textContent).not.toContain("+");
    expect(row?.className).not.toContain("bg-diff-added");
    expect(row?.className).not.toContain("bg-diff-removed");
  });
});

describe("Checkbox", () => {
  it("可勾选，勾选态由原生 input 承载", () => {
    render(<Checkbox aria-label="同意" />);
    const box = screen.getByLabelText("同意") as HTMLInputElement;
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(box).toBeChecked();
  });
});

describe("可折叠双栏容器", () => {
  const left = <p>左栏内容</p>;
  const right = <p>右栏内容</p>;

  it("展开态：左右栏与分隔手柄都在；折叠态：右栏与手柄不渲染", () => {
    const { rerender } = render(<SplitPane collapsed={false} left={left} right={right} />);
    expect(screen.getByTestId("split-pane-divider")).toBeInTheDocument();
    expect(screen.getByTestId("split-pane-panel")).toBeInTheDocument();
    expect(screen.getByText("右栏内容")).toBeVisible();

    rerender(<SplitPane collapsed left={left} right={right} />);
    expect(screen.queryByTestId("split-pane-divider")).not.toBeInTheDocument();
    expect(screen.queryByTestId("split-pane-panel")).not.toBeInTheDocument();
    expect(screen.getByText("左栏内容")).toBeVisible();
  });

  it("拖拽手柄：右栏宽度按鼠标位移更新并钳制在 380–520px", () => {
    render(<SplitPane collapsed={false} left={left} right={right} />);
    const divider = screen.getByTestId("split-pane-divider");
    const panel = screen.getByTestId("split-pane-panel");

    // 初始 440px；向左拖 100px → 540 超上限，钳到 520。
    fireEvent.mouseDown(divider, { clientX: 1000 });
    fireEvent.mouseMove(window, { clientX: 900 });
    fireEvent.mouseUp(window);
    expect(panel.style.getPropertyValue("--split-pane-right-width")).toBe("520px");

    // 再向右拖 150px → 370 低于下限，钳到 380。
    fireEvent.mouseDown(divider, { clientX: 1000 });
    fireEvent.mouseMove(window, { clientX: 1150 });
    fireEvent.mouseUp(window);
    expect(panel.style.getPropertyValue("--split-pane-right-width")).toBe("380px");
  });

  it("初始宽度越界时钳制到规范区间", () => {
    render(<SplitPane collapsed={false} left={left} right={right} initialRightWidth={100} />);
    const panel = screen.getByTestId("split-pane-panel");
    expect(panel.style.getPropertyValue("--split-pane-right-width")).toBe("380px");
  });

  it("双击手柄：触发折叠回调", () => {
    const onCollapsedChange = vi.fn();
    render(<SplitPane collapsed={false} left={left} right={right} onCollapsedChange={onCollapsedChange} />);
    fireEvent.dblClick(screen.getByTestId("split-pane-divider"));
    expect(onCollapsedChange).toHaveBeenCalledWith(true);
  });

  it("键盘操作（UI 打磨轮）：←/→ 每次 ±24px 调宽并钳制在 380–520，Enter 触发折叠", () => {
    const onCollapsedChange = vi.fn();
    render(<SplitPane collapsed={false} left={left} right={right} onCollapsedChange={onCollapsedChange} />);
    const divider = screen.getByTestId("split-pane-divider");

    // 键盘可达：手柄可 Tab 聚焦，且带宽度刻度（aria-valuenow/min/max）。
    expect(divider).toHaveAttribute("tabindex", "0");
    expect(divider).toHaveAttribute("role", "separator");
    expect(divider).toHaveAttribute("aria-valuenow", "440");

    // ← 加宽、→ 收窄（与拖拽同向同义）。
    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(divider).toHaveAttribute("aria-valuenow", "464");
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider).toHaveAttribute("aria-valuenow", "416");

    // 连按收窄到下限后钳制在 380。
    for (let index = 0; index < 10; index += 1) fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider).toHaveAttribute("aria-valuenow", "380");

    // Enter 折叠（与双击等效）。
    fireEvent.keyDown(divider, { key: "Enter" });
    expect(onCollapsedChange).toHaveBeenCalledWith(true);
  });
});
