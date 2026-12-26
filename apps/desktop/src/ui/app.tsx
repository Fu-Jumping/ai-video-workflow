// 根组件：统一 7 步工作流 + 项目级视图 + 居中浮层弹窗路由（app-settings / project-config）。
// - production（含旧路由 delivery / sequence 规范化）直接挂载 SequencePage（成片制作与导出），不再交给 StepPage；
// - app-settings 与 project-config 均作为浮层叠加在底层页面之上，打开/关闭不卸载底层页面；
// - 注册全局 Ctrl+,（开关应用设置）与 Ctrl+/（开关全局 AI 助手；开始页、浮层路由或存在 dialog[open] / [role="dialog"][aria-modal="true"] 时不触发）。
import { Home, RotateCcw } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { GenerationExtensionHost } from "./components/extensions/generation-extension-provider.js";
import { LocaleBridge } from "./components/locale-bridge.js";
import { AVW_MODAL_ROOT_ID } from "./components/modal-portal.js";
import { OpenProjectShell, ProjectShell } from "./components/project-navigation.js";
import { ErrorBoundary } from "./components/ui/error-boundary.js";
import { cancelAllRefPulses, clearPendingRefJump } from "./components/ui/ref-pulse.js";
import { clearReadingPositions } from "./components/workspace/document-reader.js";
import type { DocumentLoader } from "./components/workspace/document-source.js";
import { resetProposalSelections } from "./components/workspace/proposal-selection-store.js";
import { rememberWorkspaceShot, resetWorkspaceSelections } from "./components/workspace/workspace-selection.js";
import { ApiError, desktopClient } from "./lib/api-client.js";
import { clearGenerationHandoff } from "./lib/darkroom-client.js";
import type { ProjectFilesChangedEvent } from "./lib/desktop.js";
import { bindLocaleListener, getLocaleMode, LOCALE_CHANGE_EVENT, type LocaleMode } from "./lib/i18n.js";
import { isImeComposing } from "./lib/keyboard-guards.js";
import { clearSettingEntityHandoff } from "./lib/overview-generation-client.js";
import { canonicalRoute, isStepRoute, navigate, onRouteChange, resolveRoute } from "./lib/router.js";
import { getOpenSummary, setOpenSummary, subscribeOpenSummary } from "./lib/session-store.js";
import { invalidateReviewBadgeCache, refreshShellStatus } from "./lib/shell-status.js";
import { bindThemeListener, type ThemeMode } from "./lib/theme.js";
import { OpenProjectPage } from "./pages/open-project-page.js";
import { StepPage } from "./pages/steps/step-page.js";

// U-224: 保持起始页（OpenProjectPage）同步首帧加载，其余重页面按路由懒加载拆包。
const OverviewPage = lazy(() => import("./pages/overview-page.js").then((m) => ({ default: m.OverviewPage })));
const ReviewPage = lazy(() => import("./pages/review/review-page.js").then((m) => ({ default: m.ReviewPage })));
const LibraryPage = lazy(() => import("./pages/library/library-page.js").then((m) => ({ default: m.LibraryPage })));
const GenerationPage = lazy(() => import("./pages/generation-page.js").then((m) => ({ default: m.GenerationPage })));
const SequencePage = lazy(() => import("./pages/sequence-page.js").then((m) => ({ default: m.SequencePage })));
const SettingsPage = lazy(() => import("./pages/settings-page.js").then((m) => ({ default: m.SettingsPage })));
const ProjectConfigModal = lazy(() => import("./pages/project-config-modal.js").then((m) => ({ default: m.ProjectConfigModal })));

const routeSuspenseFallback = (
  <div
    className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground"
    role="status"
    aria-live="polite"
    data-testid="route-suspense-fallback"
  >
    加载中…
  </div>
);

type CanonicalRoute = ReturnType<typeof canonicalRoute>;

function isOverlayRoute(name: CanonicalRoute["name"]): boolean {
  return name === "app-settings" || name === "project-config";
}

