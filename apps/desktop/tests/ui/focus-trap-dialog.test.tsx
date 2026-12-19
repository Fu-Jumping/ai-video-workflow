// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef, useState } from "react";
import { FocusTrapDialog } from "../../src/ui/components/focus-trap-dialog.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

// 零外呼：弹层只做焦点闭环，不触发任何真实网络或窗口打开。
beforeEach(() => { installZeroExternalProbe(); });
afterEach(() => {
  try {
    cleanup();
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

describe("FocusTrapDialog", () => {
  it("跳过隐藏与折叠内容，容器上的反向 Tab 回到最后可用入口", () => {
    render(<FocusTrapDialog label="材料" onClose={() => undefined}><button hidden>隐藏按钮</button><details><summary>材料位置</summary><button>折叠按钮</button></details><button disabled>不可用</button><button>关闭</button></FocusTrapDialog>);
    const dialog = screen.getByRole("dialog", { name: "材料" });
    const summary = screen.getByText("材料位置");
    const close = screen.getByRole("button", { name: "关闭" });
    expect(summary).toHaveFocus();
    close.focus(); fireEvent.keyDown(close, { key: "Tab" }); expect(summary).toHaveFocus();
    dialog.focus(); fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true }); expect(close).toHaveFocus();
  });

  it("进入时获取焦点，Tab 不逃逸，Escape 关闭并将焦点还给触发入口", () => {
    const closed = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      return <><button onClick={() => setOpen(true)}>打开</button>{open && <FocusTrapDialog label="确认" onClose={() => { closed(); setOpen(false); }}><button>取消</button><button>确认</button></FocusTrapDialog>}</>;
    }
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "打开" }); trigger.focus(); fireEvent.click(trigger);
    const cancel = screen.getByRole("button", { name: "取消" }); const confirm = screen.getByRole("button", { name: "确认" });
    expect(cancel).toHaveFocus(); confirm.focus(); fireEvent.keyDown(confirm, { key: "Tab" }); expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true }); expect(confirm).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Escape" }); expect(closed).toHaveBeenCalledTimes(1); expect(trigger).toHaveFocus();
  });
});

describe("FocusTrapDialog · 焦点闭环守卫（D 补齐）", () => {
  it("外部程序化 focus 被 focusin 守卫拉回；焦点落在弹层容器上时 Tab / Shift+Tab 也回到首尾可用控件", () => {
    render(<>
      <button>外部入口</button>
      <FocusTrapDialog label="守卫" onClose={() => undefined}>
        <button>取消</button>
        <button>确认</button>
      </FocusTrapDialog>
    </>);
    const dialog = screen.getByRole("dialog", { name: "守卫" });
    const cancel = screen.getByRole("button", { name: "取消" });
    const confirm = screen.getByRole("button", { name: "确认" });
    expect(cancel).toHaveFocus();

    screen.getByRole("button", { name: "外部入口" }).focus();
    expect(cancel).toHaveFocus(); // 外部焦点立即被拉回弹层

    dialog.focus();
    expect(dialog).toHaveFocus(); // 容器自身可承接焦点，不触发拉回
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(cancel).toHaveFocus();
    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(confirm).toHaveFocus();
  });

  it("关闭时优先归还 returnFocusRef 指定的入口，而不是打开前的 activeElement", () => {
    const target = createRef<HTMLButtonElement>();
    function Harness() {
      const [open, setOpen] = useState(false);
      return <>
        <button>打开前焦点</button>
        <button ref={target}>指定归还入口</button>
        <button onClick={() => setOpen(true)}>打开弹层</button>
        {open && <FocusTrapDialog label="归还" returnFocusRef={target} onClose={() => setOpen(false)}><button>关闭</button></FocusTrapDialog>}
      </>;
    }
    render(<Harness />);
    screen.getByRole("button", { name: "打开前焦点" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "打开弹层" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "关闭" }), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "指定归还入口" })).toHaveFocus();
  });

  it("aria-hidden / inert / 禁用 / 隐藏 / 折叠内容里的控件不进入初始焦点与 Tab 循环", () => {
    render(
      <FocusTrapDialog label="过滤" onClose={() => undefined}>
        <button hidden>隐藏</button>
        <button disabled>禁用</button>
        <div aria-hidden="true"><button>无障碍隐藏</button></div>
        <div inert><button>惰性区</button></div>
        <details><summary>材料</summary><button>折叠内按钮</button></details>
        <button>可见入口</button>
      </FocusTrapDialog>,
    );
    const summary = screen.getByText("材料");
    const visible = screen.getByRole("button", { name: "可见入口" });
    expect(summary).toHaveFocus();
    visible.focus();
    fireEvent.keyDown(visible, { key: "Tab" });
    expect(summary).toHaveFocus();
    fireEvent.keyDown(summary, { key: "Tab", shiftKey: true });
    expect(visible).toHaveFocus();
  });
});
