// 模块 2D：双屏编辑工作区外部文件变更监听钩子与柔和保护提示条。
// 核心策略（第 6 题 = 2）：
// 1. 有未保存修改（工作区本地脏态 || hasUnsavedChanges()）：绝对禁止自动覆盖，展示保护横幅（查看差异 / 保留当前编辑 / 放弃手改并加载新版）；
// 2. 无未保存修改：检查 document.activeElement 是否位于输入/可编辑控件内：
//    - 不在输入控件内且非繁忙 → 直接静默自动刷新本页；
//    - 正在输入控件内（或繁忙）→ 顶部弹出柔和提示条「外部刚更新了本页，点击刷新」，绝不强行打断。
import { AlertTriangle, GitCompareArrows, RefreshCw, RotateCcw, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ProjectFilesChangedCategory, ProjectFilesChangedEvent } from "../../lib/desktop.js";
import { hasUnsavedChanges } from "../../lib/hot-exit-stash.js";
import { navigate } from "../../lib/router.js";

export const PROJECT_FILES_CHANGED_EVENT = "avw:project-files-changed";

export type ExternalFilesNoticeMode = "unsaved-conflict" | "focused-update";

export interface ExternalFilesNoticeState {
  mode: ExternalFilesNoticeMode;
  event: ProjectFilesChangedEvent;
}

export interface UseExternalWorkspaceSyncOptions {
  projectRoot: string;
  /** 本页是否处于未保存编辑状态（本地脏态）；内部还会叠加全局 hasUnsavedChanges()。 */
  isDirty: () => boolean;
  /** 本页是否正在加载或保存中；为 true 时不强行自动覆盖。 */
  isBusy?: () => boolean;
  /** 判定事件是否命中本页关心的内容类别或相对路径。 */
  matchesEvent: (event: ProjectFilesChangedEvent) => boolean;
  /** 干净无焦点时静默刷新，或用户点击「点击刷新」时触发。 */
  onSilentRefresh: () => void | Promise<void>;
  /** 用户明确点击「放弃手改并加载新版」时触发。 */
  onDiscardAndReload: () => void | Promise<void>;
}

export function normalizeProjectRootForCompare(value: string): string {
  const trimmed = value.replace(/[\\/]+$/u, "");
  return trimmed.includes("\\") || /^[A-Za-z]:/u.test(trimmed)
    ? trimmed.replace(/\\/gu, "/").toLowerCase()
    : trimmed;
}

export function isFocusInEditableControl(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) {
    return false;
  }
  const tag = active.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (typeof HTMLElement !== "undefined" && active instanceof HTMLElement) {
    const contentEditableAttr = active.getAttribute("contenteditable");
    if (
      active.isContentEditable === true ||
      contentEditableAttr === "true" ||
      contentEditableAttr === ""
    ) {
      return true;
    }
    if (typeof active.closest === "function" && active.closest('[contenteditable="true"], [contenteditable=""]') !== null) {
      return true;
    }
  }
  return false;
}

export function eventMatchesWorkspacePaths(
  event: ProjectFilesChangedEvent,
  matcher: {
    categories?: readonly ProjectFilesChangedCategory[];
    relPathPrefixes?: readonly string[];
    exactRelPaths?: readonly string[];
  },
): boolean {
  if (matcher.categories?.some((cat) => event.categories.includes(cat))) {
    return true;
  }
  const relPaths = Array.isArray(event.relPaths) ? event.relPaths : [];
  if (matcher.exactRelPaths && matcher.exactRelPaths.length > 0) {
    const exactLower = new Set(matcher.exactRelPaths.map((p) => p.toLowerCase()));
    if (relPaths.some((rel) => exactLower.has(rel.toLowerCase()))) {
      return true;
    }
  }
  if (matcher.relPathPrefixes && matcher.relPathPrefixes.length > 0) {
    const lowerPrefixes = matcher.relPathPrefixes.map((prefix) => prefix.toLowerCase());
    if (relPaths.some((rel) => {
      const lowerRel = rel.toLowerCase();
      return lowerPrefixes.some((prefix) => lowerRel.startsWith(prefix));
    })) {
      return true;
    }
  }
  return false;
}

