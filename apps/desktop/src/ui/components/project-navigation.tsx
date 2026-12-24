// 暗房青蓝四区桌面壳层：
// - 38px 顶栏（回到主页 / 项目位置 / 项目下拉切换 / 项目配置快捷按钮 / 面包屑 / 未保存红点 / 后台生成胶囊 / AI 自动生成警示标 / 最近项目 / 全局唯一 AI 助手开关）
// - 50px 纯图标左侧导航轨（工作流 → 分隔线 → 项目总览 → 集中审核(计数徽标) → 生成任务(状态点) → 素材库 → 项目配置 → 底部主题切换 + 应用设置）
// - 40px L 形底部 7 步工作流步骤条（真实完成态青色点亮，第 6 步为成片制作与导出，第 7 步为发布物料）
import {
  ChevronDown,
  Clapperboard,
  ClipboardCheck,
  Clock3,
  Compass,
  Film,
  Folder,
  FolderOpen,
  Home,
  Image as ImageIcon,
  Images,
  Languages,
  LayoutDashboard,
  ListChecks,
  Moon,
  Palette,
  Send,
  Settings,
  SlidersHorizontal,
  Sun,
  Video,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { ApiError, desktopClient } from "../lib/api-client.js";
import { getDesktopBridge } from "../lib/desktop.js";
import { errorGuidance } from "../lib/error-guidance.js";
import { getEffectiveLocale, setLocaleMode, useLocale, type ResolvedLocale } from "../lib/i18n.js";
import { hasUnsavedChanges, subscribeUnsavedChanges } from "../lib/hot-exit-stash.js";
import { hasOpenModalDialog, isImeComposing } from "../lib/keyboard-guards.js";
import { formatOpenedAt, getRecentProjects, subscribeRecentProjects } from "../lib/recent-projects.js";
import { isStepRoute, navigate, requestWorkspaceNavigation, routeHref, type ProjectRoute, type StepRoute } from "../lib/router.js";
import { getOpenSummary, setOpenSummary, subscribeOpenSummary } from "../lib/session-store.js";
import { EMPTY_SHELL_STATUS, useShellStatus, type ShellStatusSnapshot } from "../lib/shell-status.js";
import { applyDocumentTheme, type ThemeMode } from "../lib/theme.js";
import { cn } from "../lib/utils.js";
import { CompletionReceipts } from "./completion-receipts.js";
import { SelectionProtection } from "./workspace/selection-protection.js";
import { useWorkspaceShot } from "./workspace/workspace-selection.js";

/** 左侧纯图标项目级导航（已彻底移除重复的「成片预演与交付」「交付」侧栏入口）。 */
interface SideLink {
  route: Exclude<ProjectRoute, StepRoute | "app-settings" | "project-config">;
  label: string;
  icon: LucideIcon;
}

const projectLinks: readonly SideLink[] = [
  { route: "overview", label: "项目总览", icon: LayoutDashboard },
  { route: "review", label: "集中审核", icon: ClipboardCheck },
  { route: "generation", label: "暗房选片", icon: ListChecks },
  { route: "library", label: "素材库", icon: Images },
];

/** 底部严格 7 步工作流步骤条（仅图标，全称走 aria-label / title / data-tip）。 */
export const stepLinks: ReadonlyArray<{ route: StepRoute; label: string; icon: LucideIcon }> = [
  { route: "planning", label: "策划与剧本", icon: Compass },
  { route: "settings", label: "世界设定", icon: Palette },
  { route: "storyboard", label: "分镜与镜头", icon: Clapperboard },
  { route: "images", label: "关键帧生成", icon: ImageIcon },
  { route: "videos", label: "视频生成", icon: Video },
  { route: "production", label: "成片制作与导出", icon: Film },
  { route: "publish", label: "发布物料", icon: Send },
];

/** 顶栏面包屑页面名映射。 */
export const pageTitles: Record<ProjectRoute, string> = {
  overview: "项目总览",
  review: "集中审核",
  library: "素材库",
  generation: "暗房选片",
  planning: "策划与剧本",
  settings: "世界设定",
  storyboard: "分镜与镜头",
  images: "关键帧生成",
  videos: "视频生成",
  production: "成片制作与导出",
  publish: "发布物料",
  "project-config": "项目配置",
  "app-settings": "应用设置",
};

/** 「工作流」入口回到最近访问的步骤；按项目根追踪，切项目重新挂载时重置回 planning。 */
let lastWorkflowStep: StepRoute = "planning";
let lastWorkflowProjectRoot: string | null = null;

/** 测试隔离用：重置壳层最近访问的工作流步骤记忆。 */
export function resetNavigationMemory(): void {
  lastWorkflowStep = "planning";
  lastWorkflowProjectRoot = null;
}

function readDocumentEffectiveTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function useThemeToggle(): { effectiveTheme: "dark" | "light"; toggleTheme: () => void } {
  const [effectiveTheme, setEffectiveTheme] = useState<"dark" | "light">(readDocumentEffectiveTheme);

  useEffect(() => {
    const sync = (): void => {
      setEffectiveTheme(readDocumentEffectiveTheme());
    };
    sync();
    const onThemeEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ themeMode?: ThemeMode }>).detail;
      if (detail?.themeMode === "light" || detail?.themeMode === "dark") {
        setEffectiveTheme(detail.themeMode);
      } else {
        sync();
      }
    };
    window.addEventListener("avw-theme-change", onThemeEvent);
    window.addEventListener("avw-settings-updated", onThemeEvent);
    const observer =
      typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        ? new MutationObserver(sync)
        : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      window.removeEventListener("avw-theme-change", onThemeEvent);
      window.removeEventListener("avw-settings-updated", onThemeEvent);
      observer?.disconnect();
    };
  }, []);

  const toggleTheme = (): void => {
    const currentEffective = readDocumentEffectiveTheme();
    const next: "dark" | "light" = currentEffective === "dark" ? "light" : "dark";
    applyDocumentTheme(next);
    setEffectiveTheme(next);
    window.dispatchEvent(new CustomEvent("avw-theme-change", { detail: { themeMode: next } }));
    window.dispatchEvent(new CustomEvent("avw-theme-save-error", { detail: { message: null } }));
    if (typeof window !== "undefined" && window.desktop !== undefined) {
      void desktopClient.saveAppSettings({ themeMode: next }).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        window.dispatchEvent(
          new CustomEvent("avw-theme-save-error", {
            detail: { message: `主题设置未保存（下次启动可能恢复）：${detail}` },
          }),
        );
      });
    }
  };

  return { effectiveTheme, toggleTheme };
}

