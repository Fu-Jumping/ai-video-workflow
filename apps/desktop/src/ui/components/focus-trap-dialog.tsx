import { useEffect, useRef, type MouseEventHandler, type ReactNode, type RefObject } from "react";

import { isImeComposing } from "../lib/keyboard-guards.js";

interface FocusTrapDialogProps {
  label: string;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
  className?: string;
  testId?: string;
  onMouseDown?: MouseEventHandler<HTMLDivElement>;
}

/** 当前打开的弹层栈：只有最上层弹层的 focusin 守卫生效，嵌套弹层之间不互相抢焦点。 */
const trapStack: object[] = [];

/**
 * 焦点闭环弹层（props 与 role/aria 语义保持不变）：
 * 1) 打开时焦点进到第一个可用控件；2) Tab / Shift+Tab 在弹层内循环；
 * 3) Esc 关闭；4) 卸载时把焦点还给触发入口或指定 returnFocusRef；
 * 5) focusin 守卫：焦点被脚本或外部控件挪出弹层时立刻拉回，避免程序化 focus 逃逸。
 */
export function FocusTrapDialog({ label, onClose, returnFocusRef, children, className, testId, onMouseDown }: FocusTrapDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  const priorFocusRef = useRef<HTMLElement | null>(null);
  onCloseRef.current = onClose;
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    priorFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusables = () => Array.from(dialog.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], summary, video[controls], audio[controls], [contenteditable]:not([contenteditable='false']), [tabindex]",
    )).filter((element) => {
      const explicitTabIndex = element.getAttribute("tabindex");
      const isNativeMediaOrEditable = element.matches(
        "video[controls], audio[controls], [contenteditable]:not([contenteditable='false'])",
      );
      const focusableByTabIndex = isNativeMediaOrEditable
        ? explicitTabIndex !== "-1"
        : element.tabIndex >= 0;
      if (!focusableByTabIndex || element.matches(":disabled, input[type='hidden']") || element.closest("[hidden], [inert], [aria-hidden='true']")) return false;
      for (let parent: HTMLElement | null = element; parent && parent !== dialog; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === "none" || style.visibility === "hidden") return false;
        if (parent instanceof HTMLDetailsElement && !parent.open && !parent.querySelector("summary")?.contains(element)) return false;
      }
      return true;
    });
    const token = {};
    trapStack.push(token);
    const isTopTrap = (): boolean => trapStack[trapStack.length - 1] === token;
    const firstFocusable = (): HTMLElement => focusables()[0] ?? dialog;
    firstFocusable().focus();
    const onKeyDown = (event: KeyboardEvent) => {
      // 嵌套弹层时只有最上层响应键盘：否则一次 Esc 会同时关闭候选项和最外层抽屉。
      if (!isTopTrap()) return;
      if (event.key === "Escape") {
        // 中文等输入法合成态下的 Esc 用于取消选字，绝不误关弹窗。
        if (isImeComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const elements = focusables(); if (elements.length === 0) { event.preventDefault(); dialog.focus(); return; }
      const first = elements[0]!; const last = elements[elements.length - 1]!;
      if (!elements.includes(document.activeElement as HTMLElement)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    // focusin 守卫：焦点落到弹层之外（外部控件、body 或程序化 focus）时拉回首个可用控件。
    // 只有最上层弹层生效：嵌套弹层时外层不抢内层焦点；拉回自带 focusin 已被 isTopTrap 短路。
    const onFocusIn = (event: FocusEvent): void => {
      if (!isTopTrap()) return;
      const target = event.target;
      if (!(target instanceof Node) || dialog.contains(target)) return;
      firstFocusable().focus();
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      const wasTop = isTopTrap();
      const index = trapStack.indexOf(token);
      if (index >= 0) trapStack.splice(index, 1);
      // 只有关闭最上层弹层时才归还焦点：被下层关闭时不抢上层弹层的焦点；归还前确认节点仍在文档树内。
      if (wasTop) {
        const isRestorable = (el: HTMLElement | null | undefined): el is HTMLElement =>
          Boolean(
            el
            && el.isConnected
            && !el.closest("[hidden], [inert], [aria-hidden='true']")
            && !el.hasAttribute("disabled"),
          );
        const preferred = returnFocusRef?.current;
        const fallback = priorFocusRef.current;
        const target = isRestorable(preferred)
          ? preferred
          : isRestorable(fallback)
            ? fallback
            : null;
        target?.focus();
      }
    };
  }, [returnFocusRef]);
  return <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} className={className} data-testid={testId} onMouseDown={onMouseDown}>{children}</div>;
}