import { useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

export const AVW_MODAL_ROOT_ID = "avw-modal-root";

/**
 * 将浮层弹窗传送至 `<LocaleBridge>` 内部的 `#avw-modal-root` 宿主节点：
 * - 逃出局部 `isolation: isolate` / 滚动裁剪容器的层叠上下文，避免被工具栏或侧栏遮挡；
 * - 保持在 `<LocaleBridge>` 的 MutationObserver 子树内，非中文界面下弹窗文案仍能实时翻译；
 * - 独立单测未挂载 `<App>`（缺少 `#avw-modal-root`）时自动回退为原位渲染，不破坏 `container.querySelector`。
 */
export function ModalPortal({ children }: { children: ReactNode }) {
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" ? document.getElementById(AVW_MODAL_ROOT_ID) : null,
  );

  useLayoutEffect(() => {
    const current = typeof document !== "undefined" ? document.getElementById(AVW_MODAL_ROOT_ID) : null;
    if (current !== portalHost) {
      setPortalHost(current);
    }
  }, [portalHost]);

  const resolvedHost =
    portalHost !== null && portalHost.isConnected
      ? portalHost
      : typeof document !== "undefined"
        ? document.getElementById(AVW_MODAL_ROOT_ID)
        : null;

  if (resolvedHost !== null) {
    return createPortal(children, resolvedHost);
  }
  return <>{children}</>;
}
