// V6 应用设置弹窗：「模式与外观」「外部参考」「生成扩展」「关于与诊断」四项，不依赖打开项目即可读写本机偏好。
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  CheckCircle2,
  ExternalLink,
  FileCheck2,
  FolderOpen,
  Globe,
  Info,
  KeyRound,
  Keyboard,
  Loader2,
  PenLine,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";

import { notifyGenerationExtensionChanged } from "../components/extensions/generation-extension-provider.js";
import { FocusTrapDialog } from "../components/focus-trap-dialog.js";
import { ExternalLinkConfirmDialog } from "../components/ui/external-link-confirm-dialog.js";
import { ApiError, desktopClient } from "../lib/api-client.js";
import { getDesktopBridge } from "../lib/desktop.js";
import { errorGuidance } from "../lib/error-guidance.js";
import { externalRefsClient, type ExternalRefView } from "../lib/external-refs-client.js";
import {
  bindDreaminaCanvas,
  cancelDreaminaAuth,
  clearLibTvCredentials,
  getDreaminaAuthStatus,
  getDreaminaCanvasState,
  saveLibTvCredentials,
  startDreaminaAuth,
  testLibTvConnectionApi,
  waitDreaminaAuth,
  type DreaminaAuthStartView,
  type DreaminaAuthStatusView,
  type DreaminaCanvasStateView,
  type LibTvConnectionTestView,
} from "../lib/generation-extension-client.js";
import { getOpenSummary, subscribeOpenSummary } from "../lib/session-store.js";
import { navigate } from "../lib/router.js";
import { applyDocumentTheme } from "../lib/theme.js";
import type {
  AboutInfoView,
  AppSettingsSaveInput,
  AppSettingsView,
  DiagnosticExportResult,
  DiagnosticPreviewResult,
  FfmpegProbeResult,
  GenerationExtensionSettings,
  GenerationExtensionSettingsSaveInput,
  GenerationPlatformId,
  ThemeMode,
  UpdateCheckResult,
  WriteMode,
} from "../lib/types.js";

/** 主侧栏分类：每一项对应右侧的一块内容，并各配一枚图标。 */
type TabId = "general" | "extrefs" | "generation" | "diagnostics";
const TABS: ReadonlyArray<{ id: TabId; label: string; icon: LucideIcon }> = [
  { id: "general", label: "通用", icon: PenLine },
  { id: "extrefs", label: "外部参考", icon: FolderOpen },
  { id: "generation", label: "生成扩展", icon: Sparkles },
  { id: "diagnostics", label: "关于与诊断", icon: ShieldAlert },
];

const DEFAULT_GENERATION_EXTENSION: GenerationExtensionSettings = {
  enabled: false,
  provider: "dreamina",
  dreaminaCliPath: null,
  dreaminaProfile: "default",
  libtvAccountBaseUrl: "https://api2.liblib.art",
  libtvCanvasBaseUrl: "https://api.liblib.tv",
  libtvCanvasId: null,
  libtvAllowInsecureLocalHttp: false,
  libtvCredentialsConfigured: false,
};

const GENERATION_PROVIDERS: ReadonlyArray<{
  id: GenerationPlatformId;
  title: string;
  description: string;
}> = [
  {
    id: "dreamina",
    title: "即梦",
    description: "命令行直连",
  },
  {
    id: "libtv",
    title: "LibTV",
    description: "接口直连",
  },
  {
    id: "mock",
    title: "本地模拟",
    description: "本地模拟 · 0 费用",
  },
];

