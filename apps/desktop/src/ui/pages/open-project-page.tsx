// E1 界面 —— 开始页：非对称双栏无描边布局，主操作聚焦「新建作品」与一步直达「打开已有作品」。
// 失败一律用大白话展示（默认隐藏技术详情），保留看门狗与最近作品重定位能力。
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Code2,
  Cpu,
  FastForward,
  FileText,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  ImagePlus,
  Info,
  Layers,
  ListChecks,
  ListTree,
  Loader2,
  RefreshCw,
  Settings,
  Sparkles,
  Terminal,
  Upload,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";

import { CraneFilmLogo } from "../components/cranefilm-logo.js";
import { FocusTrapDialog } from "../components/focus-trap-dialog.js";
import { UserText } from "../components/user-text.js";
import { ApiError, desktopClient } from "../lib/api-client.js";
import { errorGuidance } from "../lib/error-guidance.js";
import { useLocale } from "../lib/i18n.js";
import { isImeComposing } from "../lib/keyboard-guards.js";
import { navigate } from "../lib/router.js";
import { forgetRecentProject, formatOpenedAt, getRecentProjects, relinkRecentProject, subscribeRecentProjects } from "../lib/recent-projects.js";
import { setOpenSummary } from "../lib/session-store.js";
import type { CreateProjectInput, Ide, KeyframeMode, RecentProjectCheckItem, StarterMode, WorkflowProfile } from "../lib/types.js";

/** 壳侧状态快照里界面关心的最小切片（完整形状留在壳侧，这里只读健康位）。 */
interface StatusSlice {
  health: { ok: boolean; error?: string } | null;
}

/** 打开或创建失败时的结构化错误视图（默认只向用户呈现人话标题与做法）。 */
interface OpenErrorView {
  code: string;
  title: string;
  message: string;
  advice: string;
}

function toErrorView(error: ApiError): OpenErrorView {
  const guidance = errorGuidance(error.code);
  return { code: error.code, title: guidance.title, message: error.message, advice: guidance.advice };
}

function formatShortPath(fullPath: string): string {
  const parts = fullPath.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return `…/${parts.slice(-2).join("/")}`;
}

type ProjectAction = "create" | "open";
const PROJECT_REQUEST_TIMEOUT_MS = 45_000;
const MAX_IMPORT_SCRIPT_BYTES = 5 * 1024 * 1024;

const ALLOWED_SCRIPT_EXTS = [".txt", ".md", ".markdown"] as const;
const ALLOWED_SCRIPT_MIMES: ReadonlySet<string> = new Set([
  "",
  "text/plain",
  "text/markdown",
  "text/x-markdown",
]);

async function readLocalScriptText(file: File): Promise<string> {
  const lowerName = file.name.trim().toLowerCase();
  const allowedExt = ALLOWED_SCRIPT_EXTS.some((ext) => lowerName.endsWith(ext));
  const mime = file.type.trim().toLowerCase();
  const allowedMime = ALLOWED_SCRIPT_MIMES.has(mime);
  if (!allowedExt || !allowedMime) {
    throw new Error("仅支持 .txt、.md、.markdown 文本文件");
  }
  if (file.size > MAX_IMPORT_SCRIPT_BYTES) {
    throw new Error("文件超过 5MB 上限");
  }
  const text =
    typeof file.text === "function"
      ? await file.text()
      : await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ""));
          reader.onerror = () => reject(new Error("无法读取文件，请确认编码为 UTF-8"));
          reader.readAsText(file, "utf-8");
        });
  if (text.includes("\0")) {
    throw new Error("仅支持 UTF-8 纯文本，不支持二进制文件");
  }
  return text;
}

const RECENT_STATUS_LABELS: Record<RecentProjectCheckItem["status"], string> = {
  ok: "可用",
  "project-not-found": "位置失效",
  "empty-directory": "空文件夹",
  "not-a-project": "非创作目录",
  "legacy-or-incomplete-project": "旧版或不完整",
  "newer-version-project": "需升级桌面端",
  "invalid-project-config": "配置损坏",
  "unsupported-content-format": "格式不兼容",
  "step-directory-missing": "目录不完整",
  "project-read-failed": "无法读取",
};

const STARTER_MODE_OPTIONS: ReadonlyArray<{ value: StarterMode; label: string; icon: LucideIcon }> = [
  { value: "idea", label: "从点子", icon: Sparkles },
  { value: "outline", label: "有大纲", icon: ListTree },
  { value: "script", label: "有剧本", icon: FileText },
];