export function App({ loadDocuments }: { loadDocuments?: DocumentLoader } = {}) {
  const [route, setRoute] = useState(() => canonicalRoute(resolveRoute()));
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [themeMode, setThemeMode] = useState<ThemeMode | null>(null);
  const [localeMode, setLocaleMode] = useState<LocaleMode | null>(null);

  const routeRef = useRef<CanonicalRoute>(route);
  const backgroundRoute = useRef<CanonicalRoute>(isOverlayRoute(route.name) ? { name: "open", params: {} } : route);
  const settingsCloseHandlerRef = useRef<(() => void) | null>(null);
  const prevProjectRootRef = useRef<string | null>(summary?.projectRoot ?? null);
  const userChangedThemeRef = useRef(false);
  const userChangedLocaleRef = useRef(false);

  const resetCrossProjectState = (prevRoot: string | null): void => {
    if (prevRoot !== null) {
      resetProposalSelections();
      resetWorkspaceSelections();
    }
    clearGenerationHandoff();
    clearSettingEntityHandoff();
    clearPendingRefJump();
    cancelAllRefPulses();
    clearReadingPositions();
    invalidateReviewBadgeCache();
  };

  useEffect(() => {
    // 同步监听会话切换，确保在新项目子节点 useEffect 运行前已彻底清空旧项目跨页 handoff、脉冲与壳层缓存。
    return subscribeOpenSummary(() => {
      const nextRoot = getOpenSummary()?.projectRoot ?? null;
      if (prevProjectRootRef.current !== nextRoot) {
        const prevRoot = prevProjectRootRef.current;
        prevProjectRootRef.current = nextRoot;
        resetCrossProjectState(prevRoot);
      }
    });
  }, []);

  useEffect(() => {
    const nextRoot = summary?.projectRoot ?? null;
    if (prevProjectRootRef.current !== nextRoot) {
      const prevRoot = prevProjectRootRef.current;
      prevProjectRootRef.current = nextRoot;
      resetCrossProjectState(prevRoot);
    }
  }, [summary?.projectRoot]);

  useEffect(() => {
    routeRef.current = route;
  }, [route]);

  useEffect(() => {
    let cancelled = false;
    desktopClient
      .getAppSettings()
      .then((settings) => {
        if (cancelled) return;
        if (!userChangedThemeRef.current) {
          const resolved: ThemeMode = settings.themeMode ?? "dark";
          setThemeMode(resolved);
          window.dispatchEvent(new CustomEvent("avw-theme-change", { detail: { themeMode: resolved } }));
        }
        if (!userChangedLocaleRef.current) {
          const resolvedLocale: LocaleMode = settings.localeMode ?? "system";
          setLocaleMode(resolvedLocale);
        }
      })
      .catch(() => {
        if (!cancelled && !userChangedLocaleRef.current) {
          setLocaleMode(getLocaleMode());
        }
      });
    const onThemeEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ themeMode?: ThemeMode; localeMode?: LocaleMode }>).detail;
      if (detail?.themeMode) {
        userChangedThemeRef.current = true;
        setThemeMode(detail.themeMode);
      }
      if (detail?.localeMode) {
        userChangedLocaleRef.current = true;
        setLocaleMode(detail.localeMode);
      }
    };
    window.addEventListener("avw-theme-change", onThemeEvent);
    window.addEventListener(LOCALE_CHANGE_EVENT, onThemeEvent);
    window.addEventListener("avw-settings-updated", onThemeEvent);
    return () => {
      cancelled = true;
      window.removeEventListener("avw-theme-change", onThemeEvent);
      window.removeEventListener(LOCALE_CHANGE_EVENT, onThemeEvent);
      window.removeEventListener("avw-settings-updated", onThemeEvent);
    };
  }, []);

  useEffect(() => {
    if (themeMode === null) return;
    return bindThemeListener(themeMode);
  }, [themeMode]);

  useEffect(() => {
    if (localeMode === null) return;
    return bindLocaleListener(localeMode);
  }, [localeMode]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposing(event)) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === ",") {
        const openDialogs = document.querySelectorAll("dialog[open], [role='dialog'][aria-modal='true']");
        if (routeRef.current.name === "app-settings") {
          if (openDialogs.length > 1) return;
          event.preventDefault();
          if (settingsCloseHandlerRef.current) {
            settingsCloseHandlerRef.current();
          } else {
            const back = backgroundRoute.current;
            navigate(back.name, back.params, { skipGuards: true });
          }
        } else {
          if (openDialogs.length > 0) return;
          event.preventDefault();
          navigate("app-settings", {}, { skipGuards: true });
        }
        return;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(
    () =>
      onRouteChange((resolved) => {
        const next = canonicalRoute(resolved);
        if (!isOverlayRoute(routeRef.current.name)) {
          backgroundRoute.current = routeRef.current;
        }
        routeRef.current = next;
        setRoute(next);
      }),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const onProjectConfigUpdated = (): void => {
      const expectedRoot = getOpenSummary()?.projectRoot;
      if (!expectedRoot) return;
      desktopClient
        .refreshProject()
        .then((data) => {
          if (cancelled) return;
          if (getOpenSummary()?.projectRoot === expectedRoot && data.projectRoot === expectedRoot) {
            setOpenSummary(data);
          }
        })
        .catch(() => undefined);
    };
    window.addEventListener("avw:project-config-updated", onProjectConfigUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener("avw:project-config-updated", onProjectConfigUpdated);
    };
  }, []);

  // 模块 2D：顶层唯一一次订阅项目文件外部变更事件（校验当前打开项目 → 刷新壳层角标与项目摘要 → 主世界广播给各活跃页）。
  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.desktop : undefined;
    if (!bridge?.onProjectFilesChanged) return;
    let cancelled = false;
    let refreshInFlight = false;
    let refreshQueued = false;
    const normalizeRoot = (value: string): string => {
      const trimmed = value.replace(/[\\/]+$/u, "");
      return trimmed.includes("\\") || /^[A-Za-z]:/u.test(trimmed)
        ? trimmed.replace(/\\/gu, "/").toLowerCase()
        : trimmed;
    };
    const triggerSummaryRefresh = (): void => {
      if (typeof desktopClient.refreshProject !== "function") return;
      if (refreshInFlight) {
        refreshQueued = true;
        return;
      }
      const expectedRoot = getOpenSummary()?.projectRoot;
      if (!expectedRoot) return;
      refreshInFlight = true;
      refreshQueued = false;
      Promise.resolve(desktopClient.refreshProject())
        .then((data) => {
          if (cancelled || !data || typeof data.projectRoot !== "string") return;
          const latestRoot = getOpenSummary()?.projectRoot;
          if (
            latestRoot &&
            normalizeRoot(latestRoot) === normalizeRoot(expectedRoot) &&
            normalizeRoot(data.projectRoot) === normalizeRoot(expectedRoot)
          ) {
            setOpenSummary(data);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          refreshInFlight = false;
          if (!cancelled && refreshQueued) {
            refreshQueued = false;
            triggerSummaryRefresh();
          }
        });
    };
    const unsubscribe = bridge.onProjectFilesChanged((event) => {
      const currentRoot = getOpenSummary()?.projectRoot;
      if (!currentRoot || !event?.projectRoot) return;
      if (normalizeRoot(currentRoot) !== normalizeRoot(event.projectRoot)) return;
      refreshShellStatus();
      if (
        Array.isArray(event.categories) &&
        (event.categories.includes("content") || event.categories.includes("config"))
      ) {
        triggerSummaryRefresh();
      }
      window.dispatchEvent(new CustomEvent<ProjectFilesChangedEvent>("avw:project-files-changed", { detail: event }));
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (summary !== null || route.name === "open" || route.name === "app-settings") return;
    let cancelled = false;
    setRestoreError(null);
    desktopClient
      .refreshProject()
      .then((data) => {
        if (!cancelled) {
          setRestoreError(null);
          setOpenSummary(data);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.code === "not-open") navigate("open");
        else setRestoreError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [summary, route.name, restoreAttempt]);

  useEffect(() => {
    const shot = route.params.shot;
    if (
      summary &&
      shot &&
      summary.scenes.some((scene) => scene.groups.some((group) => group.shots.some((item) => item.shotId === shot)))
    ) {
      rememberWorkspaceShot(summary.projectRoot, shot);
    }
  }, [route.params.shot, summary]);

  const settingsOpen = route.name === "app-settings";
  const projectConfigOpen = route.name === "project-config";
  const underlying = settingsOpen || projectConfigOpen ? backgroundRoute.current : route;
  const closeOverlay = (): void => {
    const back = backgroundRoute.current;
    navigate(back.name, back.params, { skipGuards: true });
  };

  const documentSource = loadDocuments === undefined ? {} : { loadDocuments };
  let appSurface: ReactNode;
  if (underlying.name === "open") {
    appSurface = (
      <OpenProjectShell>
        <OpenProjectPage {...(underlying.params.action ? { initialAction: underlying.params.action } : {})} />
      </OpenProjectShell>
    );
  } else if (summary === null) {
    appSurface = (
      <OpenProjectShell>
        <div className="flex flex-col items-center justify-center gap-3 p-8 text-center" data-testid="project-restore-state">
          <p className="document-empty m-0" role={restoreError ? "alert" : "status"}>
            {restoreError ? `恢复失败：${restoreError}` : "正在恢复项目…"}
          </p>
          {restoreError !== null && (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                className="settings-btn settings-btn--primary inline-flex items-center gap-1.5"
                data-testid="restore-project-retry"
                onClick={() => {
                  setRestoreError(null);
                  setRestoreAttempt((attempt) => attempt + 1);
                }}
              >
                <RotateCcw aria-hidden size={14} />
                <span>重试</span>
              </button>
              <button
                type="button"
                className="settings-btn inline-flex items-center gap-1.5"
                data-testid="restore-project-home"
                onClick={() => navigate("open")}
              >
                <Home aria-hidden size={14} />
                <span>回主页</span>
              </button>
            </div>
          )}
        </div>
      </OpenProjectShell>
    );
  } else {
    let page: ReactNode;
    if (underlying.name === "overview") page = <OverviewPage />;
    else if (underlying.name === "review") page = <ReviewPage />;
    else if (underlying.name === "library") page = <LibraryPage />;
    else if (underlying.name === "generation") page = <GenerationPage />;
    else if (underlying.name === "production") page = <SequencePage params={underlying.params} {...documentSource} />;
    else if (isStepRoute(underlying.name)) {
      page = <StepPage key={underlying.name} step={underlying.name} params={underlying.params} {...documentSource} />;
    }
    appSurface = (
      <ProjectShell
        key={summary.projectRoot}
        current={underlying.name}
        projectConfigOpen={projectConfigOpen}
        settingsOpen={settingsOpen}
        {...(underlying.params.view ? { view: underlying.params.view } : {})}
      >
        {page !== undefined && <Suspense fallback={routeSuspenseFallback}>{page}</Suspense>}
      </ProjectShell>
    );
  }

  const goHomeFromCrash = (): void => {
    navigate("open", {}, { skipGuards: true });
  };
  const surfaceResetKey = `${underlying.name}:${summary?.projectRoot ?? ""}`;

  // 固定子节点槽位：弹窗挂载/卸载不会导致底层工作区重新挂载。
  return (
    <LocaleBridge>
      <ErrorBoundary resetKey={surfaceResetKey} onGoHome={goHomeFromCrash}>
        {appSurface}
      </ErrorBoundary>
      <GenerationExtensionHost projectRoot={summary?.projectRoot ?? null} />
      {settingsOpen && (
        <ErrorBoundary overlay homeLabel="关闭" resetKey="app-settings" onGoHome={closeOverlay}>
          <Suspense fallback={null}>
            <SettingsPage
              onClose={closeOverlay}
              registerCloseHandler={(handler) => {
                settingsCloseHandlerRef.current = handler;
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {projectConfigOpen && summary !== null && (
        <ErrorBoundary overlay homeLabel="关闭" resetKey={`project-config:${summary.projectRoot}`} onGoHome={closeOverlay}>
          <Suspense fallback={null}>
            <ProjectConfigModal
              key={summary.projectRoot}
              onClose={closeOverlay}
              {...(route.params.tab !== undefined ? { initialTab: route.params.tab } : {})}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      <div id={AVW_MODAL_ROOT_ID} data-avw-modal-root="" />
    </LocaleBridge>
  );
}