export function useExternalWorkspaceSync(options: UseExternalWorkspaceSyncOptions): {
  notice: ExternalFilesNoticeState | null;
  dismissNotice: () => void;
  applyRefresh: () => void;
  discardAndReload: () => void;
  markUnsavedConflict: (event?: ProjectFilesChangedEvent) => void;
  markFocusedUpdate: (event?: ProjectFilesChangedEvent) => void;
} {
  const [notice, setNotice] = useState<ExternalFilesNoticeState | null>(null);
  const projectRootRef = useRef(options.projectRoot);
  const isDirtyRef = useRef(options.isDirty);
  const isBusyRef = useRef(options.isBusy);
  const matchesEventRef = useRef(options.matchesEvent);
  const onSilentRefreshRef = useRef(options.onSilentRefresh);
  const onDiscardAndReloadRef = useRef(options.onDiscardAndReload);
  const lastEventRef = useRef<ProjectFilesChangedEvent | null>(null);

  projectRootRef.current = options.projectRoot;
  isDirtyRef.current = options.isDirty;
  isBusyRef.current = options.isBusy;
  matchesEventRef.current = options.matchesEvent;
  onSilentRefreshRef.current = options.onSilentRefresh;
  onDiscardAndReloadRef.current = options.onDiscardAndReload;

  useEffect(() => {
    lastEventRef.current = null;
    setNotice(null);
  }, [options.projectRoot]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onChanged = (rawEvent: Event): void => {
      const detail = (rawEvent as CustomEvent<ProjectFilesChangedEvent | undefined>).detail;
      const currentRoot = projectRootRef.current;
      if (!detail || !currentRoot || !detail.projectRoot) return;
      if (normalizeProjectRootForCompare(detail.projectRoot) !== normalizeProjectRootForCompare(currentRoot)) {
        return;
      }
      if (!matchesEventRef.current(detail)) return;
      lastEventRef.current = detail;

      // 核心红线：存在未保存编辑时绝对禁止自动覆盖，仅弹出保护横幅
      if (isDirtyRef.current() || hasUnsavedChanges()) {
        setNotice({ mode: "unsaved-conflict", event: detail });
        return;
      }

      // 用户拍板（第 6 题 = 2）：无未保存改动时，若焦点在输入控件内或页面正忙，弹出柔和刷新提示；否则静默刷新
      if (isFocusInEditableControl() || isBusyRef.current?.()) {
        setNotice({ mode: "focused-update", event: detail });
        return;
      }

      setNotice(null);
      void Promise.resolve(onSilentRefreshRef.current()).catch(() => undefined);
    };

    window.addEventListener(PROJECT_FILES_CHANGED_EVENT, onChanged);
    return () => {
      window.removeEventListener(PROJECT_FILES_CHANGED_EVENT, onChanged);
    };
  }, []);

  const buildFallbackEvent = useCallback(
    (): ProjectFilesChangedEvent =>
      lastEventRef.current ?? {
        projectRoot: projectRootRef.current,
        categories: ["content"],
        relPaths: [],
        at: new Date().toISOString(),
      },
    [],
  );

  const dismissNotice = useCallback(() => {
    setNotice(null);
  }, []);

  const applyRefresh = useCallback(() => {
    setNotice(null);
    void Promise.resolve(onSilentRefreshRef.current()).catch(() => undefined);
  }, []);

  const discardAndReload = useCallback(() => {
    setNotice(null);
    void Promise.resolve(onDiscardAndReloadRef.current()).catch(() => undefined);
  }, []);

  const markUnsavedConflict = useCallback(
    (event?: ProjectFilesChangedEvent) => {
      setNotice({ mode: "unsaved-conflict", event: event ?? buildFallbackEvent() });
    },
    [buildFallbackEvent],
  );

  const markFocusedUpdate = useCallback(
    (event?: ProjectFilesChangedEvent) => {
      setNotice((prev) =>
        prev?.mode === "unsaved-conflict"
          ? prev
          : { mode: "focused-update", event: event ?? buildFallbackEvent() },
      );
    },
    [buildFallbackEvent],
  );

  return { notice, dismissNotice, applyRefresh, discardAndReload, markUnsavedConflict, markFocusedUpdate };
}

export function ExternalFilesChangedBanner({
  notice,
  onKeepLocal,
  onRefresh,
  onDiscardAndReload,
}: {
  notice: ExternalFilesNoticeState | null;
  onKeepLocal: () => void;
  onRefresh: () => void;
  onDiscardAndReload: () => void;
}) {
  if (notice === null) return null;

  const isConflict = notice.mode === "unsaved-conflict";

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="external-files-changed-banner"
      data-banner-mode={notice.mode}
      className={
        isConflict
          ? "flex flex-wrap items-center justify-between gap-2 border-b border-[var(--wb-warn)]/40 bg-[var(--wb-warn)]/10 px-3 py-2 text-xs text-[var(--wb-ink)]"
          : "flex flex-wrap items-center justify-between gap-2 border-b border-[var(--wb-accent)]/35 bg-[var(--wb-accent-wash)] px-3 py-2 text-xs text-[var(--wb-ink)]"
      }
    >
      <div className="flex items-center gap-2 min-w-0">
        {isConflict ? (
          <AlertTriangle aria-hidden size={14} className="shrink-0 text-[var(--wb-warn)]" />
        ) : (
          <RefreshCw aria-hidden size={14} className="shrink-0 text-[var(--wb-accent)]" />
        )}
        <span className="font-medium truncate">
          {isConflict ? "外部刚更新了本页文件，已保留你的未保存修改" : "外部刚更新了本页，点击刷新"}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
        {isConflict ? (
          <>
            <button
              type="button"
              className="btn btn-sm btn-soft"
              data-testid="external-change-view-diff"
              onClick={() => navigate("review")}
            >
              <GitCompareArrows aria-hidden size={12} />
              <span>查看差异</span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="external-change-keep-local"
              onClick={onKeepLocal}
            >
              <ShieldCheck aria-hidden size={12} />
              <span>保留我当前编辑</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-soft"
              data-testid="external-change-discard-reload"
              onClick={onDiscardAndReload}
            >
              <RotateCcw aria-hidden size={12} />
              <span>放弃手改并加载新版</span>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="external-change-refresh"
              onClick={onRefresh}
            >
              <RefreshCw aria-hidden size={12} />
              <span>点击刷新</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-soft"
              data-testid="external-change-dismiss"
              onClick={onKeepLocal}
            >
              <X aria-hidden size={12} />
              <span>忽略</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