function useLocaleToggle(): { effectiveLocale: ResolvedLocale; toggleLocale: () => void } {
  const effectiveLocale = useLocale();

  const toggleLocale = (): void => {
    const currentEffective = getEffectiveLocale();
    const next: "zh-CN" | "en" = currentEffective === "en" ? "zh-CN" : "en";
    setLocaleMode(next);
    window.dispatchEvent(new CustomEvent("avw-theme-save-error", { detail: { message: null } }));
    if (typeof window !== "undefined" && window.desktop !== undefined) {
      void desktopClient.saveAppSettings({ localeMode: next }).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        window.dispatchEvent(
          new CustomEvent("avw-theme-save-error", {
            detail: { message: `语言设置未保存（下次启动可能恢复）：${detail}` },
          }),
        );
      });
    }
  };

  return { effectiveLocale, toggleLocale };
}

/** 左侧纯图标导航轨 + 底部 L 形 7 步工作流条。 */
export function ProjectNavigation({
  current,
  projectConfigOpen = false,
  settingsOpen = false,
  status = EMPTY_SHELL_STATUS,
}: {
  current: ProjectRoute;
  view?: "preview" | "delivery";
  projectConfigOpen?: boolean;
  settingsOpen?: boolean;
  status?: ShellStatusSnapshot;
}) {
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  const projectRoot = summary?.projectRoot ?? null;
  const shot = useWorkspaceShot(projectRoot ?? "__no-project__");
  const { effectiveTheme, toggleTheme } = useThemeToggle();
  const { effectiveLocale, toggleLocale } = useLocaleToggle();

  const overlayOpen = projectConfigOpen || settingsOpen;
  const workflowActive = isStepRoute(current) && !overlayOpen;
  const rememberedStep: StepRoute = lastWorkflowProjectRoot === projectRoot ? lastWorkflowStep : "planning";
  const workflowTarget: StepRoute = isStepRoute(current) ? current : rememberedStep;
  useEffect(() => {
    if (isStepRoute(current)) {
      lastWorkflowStep = current;
      lastWorkflowProjectRoot = projectRoot;
    } else if (lastWorkflowProjectRoot !== projectRoot) {
      lastWorkflowStep = "planning";
      lastWorkflowProjectRoot = projectRoot;
    }
  }, [current, projectRoot]);

  const configActive = projectConfigOpen || current === "project-config";
  const settingsActive = settingsOpen || current === "app-settings";

  const withShot = (route: ProjectRoute) =>
    shot && ["storyboard", "images", "videos", "production", "review"].includes(route) ? { shot } : {};

  return (
    <>
      <nav aria-label="项目导航" className="app-sidebar" data-testid="project-sidebar">
        <a
          href={routeHref(workflowTarget, withShot(workflowTarget))}
          aria-label="工作流"
          title="工作流"
          aria-current={workflowActive ? "true" : undefined}
          data-active={workflowActive ? "true" : "false"}
          data-nav="workflow"
          className="app-sidebar__link app-sidebar__link--workflow"
        >
          <Workflow aria-hidden size={18} strokeWidth={1.65} />
        </a>

        <span className="app-sidebar__rule" aria-hidden />

        {projectLinks.map((item) => {
          const Icon = item.icon;
          const isCurrent = item.route === current && !overlayOpen;
          const showReviewBadge = item.route === "review" && status.pendingReviewCount > 0;
          const showGenDot = item.route === "generation" && (status.activeTaskCount > 0 || status.failedTaskCount > 0);
          const genIsError = status.activeTaskCount === 0 && status.failedTaskCount > 0;
          return (
            <a
              key={item.route}
              href={routeHref(item.route, withShot(item.route))}
              aria-label={item.label}
              title={item.label}
              aria-current={isCurrent ? "page" : undefined}
              data-active={isCurrent ? "true" : "false"}
              data-nav={item.route}
              className="app-sidebar__link"
            >
              <Icon aria-hidden size={18} strokeWidth={1.65} />
              {showReviewBadge && (
                <span className="app-sidebar__badge" data-testid="sidebar-review-badge">
                  {status.pendingReviewCount}
                </span>
              )}
              {showGenDot && (
                <span
                  className={cn("app-sidebar__badge app-sidebar__badge--dot", genIsError && "app-sidebar__badge--error")}
                  data-testid="sidebar-gen-badge"
                  data-tone={genIsError ? "error" : "running"}
                  aria-hidden
                />
              )}
            </a>
          );
        })}

        <button
          type="button"
          className="app-sidebar__link"
          data-testid="sidebar-project-config"
          data-nav="project-config"
          aria-label="项目配置"
          title="项目配置"
          aria-current={configActive ? "page" : undefined}
          data-active={configActive ? "true" : "false"}
          onClick={() => navigate("project-config", { tab: "specs" })}
        >
          <SlidersHorizontal aria-hidden size={18} strokeWidth={1.65} />
        </button>

        <div className="app-sidebar__footer">
          <button
            type="button"
            className="app-sidebar__link"
            data-testid="sidebar-locale-toggle"
            aria-label={effectiveLocale === "en" ? "Switch to Simplified Chinese" : "切换为英文界面"}
            title={effectiveLocale === "en" ? "Switch to Simplified Chinese (简体中文)" : "切换为英文界面 (English)"}
            onClick={toggleLocale}
          >
            <Languages aria-hidden size={18} strokeWidth={1.65} />
          </button>

          <button
            type="button"
            className="app-sidebar__link"
            data-testid="sidebar-theme-toggle"
            aria-label="切换深色与浅色主题"
            title={effectiveTheme === "dark" ? "切换为浅色主题" : "切换为深色主题"}
            onClick={toggleTheme}
          >
            {effectiveTheme === "dark" ? (
              <Sun aria-hidden size={18} strokeWidth={1.65} />
            ) : (
              <Moon aria-hidden size={18} strokeWidth={1.65} />
            )}
          </button>

          <a
            href={routeHref("app-settings")}
            className="app-sidebar__link app-sidebar__link--settings"
            aria-label="应用设置"
            title="应用设置"
            aria-current={settingsActive ? "page" : undefined}
            data-active={settingsActive ? "true" : "false"}
            data-testid="sidebar-settings"
            data-nav="app-settings"
          >
            <Settings aria-hidden size={18} strokeWidth={1.65} />
          </a>
        </div>
      </nav>

      <nav aria-label="工作流步骤" className="app-stepbar" data-testid="workflow-stepbar">
        <span className="app-stepbar__rail" aria-hidden />
        <div className="app-stepbar__body">
          <div className="app-stepbar__items">
            {stepLinks.map((item) => {
              const Icon = item.icon;
              const active = current === item.route && !overlayOpen;
              const info = status.stepProgress[item.route];
              const progress = active ? "current" : info.state;
              return (
                <a
                  key={item.route}
                  href={routeHref(item.route, withShot(item.route))}
                  aria-label={item.label}
                  title={info.tooltip}
                  data-tip={info.tooltip}
                  aria-current={active ? "page" : undefined}
                  className="app-stepbar__link"
                  data-step={item.route}
                  data-progress={progress}
                >
                  <span className="app-stepbar__node">
                    <Icon aria-hidden size={14} strokeWidth={1.7} />
                  </span>
                </a>
              );
            })}
          </div>
        </div>
      </nav>
    </>
  );
}