/** 设置页第 4 页签「生成扩展」：总开关、3 选 1 平台切换、即梦授权/画布绑定与 LibTV 加密凭据。 */
function GenerationExtensionSettingsPane({
  view,
  isReadOnly,
  projectName,
  projectRoot,
  onSaveExtension,
  onAbsorbView,
  onRequestOpenExternal,
}: {
  view: AppSettingsView;
  isReadOnly: boolean;
  projectName: string | null;
  projectRoot: string | null;
  onSaveExtension: (patch: GenerationExtensionSettingsSaveInput) => Promise<boolean>;
  onAbsorbView: (next: AppSettingsView) => void;
  onRequestOpenExternal: (url: string | null | undefined, triggerEl?: HTMLElement | null) => void;
}) {
  const ext = view.generationExtension ?? DEFAULT_GENERATION_EXTENSION;

  const [savingToggle, setSavingToggle] = useState(false);
  const [dreaminaCliInput, setDreaminaCliInput] = useState(ext.dreaminaCliPath ?? "");
  const [dreaminaProfileInput, setDreaminaProfileInput] = useState(ext.dreaminaProfile || "default");
  const [dreaminaAuth, setDreaminaAuth] = useState<DreaminaAuthStatusView | null>(null);
  const [dreaminaAuthBusy, setDreaminaAuthBusy] = useState(false);
  const [dreaminaAuthFlowBusy, setDreaminaAuthFlowBusy] = useState(false);
  const [dreaminaChallenge, setDreaminaChallenge] = useState<DreaminaAuthStartView | null>(null);
  const [dreaminaMessage, setDreaminaMessage] = useState<{ tone: "info" | "ok" | "warn" | "danger"; text: string } | null>(null);

  const [canvasState, setCanvasState] = useState<DreaminaCanvasStateView | null>(null);
  const [canvasBusy, setCanvasBusy] = useState(false);
  const [newCanvasTitle, setNewCanvasTitle] = useState("");
  const [selectedExistingCanvasId, setSelectedExistingCanvasId] = useState("");
  const [canvasFeedback, setCanvasFeedback] = useState<{ tone: "info" | "ok" | "warn" | "danger"; text: string } | null>(null);

  const [libtvTokenInput, setLibtvTokenInput] = useState("");
  const [libtvCanvasIdInput, setLibtvCanvasIdInput] = useState(ext.libtvCanvasId ?? "");
  const [libtvAccountUrlInput, setLibtvAccountUrlInput] = useState(ext.libtvAccountBaseUrl);
  const [libtvCanvasUrlInput, setLibtvCanvasUrlInput] = useState(ext.libtvCanvasBaseUrl);
  const [libtvBusy, setLibtvBusy] = useState(false);
  const [libtvTestBusy, setLibtvTestBusy] = useState(false);
  const [libtvMessage, setLibtvMessage] = useState<{ tone: "info" | "ok" | "warn" | "danger"; text: string } | null>(null);
  const [libtvTestResult, setLibtvTestResult] = useState<LibTvConnectionTestView | null>(null);

  const mountedRef = useRef(true);
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const prevProjectRootRef = useRef(projectRoot);
  const libtvTestSeqRef = useRef(0);
  const dreaminaWaitSeqRef = useRef(0);
  const dreaminaAuthSeqRef = useRef(0);
  const dreaminaCanvasSeqRef = useRef(0);
  const dreaminaAuthStartBusyRef = useRef(false);
  const canvasMutationBusyRef = useRef(false);
  const activeDreaminaDeviceCodeRef = useRef<string | null>(null);
  const cancelActiveDreaminaWait = useCallback(async (clearUi: boolean): Promise<void> => {
    dreaminaWaitSeqRef.current += 1;
    dreaminaAuthStartBusyRef.current = false;
    const deviceCode = activeDreaminaDeviceCodeRef.current;
    activeDreaminaDeviceCodeRef.current = null;
    if (clearUi && mountedRef.current) {
      setDreaminaAuthFlowBusy(false);
      setDreaminaChallenge(null);
      setDreaminaMessage({ tone: "info", text: "已取消等待即梦授权。" });
    }
    if (deviceCode) {
      await cancelDreaminaAuth({ deviceCode }).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dreaminaWaitSeqRef.current += 1;
      libtvTestSeqRef.current += 1;
      dreaminaAuthStartBusyRef.current = false;
      const pendingDeviceCode = activeDreaminaDeviceCodeRef.current;
      activeDreaminaDeviceCodeRef.current = null;
      if (pendingDeviceCode) {
        void cancelDreaminaAuth({ deviceCode: pendingDeviceCode }).catch(() => undefined);
      }
    };
  }, []);

  useEffect(() => {
    if (!ext.enabled || ext.provider !== "libtv") {
      libtvTestSeqRef.current += 1;
      setLibtvTestBusy(false);
      setLibtvTokenInput("");
      setLibtvMessage(null);
      setLibtvTestResult(null);
    }
    if (!ext.enabled || ext.provider !== "dreamina") {
      if (activeDreaminaDeviceCodeRef.current || dreaminaAuthStartBusyRef.current) {
        void cancelActiveDreaminaWait(true);
      }
    }
  }, [ext.enabled, ext.provider, cancelActiveDreaminaWait]);

  useEffect(() => {
    setDreaminaCliInput(ext.dreaminaCliPath ?? "");
    setDreaminaProfileInput(ext.dreaminaProfile || "default");
    setLibtvCanvasIdInput(ext.libtvCanvasId ?? "");
    setLibtvAccountUrlInput(ext.libtvAccountBaseUrl);
    setLibtvCanvasUrlInput(ext.libtvCanvasBaseUrl);
  }, [
    ext.dreaminaCliPath,
    ext.dreaminaProfile,
    ext.libtvAccountBaseUrl,
    ext.libtvCanvasBaseUrl,
    ext.libtvCanvasId,
  ]);

  const loadDreaminaAuth = useCallback(async (): Promise<void> => {
    const seq = ++dreaminaAuthSeqRef.current;
    setDreaminaAuthBusy(true);
    try {
      const status = await getDreaminaAuthStatus();
      if (!mountedRef.current || seq !== dreaminaAuthSeqRef.current) return;
      setDreaminaAuth(status);
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== dreaminaAuthSeqRef.current) return;
      setDreaminaAuth({
        installed: false,
        cliAvailable: false,
        cliVersion: null,
        version: null,
        loggedIn: false,
        authenticated: false,
        authRequired: false,
        accountLabel: null,
        accountIdMasked: null,
        membership: null,
        credits: null,
        message: toMessage(cause),
      });
    } finally {
      if (mountedRef.current && seq === dreaminaAuthSeqRef.current) setDreaminaAuthBusy(false);
    }
  }, []);

  const loadDreaminaCanvas = useCallback(async (): Promise<void> => {
    const seq = ++dreaminaCanvasSeqRef.current;
    const startedRoot = projectRootRef.current;
    if (!startedRoot) {
      if (mountedRef.current) {
        setCanvasState(null);
        setCanvasBusy(false);
      }
      return;
    }
    setCanvasBusy(true);
    try {
      const state = await getDreaminaCanvasState({ includeList: true });
      if (!mountedRef.current || seq !== dreaminaCanvasSeqRef.current || projectRootRef.current !== startedRoot) return;
      setCanvasState(state);
      const list = state.items ?? [];
      setSelectedExistingCanvasId((prev) => {
        if (prev && list.some((item) => item.projectId === prev)) return prev;
        if (state.canvas?.projectId && list.some((item) => item.projectId === state.canvas?.projectId)) {
          return state.canvas.projectId;
        }
        return list[0]?.projectId ?? "";
      });
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== dreaminaCanvasSeqRef.current || projectRootRef.current !== startedRoot) return;
      setCanvasFeedback({ tone: "danger", text: `读取即梦画布失败：${toMessage(cause)}` });
    } finally {
      if (mountedRef.current && seq === dreaminaCanvasSeqRef.current && projectRootRef.current === startedRoot) setCanvasBusy(false);
    }
  }, []);

  useEffect(() => {
    if (prevProjectRootRef.current === projectRoot) return;
    prevProjectRootRef.current = projectRoot;
    dreaminaCanvasSeqRef.current += 1;
    canvasMutationBusyRef.current = false;
    setCanvasState(null);
    setCanvasFeedback(null);
    setNewCanvasTitle("");
    setSelectedExistingCanvasId("");
    setCanvasBusy(false);
  }, [projectRoot]);

  useEffect(() => {
    if (!ext.enabled || ext.provider !== "dreamina") return;
    void loadDreaminaAuth();
    if (projectRoot) {
      void loadDreaminaCanvas();
    }
  }, [ext.enabled, ext.provider, projectRoot, loadDreaminaAuth, loadDreaminaCanvas]);

  const handleToggleEnabled = async (nextEnabled: boolean): Promise<void> => {
    if (!nextEnabled) {
      libtvTestSeqRef.current += 1;
      setLibtvTestBusy(false);
      setLibtvTokenInput("");
      setLibtvMessage(null);
      setLibtvTestResult(null);
      if (activeDreaminaDeviceCodeRef.current || dreaminaAuthStartBusyRef.current || dreaminaAuthFlowBusy) {
        void cancelActiveDreaminaWait(true);
      }
    }
    setSavingToggle(true);
    try {
      await onSaveExtension({ enabled: nextEnabled, provider: ext.provider });
    } finally {
      if (mountedRef.current) setSavingToggle(false);
    }
  };

  const handleSelectProvider = async (nextProvider: GenerationPlatformId): Promise<void> => {
    if (ext.provider === nextProvider) return;
    if (nextProvider !== "libtv") {
      libtvTestSeqRef.current += 1;
      setLibtvTestBusy(false);
      setLibtvTokenInput("");
      setLibtvMessage(null);
      setLibtvTestResult(null);
    }
    if (nextProvider !== "dreamina" && (activeDreaminaDeviceCodeRef.current || dreaminaAuthStartBusyRef.current || dreaminaAuthFlowBusy)) {
      void cancelActiveDreaminaWait(true);
    }
    setSavingToggle(true);
    try {
      await onSaveExtension({ enabled: true, provider: nextProvider });
    } finally {
      if (mountedRef.current) setSavingToggle(false);
    }
  };

  const handleStartDreaminaAuth = async (): Promise<void> => {
    if (isReadOnly || dreaminaAuthStartBusyRef.current) return;
    const seq = ++dreaminaWaitSeqRef.current;
    const startedRoot = projectRootRef.current;
    dreaminaAuthStartBusyRef.current = true;
    activeDreaminaDeviceCodeRef.current = null;
    setDreaminaAuthFlowBusy(true);
    setDreaminaMessage(null);
    setDreaminaChallenge(null);
    try {
      const started = await startDreaminaAuth();
      if (!mountedRef.current || dreaminaWaitSeqRef.current !== seq) return;
      if (started.status === "reused" || started.status === "logged_in") {
        setDreaminaMessage({ tone: "ok", text: started.message || "即梦已登录" });
        await loadDreaminaAuth();
        if (!mountedRef.current || dreaminaWaitSeqRef.current !== seq) return;
        if (startedRoot && projectRootRef.current === startedRoot) await loadDreaminaCanvas();
        notifyGenerationExtensionChanged();
        return;
      }
      if (started.status === "authorization_required" && started.deviceCode) {
        activeDreaminaDeviceCodeRef.current = started.deviceCode;
        setDreaminaChallenge(started);
        const authUrl = started.verificationUriComplete ?? started.verificationUri;
        onRequestOpenExternal(authUrl);
        setDreaminaMessage({
          tone: "info",
          text: "等待浏览器确认授权…",
        });
        const waited = await waitDreaminaAuth({ deviceCode: started.deviceCode });
        if (!mountedRef.current || dreaminaWaitSeqRef.current !== seq) return;
        activeDreaminaDeviceCodeRef.current = null;
        if (waited.status === "logged_in") {
          setDreaminaChallenge(null);
          setDreaminaMessage({
            tone: "ok",
            text: waited.accountLabel
              ? `已授权（${waited.accountLabel}）`
              : "已授权",
          });
          await loadDreaminaAuth();
          if (!mountedRef.current || dreaminaWaitSeqRef.current !== seq) return;
          if (startedRoot && projectRootRef.current === startedRoot) await loadDreaminaCanvas();
          notifyGenerationExtensionChanged();
        } else {
          setDreaminaMessage({
            tone: waited.status === "timeout" ? "warn" : "danger",
            text: waited.message || "授权未完成，可重试",
          });
        }
        return;
      }
      setDreaminaMessage({ tone: "danger", text: started.message || "授权启动失败" });
    } catch (cause: unknown) {
      if (mountedRef.current && dreaminaWaitSeqRef.current === seq) {
        setDreaminaMessage({ tone: "danger", text: `授权失败：${toMessage(cause)}` });
      }
    } finally {
      if (dreaminaWaitSeqRef.current === seq) {
        dreaminaAuthStartBusyRef.current = false;
        activeDreaminaDeviceCodeRef.current = null;
        if (mountedRef.current) setDreaminaAuthFlowBusy(false);
      }
    }
  };

  const handleSaveDreaminaCli = async (): Promise<void> => {
    const trimmedPath = dreaminaCliInput.trim();
    const trimmedProfile = dreaminaProfileInput.trim() || "default";
    setSavingToggle(true);
    setDreaminaMessage(null);
    try {
      const ok = await onSaveExtension({
        dreaminaCliPath: trimmedPath.length > 0 ? trimmedPath : null,
        dreaminaProfile: trimmedProfile,
      });
      if (!mountedRef.current) return;
      if (ok) {
        setDreaminaMessage({ tone: "ok", text: "已保存配置" });
        await loadDreaminaAuth();
      }
    } finally {
      if (mountedRef.current) setSavingToggle(false);
    }
  };

  const handleCreateCanvas = async (): Promise<void> => {
    if (isReadOnly || !projectRootRef.current || canvasMutationBusyRef.current) return;
    const startedRoot = projectRootRef.current;
    canvasMutationBusyRef.current = true;
    setCanvasBusy(true);
    setCanvasFeedback(null);
    try {
      const title = newCanvasTitle.trim() || (projectName ? `${projectName} · 即梦画布` : undefined);
      const res = await bindDreaminaCanvas({
        action: "create",
        ...(title ? { title } : {}),
      });
      if (!mountedRef.current || projectRootRef.current !== startedRoot) return;
      setNewCanvasTitle("");
      setCanvasFeedback({ tone: "ok", text: `已绑定画布「${res.canvas.title}」` });
      await loadDreaminaCanvas();
      if (!mountedRef.current || projectRootRef.current !== startedRoot) return;
      notifyGenerationExtensionChanged();
    } catch (cause: unknown) {
      if (mountedRef.current && projectRootRef.current === startedRoot) {
        setCanvasFeedback({ tone: "danger", text: `新建画布失败：${toMessage(cause)}` });
      }
    } finally {
      if (projectRootRef.current === startedRoot) {
        canvasMutationBusyRef.current = false;
        if (mountedRef.current) setCanvasBusy(false);
      }
    }
  };

  const handleBindExistingCanvas = async (): Promise<void> => {
    if (isReadOnly || !projectRootRef.current || canvasMutationBusyRef.current) return;
    const chosen = (canvasState?.items ?? []).find((item) => item.projectId === selectedExistingCanvasId);
    if (!chosen) return;
    const startedRoot = projectRootRef.current;
    canvasMutationBusyRef.current = true;
    setCanvasBusy(true);
    setCanvasFeedback(null);
    try {
      const res = await bindDreaminaCanvas({
        action: "bind",
        projectId: chosen.projectId,
        title: chosen.title,
        webUrl: chosen.webUrl,
      });
      if (!mountedRef.current || projectRootRef.current !== startedRoot) return;
      setCanvasFeedback({ tone: "ok", text: `已切换至「${res.canvas.title}」` });
      await loadDreaminaCanvas();
      if (!mountedRef.current || projectRootRef.current !== startedRoot) return;
      notifyGenerationExtensionChanged();
    } catch (cause: unknown) {
      if (mountedRef.current && projectRootRef.current === startedRoot) {
        setCanvasFeedback({ tone: "danger", text: `绑定失败：${toMessage(cause)}` });
      }
    } finally {
      if (projectRootRef.current === startedRoot) {
        canvasMutationBusyRef.current = false;
        if (mountedRef.current) setCanvasBusy(false);
      }
    }
  };

  const handleSaveLibTvCredentials = async (): Promise<void> => {
    const token = libtvTokenInput.trim();
    if (!token) {
      setLibtvMessage({ tone: "warn", text: "请输入 UserToken" });
      return;
    }
    libtvTestSeqRef.current += 1;
    setLibtvTestBusy(false);
    setLibtvTestResult(null);
    setLibtvBusy(true);
    setLibtvMessage(null);
    try {
      const saved = await saveLibTvCredentials({ platform: "libtv", usertoken: token });
      if (!mountedRef.current) return;
      // 严禁在输入框保留明文密钥
      setLibtvTokenInput("");
      onAbsorbView(saved.view);
      const trimmedCanvasId = libtvCanvasIdInput.trim();
      const trimmedAccount = libtvAccountUrlInput.trim();
      const trimmedCanvasUrl = libtvCanvasUrlInput.trim();
      const configChanged =
        (trimmedCanvasId || null) !== (ext.libtvCanvasId ?? null)
        || trimmedAccount !== ext.libtvAccountBaseUrl
        || trimmedCanvasUrl !== ext.libtvCanvasBaseUrl;
      if (configChanged) {
        const ok = await onSaveExtension({
          libtvCanvasId: trimmedCanvasId.length > 0 ? trimmedCanvasId : null,
          libtvAccountBaseUrl: trimmedAccount.length > 0 ? trimmedAccount : null,
          libtvCanvasBaseUrl: trimmedCanvasUrl.length > 0 ? trimmedCanvasUrl : null,
        });
        if (!mountedRef.current) return;
        if (!ok) {
          setLibtvMessage({ tone: "warn", text: "凭据已保存，但扩展地址或画布保存失败，请检查后重试" });
          return;
        }
      } else {
        notifyGenerationExtensionChanged();
      }
      setLibtvMessage({ tone: "ok", text: "已保存凭据" });
    } catch (cause: unknown) {
      if (mountedRef.current) {
        setLibtvMessage({ tone: "danger", text: `保存凭据失败：${toMessage(cause)}` });
      }
    } finally {
      if (mountedRef.current) setLibtvBusy(false);
    }
  };

  const handleSaveLibTvConfigOnly = async (): Promise<void> => {
    setLibtvBusy(true);
    setLibtvMessage(null);
    try {
      const trimmedCanvasId = libtvCanvasIdInput.trim();
      const trimmedAccount = libtvAccountUrlInput.trim();
      const trimmedCanvasUrl = libtvCanvasUrlInput.trim();
      const ok = await onSaveExtension({
        libtvCanvasId: trimmedCanvasId.length > 0 ? trimmedCanvasId : null,
        libtvAccountBaseUrl: trimmedAccount.length > 0 ? trimmedAccount : null,
        libtvCanvasBaseUrl: trimmedCanvasUrl.length > 0 ? trimmedCanvasUrl : null,
      });
      if (mountedRef.current && ok) {
        setLibtvMessage({ tone: "ok", text: "已保存地址" });
      }
    } finally {
      if (mountedRef.current) setLibtvBusy(false);
    }
  };

  const handleClearLibTvCredentials = async (): Promise<void> => {
    libtvTestSeqRef.current += 1;
    setLibtvTestBusy(false);
    setLibtvTestResult(null);
    setLibtvBusy(true);
    setLibtvMessage(null);
    try {
      const cleared = await clearLibTvCredentials();
      if (!mountedRef.current) return;
      setLibtvTokenInput("");
      setLibtvTestResult(null);
      onAbsorbView(cleared.view);
      notifyGenerationExtensionChanged();
      setLibtvMessage({ tone: "ok", text: "已清除凭据" });
    } catch (cause: unknown) {
      if (mountedRef.current) {
        setLibtvMessage({ tone: "danger", text: `清除失败：${toMessage(cause)}` });
      }
    } finally {
      if (mountedRef.current) setLibtvBusy(false);
    }
  };

  const handleTestLibTvConnection = async (): Promise<void> => {
    const seq = ++libtvTestSeqRef.current;
    setLibtvTestBusy(true);
    setLibtvTestResult(null);
    try {
      const trimmedToken = libtvTokenInput.trim();
      const trimmedCanvasId = libtvCanvasIdInput.trim();
      const trimmedAccount = libtvAccountUrlInput.trim();
      const trimmedCanvasUrl = libtvCanvasUrlInput.trim();
      const result = await testLibTvConnectionApi({
        platform: "libtv",
        ...(trimmedCanvasId ? { canvasId: trimmedCanvasId } : {}),
        ...(trimmedAccount ? { accountBaseUrl: trimmedAccount } : {}),
        ...(trimmedCanvasUrl ? { canvasBaseUrl: trimmedCanvasUrl } : {}),
        ...(trimmedToken ? { usertoken: trimmedToken } : {}),
      });
      if (mountedRef.current && seq === libtvTestSeqRef.current) setLibtvTestResult(result);
    } catch (cause: unknown) {
      if (mountedRef.current && seq === libtvTestSeqRef.current) {
        setLibtvTestResult({
          ok: false,
          message: `连接测试未能完成：${toMessage(cause)}`,
        });
      }
    } finally {
      if (mountedRef.current && seq === libtvTestSeqRef.current) setLibtvTestBusy(false);
    }
  };

  const canvasTitleCounts = new Map<string, number>();
  for (const item of canvasState?.items ?? []) {
    const key = item.title.trim() || "未命名画布";
    canvasTitleCounts.set(key, (canvasTitleCounts.get(key) ?? 0) + 1);
  }
  const formatCanvasLabel = (title: string, projectId: string): string => {
    const cleanTitle = title.trim() || "未命名画布";
    const hasDuplicate = (canvasTitleCounts.get(cleanTitle) ?? 0) > 1;
    if (!hasDuplicate) return cleanTitle;
    const shortId = projectId.length > 6 ? projectId.slice(-6) : projectId;
    return `${cleanTitle}（#${shortId}）`;
  };

  return (
    <section className="gen-ext-settings" aria-label="生成扩展设置" data-testid="settings-generation-extension">
      <div className="gen-ext-master-card">
        <span className="gen-ext-master-card__title">软件内生成扩展</span>
        <label className="toggle-switch" aria-label="软件内生成扩展">
          <input
            type="checkbox"
            checked={ext.enabled}
            disabled={savingToggle}
            data-testid="settings-gen-ext-toggle"
            onChange={(event) => void handleToggleEnabled(event.target.checked)}
          />
          <span className="toggle-switch__track">
            <span className="toggle-switch__thumb" />
          </span>
        </label>
      </div>

      {!ext.enabled ? (
        <p className="gen-ext-closed-note" data-testid="settings-gen-ext-closed-note">
          已关闭，不展示软件内生成入口
        </p>
      ) : (
        <>
          <div className="gen-ext-provider-grid" role="radiogroup" aria-label="生成平台选择" data-testid="settings-provider-selector">
            {GENERATION_PROVIDERS.map((item) => {
              const selected = ext.provider === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className="gen-ext-provider-card"
                  data-selected={selected ? "true" : "false"}
                  data-testid={`settings-provider-${item.id}`}
                  disabled={savingToggle}
                  onClick={() => void handleSelectProvider(item.id)}
                >
                  <span className="gen-ext-provider-card__head">
                    <span className="gen-ext-provider-card__title">{item.title}</span>
                  </span>
                  <span className="gen-ext-provider-card__desc">{item.description}</span>
                </button>
              );
            })}
          </div>

          {ext.provider === "dreamina" && (
            <div className="gen-ext-panel" data-testid="settings-dreamina-panel">
              <div className="gen-ext-panel__head">
                <h3 className="gen-ext-panel__title">
                  <Sparkles size={14} aria-hidden />
                  <span>即梦</span>
                </h3>
                <span
                  className={`gen-ext-pill ${
                    dreaminaAuth?.loggedIn
                      ? "gen-ext-pill--ok"
                      : dreaminaAuth?.installed
                        ? "gen-ext-pill--warn"
                        : ""
                  }`}
                  data-testid="settings-dreamina-status-pill"
                >
                  {dreaminaAuthBusy
                    ? "检测中…"
                    : dreaminaAuth?.loggedIn
                      ? "已登录"
                      : dreaminaAuth?.installed
                        ? "未登录"
                        : "未安装"}
                </span>
              </div>

              <div className="gen-ext-meta-grid">
                <div className="gen-ext-meta-item" data-testid="settings-dreamina-install-info">
                  <span className="gen-ext-meta-item__label">命令行状态</span>
                  <span className="gen-ext-meta-item__value">
                    {dreaminaAuthBusy
                      ? "检测中…"
                      : dreaminaAuth?.installed
                        ? `已安装${dreaminaAuth.version ? ` · v${dreaminaAuth.version.replace(/^v/iu, "")}` : ""}`
                        : "未安装（下方可指定路径）"}
                  </span>
                </div>
                <div className="gen-ext-meta-item" data-testid="settings-dreamina-account-info">
                  <span className="gen-ext-meta-item__label">账号状态</span>
                  <span className="gen-ext-meta-item__value">
                    {dreaminaAuthBusy
                      ? "读取中…"
                      : dreaminaAuth?.loggedIn
                        ? [
                            dreaminaAuth.accountLabel || "即梦账号",
                            dreaminaAuth.membership ? dreaminaAuth.membership : "",
                            dreaminaAuth.credits !== null && dreaminaAuth.credits !== undefined
                              ? `剩余 ${dreaminaAuth.credits} 积分`
                              : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : dreaminaAuth?.message || "未登录"}
                  </span>
                </div>
              </div>

              {isReadOnly && (
                <p
                  className="gen-ext-feedback"
                  data-tone="warn"
                  role="status"
                  data-testid="settings-dreamina-readonly-notice"
                >
                  只读模式：不可登录授权、新建或绑定即梦画布
                </p>
              )}

              <div className="gen-ext-actions">
                <button
                  type="button"
                  className="gen-ext-btn gen-ext-btn--ghost"
                  disabled={dreaminaAuthBusy || dreaminaAuthFlowBusy}
                  data-testid="settings-dreamina-check-auth"
                  onClick={() => void loadDreaminaAuth()}
                >
                  <RefreshCw size={13} aria-hidden />
                  <span>{dreaminaAuthBusy ? "检测中…" : "检测"}</span>
                </button>
                <button
                  type="button"
                  className="gen-ext-btn gen-ext-btn--primary"
                  disabled={isReadOnly || dreaminaAuthFlowBusy}
                  data-testid="settings-dreamina-login"
                  onClick={() => void handleStartDreaminaAuth()}
                >
                  {dreaminaAuthFlowBusy ? (
                    <Loader2 size={13} className="animate-spin" aria-hidden />
                  ) : (
                    <KeyRound size={13} aria-hidden />
                  )}
                  <span>{dreaminaAuthFlowBusy ? "等待授权…" : "授权登录"}</span>
                </button>
                {dreaminaAuthFlowBusy && (
                  <button
                    type="button"
                    className="gen-ext-btn gen-ext-btn--ghost"
                    data-testid="settings-dreamina-cancel-wait"
                    onClick={() => void cancelActiveDreaminaWait(true)}
                  >
                    <X size={13} aria-hidden />
                    <span>取消等待</span>
                  </button>
                )}
              </div>

              {dreaminaChallenge && (
                <div className="gen-ext-auth-banner" data-testid="settings-dreamina-auth-banner" role="status">
                  <div className="gen-ext-actions">
                    <span>核对授权码后登录：</span>
                    {dreaminaChallenge.userCode && (
                      <span className="gen-ext-auth-code" data-testid="settings-dreamina-user-code">
                        {dreaminaChallenge.userCode}
                      </span>
                    )}
                    {(dreaminaChallenge.verificationUriComplete || dreaminaChallenge.verificationUri) && (
                      <button
                        type="button"
                        className="gen-ext-btn gen-ext-btn--ghost"
                        data-testid="settings-dreamina-auth-open-link"
                        onClick={(event) =>
                          onRequestOpenExternal(
                            dreaminaChallenge.verificationUriComplete ?? dreaminaChallenge.verificationUri,
                            event.currentTarget,
                          )
                        }
                      >
                        <ExternalLink size={12} aria-hidden />
                        <span>前往授权</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {dreaminaMessage && (
                <p className="gen-ext-feedback" data-tone={dreaminaMessage.tone} data-testid="settings-dreamina-message">
                  {dreaminaMessage.text}
                </p>
              )}

              <div className="gen-ext-field-grid">
                <label className="gen-ext-field">
                  <span>命令行路径</span>
                  <input
                    type="text"
                    className="gen-ext-input"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="留空自动查找"
                    value={dreaminaCliInput}
                    data-testid="settings-dreamina-cli-path"
                    onChange={(event) => setDreaminaCliInput(event.target.value)}
                  />
                </label>
                <label className="gen-ext-field">
                  <span>配置名称</span>
                  <input
                    type="text"
                    className="gen-ext-input"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="default"
                    value={dreaminaProfileInput}
                    data-testid="settings-dreamina-profile"
                    onChange={(event) => setDreaminaProfileInput(event.target.value)}
                  />
                </label>
              </div>
              <div className="gen-ext-actions">
                <button
                  type="button"
                  className="gen-ext-btn"
                  disabled={savingToggle}
                  data-testid="settings-dreamina-save-config"
                  onClick={() => void handleSaveDreaminaCli()}
                >
                  保存配置
                </button>
              </div>

              <div className="gen-ext-canvas-box" data-testid="settings-dreamina-canvas-section">
                <div className="gen-ext-panel__head">
                  <span className="gen-ext-panel__title">绑定画布</span>
                  {projectRoot && (
                    <button
                      type="button"
                      className="gen-ext-icon-btn"
                      aria-label="刷新画布"
                      title="刷新画布"
                      disabled={canvasBusy}
                      data-testid="settings-dreamina-canvas-refresh"
                      onClick={() => void loadDreaminaCanvas()}
                    >
                      <RefreshCw size={14} aria-hidden />
                    </button>
                  )}
                </div>

                {!projectRoot ? (
                  <p className="gen-ext-feedback" data-testid="settings-dreamina-canvas-no-project">
                    打开项目后可绑定画布
                  </p>
                ) : (
                  <>
                    <div className="gen-ext-canvas-row">
                      <div className="gen-ext-meta-item flex-1" data-testid="settings-dreamina-bound-canvas">
                        <span className="gen-ext-meta-item__label">当前画布</span>
                        <span className="gen-ext-meta-item__value">
                          {canvasState?.canvas
                            ? formatCanvasLabel(canvasState.canvas.title, canvasState.canvas.projectId)
                            : "未绑定"}
                        </span>
                      </div>
                      {canvasState?.canvas?.webUrl && (
                        <button
                          type="button"
                          className="gen-ext-btn gen-ext-btn--ghost"
                          data-testid="settings-dreamina-open-canvas"
                          onClick={(event) => onRequestOpenExternal(canvasState.canvas?.webUrl, event.currentTarget)}
                        >
                          <ExternalLink size={13} aria-hidden />
                          <span>打开画布</span>
                        </button>
                      )}
                    </div>

                    <div className="gen-ext-canvas-row">
                      <input
                        type="text"
                        className="gen-ext-input"
                        placeholder="新画布名称（可选）"
                        value={newCanvasTitle}
                        disabled={isReadOnly || canvasBusy}
                        data-testid="settings-dreamina-new-canvas-title"
                        onChange={(event) => setNewCanvasTitle(event.target.value)}
                      />
                      <button
                        type="button"
                        className="gen-ext-btn"
                        disabled={isReadOnly || canvasBusy}
                        data-testid="settings-dreamina-create-canvas"
                        onClick={() => void handleCreateCanvas()}
                      >
                        <Plus size={13} aria-hidden />
                        <span>新建画布</span>
                      </button>
                    </div>

                    {canvasState?.items && canvasState.items.length > 0 && (
                      <div className="gen-ext-canvas-row">
                        <select
                          className="gen-ext-select"
                          aria-label="选择已有即梦画布"
                          value={selectedExistingCanvasId}
                          disabled={isReadOnly || canvasBusy}
                          data-testid="settings-dreamina-canvas-select"
                          onChange={(event) => setSelectedExistingCanvasId(event.target.value)}
                        >
                          {canvasState.items.map((item) => (
                            <option key={item.projectId} value={item.projectId}>
                              {formatCanvasLabel(item.title, item.projectId)}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="gen-ext-btn gen-ext-btn--ghost"
                          disabled={isReadOnly || canvasBusy || !selectedExistingCanvasId}
                          data-testid="settings-dreamina-bind-canvas"
                          onClick={() => void handleBindExistingCanvas()}
                        >
                          切换绑定
                        </button>
                      </div>
                    )}

                    {canvasFeedback && (
                      <p className="gen-ext-feedback" data-tone={canvasFeedback.tone} data-testid="settings-dreamina-canvas-feedback">
                        {canvasFeedback.text}
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
          )}

          {ext.provider === "libtv" && (
            <div className="gen-ext-panel" data-testid="settings-libtv-panel">
              <div className="gen-ext-panel__head">
                <h3 className="gen-ext-panel__title">
                  <KeyRound size={14} aria-hidden />
                  <span>LibTV</span>
                </h3>
                <span
                  className={`gen-ext-pill ${ext.libtvCredentialsConfigured ? "gen-ext-pill--ok" : ""}`}
                  data-testid="settings-libtv-cred-status"
                >
                  {ext.libtvCredentialsConfigured ? "已配置" : "未配置"}
                </span>
              </div>

              <div className="gen-ext-field-grid">
                <label className="gen-ext-field">
                  <span>UserToken</span>
                  <input
                    type="password"
                    className="gen-ext-input"
                    autoComplete="new-password"
                    spellCheck={false}
                    placeholder={
                      ext.libtvCredentialsConfigured
                        ? "已保存，粘贴可覆盖"
                        : "输入 UserToken"
                    }
                    value={libtvTokenInput}
                    data-testid="settings-libtv-token-input"
                    onChange={(event) => setLibtvTokenInput(event.target.value)}
                  />
                </label>
                <label className="gen-ext-field">
                  <span>画布 ID</span>
                  <input
                    type="text"
                    className="gen-ext-input"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="留空使用默认"
                    value={libtvCanvasIdInput}
                    data-testid="settings-libtv-canvas-id"
                    onChange={(event) => setLibtvCanvasIdInput(event.target.value)}
                  />
                </label>
              </div>

              <details className="gen-ext-details" data-testid="settings-libtv-advanced">
                <summary>接口地址</summary>
                <div className="gen-ext-details__body">
                  <label className="gen-ext-field">
                    <span>账号接口地址</span>
                    <input
                      type="text"
                      className="gen-ext-input"
                      spellCheck={false}
                      autoComplete="off"
                      value={libtvAccountUrlInput}
                      data-testid="settings-libtv-account-url"
                      onChange={(event) => setLibtvAccountUrlInput(event.target.value)}
                    />
                  </label>
                  <label className="gen-ext-field">
                    <span>画布接口地址</span>
                    <input
                      type="text"
                      className="gen-ext-input"
                      spellCheck={false}
                      autoComplete="off"
                      value={libtvCanvasUrlInput}
                      data-testid="settings-libtv-canvas-url"
                      onChange={(event) => setLibtvCanvasUrlInput(event.target.value)}
                    />
                  </label>
                  <div className="gen-ext-actions">
                    <button
                      type="button"
                      className="gen-ext-btn gen-ext-btn--ghost"
                      disabled={libtvBusy}
                      data-testid="settings-libtv-save-config"
                      onClick={() => void handleSaveLibTvConfigOnly()}
                    >
                      保存地址
                    </button>
                  </div>
                </div>
              </details>

              <div className="gen-ext-actions">
                <button
                  type="button"
                  className="gen-ext-btn gen-ext-btn--primary"
                  disabled={libtvBusy}
                  data-testid="settings-libtv-save-cred"
                  onClick={() => void handleSaveLibTvCredentials()}
                >
                  {libtvBusy ? "保存中…" : "保存凭据"}
                </button>
                <button
                  type="button"
                  className="gen-ext-btn gen-ext-btn--ghost"
                  disabled={libtvTestBusy}
                  data-testid="settings-libtv-test"
                  onClick={() => void handleTestLibTvConnection()}
                >
                  <PlugZap size={13} aria-hidden />
                  <span>{libtvTestBusy ? "测试中…" : "测试连接"}</span>
                </button>
                <button
                  type="button"
                  className="gen-ext-btn gen-ext-btn--danger"
                  disabled={libtvBusy || !ext.libtvCredentialsConfigured}
                  data-testid="settings-libtv-clear-cred"
                  onClick={() => void handleClearLibTvCredentials()}
                >
                  <Trash2 size={13} aria-hidden />
                  <span>清除凭据</span>
                </button>
              </div>

              {libtvMessage && (
                <p className="gen-ext-feedback" data-tone={libtvMessage.tone} data-testid="settings-libtv-message">
                  {libtvMessage.text}
                </p>
              )}

              {libtvTestResult && (
                <p
                  className="gen-ext-feedback"
                  data-tone={libtvTestResult.ok ? "ok" : "danger"}
                  data-ok={libtvTestResult.ok ? "true" : "false"}
                  data-testid="settings-libtv-test-result"
                >
                  {libtvTestResult.message}
                  {libtvTestResult.ok && libtvTestResult.projectsCount !== undefined
                    ? ` · ${libtvTestResult.projectsCount} 个画布`
                    : ""}
                </p>
              )}
            </div>
          )}

          {ext.provider === "mock" && (
            <div className="gen-ext-panel" data-testid="settings-mock-panel">
              <div className="gen-ext-panel__head">
                <h3 className="gen-ext-panel__title">
                  <CheckCircle2 size={14} aria-hidden />
                  <span>本地模拟</span>
                </h3>
              </div>
              <p className="gen-ext-feedback" data-testid="settings-mock-description">
                离线模拟生成并写入暗房，0 费用
              </p>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** 设置页「外部只读参考清单」管理区（查看/添加/缺失重连/移除，只读绝不写回原盘）。 */
export function ExternalRefsSettingsPane({ projectKey }: { projectKey: string | null }) {
  const [refs, setRefs] = useState<ExternalRefView[]>([]);
  const [loading, setLoading] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const projectKeyRef = useRef(projectKey);
  projectKeyRef.current = projectKey;
  const prevProjectKeyRef = useRef(projectKey);
  const addBusyRef = useRef(false);
  const refActionBusyRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevProjectKeyRef.current === projectKey) return;
    prevProjectKeyRef.current = projectKey;
    loadSeqRef.current += 1;
    addBusyRef.current = false;
    refActionBusyRef.current = null;
    setAddBusy(false);
    setBusyId(null);
    setRefs([]);
    setError(null);
    setLoading(Boolean(projectKey));
  }, [projectKey]);

  const loadRefs = useCallback(async (options?: { preserveError?: boolean }) => {
    const seq = ++loadSeqRef.current;
    const startedKey = projectKeyRef.current;
    if (!startedKey) {
      if (mountedRef.current) {
        setRefs([]);
        setLoading(false);
      }
      return;
    }
    setLoading(true);
    if (!options?.preserveError) setError(null);
    try {
      const res = await externalRefsClient.listExternalRefs();
      if (!mountedRef.current || seq !== loadSeqRef.current || projectKeyRef.current !== startedKey) return;
      setRefs(res.refs);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current || projectKeyRef.current !== startedKey) return;
      if (!options?.preserveError) {
        setError(err instanceof Error ? err.message : "外部参考清单读取失败");
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current && projectKeyRef.current === startedKey) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRefs();
  }, [projectKey, loadRefs]);

  const handleAddRefs = useCallback(async () => {
    if (!projectKeyRef.current || addBusyRef.current) return;
    const startedKey = projectKeyRef.current;
    addBusyRef.current = true;
    setAddBusy(true);
    setError(null);
    let addedAny = false;
    let failed = false;
    try {
      const paths = await getDesktopBridge().selectFiles({ multiple: true });
      if (!mountedRef.current || projectKeyRef.current !== startedKey || !Array.isArray(paths) || paths.length === 0) return;
      for (const p of paths) {
        if (!mountedRef.current || projectKeyRef.current !== startedKey) return;
        await externalRefsClient.addExternalRef({ path: p, grant: "persistent", source: "settings" });
        addedAny = true;
      }
    } catch (err: unknown) {
      failed = true;
      if (mountedRef.current && projectKeyRef.current === startedKey) {
        setError(err instanceof Error ? err.message : "添加外部参考失败");
      }
    } finally {
      if (addedAny && mountedRef.current && projectKeyRef.current === startedKey) {
        await loadRefs({ preserveError: failed });
      }
      if (projectKeyRef.current === startedKey) {
        addBusyRef.current = false;
        if (mountedRef.current) setAddBusy(false);
      }
    }
  }, [loadRefs]);

  if (!projectKey) {
    return (
      <section className="settings-pane" data-testid="settings-external-refs">
        <p className="text-ink-muted">打开项目后可用</p>
      </section>
    );
  }

  return (
    <section className="settings-pane space-y-3" aria-label="外部参考" data-testid="settings-external-refs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="settings-pane__title">外部参考</h2>
          <p className="text-body-sm text-[var(--wb-ink-secondary)]">
            只读查看，不改动原文件
          </p>
        </div>
        <div className="flex gap-1.5">
          <button
            type="button"
            className="settings-btn"
            disabled={addBusy || loading}
            onClick={() => void handleAddRefs()}
            data-testid="external-refs-add"
          >
            {addBusy ? "添加中…" : "添加"}
          </button>
          <button
            type="button"
            className="settings-btn settings-btn--ghost"
            disabled={loading || addBusy}
            onClick={() => void loadRefs()}
            data-testid="external-refs-refresh"
          >
            刷新
          </button>
        </div>
      </div>
      {error && <p className="settings-error" role="alert">{error}</p>}
      {loading && <p className="text-body-sm text-[var(--wb-ink-secondary)]">加载中…</p>}
      {!loading && refs.length === 0 && (
        <p className="text-body-sm text-[var(--wb-ink-secondary)]" data-testid="external-refs-empty">
          暂无外部参考
        </p>
      )}
      {refs.length > 0 && (
        <ul className="space-y-2" data-testid="external-refs-list">
          {refs.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2 border-t border-[var(--wb-hairline)]"
              data-testid="external-ref-row"
              data-status={item.exists ? "ok" : "missing"}
            >
              <div className="min-w-0 flex-1">
                <p className="text-body-sm font-medium truncate">
                  {item.label}
                  <span className="ml-2 text-[11px] text-[var(--wb-ink-3)]">
                    {item.grant === "persistent" ? "长期只读" : "本次有效"}
                  </span>
                  {!item.exists && (
                    <span className="ml-1.5 rounded bg-[var(--wb-warn-wash)] px-1.5 py-0.5 text-[11px] text-[var(--wb-warn)]">
                      文件缺失
                    </span>
                  )}
                </p>
                <p className="text-label-xs text-[var(--wb-ink-secondary)] truncate">{item.path}</p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {!item.exists && (
                  <button
                    type="button"
                    className="settings-btn"
                    disabled={busyId !== null}
                    onClick={() => {
                      if (!projectKeyRef.current || refActionBusyRef.current !== null) return;
                      const startedKey = projectKeyRef.current;
                      refActionBusyRef.current = item.id;
                      setBusyId(item.id);
                      void getDesktopBridge()
                        .selectFiles({ multiple: false })
                        .then(async (pickedPaths) => {
                          const picked = Array.isArray(pickedPaths) ? pickedPaths[0] : undefined;
                          if (!picked || !mountedRef.current || projectKeyRef.current !== startedKey) return;
                          await externalRefsClient.relinkExternalRef(item.id, picked);
                          if (mountedRef.current && projectKeyRef.current === startedKey) await loadRefs();
                        })
                        .catch((err: unknown) => {
                          if (mountedRef.current && projectKeyRef.current === startedKey) {
                            setError(err instanceof Error ? err.message : "重新关联失败");
                          }
                        })
                        .finally(() => {
                          if (projectKeyRef.current === startedKey) {
                            refActionBusyRef.current = null;
                            if (mountedRef.current) setBusyId(null);
                          }
                        });
                    }}
                    data-testid="external-ref-relink"
                  >
                    重选
                  </button>
                )}
                <button
                  type="button"
                  className="settings-btn settings-btn--ghost"
                  disabled={busyId !== null}
                  onClick={() => {
                    if (!projectKeyRef.current || refActionBusyRef.current !== null) return;
                    const startedKey = projectKeyRef.current;
                    refActionBusyRef.current = item.id;
                    setBusyId(item.id);
                    void externalRefsClient
                      .removeExternalRef(item.id)
                      .then(() => {
                        if (mountedRef.current && projectKeyRef.current === startedKey) return loadRefs();
                        return undefined;
                      })
                      .catch((err: unknown) => {
                        if (mountedRef.current && projectKeyRef.current === startedKey) {
                          setError(err instanceof Error ? err.message : "移除失败");
                        }
                      })
                      .finally(() => {
                        if (projectKeyRef.current === startedKey) {
                          refActionBusyRef.current = null;
                          if (mountedRef.current) setBusyId(null);
                        }
                      });
                  }}
                  data-testid="external-ref-remove"
                >
                  移除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const WRITE_MODES: ReadonlyArray<{ value: WriteMode; title: string; detail: string }> = [
  { value: "readonly", title: "只读档", detail: "仅查看，不修改文件" },
  { value: "approval", title: "审批档", detail: "确认后写入" },
  { value: "direct", title: "直写档", detail: "日常修改直接保存" },
];

const THEME_MODES: ReadonlyArray<{ value: ThemeMode; title: string }> = [
  { value: "dark", title: "深色" },
  { value: "light", title: "浅色" },
  { value: "system", title: "跟随系统" },
];

const SAVE_ADVICE: Record<string, string> = {
  "settings-invalid": "按提示改动对应项后重试；本次没有写入任何改动。",
  "settings-save-failed": "检查应用数据目录是否可写，处理后重试。",
};

function adviceFor(code: string): string {
  return SAVE_ADVICE[code] ?? errorGuidance(code).advice;
}

function toMessage(error: unknown): string {
  if (error instanceof ApiError) return `${error.message}（下一步：${adviceFor(error.code)}）`;
  return error instanceof Error ? error.message : String(error);
}

const OFFICIAL_FFMPEG_NOTICE = "This software uses libraries from the FFmpeg project under the LGPLv2.1.";

function readBuildMetadata(): { buildTime: string; gitSha: string } {
  const buildTime = typeof __AVW_BUILD_TIME__ !== "undefined" ? __AVW_BUILD_TIME__ : "";
  const gitSha = typeof __AVW_GIT_SHA__ !== "undefined" ? __AVW_GIT_SHA__ : "";
  return { buildTime, gitSha };
}

function formatBuildTime(raw: string): string {
  if (!raw) return "";
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/u);
  return match ? `${match[1]} ${match[2]} UTC` : raw;
}

const FALLBACK_ISOLATION_LAYERS: AboutInfoView["isolationLayers"] = [
  {
    id: "app",
    title: "第一层：软件本体与随包组件",
    locationNote: "程序安装目录（含随包 FFmpeg 与 LICENSES）",
    description: "只存放程序文件、精简纯 LGPL FFmpeg 共享库与开源许可文本；覆盖安装或卸载仅清理软件本体。",
  },
  {
    id: "settings",
    title: "第二层：全局配置与诊断包",
    locationNote: "系统应用数据目录（settings.json、diagnostics/）",
    description: "保存外观主题、写入档位、默认项目目录、外部 FFmpeg 路径与诊断包；卸载与升级默认保留不丢失。",
  },
  {
    id: "project",
    title: "第三层：项目目录",
    locationNote: "你自选的每个独立项目文件夹",
    description: "存放剧本、设定、镜头表、素材与导出成片；软件升级、覆盖安装与卸载绝不触碰项目目录。",
  },
];

interface Draft {
  writeMode: WriteMode;
  themeMode: ThemeMode;
  defaultWorkspaceDir: string | null;
}

function draftFromView(view: AppSettingsView): Draft {
  return {
    writeMode: view.writeMode.value,
    themeMode: view.themeMode ?? "dark",
    defaultWorkspaceDir: view.defaultWorkspaceDir ?? null,
  };
}

export function SettingsPage({
  onClose,
  registerCloseHandler,
}: {
  onClose?: () => void;
  registerCloseHandler?: (handler: (() => void) | null) => void;
} = {}) {
  const [view, setView] = useState<AppSettingsView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [tab, setTab] = useState<TabId>("general");
  const [generationPaneMounted, setGenerationPaneMounted] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingWorkspace, setSavingWorkspace] = useState(false);

  const [diagPreview, setDiagPreview] = useState<DiagnosticPreviewResult | null>(null);
  const [diagExport, setDiagExport] = useState<DiagnosticExportResult | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagError, setDiagError] = useState<string | null>(null);
  const diagAttemptedRef = useRef(false);
  const [aboutInfo, setAboutInfo] = useState<AboutInfoView | null>(null);
  const [aboutError, setAboutError] = useState<string | null>(null);
  const [aboutLoading, setAboutLoading] = useState(false);
  const aboutAttemptedRef = useRef(false);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [pendingExternalUrl, setPendingExternalUrl] = useState<string | null>(null);
  const externalReturnFocusRef = useRef<HTMLButtonElement | null>(null);
  const [ffmpegPathInput, setFfmpegPathInput] = useState("");
  const [ffmpegProbeBusy, setFfmpegProbeBusy] = useState(false);
  const [ffmpegSaveBusy, setFfmpegSaveBusy] = useState(false);
  const [ffmpegProbeResult, setFfmpegProbeResult] = useState<FfmpegProbeResult | null>(null);
  const [ffmpegActionMessage, setFfmpegActionMessage] = useState<string | null>(null);

  const project = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);

  const mountedRef = useRef(true);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const selfSettingsBroadcastRef = useRef(false);
  const viewRef = useRef<AppSettingsView | null>(null);
  const lastServerExternalFfmpegRef = useRef<string | null | undefined>(undefined);
  const draftRef = useRef<Draft | null>(null);
  const inFlightRef = useRef<Set<Promise<boolean>>>(new Set());
  const persistSeqRef = useRef(0);
  const viewReadSeqRef = useRef(0);
  const aboutSeqRef = useRef(0);
  const diagBusyRef = useRef(false);
  const diagSeqRef = useRef(0);
  const ffmpegPickBusyRef = useRef(false);
  const ffmpegProbeSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (tab === "generation") {
      setGenerationPaneMounted(true);
    }
  }, [tab]);

  const absorbView = useCallback((next: AppSettingsView): void => {
    viewRef.current = next;
    setView(next);
    const nextExternalFfmpeg = next.externalFfmpegPath ?? null;
    if (lastServerExternalFfmpegRef.current === undefined || lastServerExternalFfmpegRef.current !== nextExternalFfmpeg) {
      lastServerExternalFfmpegRef.current = nextExternalFfmpeg;
      setFfmpegPathInput(nextExternalFfmpeg ?? "");
    }
    const nextDraft = draftFromView(next);
    draftRef.current = nextDraft;
    setDraft(nextDraft);
  }, []);

  const broadcastViewUpdated = useCallback((saved: AppSettingsView): void => {
    selfSettingsBroadcastRef.current = true;
    try {
      window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: saved }));
    } finally {
      selfSettingsBroadcastRef.current = false;
    }
  }, []);

  const persistPatchWithMeta = useCallback(async (patch: AppSettingsSaveInput): Promise<{ ok: boolean; isLatest: boolean }> => {
    const seq = ++persistSeqRef.current;
    let isLatest = true;
    const task = (async (): Promise<boolean> => {
      try {
        const saved = await desktopClient.saveAppSettings(patch);
        isLatest = seq === persistSeqRef.current;
        if (!mountedRef.current) return true;
        if (isLatest) {
          absorbView(saved);
          broadcastViewUpdated(saved);
          setError(null);
        }
        if (patch.generationExtension !== undefined) {
          notifyGenerationExtensionChanged();
        }
        return true;
      } catch (cause: unknown) {
        isLatest = seq === persistSeqRef.current;
        if (mountedRef.current && isLatest) {
          setError(`保存没有成功：${toMessage(cause)}`);
        }
        return false;
      }
    })();
    inFlightRef.current.add(task);
    void task.finally(() => {
      inFlightRef.current.delete(task);
    });
    const ok = await task;
    return { ok, isLatest };
  }, [absorbView, broadcastViewUpdated]);

  const persistPatch = useCallback(async (patch: AppSettingsSaveInput): Promise<boolean> => {
    const res = await persistPatchWithMeta(patch);
    return res.ok;
  }, [persistPatchWithMeta]);

  const flushAndThen = useCallback((after: () => void): void => {
    const pending = [...inFlightRef.current];
    if (pending.length === 0) {
      after();
      return;
    }
    void Promise.all(pending).then((outcomes) => {
      if (!mountedRef.current) return;
      if (outcomes.every(Boolean)) after();
    });
  }, []);

  const close = useCallback((): void => {
    flushAndThen(() => {
      closeRef.current?.();
    });
  }, [flushAndThen]);

  useEffect(() => {
    registerCloseHandler?.(close);
    return () => {
      registerCloseHandler?.(null);
    };
  }, [registerCloseHandler, close]);

  const navigateToProjectConfig = useCallback((): void => {
    flushAndThen(() => {
      navigate("project-config", {}, { skipGuards: true });
    });
  }, [flushAndThen]);

  const load = useCallback(async (): Promise<void> => {
    const readToken = ++viewReadSeqRef.current;
    setLoadError(null);
    setError(null);
    try {
      const next = await desktopClient.getAppSettings();
      if (!mountedRef.current || readToken !== viewReadSeqRef.current) return;
      absorbView(next);
    } catch (cause: unknown) {
      if (!mountedRef.current || readToken !== viewReadSeqRef.current) return;
      setView(null);
      draftRef.current = null;
      setDraft(null);
      setLoadError(toMessage(cause));
    }
  }, [absorbView]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onSettingsUpdated = (event: Event): void => {
      if (selfSettingsBroadcastRef.current) return;
      const detail = (event as CustomEvent<AppSettingsView>).detail;
      if (!detail || !draftRef.current) return;
      const nextWrite = detail.writeMode?.value;
      const nextTheme = detail.themeMode;
      const nextDefaultDir = detail.defaultWorkspaceDir;
      if (
        (nextWrite !== undefined && nextWrite !== draftRef.current.writeMode)
        || (nextTheme !== undefined && nextTheme !== draftRef.current.themeMode)
        || (nextDefaultDir !== undefined && nextDefaultDir !== draftRef.current.defaultWorkspaceDir)
      ) {
        const nextDraft: Draft = {
          writeMode: nextWrite ?? draftRef.current.writeMode,
          themeMode: nextTheme ?? draftRef.current.themeMode,
          defaultWorkspaceDir: nextDefaultDir !== undefined ? nextDefaultDir : draftRef.current.defaultWorkspaceDir,
        };
        draftRef.current = nextDraft;
        setDraft(nextDraft);
      }
    };
    window.addEventListener("avw-settings-updated", onSettingsUpdated);
    return () => {
      window.removeEventListener("avw-settings-updated", onSettingsUpdated);
    };
  }, []);

  const loadDiagnosticPreview = useCallback(async (): Promise<void> => {
    if (diagBusyRef.current) return;
    diagAttemptedRef.current = true;
    diagBusyRef.current = true;
    const seq = ++diagSeqRef.current;
    setDiagBusy(true);
    setDiagError(null);
    try {
      const preview = await desktopClient.previewDiagnosticPack();
      if (!mountedRef.current || seq !== diagSeqRef.current) return;
      setDiagPreview(preview);
      if (!preview.ok && preview.error) setDiagError(preview.error.message);
    } catch (cause: unknown) {
      if (mountedRef.current && seq === diagSeqRef.current) setDiagError(toMessage(cause));
    } finally {
      if (seq === diagSeqRef.current) {
        diagBusyRef.current = false;
        if (mountedRef.current) setDiagBusy(false);
      }
    }
  }, []);

  const exportDiagnosticZip = async (): Promise<void> => {
    if (diagBusyRef.current) return;
    diagBusyRef.current = true;
    const seq = ++diagSeqRef.current;
    setDiagBusy(true);
    setDiagError(null);
    try {
      const exported = await desktopClient.exportDiagnosticPack();
      if (!mountedRef.current || seq !== diagSeqRef.current) return;
      setDiagExport(exported);
      if (!exported.ok && exported.error) setDiagError(exported.error.message);
    } catch (cause: unknown) {
      if (mountedRef.current && seq === diagSeqRef.current) setDiagError(toMessage(cause));
    } finally {
      if (seq === diagSeqRef.current) {
        diagBusyRef.current = false;
        if (mountedRef.current) setDiagBusy(false);
      }
    }
  };

  const loadAboutInfo = useCallback(async (): Promise<void> => {
    const seq = ++aboutSeqRef.current;
    setAboutLoading(true);
    setAboutError(null);
    try {
      const info = await desktopClient.getAboutInfo();
      if (!mountedRef.current || seq !== aboutSeqRef.current) return;
      setAboutInfo(info);
      setAboutError(null);
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== aboutSeqRef.current) return;
      setAboutError(toMessage(cause) || "环境信息检测失败");
    } finally {
      if (mountedRef.current && seq === aboutSeqRef.current) setAboutLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === "diagnostics" && !diagAttemptedRef.current && diagPreview === null && !diagBusy) {
      diagAttemptedRef.current = true;
      void loadDiagnosticPreview();
    }
    if (tab === "diagnostics" && !aboutAttemptedRef.current) {
      aboutAttemptedRef.current = true;
      void loadAboutInfo();
    }
  }, [tab, diagPreview, diagBusy, loadDiagnosticPreview, loadAboutInfo]);

  const handleCheckUpdate = async (): Promise<void> => {
    setUpdateBusy(true);
    try {
      const res = await desktopClient.checkForUpdates();
      if (mountedRef.current) setUpdateResult(res);
    } catch (cause: unknown) {
      if (mountedRef.current) {
        setUpdateResult({
          ok: false,
          checkedAt: new Date().toISOString(),
          currentVersion: aboutInfo?.version ?? "0.1.0",
          hasUpdate: false,
          latestVersion: null,
          downloadUrl: null,
          releaseNotes: null,
          publishedAt: null,
          message: `检查更新失败：${toMessage(cause)}`,
        });
      }
    } finally {
      if (mountedRef.current) setUpdateBusy(false);
    }
  };

  const handleSaveExternalFfmpeg = async (nextPath: string | null): Promise<void> => {
    const trimmed = nextPath?.trim() ?? "";
    const normalized = trimmed.length > 0 ? trimmed : null;
    setFfmpegSaveBusy(true);
    setFfmpegActionMessage(null);
    try {
      const ok = await persistPatch({ externalFfmpegPath: normalized });
      if (!mountedRef.current || !ok) return;
      if (normalized === null) {
        setFfmpegPathInput("");
      }
      setFfmpegProbeResult(null);
      setFfmpegActionMessage(
        normalized
          ? "已保存外部路径"
          : "已恢复内置版",
      );
      await loadAboutInfo();
    } finally {
      if (mountedRef.current) setFfmpegSaveBusy(false);
    }
  };

  const handlePickExternalFfmpeg = async (): Promise<void> => {
    if (ffmpegPickBusyRef.current) return;
    ffmpegPickBusyRef.current = true;
    setFfmpegActionMessage(null);
    try {
      const isWindows = typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent);
      const picked = await getDesktopBridge().selectFiles({
        title: isWindows ? "选择本地 ffmpeg.exe" : "选择本地 ffmpeg",
        multiple: false,
        ...(isWindows ? { filters: [{ name: "FFmpeg 可执行文件", extensions: ["exe"] }] } : {}),
      });
      if (!mountedRef.current) return;
      const first = picked[0]?.trim();
      if (!first) return;
      setFfmpegPathInput(first);
      await handleSaveExternalFfmpeg(first);
    } catch (cause: unknown) {
      if (mountedRef.current) setFfmpegActionMessage(`未能打开文件选择器：${toMessage(cause)}`);
    } finally {
      ffmpegPickBusyRef.current = false;
    }
  };

  const handleProbeFfmpeg = async (): Promise<void> => {
    const candidate = ffmpegPathInput.trim();
    const seq = ++ffmpegProbeSeqRef.current;
    setFfmpegProbeBusy(true);
    setFfmpegActionMessage(null);
    try {
      const res = await desktopClient.probeFfmpeg(candidate.length > 0 ? candidate : undefined);
      if (mountedRef.current && seq === ffmpegProbeSeqRef.current) setFfmpegProbeResult(res);
    } catch (cause: unknown) {
      if (mountedRef.current && seq === ffmpegProbeSeqRef.current) {
        setFfmpegProbeResult({
          ok: false,
          executablePath: candidate,
          version: null,
          isGpl: false,
          isLgpl: false,
          summary: "",
          message: `FFmpeg 版本探测失败：${toMessage(cause)}`,
        });
      }
    } finally {
      if (mountedRef.current && seq === ffmpegProbeSeqRef.current) setFfmpegProbeBusy(false);
    }
  };

  const handlePickDefaultWorkspace = async (): Promise<void> => {
    setSavingWorkspace(true);
    try {
      const picked = await desktopClient.selectDirectory();
      if (!picked || !mountedRef.current) return;
      const previous = draftRef.current;
      if (previous) {
        const nextDraft = { ...previous, defaultWorkspaceDir: picked };
        draftRef.current = nextDraft;
        setDraft(nextDraft);
      }
      const res = await persistPatchWithMeta({ defaultWorkspaceDir: picked });
      if (!res.ok && res.isLatest && mountedRef.current) {
        const rollback = viewRef.current ? draftFromView(viewRef.current) : previous;
        if (rollback) {
          draftRef.current = rollback;
          setDraft(rollback);
        }
      }
    } catch (cause: unknown) {
      if (mountedRef.current) setError(`选择默认目录失败：${toMessage(cause)}`);
    } finally {
      if (mountedRef.current) setSavingWorkspace(false);
    }
  };

  const handleClearDefaultWorkspace = async (): Promise<void> => {
    setSavingWorkspace(true);
    try {
      const previous = draftRef.current;
      if (previous) {
        const nextDraft = { ...previous, defaultWorkspaceDir: null };
        draftRef.current = nextDraft;
        setDraft(nextDraft);
      }
      const res = await persistPatchWithMeta({ defaultWorkspaceDir: null });
      if (!res.ok && res.isLatest && mountedRef.current) {
        const rollback = viewRef.current ? draftFromView(viewRef.current) : previous;
        if (rollback) {
          draftRef.current = rollback;
          setDraft(rollback);
        }
      }
    } finally {
      if (mountedRef.current) setSavingWorkspace(false);
    }
  };

  const updateGeneral = (patch: Partial<Draft>): void => {
    const previous = draftRef.current;
    if (!previous) return;
    if (patch.themeMode !== undefined) {
      applyDocumentTheme(patch.themeMode);
      window.dispatchEvent(new CustomEvent("avw-theme-change", { detail: { themeMode: patch.themeMode } }));
    }
    const nextDraft = { ...previous, ...patch };
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    const saveInput: AppSettingsSaveInput = {};
    if (patch.writeMode !== undefined) saveInput.writeMode = patch.writeMode;
    if (patch.themeMode !== undefined) saveInput.themeMode = patch.themeMode;
    if (patch.defaultWorkspaceDir !== undefined) saveInput.defaultWorkspaceDir = patch.defaultWorkspaceDir;
    void persistPatchWithMeta(saveInput).then((res) => {
      if (!res.ok && res.isLatest && mountedRef.current) {
        const rollback = viewRef.current ? draftFromView(viewRef.current) : previous;
        draftRef.current = rollback;
        setDraft(rollback);
        if (patch.themeMode !== undefined) {
          applyDocumentTheme(rollback.themeMode);
          window.dispatchEvent(new CustomEvent("avw-theme-change", { detail: { themeMode: rollback.themeMode } }));
        }
      }
    });
  };

  let body: React.ReactNode;
  if (loadError !== null) {
    body = (
      <div className="settings-blank" data-testid="settings-load-failed">
        <p>{loadError}</p>
        <button type="button" className="settings-btn" onClick={() => void load()} data-testid="settings-reload">刷新</button>
      </div>
    );
  } else if (draft === null || view === null) {
    body = <div className="settings-blank">加载中…</div>;
  } else {
    const generalPane = (
      <div className="settings-stack" data-testid="settings-write-mode">
        <div className="settings-choices" role="radiogroup" aria-label="写入档位">
          {WRITE_MODES.map((item) => (
            <label key={item.value} className="settings-choice" data-checked={draft.writeMode === item.value ? "true" : "false"}>
              <input
                type="radio"
                name="write-mode"
                value={item.value}
                checked={draft.writeMode === item.value}
                onChange={() => updateGeneral({ writeMode: item.value })}
              />
              <span className="settings-choice__text">
                <span className="settings-choice__title">{item.title}</span>
                <span className="settings-choice__detail">{item.detail}</span>
              </span>
            </label>
          ))}
        </div>
        {draft.writeMode === "direct" && (
          <p className="settings-warning" data-testid="settings-write-mode-warning">
            跨场次高风险改动仍需确认
          </p>
        )}

        <div className="settings-choices pt-3 border-t border-[var(--wb-hairline)]" role="radiogroup" aria-label="界面主题" data-testid="settings-theme-mode" style={{ marginTop: 12 }}>
          {THEME_MODES.map((item) => (
            <label key={item.value} className="settings-choice" data-checked={draft.themeMode === item.value ? "true" : "false"}>
              <input
                type="radio"
                name="theme-mode"
                value={item.value}
                checked={draft.themeMode === item.value}
                onChange={() => updateGeneral({ themeMode: item.value })}
              />
              <span className="settings-choice__text">
                <span className="settings-choice__title">{item.title}</span>
              </span>
            </label>
          ))}
        </div>

        <section
          className="pt-3 border-t border-[var(--wb-hairline)] space-y-2"
          style={{ marginTop: 12 }}
          aria-label="默认项目目录"
          data-testid="settings-default-workspace"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--wb-ink)]">
                <FolderOpen aria-hidden size={14} />
                <span>默认项目目录</span>
              </div>
              <p className="mt-1 text-xs text-[var(--wb-ink-secondary)]">
                新建与打开的默认位置
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                className="settings-btn inline-flex items-center gap-1.5"
                disabled={savingWorkspace}
                data-testid="settings-default-workspace-pick"
                onClick={() => void handlePickDefaultWorkspace()}
              >
                <FolderOpen aria-hidden size={13} />
                选择目录
              </button>
              <button
                type="button"
                className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
                disabled={savingWorkspace || !draft.defaultWorkspaceDir}
                data-testid="settings-default-workspace-clear"
                onClick={() => void handleClearDefaultWorkspace()}
              >
                <Trash2 aria-hidden size={13} />
                清除
              </button>
            </div>
          </div>
          <p
            className="rounded bg-[var(--wb-input-bg)] px-2.5 py-1.5 text-xs break-all text-[var(--wb-ink-secondary)]"
            data-testid="settings-default-workspace-value"
          >
            {draft.defaultWorkspaceDir ?? "未设置"}
          </p>
        </section>

        <section
          className="pt-3 border-t border-[var(--wb-hairline)]"
          style={{ marginTop: 12 }}
          aria-label="快捷键"
          data-testid="settings-shortcuts-card"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--wb-ink)] mb-2">
            <Keyboard aria-hidden size={14} />
            <span>快捷键</span>
          </div>
          <div className="grid gap-1.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--wb-ink-secondary)]">应用设置</span>
              <kbd className="rounded bg-[var(--wb-input-bg)] px-1.5 py-0.5 font-mono text-[11px]">Ctrl+,</kbd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--wb-ink-secondary)]">撤销 / 重做</span>
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded bg-[var(--wb-input-bg)] px-1.5 py-0.5 font-mono text-[11px]">Ctrl+Z</kbd>
                <span className="text-[var(--wb-ink-secondary)]">/</span>
                <kbd className="rounded bg-[var(--wb-input-bg)] px-1.5 py-0.5 font-mono text-[11px]">Ctrl+Y</kbd>
              </span>
            </div>
          </div>
        </section>
      </div>
    );

    const effectiveExternalFfmpeg = view.externalFfmpegPath ?? null;
    const ffmpegStatus = aboutInfo?.ffmpeg;
    const isolationLayers = aboutInfo?.isolationLayers ?? FALLBACK_ISOLATION_LAYERS;
    const licenseEntries = aboutInfo?.licenses ?? [];
    const { buildTime, gitSha } = readBuildMetadata();

    const diagnosticsPane = (
      <div className="settings-stack" data-testid="settings-diagnostics">
        <section className="space-y-2.5" data-testid="about-summary">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <Info aria-hidden size={15} />
                <span className="text-sm font-semibold">AVW Desktop v{aboutInfo?.version ?? "0.1.0"}</span>
              </div>
              {(buildTime || gitSha) && (
                <p className="text-[11px] font-mono text-[var(--wb-ink-secondary)]" data-testid="about-build-meta">
                  {[
                    buildTime ? `构建时间 ${formatBuildTime(buildTime)}` : "",
                    gitSha ? `Commit ${gitSha}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}
            </div>
            <button
              type="button"
              className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
              disabled={updateBusy}
              data-testid="about-check-update"
              onClick={() => void handleCheckUpdate()}
            >
              <Globe aria-hidden size={13} />
              {updateBusy ? "检查中…" : "检查更新"}
            </button>
          </div>
          <p
            className="rounded bg-[var(--wb-input-bg)] px-2.5 py-1.5 font-mono text-xs select-text"
            data-testid="about-ffmpeg-notice"
          >
            {aboutInfo?.ffmpegNotice ?? OFFICIAL_FFMPEG_NOTICE}
          </p>
          {!updateBusy && updateResult !== null && (
            <div
              className={
                updateResult.ok
                  ? "rounded bg-[var(--wb-input-bg)] p-2.5 text-xs space-y-2"
                  : "rounded border border-[var(--wb-danger)]/40 bg-[var(--diff-del-bg)] p-2.5 text-xs text-[var(--wb-danger)] space-y-2"
              }
              data-ok={updateResult.ok ? "true" : "false"}
              data-testid="about-update-result"
              role={updateResult.ok ? "status" : "alert"}
            >
              <p>{updateResult.message}</p>
              {updateResult.releaseNotes && updateResult.releaseNotes.trim().length > 0 && (
                <pre
                  className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-black/15 p-2 text-[11px] text-[var(--wb-ink-2)]"
                  data-testid="about-update-notes"
                >
                  {updateResult.releaseNotes}
                </pre>
              )}
              {updateResult.hasUpdate && updateResult.downloadUrl && (
                <button
                  type="button"
                  className="settings-btn inline-flex items-center gap-1.5"
                  data-testid="about-open-download"
                  onClick={(event) => {
                    externalReturnFocusRef.current = event.currentTarget;
                    setPendingExternalUrl(updateResult.downloadUrl);
                  }}
                >
                  <Globe aria-hidden size={13} />
                  去下载
                </button>
              )}
            </div>
          )}
        </section>

        <section className="pt-3 border-t border-[var(--wb-hairline)]" data-testid="about-isolation">
          <details className="text-xs space-y-1.5">
            <summary className="cursor-pointer font-semibold text-[var(--wb-ink)]">数据隔离说明</summary>
            <ul className="mt-1.5 space-y-1 pl-4 list-disc text-[var(--wb-ink-secondary)]">
              {isolationLayers.map((layer) => (
                <li key={layer.id}>
                  {layer.id === "app"
                    ? "程序目录：仅含程序与 FFmpeg，卸载只清程序"
                    : layer.id === "settings"
                      ? "应用数据：保存设置与诊断包，升级保留"
                      : "项目目录：存放项目文件，升级与卸载不触碰项目目录"}
                </li>
              ))}
            </ul>
          </details>
        </section>

        <section className="pt-3 border-t border-[var(--wb-hairline)] space-y-2.5" data-testid="about-ffmpeg-config">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Info aria-hidden size={14} />
              <h3 className="text-xs font-semibold">本地 FFmpeg</h3>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="text-[11px] text-[var(--wb-ink-2)]"
                data-testid="about-ffmpeg-mode"
              >
                {ffmpegStatus?.mode === "external-configured"
                  ? "外部 FFmpeg"
                  : ffmpegStatus?.mode === "bundled-lgpl"
                    ? effectiveExternalFfmpeg
                      ? "已改用内置组件（自选路径无效）"
                      : "内置 LGPL 版"
                    : ffmpegStatus?.mode === "external-env"
                      ? effectiveExternalFfmpeg
                        ? "已改用系统工具（自选路径无效）"
                        : "环境变量 FFmpeg"
                      : ffmpegStatus?.mode === "missing"
                        ? effectiveExternalFfmpeg
                          ? "自选路径无效 · 未检测到 FFmpeg"
                          : "未检测到内置版"
                        : aboutError !== null && !aboutLoading
                          ? "检测失败"
                          : "检测中…"}
              </span>
              {ffmpegStatus && (
                <span
                  className={ffmpegStatus.fontsAvailable ? "text-[11px] text-[var(--wb-ok)]" : "text-[11px] text-[var(--wb-warn)]"}
                  data-testid="about-ffmpeg-fonts"
                >
                  {`中文字幕字体：${ffmpegStatus.fontsAvailable ? "已就绪" : "未检测到"}`}
                </span>
              )}
              {aboutError !== null && !aboutLoading && (
                <button
                  type="button"
                  className="settings-btn settings-btn--ghost inline-flex items-center gap-1"
                  data-testid="about-info-retry"
                  onClick={() => void loadAboutInfo()}
                >
                  <RefreshCw aria-hidden size={12} />
                  <span>重试检测</span>
                </button>
              )}
            </div>
          </div>
          {aboutError !== null && !aboutLoading && (
            <p className="text-xs text-[var(--wb-danger)]" role="alert" data-testid="about-info-error">
              {`环境信息检测失败：${aboutError}`}
            </p>
          )}
          <label className="settings-field">
            <span>外部 FFmpeg 路径</span>
            <input
              type="text"
              className="field-input"
              spellCheck={false}
              autoComplete="off"
              placeholder="留空使用内置版"
              value={ffmpegPathInput}
              data-testid="settings-external-ffmpeg-input"
              onChange={(event) => setFfmpegPathInput(event.target.value)}
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            {typeof window.desktop?.selectFiles === "function" && (
              <button
                type="button"
                className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
                disabled={ffmpegSaveBusy}
                data-testid="settings-external-ffmpeg-pick"
                onClick={() => void handlePickExternalFfmpeg()}
              >
                <FolderOpen aria-hidden size={13} />
                选择文件
              </button>
            )}
            <button
              type="button"
              className="settings-btn inline-flex items-center gap-1.5"
              disabled={ffmpegSaveBusy}
              data-testid="settings-external-ffmpeg-save"
              onClick={() => void handleSaveExternalFfmpeg(ffmpegPathInput)}
            >
              应用
            </button>
            <button
              type="button"
              className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
              disabled={ffmpegProbeBusy}
              data-testid="settings-external-ffmpeg-probe"
              onClick={() => void handleProbeFfmpeg()}
            >
              <FileCheck2 aria-hidden size={13} />
              {ffmpegProbeBusy ? "检测中…" : "检测版本"}
            </button>
            <button
              type="button"
              className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
              disabled={ffmpegSaveBusy || (effectiveExternalFfmpeg === null && ffmpegPathInput.trim() === "")}
              data-testid="settings-external-ffmpeg-reset"
              onClick={() => {
                void handleSaveExternalFfmpeg(null);
              }}
            >
              <RotateCcw aria-hidden size={13} />
              恢复内置
            </button>
          </div>
          {ffmpegActionMessage !== null && (
            <p className="text-xs text-[var(--wb-ink-secondary)]" data-testid="settings-external-ffmpeg-message">{ffmpegActionMessage}</p>
          )}
          {ffmpegProbeResult !== null && (
            <div
              className="rounded bg-[var(--wb-input-bg)] p-2 text-xs space-y-1"
              data-testid="settings-external-ffmpeg-probe-result"
              data-ok={ffmpegProbeResult.ok ? "true" : "false"}
            >
              <p className="font-medium">{ffmpegProbeResult.message}</p>
              {ffmpegProbeResult.summary && <p className="font-mono text-[11px] text-[var(--wb-ink-secondary)]">{ffmpegProbeResult.summary}</p>}
            </div>
          )}
        </section>

        {licenseEntries.length > 0 && (
          <section className="pt-3 border-t border-[var(--wb-hairline)] space-y-2" data-testid="about-licenses">
            <h3 className="text-xs font-semibold">开源许可（{licenseEntries.length}）</h3>
            <div className="space-y-1.5">
              {licenseEntries.map((entry) => (
                <details
                  key={entry.fileName}
                  className="py-1 text-xs"
                  data-testid={`about-license-${entry.fileName}`}
                >
                  <summary className="cursor-pointer font-medium">
                    <span className="font-mono">{entry.fileName}</span> · {entry.licenseName}
                  </summary>
                  <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--wb-input-bg)] p-2 text-[11px] text-[var(--wb-ink-secondary)]">
                    {entry.available ? entry.content : entry.summary}
                  </pre>
                </details>
              ))}
            </div>
          </section>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-[var(--wb-hairline)]">
          <button
            type="button"
            className="settings-btn"
            disabled={diagBusy}
            data-testid="diagnostics-export"
            onClick={() => void exportDiagnosticZip()}
          >
            {diagBusy ? "整理中…" : "导出诊断"}
          </button>
          <button
            type="button"
            className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
            disabled={diagBusy}
            data-testid="diagnostics-preview-refresh"
            onClick={() => void loadDiagnosticPreview()}
          >
            <RefreshCw aria-hidden size={13} />
            刷新预览
          </button>
          {typeof window.desktop?.revealProject === "function" && (
            <button
              type="button"
              className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
              data-testid="diagnostics-open-folder"
              onClick={() => {
                void getDesktopBridge().revealProject({ target: "diagnostics" }).catch((err: unknown) => {
                  if (mountedRef.current) setDiagError(toMessage(err));
                });
              }}
            >
              <FolderOpen aria-hidden size={13} />
              打开目录
            </button>
          )}
        </div>
        {diagError !== null && (
          <p className="settings-error" role="alert" data-testid="diagnostics-error">{diagError}</p>
        )}
        {diagExport !== null && diagExport.ok && (
          <div className="rounded-md bg-[var(--wb-input-bg)] p-2.5 text-xs" data-testid="diagnostics-export-result">
            <p className="font-medium">已导出：{diagExport.fileName}</p>
            <p className="text-[var(--wb-ink-secondary)]">{diagExport.sizeBytes ?? 0} 字节 · 已保存至应用数据目录</p>
          </div>
        )}
        {diagPreview !== null && (
          <div className="space-y-3" data-testid="diagnostics-preview">
            <div className="flex flex-wrap gap-1.5" data-testid="diagnostics-redlines">
              {diagPreview.checks.map((check) => (
                <span
                  key={check.id}
                  data-testid={`diagnostics-check-${check.id}`}
                  data-passed={check.passed ? "true" : "false"}
                  className="inline-flex items-center gap-1 rounded bg-[var(--wb-panel-2)] px-2 py-0.5 text-[11px]"
                >
                  <span>{check.passed ? "✓" : "✕"}</span>
                  <span>{check.label}</span>
                </span>
              ))}
            </div>
            <div className="space-y-2" data-testid="diagnostics-entries">
              {diagPreview.entries.map((entry) => (
                <details key={entry.name} className="py-1 text-xs border-t border-[var(--wb-hairline)]">
                  <summary className="cursor-pointer font-mono">{entry.name}（{entry.sizeBytes} 字节）</summary>
                  <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--wb-input-bg)] p-2 text-[11px] text-[var(--wb-ink-secondary)]">{entry.preview}</pre>
                </details>
              ))}
            </div>
          </div>
        )}
      </div>
    );

    body = (
      <div className="settings-body">
        <nav className="settings-nav" aria-label="设置分类" data-testid="settings-nav">
          {TABS.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className="settings-nav__item"
                data-testid={`settings-tab-${item.id}`}
                data-active={tab === item.id ? "true" : "false"}
                aria-current={tab === item.id ? "true" : undefined}
                onClick={() => setTab(item.id)}
              >
                <Icon aria-hidden size={15} strokeWidth={1.7} data-testid={`settings-tab-icon-${item.id}`} />
                <span>{item.label}</span>
              </button>
            );
          })}
          {project !== null && (
            <div
              className="mt-auto pt-3 border-t border-[var(--wb-hairline)]"
              data-testid="settings-project-config-shortcut-wrap"
            >
              <button
                type="button"
                className="settings-btn settings-btn--ghost w-full inline-flex items-center justify-between gap-2 text-xs"
                data-testid="settings-goto-project-config"
                onClick={navigateToProjectConfig}
              >
                <span className="inline-flex items-center gap-1.5">
                  <SlidersHorizontal aria-hidden size={14} />
                  <span>项目配置</span>
                </span>
              </button>
            </div>
          )}
        </nav>
        <div className="settings-main">
          {tab === "extrefs" && <ExternalRefsSettingsPane projectKey={project?.projectRoot ?? null} />}
          {(generationPaneMounted || tab === "generation") && (
            <div hidden={tab !== "generation"}>
              <GenerationExtensionSettingsPane
                view={view}
                isReadOnly={(draft?.writeMode ?? view.writeMode.value) === "readonly"}
                projectName={project?.projectName ?? null}
                projectRoot={project?.projectRoot ?? null}
                onSaveExtension={(patch) => persistPatch({ generationExtension: patch })}
                onAbsorbView={(next) => {
                  absorbView(next);
                  broadcastViewUpdated(next);
                }}
                onRequestOpenExternal={(url, triggerEl) => {
                  if (!url) return;
                  if (triggerEl instanceof HTMLButtonElement) {
                    externalReturnFocusRef.current = triggerEl;
                  }
                  setPendingExternalUrl(url);
                }}
              />
            </div>
          )}
          {tab === "diagnostics" && diagnosticsPane}
          {tab === "general" && generalPane}
        </div>
      </div>
    );
  }

  return (
    <div
      className="settings-overlay"
      data-testid="settings-overlay"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}
    >
      <FocusTrapDialog label="应用设置" onClose={close} className="settings-dialog" testId="settings-page">
        <header className="settings-dialog__head">
          <h1 className="settings-dialog__title">应用设置</h1>
          <button type="button" className="settings-dialog__close" aria-label="关闭设置" onClick={close} data-testid="settings-close">
            <X size={14} aria-hidden />
          </button>
        </header>
        {body}
        {error !== null && (
          <p className="settings-error" role="alert" data-testid="settings-error">{error}</p>
        )}
        <footer className="settings-dialog__foot">
          <button
            type="button"
            className="settings-btn settings-btn--primary"
            data-testid="settings-done"
            onClick={close}
          >
            完成
          </button>
        </footer>
      </FocusTrapDialog>
      <ExternalLinkConfirmDialog
        url={pendingExternalUrl}
        onClose={() => setPendingExternalUrl(null)}
        returnFocusRef={externalReturnFocusRef}
        dialogTestId="about-external-link-dialog"
        testIdPrefix="about-external"
      />
    </div>
  );
}
