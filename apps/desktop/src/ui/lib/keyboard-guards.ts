// 键盘事件共享守卫：
// 1) isImeComposing：拦截中文/日文等输入法合成态（isComposing / keyCode === 229 / Process），
//    避免选字期回车误提交或按 Escape 误关弹窗/抽屉；
// 2) hasOpenModalDialog：判断当前是否挂载任何模态弹层（dialog[open] 或 [role="dialog"][aria-modal="true"]），
//    防止底层下拉菜单或抽屉注册的全局 Escape 监听穿透顶层弹层。

export interface KeyboardEventLike {
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

export function isImeComposing(event: KeyboardEventLike): boolean {
  return (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.key === "Process"
  );
}

export function hasOpenModalDialog(): boolean {
  if (typeof document === "undefined") return false;
  return document.querySelector("dialog[open], [role='dialog'][aria-modal='true']") !== null;
}