/** 38px 顶部标题栏。 */
function AppTitlebar({
  current,
  projectConfigOpen = false,
  status = EMPTY_SHELL_STATUS,
}: {
  current?: ProjectRoute;
  projectConfigOpen?: boolean;
  status?: ShellStatusSnapshot;
}) {
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  const recent = useSyncExternalStore(subscribeRecentProjects, getRecentProjects);
  const hasUnsaved = useSyncExternalStore(subscribeUnsavedChanges, hasUnsavedChanges);
  const { effectiveTheme, toggleTheme } = useThemeToggle();
  const { effectiveLocale, toggleLocale } = useLocaleToggle();

  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [recentMenuOpen, setRecentMenuOpen] = useState(false);
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [revealError, setRevealError] = useState<string | null>(null);
  const [themeSaveError, setThemeSaveError] = useState<string | null>(null);
  const projectMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const recentMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const quickOpenSeqRef = useRef(0);
  const openingRef = useRef(false);
  const canReveal = typeof window !== "undefined" && typeof window.desktop?.revealProject === "function";

  useEffect(() => {
    mountedRef.current = true;
    const onThemeSaveError = (event: Event): void => {
      const detail = (event as CustomEvent<{ message?: string | null }>).detail;
      if (mountedRef.current) setThemeSaveError(detail?.message ?? null);
    };
    window.addEventListener("avw-theme-save-error", onThemeSaveError);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("avw-theme-save-error", onThemeSaveError);
    };
  }, []);

  useEffect(() => {
    if (!projectMenuOpen && !recentMenuOpen) return;
    const closeOnOutside = (event: PointerEvent): void => {
      const target = event.target instanceof Element ? event.target : null;
      if (projectMenuOpen && !target?.closest(".app-titlebar__project-wrap")) {
        setProjectMenuOpen(false);
      }
      if (recentMenuOpen && !target?.closest(".app-titlebar__recent")) {
        setRecentMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event) || hasOpenModalDialog()) return;
      if (projectMenuOpen) {
        setProjectMenuOpen(false);
        projectMenuBtnRef.current?.focus();
      }
      if (recentMenuOpen) {
        setRecentMenuOpen(false);
        recentMenuBtnRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", closeOnOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [projectMenuOpen, recentMenuOpen]);

  useEffect(() => {
    if (revealError === null) return;
    const timer = setTimeout(() => setRevealError(null), 4000);
    return () => clearTimeout(timer);
  }, [revealError]);

  useEffect(() => {
    if (quickError === null) return;
    const timer = setTimeout(() => setQuickError(null), 5000);
    return () => clearTimeout(timer);
  }, [quickError]);

  useEffect(() => {
    setQuickError(null);
  }, [current, summary?.projectRoot]);

  const formatNavigationError = (error: unknown): string => {
    if (error instanceof ApiError) {
      const guidance = errorGuidance(error.code);
      return error.message ? `${guidance.title}：${error.message}` : `${guidance.title}：${guidance.advice}`;
    }
    return error instanceof Error ? error.message : String(error);
  };

  const quickOpen = (projectRoot: string): void => {
    if (openingRef.current || openingPath !== null) return;
    if (summary?.projectRoot === projectRoot) {
      setProjectMenuOpen(false);
      setRecentMenuOpen(false);
      setQuickError(null);
      return;
    }
    setQuickError(null);
    const immediate = requestWorkspaceNavigation(() => {
      const seq = ++quickOpenSeqRef.current;
      openingRef.current = true;
      setOpeningPath(projectRoot);
      void (async () => {
        try {
          const opened = await desktopClient.openProject(projectRoot);
          if (!mountedRef.current || seq !== quickOpenSeqRef.current) return;
          setProjectMenuOpen(false);
          setRecentMenuOpen(false);
          // 先同步切路由至 overview，再提交新项目摘要并复位工作流步骤记忆，避免旧项目步骤在帧间回写新项目。
          lastWorkflowStep = "planning";
          lastWorkflowProjectRoot = opened.projectRoot;
          navigate("overview", {}, { skipGuards: true });
          setOpenSummary(opened);
        } catch (error: unknown) {
          if (!mountedRef.current || seq !== quickOpenSeqRef.current) return;
          setQuickError(formatNavigationError(error));
        } finally {
          if (seq === quickOpenSeqRef.current) {
            openingRef.current = false;
            if (mountedRef.current) {
              setOpeningPath(null);
            }
          }
        }
      })();
    });
    if (!immediate) {
      setProjectMenuOpen(false);
      setRecentMenuOpen(false);
    }
  };

  const revealProject = async (): Promise<void> => {
    setRevealError(null);
    try {
      const revealed = await getDesktopBridge().revealProject();
      if (!mountedRef.current) return;
      if (!revealed) setRevealError("无法打开目录：项目未打开或文件夹已移动");
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setRevealError(formatNavigationError(error));
    }
  };

  const recentTopFive = recent.slice(0, 5);

  return (
    <header className="app-titlebar" data-testid="app-titlebar">
      <button
        type="button"
        className="app-titlebar__brand app-titlebar__brand-btn"
        data-testid="titlebar-home"
        aria-label="回到主页"
        title="回到主页"
        onClick={() => navigate("open")}
      >
        <Home aria-hidden size={14} strokeWidth={1.8} />
      </button>

      <div className="app-titlebar__crumb">
        {summary !== null && canReveal && current !== undefined && (
          <button
            type="button"
            className="app-titlebar__action app-titlebar__locate"
            aria-label="项目位置"
            title={`打开目录：${summary.projectRoot}`}
            data-testid="reveal-project"
            onClick={() => void revealProject()}
          >
            <Folder aria-hidden size={15} strokeWidth={1.6} />
          </button>
        )}

        {current !== undefined ? (
          <>
            <div className="app-titlebar__project-wrap">
              <button
                ref={projectMenuBtnRef}
                type="button"
                className="app-titlebar__project-btn"
                data-testid="titlebar-project-menu-trigger"
                aria-label="切换项目"
                title="切换项目"
                aria-haspopup="menu"
                aria-expanded={projectMenuOpen}
                onClick={() => {
                  setProjectMenuOpen((value) => !value);
                  setRecentMenuOpen(false);
                  setQuickError(null);
                }}
              >
                <span className="app-titlebar__project">{summary?.projectName ?? "未打开项目"}</span>
                <ChevronDown aria-hidden size={12} strokeWidth={1.7} className="app-titlebar__caret" />
              </button>

              {projectMenuOpen && (
                <div
                  className="app-project-menu"
                  role="menu"
                  aria-label="切换项目菜单"
                  data-testid="titlebar-project-menu"
                >
                  <div className="app-menu-label">当前项目</div>
                  <div className="app-menu-item app-menu-item--static" aria-current="true">
                    <span className="truncate font-medium">{summary?.projectName ?? "未打开项目"}</span>
                    {!summary && <span className="app-menu-item__meta">未打开</span>}
                  </div>

                  {summary !== null && (
                    <button
                      type="button"
                      role="menuitem"
                      className="app-menu-item"
                      data-testid="project-menu-config"
                      onClick={() => {
                        setProjectMenuOpen(false);
                        navigate("project-config", { tab: "specs" });
                      }}
                    >
                      <span>项目配置</span>
                      <span className="app-menu-item__meta">规格 · 风格 · 模型</span>
                    </button>
                  )}

                  {recentTopFive.length > 0 && (
                    <>
                      <div className="app-menu-label">最近项目</div>
                      {recentTopFive.map((item) => {
                        const isCur = summary?.projectRoot === item.projectRoot;
                        return (
                          <button
                            key={item.projectRoot}
                            type="button"
                            role="menuitem"
                            className="app-menu-item"
                            disabled={openingPath !== null}
                            onClick={() => void quickOpen(item.projectRoot)}
                          >
                            <span className="truncate">
                              {openingPath === item.projectRoot ? "打开中…" : item.projectName}
                            </span>
                            <span className="app-menu-item__meta">
                              {isCur ? "当前" : formatOpenedAt(item.openedAt)}
                            </span>
                          </button>
                        );
                      })}
                    </>
                  )}

                  <div className="app-menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="app-menu-item"
                    data-testid="project-menu-open"
                    onClick={() => {
                      setProjectMenuOpen(false);
                      navigate("open");
                    }}
                  >
                    <span>打开项目</span>
                    <span className="app-menu-item__meta">起始页</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="app-menu-item"
                    data-testid="project-menu-new"
                    onClick={() => {
                      setProjectMenuOpen(false);
                      navigate("open", { action: "new" });
                    }}
                  >
                    <span>新建项目</span>
                  </button>
                  {quickError !== null && (
                    <p className="app-recent-menu__error" role="alert">
                      {quickError}
                    </p>
                  )}
                </div>
              )}
            </div>

            {summary !== null && (
              <button
                type="button"
                className="app-titlebar__config-btn"
                data-testid="titlebar-project-config"
                aria-label="项目配置"
                title="项目配置"
                aria-expanded={projectConfigOpen || current === "project-config"}
                onClick={() => navigate("project-config", { tab: "specs" })}
              >
                <SlidersHorizontal aria-hidden size={13} strokeWidth={1.65} />
                <span>项目配置</span>
              </button>
            )}

            <span className="app-titlebar__slash" aria-hidden>/</span>
            <span className="app-titlebar__page">{pageTitles[current]}</span>
          </>
        ) : (
          <span className="app-titlebar__project">CraneFilm</span>
        )}

        {hasUnsaved && (
          <span
            className="app-titlebar__unsaved-dot"
            data-testid="unsaved-dot"
            aria-label="有未保存改动"
            title="未保存改动"
          />
        )}
      </div>

      <div className="app-titlebar__actions">
        {current !== undefined && status.genPillText !== null && (
          <a
            id="titlebar-gen-pill"
            data-testid="titlebar-gen-pill"
            href={routeHref("generation")}
            className={cn("gen-pill", status.genPillTone === "error" && "gen-pill--error")}
            aria-label={status.genPillText}
            title={status.genPillText}
          >
            <span className="gen-pulse" aria-hidden />
            <span>{status.genPillText}</span>
          </a>
        )}

        {current !== undefined && recent.length > 0 && (
          <div className="app-titlebar__recent">
            <button
              ref={recentMenuBtnRef}
              type="button"
              className="app-titlebar__action"
              aria-label="最近项目"
              title="最近项目"
              aria-haspopup="menu"
              aria-expanded={recentMenuOpen}
              data-recent-menu={recentMenuOpen ? "open" : "closed"}
              onClick={() => {
                setRecentMenuOpen((value) => !value);
                setProjectMenuOpen(false);
                setQuickError(null);
              }}
            >
              <Clock3 aria-hidden size={15} strokeWidth={1.6} />
            </button>
            {recentMenuOpen && (
              <div
                className="app-recent-menu"
                role="menu"
                aria-label="最近打开的项目"
                data-testid="recent-projects-menu"
              >
                <p className="app-recent-menu__head">
                  最近项目
                </p>
                <ul className="app-recent-menu__list">
                  {recent.map((item) => (
                    <li key={item.projectRoot}>
                      <button
                        type="button"
                        role="menuitem"
                        className="app-recent-menu__item"
                        data-testid="recent-project-menu-item"
                        data-project-root={item.projectRoot}
                        aria-label={`快速打开 ${item.projectName}`}
                        title={item.projectRoot}
                        disabled={openingPath !== null}
                        onClick={() => void quickOpen(item.projectRoot)}
                      >
                        <FolderOpen aria-hidden size={15} strokeWidth={1.7} />
                        <span className="app-recent-menu__meta">
                          <span className="app-recent-menu__name">
                            {openingPath === item.projectRoot ? "打开中…" : item.projectName}
                          </span>
                          <span className="app-recent-menu__path">{item.projectRoot}</span>
                        </span>
                        <span className="app-recent-menu__time">{formatOpenedAt(item.openedAt)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                <a
                  className="app-recent-menu__more"
                  href={routeHref("open")}
                  onClick={() => setRecentMenuOpen(false)}
                >
                  打开其他…
                </a>
                {quickError !== null && (
                  <p className="app-recent-menu__error" role="alert">
                    {quickError}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {current === undefined && (
          <>
            <button
              type="button"
              className="app-titlebar__action"
              data-testid="titlebar-locale-toggle"
              aria-label={effectiveLocale === "en" ? "Switch to Simplified Chinese" : "切换为英文界面"}
              title={effectiveLocale === "en" ? "Switch to Simplified Chinese (简体中文)" : "切换为英文界面 (English)"}
              onClick={toggleLocale}
            >
              <Languages aria-hidden size={15} strokeWidth={1.6} />
            </button>
            <button
              type="button"
              className="app-titlebar__action"
              data-testid="titlebar-theme-toggle"
              aria-label="切换深色与浅色主题"
              title={effectiveTheme === "dark" ? "切换为浅色主题" : "切换为深色主题"}
              onClick={toggleTheme}
            >
              {effectiveTheme === "dark" ? (
                <Sun aria-hidden size={15} strokeWidth={1.6} />
              ) : (
                <Moon aria-hidden size={15} strokeWidth={1.6} />
              )}
            </button>
            <a
              href={routeHref("app-settings")}
              className="app-titlebar__action"
              aria-label="应用设置"
              title="应用设置"
              data-testid="titlebar-settings"
            >
              <Settings aria-hidden size={15} strokeWidth={1.6} />
            </a>
          </>
        )}

        {(revealError !== null || themeSaveError !== null || (quickError !== null && !projectMenuOpen && !recentMenuOpen)) && (
          <div className="app-titlebar__error" role="alert" data-testid="titlebar-error">
            <span>{revealError ?? themeSaveError ?? quickError}</span>
            <button
              type="button"
              className="app-titlebar__error-close"
              aria-label="关闭提示"
              data-testid="titlebar-error-close"
              onClick={() => {
                setRevealError(null);
                setThemeSaveError(null);
                setQuickError(null);
              }}
            >
              <X aria-hidden size={12} />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

/** 全局唯一桌面项目壳层：顶栏 + 左侧导航轨 + 底部 7 步条 + 内嵌主工作区与全局独立右侧 AI 助手。 */
export function ProjectShell({
  current,
  view,
  projectConfigOpen = false,
  settingsOpen = false,
  children,
}: {
  current: ProjectRoute;
  view?: "preview" | "delivery";
  projectConfigOpen?: boolean;
  settingsOpen?: boolean;
  children: ReactNode;
}) {
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  const status = useShellStatus(summary?.projectRoot ?? null, current);

  return (
    <div className="app-shell" data-testid="project-shell" data-route={current}>
      <AppTitlebar current={current} projectConfigOpen={projectConfigOpen} status={status} />
      <div className="app-nav-layer" data-testid="project-navigation">
        <ProjectNavigation
          current={current}
          projectConfigOpen={projectConfigOpen}
          settingsOpen={settingsOpen}
          status={status}
          {...(view ? { view } : {})}
        />
      </div>
      <div className="app-main-grid" data-testid="app-main-grid">
        <main className="app-surface" data-testid="project-shell-page">
          <CompletionReceipts />
          <div className="app-surface__content">{children}</div>
        </main>
      </div>
      <SelectionProtection />
    </div>
  );
}

/** 开始页壳层：同高 38px 暗房顶栏 + 无侧栏/无步骤条主舞台。 */
export function OpenProjectShell({ current, children }: { current?: ProjectRoute; children: ReactNode }) {
  const status = useShellStatus(null, "open");
  return (
    <div className="app-shell app-shell--open" data-testid="project-shell" data-route="open">
      <AppTitlebar status={status} {...(current === undefined ? {} : { current })} />
      <main className="app-surface" data-testid="project-shell-page">
        {children}
      </main>
    </div>
  );
}