const KEYFRAME_MODE_OPTIONS: ReadonlyArray<{ value: KeyframeMode; label: string; icon: LucideIcon }> = [
  { value: "on_demand", label: "按需出图", icon: ImagePlus },
  { value: "skip", label: "跳过直出", icon: FastForward },
  { value: "all", label: "逐镜出图", icon: Layers },
];

const WORKFLOW_PROFILE_OPTIONS: ReadonlyArray<{ value: WorkflowProfile; label: string; icon: LucideIcon }> = [
  { value: "standard", label: "标准", icon: ListChecks },
  { value: "agile", label: "敏捷", icon: Zap },
];

const PRIMARY_IDE_OPTIONS: ReadonlyArray<{ value: Ide; label: string; icon: LucideIcon }> = [
  { value: "codex", label: "Codex", icon: Terminal },
  { value: "cursor", label: "Cursor", icon: Code2 },
  { value: "claude-code", label: "Claude Code", icon: Bot },
  { value: "trae", label: "Trae", icon: Cpu },
];

export function OpenProjectPage({ initialAction }: { initialAction?: "new" } = {}) {
  const [projectPath, setProjectPath] = useState("");
  const [manualPathOpen, setManualPathOpen] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(initialAction === "new");
  const [pendingAction, setPendingAction] = useState<ProjectAction | null>(null);
  const [pickingExisting, setPickingExisting] = useState(false);
  const [choosingCreateFolder, setChoosingCreateFolder] = useState(false);
  const projectRequest = useRef<{ timer: ReturnType<typeof setTimeout>; timedOut: boolean } | null>(null);
  const mountedRef = useRef(true);
  const pickerBusyRef = useRef(false);
  const createDialogOpenRef = useRef(createDialogOpen);
  createDialogOpenRef.current = createDialogOpen;
  const createDialogSessionRef = useRef(0);
  const openCreateBtnRef = useRef<HTMLButtonElement | null>(null);
  const scriptFileInputRef = useRef<HTMLInputElement | null>(null);

  const opening = pickingExisting || pendingAction === "open";
  const creating = choosingCreateFolder || pendingAction === "create";

  const [createNotice, setCreateNotice] = useState<string | null>(null);
  const [scriptImportError, setScriptImportError] = useState<string | null>(null);
  const [error, setError] = useState<OpenErrorView | null>(null);
  const [showErrorDetails, setShowErrorDetails] = useState(false);
  const [serviceWarning, setServiceWarning] = useState<string | null>(null);
  const [recentChecks, setRecentChecks] = useState<ReadonlyMap<string, RecentProjectCheckItem>>(new Map());
  const [starterMode, setStarterMode] = useState<StarterMode>("idea");
  const [workflowProfile, setWorkflowProfile] = useState<WorkflowProfile>("standard");
  const [keyframeMode, setKeyframeMode] = useState<KeyframeMode>("on_demand");
  const [primaryIde, setPrimaryIde] = useState<Ide>("codex");
  const [projectName, setProjectName] = useState("");
  const [defaultWorkspaceDir, setDefaultWorkspaceDir] = useState<string | null>(null);
  const defaultWorkspaceDirRef = useRef<string | null>(defaultWorkspaceDir);
  defaultWorkspaceDirRef.current = defaultWorkspaceDir;
  const [createParentDir, setCreateParentDir] = useState("");
  const [createDirPickedExplicitly, setCreateDirPickedExplicitly] = useState(false);
  const [initialScript, setInitialScript] = useState("");
  const [lastAttemptedPath, setLastAttemptedPath] = useState<string | null>(null);
  const [relinkingRoot, setRelinkingRoot] = useState<string | null>(null);
  const anyBusy = opening || creating || relinkingRoot !== null;

  /** 项目记忆：清单变化时（打开成功 / 移除 / 另一窗口写入）首页即时刷新。 */
  const effectiveLocale = useLocale();
  const recent = useSyncExternalStore(subscribeRecentProjects, getRecentProjects);

  const presentError = (nextError: OpenErrorView | null): void => {
    setError(nextError);
    setShowErrorDetails(false);
  };

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    desktopClient
      .getStatus<StatusSlice>()
      .then((status) => {
        if (cancelled) return;
        if (status.health?.ok !== true) {
          setServiceWarning("本地服务未就绪，请稍候或重启软件");
        }
      })
      .catch(() => {
        if (!cancelled) setServiceWarning("请在 CraneFilm 桌面应用内使用");
      });
    desktopClient
      .getAppSettings()
      .then((settings) => {
        if (cancelled) return;
        const dir = typeof settings.defaultWorkspaceDir === "string" && settings.defaultWorkspaceDir.trim().length > 0
          ? settings.defaultWorkspaceDir.trim()
          : null;
        setDefaultWorkspaceDir(dir);
        if (dir !== null && createDialogOpenRef.current) {
          setCreateParentDir((prev) => (prev.trim().length > 0 ? prev : dir));
        }
      })
      .catch(() => undefined);
    const onSettingsUpdated = (event: Event): void => {
      const detail = (event as CustomEvent<{ defaultWorkspaceDir?: string | null } | undefined>).detail;
      if (!detail || !("defaultWorkspaceDir" in detail)) return;
      const dir = typeof detail.defaultWorkspaceDir === "string" && detail.defaultWorkspaceDir.trim().length > 0
        ? detail.defaultWorkspaceDir.trim()
        : null;
      setDefaultWorkspaceDir(dir);
      if (dir !== null && createDialogOpenRef.current) {
        setCreateParentDir((prev) => (prev.trim().length > 0 ? prev : dir));
      }
    };
    window.addEventListener("avw-settings-updated", onSettingsUpdated);
    return () => {
      cancelled = true;
      mountedRef.current = false;
      window.removeEventListener("avw-settings-updated", onSettingsUpdated);
      clearTimeout(projectRequest.current?.timer);
      projectRequest.current = null;
    };
  }, []);

  useEffect(() => {
    if (initialAction === "new") {
      createDialogSessionRef.current += 1;
      setCreateNotice(null);
      setScriptImportError(null);
      setError(null);
      setShowErrorDetails(false);
      setCreateDialogOpen(true);
      const dir = defaultWorkspaceDirRef.current;
      if (dir) {
        setCreateParentDir((prev) => (prev.trim().length > 0 ? prev : dir));
      }
    }
  }, [initialAction]);

  useEffect(() => {
    if (recent.length === 0) {
      setRecentChecks(new Map());
      return;
    }
    let cancelled = false;
    desktopClient
      .checkRecentProjects(recent.map((item) => item.projectRoot))
      .then((result) => {
        if (cancelled) return;
        setRecentChecks(new Map(result.items.map((item) => [item.path, item])));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [recent]);

  const buildCreatePayload = (selectedPath: string): CreateProjectInput => {
    const trimmedName = projectName.trim();
    const trimmedScript = initialScript.trim();
    return {
      path: selectedPath,
      ...(trimmedName.length > 0 ? { projectName: trimmedName } : {}),
      starterMode,
      workflowProfile,
      keyframeMode,
      ...(primaryIde !== "codex" ? { ide: primaryIde } : {}),
      ...(starterMode === "script" && trimmedScript.length > 0 ? { initialScript } : {}),
    };
  };

  const requestProject = async (
    action: ProjectAction,
    selectedPath: string,
    options?: { takeoverStaleLock?: boolean; relinkOldRoot?: string; landingRoute?: "overview" | "planning"; plainCreate?: boolean },
  ): Promise<void> => {
    if (!mountedRef.current) return;
    clearTimeout(projectRequest.current?.timer);
    setPendingAction(action);
    presentError(null);
    if (action === "open") setLastAttemptedPath(selectedPath);

    const targetRoute: "overview" | "planning" = options?.landingRoute ?? "overview";

    const request: { timer: ReturnType<typeof setTimeout>; timedOut: boolean } = {
      timedOut: false,
      timer: setTimeout(() => {
        if (!mountedRef.current || projectRequest.current !== request) return;
        request.timedOut = true;
        createDialogSessionRef.current += 1;
        setCreateDialogOpen(false);
        setPendingAction(null);
        setProjectPath(selectedPath);
        setManualPathOpen(true);
        presentError({
          code: "project-request-timeout",
          title: "打开超时",
          message: "服务暂未返回，已保留路径。",
          advice: "可重试或核对下方路径后再打开。",
        });
      }, PROJECT_REQUEST_TIMEOUT_MS),
    };
    // 看门狗只复位界面，若用户未开启新流程则接收当前请求的晚到结果；再次发起或弹窗操作时放弃旧请求自动跳转。
    projectRequest.current = request;

    try {
      const summary = action === "create"
        ? await desktopClient.createProject(options?.plainCreate ? selectedPath : buildCreatePayload(selectedPath))
        : await desktopClient.openProject(selectedPath, options?.takeoverStaleLock ? { takeoverStaleLock: true } : undefined);
      if (!mountedRef.current || projectRequest.current !== request) return;
      if (request.timedOut && createDialogOpenRef.current) return;
      if (options?.relinkOldRoot) {
        relinkRecentProject(options.relinkOldRoot, summary);
      }
      createDialogSessionRef.current += 1;
      setCreateDialogOpen(false);
      presentError(null);
      setOpenSummary(summary);
      navigate(targetRoute);
    } catch (requestError: unknown) {
      if (!mountedRef.current || projectRequest.current !== request) return;
      if (request.timedOut && createDialogOpenRef.current) return;
      createDialogSessionRef.current += 1;
      setCreateDialogOpen(false);
      // 快捷入口或选目录失败时把路径回填并展开手动输入，方便核对后重试；记忆不因一次失败被抹掉。
      if (action === "open") {
        setProjectPath(selectedPath);
        setManualPathOpen(true);
      }
      const apiError = requestError instanceof ApiError ? requestError : new ApiError("unexpected-response", String(requestError), 0);
      presentError(toErrorView(apiError));
    } finally {
      clearTimeout(request.timer);
      if (projectRequest.current === request) {
        projectRequest.current = null;
        if (mountedRef.current) setPendingAction(null);
      }
    }
  };

  /** 手动输入与「最近作品」一键打开共用同一条调用链。 */
  const openProject = async (pathOverride?: string, options?: { takeoverStaleLock?: boolean }): Promise<void> => {
    const trimmed = (pathOverride ?? projectPath).trim();
    if (trimmed.length === 0) {
      setManualPathOpen(true);
      presentError({
        code: "empty-path",
        title: "未填写路径",
        message: "请选择文件夹或粘贴路径。",
        advice: "选择文件夹或输入路径后重试。",
      });
      return;
    }
    await requestProject("open", trimmed, options);
  };

  /** 一步直达打开已有作品：弹出目录窗选完即打开，无需先填输入框再确认。 */
  const pickAndOpenExisting = async (): Promise<void> => {
    if (pickerBusyRef.current) return;
    pickerBusyRef.current = true;
    if (projectRequest.current?.timedOut) {
      projectRequest.current = null;
    }
    setPickingExisting(true);
    presentError(null);
    try {
      const picked = await desktopClient.selectDirectory();
      if (!mountedRef.current) return;
      if (picked !== null) {
        setProjectPath(picked);
        void requestProject("open", picked);
      }
    } catch (pickError: unknown) {
      if (!mountedRef.current) return;
      presentError(
        toErrorView(new ApiError("bridge-unavailable", pickError instanceof Error ? pickError.message : String(pickError), 0)),
      );
    } finally {
      pickerBusyRef.current = false;
      if (mountedRef.current) setPickingExisting(false);
    }
  };

  const relinkRecent = async (oldRoot: string): Promise<void> => {
    if (pickerBusyRef.current) return;
    pickerBusyRef.current = true;
    setRelinkingRoot(oldRoot);
    presentError(null);
    try {
      let picked: string | null;
      try {
        picked = await desktopClient.selectDirectory();
      } finally {
        pickerBusyRef.current = false;
      }
      if (!mountedRef.current) return;
      if (picked !== null) {
        await requestProject("open", picked, { relinkOldRoot: oldRoot });
      }
    } catch (pickError: unknown) {
      if (!mountedRef.current) return;
      presentError(
        toErrorView(new ApiError("bridge-unavailable", pickError instanceof Error ? pickError.message : String(pickError), 0)),
      );
    } finally {
      pickerBusyRef.current = false;
      if (mountedRef.current) setRelinkingRoot(null);
    }
  };

  const openCreateDialog = (): void => {
    if (projectRequest.current?.timedOut) {
      projectRequest.current = null;
    }
    createDialogSessionRef.current += 1;
    setCreateNotice(null);
    setScriptImportError(null);
    presentError(null);
    if (defaultWorkspaceDir) {
      setCreateParentDir((prev) => (prev.trim().length > 0 ? prev : defaultWorkspaceDir));
    }
    setCreateDialogOpen(true);
  };

  const closeCreateDialog = (): void => {
    createDialogSessionRef.current += 1;
    setCreateDialogOpen(false);
    setProjectName("");
    setCreateParentDir("");
    setCreateDirPickedExplicitly(false);
    setStarterMode("idea");
    setWorkflowProfile("standard");
    setKeyframeMode("on_demand");
    setPrimaryIde("codex");
    setInitialScript("");
    setScriptImportError(null);
    setCreateNotice(null);
    if (typeof window !== "undefined" && window.location.hash.startsWith("#/open?")) {
      navigate("open");
    }
  };

  const pickCreateDirectory = async (): Promise<void> => {
    if (pickerBusyRef.current) return;
    pickerBusyRef.current = true;
    setChoosingCreateFolder(true);
    setCreateNotice(null);
    try {
      const picked = await desktopClient.selectDirectory();
      if (!mountedRef.current) return;
      if (picked !== null) {
        setCreateParentDir(picked);
        setCreateDirPickedExplicitly(true);
      }
    } catch (pickError: unknown) {
      if (!mountedRef.current) return;
      setCreateNotice(pickError instanceof Error ? pickError.message : String(pickError));
    } finally {
      pickerBusyRef.current = false;
      if (mountedRef.current) setChoosingCreateFolder(false);
    }
  };

  const handleImportScriptFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const session = createDialogSessionRef.current;
    setScriptImportError(null);
    setCreateNotice(null);
    try {
      const text = await readLocalScriptText(file);
      if (!mountedRef.current || !createDialogOpenRef.current || createDialogSessionRef.current !== session) return;
      if (text.trim().length === 0) {
        setScriptImportError("文件内容为空");
        return;
      }
      setInitialScript(text);
      setCreateNotice(`已导入 ${file.name}`);
    } catch (importError: unknown) {
      if (!mountedRef.current || !createDialogOpenRef.current || createDialogSessionRef.current !== session) return;
      setScriptImportError(importError instanceof Error ? importError.message : "读取文件失败");
    }
  };

  const landingRouteForCreate = (): "overview" | "planning" =>
    starterMode === "outline" || starterMode === "script" ? "planning" : "overview";

  /** 新建：弹层选完起步选项 → 选空文件夹 → 建立完整目录结构；已有大纲/剧本直落第 1 步策划与剧本，从点子开始进入项目总览。 */
  const createProject = async (): Promise<void> => {
    if (pickerBusyRef.current) return;
    const explicitDir = createDirPickedExplicitly ? createParentDir.trim() : "";
    if (explicitDir.length === 0) {
      pickerBusyRef.current = true;
    }
    setChoosingCreateFolder(true);
    presentError(null);
    setCreateNotice(null);
    try {
      const picked = explicitDir.length > 0 ? explicitDir : await desktopClient.selectDirectory();
      if (!mountedRef.current) return;
      if (picked === null) {
        setCreateNotice("已取消选择文件夹");
        return;
      }
      const landingRoute = landingRouteForCreate();
      createDialogSessionRef.current += 1;
      setCreateDialogOpen(false);
      void requestProject("create", picked, { landingRoute });
    } catch (createError: unknown) {
      if (!mountedRef.current) return;
      const apiError = createError instanceof ApiError
        ? createError
        : new ApiError("unexpected-response", String(createError), 0);
      createDialogSessionRef.current += 1;
      setCreateDialogOpen(false);
      presentError(toErrorView(apiError));
    } finally {
      pickerBusyRef.current = false;
      if (mountedRef.current) setChoosingCreateFolder(false);
    }
  };

  return (
    <div className="start-layout">
      <div className="start-stage" data-testid="start-stage">
        <section className="start-left" aria-label="开始操作">
          <div className="start-hero">
            <span className="start-hero__logo" aria-hidden>
              <CraneFilmLogo size={26} />
            </span>
            <h1 className="start-hero__title">CraneFilm</h1>
          </div>

          {serviceWarning !== null && (
            <div className="start-service-warning" role="status" data-testid="service-warning">
              <strong>本地服务未就绪</strong>
              <p>{serviceWarning}</p>
            </div>
          )}

          <div className="start-actions">
            <button
              ref={openCreateBtnRef}
              type="button"
              className="start-btn start-btn--primary"
              data-testid="open-create-modal"
              disabled={creating || relinkingRoot !== null}
              onClick={openCreateDialog}
            >
              {creating ? <Loader2 aria-hidden size={18} className="animate-spin" /> : <FolderPlus aria-hidden size={18} strokeWidth={1.9} />}
              <span>{creating ? "创建中…" : "新建项目"}</span>
            </button>

            <button
              type="button"
              className="start-btn start-btn--secondary"
              data-testid="open-existing-button"
              disabled={anyBusy}
              onClick={() => void pickAndOpenExisting()}
            >
              {opening ? <Loader2 aria-hidden size={18} className="animate-spin" /> : <FolderOpen aria-hidden size={18} strokeWidth={1.8} />}
              <span>{opening ? "打开中…" : "打开项目"}</span>
            </button>
          </div>

          <div className="start-manual-toggle">
            <button
              type="button"
              className="start-btn-quiet"
              data-testid="toggle-manual-path"
              aria-expanded={manualPathOpen}
              onClick={() => setManualPathOpen((prev) => !prev)}
            >
              <ChevronRight
                aria-hidden
                size={14}
                className={manualPathOpen ? "start-manual-toggle__chevron is-open" : "start-manual-toggle__chevron"}
              />
              <FolderSearch aria-hidden size={14} strokeWidth={1.8} />
              <span>输入路径</span>
            </button>
          </div>

          {manualPathOpen && (
            <div className="start-manual-box" data-testid="manual-path-box">
              <input
                type="text"
                className="start-input"
                aria-label="项目路径"
                placeholder="输入或粘贴项目路径"
                value={projectPath}
                onChange={(event) => {
                  if (projectRequest.current?.timedOut) {
                    projectRequest.current = null;
                  }
                  setProjectPath(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Enter" && !opening && relinkingRoot === null) void openProject();
                }}
              />
              <button
                type="button"
                className="start-btn-inline"
                data-testid="manual-open-submit"
                disabled={opening || relinkingRoot !== null}
                onClick={() => void openProject()}
              >
                {opening ? "打开中…" : "打开"}
              </button>
            </div>
          )}

          {error !== null && (
            <div className="start-error-card" role="alert" data-testid="open-error">
              <div className="start-error-card__head">
                <span className="start-error-card__title">
                  <AlertTriangle aria-hidden size={15} />
                  <span>{error.title}</span>
                </span>
                <button
                  type="button"
                  className="start-details-toggle"
                  data-testid="open-error-details-toggle"
                  aria-expanded={showErrorDetails}
                  onClick={() => setShowErrorDetails((prev) => !prev)}
                >
                  {showErrorDetails ? <ChevronUp aria-hidden size={13} /> : <ChevronDown aria-hidden size={13} />}
                  <span>{showErrorDetails ? "收起详情" : "查看详情"}</span>
                </button>
              </div>
              <p className="start-error-card__advice">{error.advice}</p>

              {(error.code === "empty-directory" || error.code === "project-locked-stale") && lastAttemptedPath !== null && (
                <div className="start-error-card__actions">
                  {error.code === "empty-directory" && (
                    <button
                      type="button"
                      className="start-error-act"
                      disabled={anyBusy}
                      data-testid="error-create-here"
                      onClick={() => void requestProject("create", lastAttemptedPath, { landingRoute: "overview", plainCreate: true })}
                    >
                      <FolderPlus aria-hidden size={13} />
                      <span>在此新建</span>
                    </button>
                  )}
                  {error.code === "project-locked-stale" && (
                    <button
                      type="button"
                      className="start-error-act"
                      disabled={anyBusy}
                      data-testid="error-takeover-lock"
                      onClick={() => void openProject(lastAttemptedPath, { takeoverStaleLock: true })}
                    >
                      解锁打开
                    </button>
                  )}
                </div>
              )}

              {showErrorDetails && (
                <div className="start-error-card__tech" data-testid="open-error-details">
                  {error.code} · {error.message}
                </div>
              )}
            </div>
          )}
        </section>

        <section className="start-recent-panel" aria-label="最近项目" data-testid="recent-projects">
          <h2 className="start-recent-panel__title">最近项目</h2>
          {recent.length === 0 ? (
            <div className="start-recent-empty" data-testid="recent-projects-empty">
              <span className="start-recent-empty__icon" aria-hidden>
                <FolderOpen size={20} strokeWidth={1.6} />
              </span>
              <p>暂无最近项目</p>
            </div>
          ) : (
            <ul className="start-recent-list" data-testid="recent-projects-list">
              {recent.map((item) => {
                const check = recentChecks.get(item.projectRoot);
                const isMissing = check !== undefined && check.status !== "ok";
                return (
                  <li key={item.projectRoot} className="start-recent-item">
                    <button
                      type="button"
                      className="start-recent-item__btn"
                      data-testid="recent-project-item"
                      data-project-root={item.projectRoot}
                      aria-label={`快速打开 ${item.projectName}`}
                      title={item.projectRoot}
                      disabled={anyBusy}
                      onClick={() => void openProject(item.projectRoot)}
                    >
                      <FolderOpen aria-hidden size={16} strokeWidth={1.7} className="start-recent-item__icon" />
                      <span className="start-recent-item__meta">
                        <span className="start-recent-item__name-row">
                          <UserText as="span" className="start-recent-item__name">{check?.projectName ?? item.projectName}</UserText>
                          {isMissing && (
                            <span
                              className="start-recent-item__badge"
                              data-testid="recent-status-badge"
                              data-status={check.status}
                            >
                              {RECENT_STATUS_LABELS[check.status]}
                            </span>
                          )}
                        </span>
                        <UserText as="span" className="start-recent-item__path">{formatShortPath(item.projectRoot)}</UserText>
                      </span>
                      <span className="start-recent-item__time">{formatOpenedAt(item.openedAt, effectiveLocale)}</span>
                    </button>

                    {isMissing && (
                      <button
                        type="button"
                        className="start-recent-item__relink"
                        disabled={anyBusy}
                        data-testid="recent-relink"
                        aria-label={`重新定位 ${item.projectName}`}
                        onClick={() => void relinkRecent(item.projectRoot)}
                      >
                        <RefreshCw aria-hidden size={13} />
                        <span>重新定位</span>
                      </button>
                    )}

                    <button
                      type="button"
                      className="start-recent-item__remove"
                      aria-label={`从记忆中移除 ${item.projectName}`}
                      title="从列表移除"
                      disabled={anyBusy}
                      onClick={() => forgetRecentProject(item.projectRoot)}
                    >
                      <X aria-hidden size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      {createDialogOpen && (
        <div
          className="start-modal-backdrop"
          data-testid="create-project-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !creating) closeCreateDialog();
          }}
        >
          <FocusTrapDialog
            label="新建项目"
            onClose={() => {
              if (!creating) closeCreateDialog();
            }}
            returnFocusRef={openCreateBtnRef}
            className="start-modal"
            testId="create-project-dialog"
          >
            <header className="start-modal__head">
              <h2 className="start-modal__title">新建项目</h2>
              <button
                type="button"
                className="start-modal__close"
                aria-label="关闭"
                disabled={creating}
                onClick={closeCreateDialog}
              >
                <X aria-hidden size={16} />
              </button>
            </header>

            <div className="start-modal__body" data-testid="create-project-form">
              <div className="start-field">
                <label className="start-field__label" htmlFor="create-project-name-input">
                  项目名称
                </label>
                <input
                  id="create-project-name-input"
                  type="text"
                  className="start-input"
                  aria-label="项目名称（可选）"
                  placeholder="留空使用文件夹名"
                  value={projectName}
                  data-testid="create-project-name"
                  onChange={(event) => setProjectName(event.target.value)}
                />
              </div>

              <div className="start-field">
                <div className="start-field__head">
                  <label className="start-field__label" htmlFor="create-project-parent-dir-input">
                    所在目录
                  </label>
                  <button
                    type="button"
                    className="start-import-btn"
                    data-testid="create-project-pick-dir"
                    disabled={creating}
                    onClick={() => void pickCreateDirectory()}
                  >
                    <FolderOpen aria-hidden size={13} />
                    <span>选择文件夹</span>
                  </button>
                </div>
                <input
                  id="create-project-parent-dir-input"
                  type="text"
                  className="start-input"
                  aria-label="所在目录"
                  placeholder="留空将在创建时选择空文件夹"
                  value={createParentDir}
                  data-testid="create-project-parent-dir"
                  onChange={(event) => {
                    setCreateParentDir(event.target.value);
                    setCreateDirPickedExplicitly(true);
                  }}
                />
              </div>

              <div className="start-field">
                <span className="start-field__label">起步方式</span>
                <div className="start-mode-grid" role="radiogroup" aria-label="起步方式" data-testid="create-starter-mode">
                  {STARTER_MODE_OPTIONS.map((option) => {
                    const Icon = option.icon;
                    const checked = starterMode === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        data-checked={checked ? "true" : "false"}
                        className="start-mode-option"
                        onClick={() => setStarterMode(option.value)}
                      >
                        <Icon aria-hidden size={14} strokeWidth={1.8} />
                        <span>{option.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="start-field">
                <span className="start-field__label">关键帧</span>
                <div className="start-mode-grid start-mode-grid--compact" role="radiogroup" aria-label="关键帧策略" data-testid="create-keyframe-mode">
                  {KEYFRAME_MODE_OPTIONS.map((option) => {
                    const Icon = option.icon;
                    const checked = keyframeMode === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        data-checked={checked ? "true" : "false"}
                        className="start-mode-option"
                        onClick={() => setKeyframeMode(option.value)}
                      >
                        <Icon aria-hidden size={14} strokeWidth={1.8} />
                        <span>{option.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="start-field">
                <span className="start-field__label">流程</span>
                <div className="start-mode-grid start-mode-grid--two start-mode-grid--compact" role="radiogroup" aria-label="流程模式" data-testid="create-workflow-profile">
                  {WORKFLOW_PROFILE_OPTIONS.map((option) => {
                    const Icon = option.icon;
                    const checked = workflowProfile === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        data-checked={checked ? "true" : "false"}
                        className="start-mode-option"
                        onClick={() => setWorkflowProfile(option.value)}
                      >
                        <Icon aria-hidden size={14} strokeWidth={1.8} />
                        <span>{option.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="start-field">
                <span className="start-field__label">默认外部编辑器</span>
                <div className="start-mode-grid start-mode-grid--two start-mode-grid--compact" role="radiogroup" aria-label="默认外部编辑器" data-testid="create-primary-ide">
                  {PRIMARY_IDE_OPTIONS.map((option) => {
                    const Icon = option.icon;
                    const checked = primaryIde === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        data-checked={checked ? "true" : "false"}
                        className="start-mode-option"
                        onClick={() => setPrimaryIde(option.value)}
                      >
                        <Icon aria-hidden size={14} strokeWidth={1.8} />
                        <span>{option.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {starterMode === "script" && (
                <div className="start-field">
                  <div className="start-field__head">
                    <label className="start-field__label" htmlFor="create-initial-script-input">
                      剧本内容
                    </label>
                    <button
                      type="button"
                      className="start-import-btn"
                      data-testid="import-script-file-button"
                      disabled={creating}
                      onClick={() => scriptFileInputRef.current?.click()}
                    >
                      <Upload aria-hidden size={13} />
                      <span>导入文件</span>
                    </button>
                    <input
                      ref={scriptFileInputRef}
                      type="file"
                      accept=".txt,.md,.markdown,text/plain,text/markdown"
                      hidden
                      aria-label="导入本地剧本文件"
                      data-testid="import-script-file-input"
                      onChange={(event) => void handleImportScriptFile(event)}
                    />
                  </div>
                  <textarea
                    id="create-initial-script-input"
                    rows={4}
                    className="start-textarea"
                    aria-label="剧本内容"
                    placeholder="粘贴剧本，或导入 .txt / .md"
                    value={initialScript}
                    data-testid="create-initial-script"
                    onChange={(event) => setInitialScript(event.target.value)}
                  />
                  {scriptImportError !== null && (
                    <p className="start-import-error" role="alert" data-testid="script-import-error">
                      {scriptImportError}
                    </p>
                  )}
                </div>
              )}

              {createNotice !== null && (
                <p className="start-modal__notice" data-testid="create-notice">
                  {createNotice}
                </p>
              )}
            </div>

            <footer className="start-modal__foot">
              <button
                type="button"
                className="start-btn-quiet"
                disabled={creating}
                onClick={closeCreateDialog}
              >
                <X aria-hidden size={14} />
                <span>取消</span>
              </button>
              <button
                type="button"
                className="start-modal__submit"
                disabled={creating}
                aria-label="选择空文件夹并创建"
                title="选择空文件夹并创建"
                data-testid="create-project-button"
                onClick={() => void createProject()}
              >
                {creating ? <Loader2 aria-hidden size={15} className="animate-spin" /> : <FolderPlus aria-hidden size={15} />}
                <span>{creating ? "创建中…" : "创建"}</span>
              </button>
            </footer>
          </FocusTrapDialog>
        </div>
      )}
    </div>
  );
}
