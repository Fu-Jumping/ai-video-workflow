// 全局「项目配置」5 页签居中模态弹窗（模型与规格 / 风格策略 / 图片规则 / 视频规则 / 外部 AI 协作）：
// - 接入真实 26 图 + 39 视 65 模型目录，读写 project.config.yaml 与 .cranefilm/shot-overrides.json；
// - 第 5 页签按需懒加载外部 AI 协作中心，打开其他页签时不额外发起协作状态请求；
// - 样式全部基于语义化 CSS 变量，自然融入暗房青蓝设计令牌，不依赖修改 app.css。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Film,
  Image as ImageIcon,
  Lock,
  Palette,
  Plug,
  RefreshCw,
  RotateCcw,
  Save,
  SlidersHorizontal,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  LIBTV_IMAGE_MODELS,
  LIBTV_VIDEO_MODELS,
  describeImageModel,
  describeVideoModel,
} from "cranefilm/lib/libtv/model-catalog";

import { FocusTrapDialog } from "../components/focus-trap-dialog.js";
import {
  projectConfigClient,
  type ProjectConfigResetScope,
  type ProjectConfigView,
} from "../lib/project-config-client.js";
import { refreshShellStatus, useWriteMode } from "../lib/shell-status.js";
import { CollabCenterPane } from "./collab-center-pane.js";
import "./project-config-roughcut.css";

export type ProjectConfigTabId = "specs" | "style" | "image" | "video" | "collab";

export interface ProjectConfigModalProps {
  onClose: () => void;
  initialTab?: ProjectConfigTabId;
}

const TABS: ReadonlyArray<{ id: ProjectConfigTabId; label: string; icon: LucideIcon }> = [
  { id: "specs", label: "模型与规格", icon: SlidersHorizontal },
  { id: "style", label: "风格策略", icon: Palette },
  { id: "image", label: "图片规则", icon: ImageIcon },
  { id: "video", label: "视频规则", icon: Film },
  { id: "collab", label: "外部 AI 协作", icon: Plug },
];

const ASPECT_RATIO_OPTIONS = ["16:9", "9:16", "21:9", "1:1", "4:3", "3:4"] as const;
const FPS_OPTIONS = [24, 25, 30, 60] as const;

interface ConfigDraft {
  aspectRatio: string;
  fps: number;
  workflowProfile: "standard" | "agile";
  keyframeMode: "all" | "on_demand" | "skip";
  researchStepEnabled: boolean;
  roughCutEnabled: boolean;
  imageModel: string;
  videoModel: string;
  styleMode: "text" | "reference";
  turnaroundKeepWhiteBg: boolean;
  imageAvoidWords: string;
  videoStyleLimit: string;
  videoNoMusic: boolean;
  videoNoSubtitle: boolean;
  videoKeepAmbient: boolean;
  videoIncludeSegDuration: boolean;
  overwriteCustomizedShots: boolean;
}

function draftFromConfig(view: ProjectConfigView): ConfigDraft {
  return {
    aspectRatio: view.aspectRatio,
    fps: view.fps,
    workflowProfile: view.workflowProfile ?? "standard",
    keyframeMode: view.keyframeMode ?? "on_demand",
    researchStepEnabled: view.researchStepEnabled,
    roughCutEnabled: view.roughCutEnabled ?? false,
    imageModel: view.imageModel,
    videoModel: view.videoModel,
    styleMode: view.styleMode,
    turnaroundKeepWhiteBg: view.turnaroundKeepWhiteBg,
    imageAvoidWords: view.imageAvoidWords,
    videoStyleLimit: view.videoStyleLimit,
    videoNoMusic: view.videoNoMusic,
    videoNoSubtitle: view.videoNoSubtitle,
    videoKeepAmbient: view.videoKeepAmbient,
    videoIncludeSegDuration: view.videoIncludeSegDuration,
    overwriteCustomizedShots: false,
  };
}

function isConfigDraftDirty(config: ProjectConfigView | null, draft: ConfigDraft | null): boolean {
  if (!config || !draft) return false;
  const baseline = draftFromConfig(config);
  return (
    draft.aspectRatio !== baseline.aspectRatio
    || draft.fps !== baseline.fps
    || draft.workflowProfile !== baseline.workflowProfile
    || draft.keyframeMode !== baseline.keyframeMode
    || draft.researchStepEnabled !== baseline.researchStepEnabled
    || draft.roughCutEnabled !== baseline.roughCutEnabled
    || draft.imageModel !== baseline.imageModel
    || draft.videoModel !== baseline.videoModel
    || draft.styleMode !== baseline.styleMode
    || draft.turnaroundKeepWhiteBg !== baseline.turnaroundKeepWhiteBg
    || draft.imageAvoidWords !== baseline.imageAvoidWords
    || draft.videoStyleLimit !== baseline.videoStyleLimit
    || draft.videoNoMusic !== baseline.videoNoMusic
    || draft.videoNoSubtitle !== baseline.videoNoSubtitle
    || draft.videoKeepAmbient !== baseline.videoKeepAmbient
    || draft.videoIncludeSegDuration !== baseline.videoIncludeSegDuration
    || draft.overwriteCustomizedShots !== baseline.overwriteCustomizedShots
  );
}

export function ProjectConfigModal({ onClose, initialTab = "specs" }: ProjectConfigModalProps) {
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const [tab, setTab] = useState<ProjectConfigTabId>(initialTab);
  useEffect(() => {
    setTab(initialTab);
    setPendingResetScope(null);
  }, [initialTab]);
  const [config, setConfig] = useState<ProjectConfigView | null>(null);
  const [draft, setDraft] = useState<ConfigDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [collabSyncing, setCollabSyncing] = useState(false);
  const [pendingResetScope, setPendingResetScope] = useState<ProjectConfigResetScope | null>(null);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const configRef = useRef<ProjectConfigView | null>(null);
  configRef.current = config;
  const loadSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const mutatingRef = useRef(false);
  const collabSyncingRef = useRef(false);
  const mutating = saving || resetBusy || collabSyncing;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadConfig = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    setError(null);
    try {
      const view = await projectConfigClient.getConfig();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setConfig(view);
      setDraft(draftFromConfig(view));
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const selectedImageModel = useMemo(
    () => LIBTV_IMAGE_MODELS.find((m) => m.key === draft?.imageModel),
    [draft?.imageModel],
  );
  const selectedVideoModel = useMemo(
    () => LIBTV_VIDEO_MODELS.find((m) => m.key === draft?.videoModel),
    [draft?.videoModel],
  );

  const updateDraft = useCallback((patch: Partial<ConfigDraft>) => {
    if (isReadOnly || mutatingRef.current) return;
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
    setNotice(null);
    setError(null);
  }, [isReadOnly]);

  const handleCollabSyncingChange = useCallback((nextSyncing: boolean) => {
    collabSyncingRef.current = nextSyncing;
    if (mountedRef.current) setCollabSyncing(nextSyncing);
  }, []);

  const hasUnsavedDraft = useMemo(() => isConfigDraftDirty(config, draft), [config, draft]);

  const handleRequestClose = useCallback(() => {
    if (mutatingRef.current || collabSyncingRef.current || mutating) return;
    if (closeConfirmOpen) {
      setCloseConfirmOpen(false);
      return;
    }
    if (!isReadOnly && hasUnsavedDraft) {
      setCloseConfirmOpen(true);
      return;
    }
    onClose();
  }, [closeConfirmOpen, hasUnsavedDraft, isReadOnly, mutating, onClose]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (isReadOnly || !draft || mutatingRef.current || mutating) return false;
    const seq = ++mutationSeqRef.current;
    mutatingRef.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await projectConfigClient.saveConfig({
        aspectRatio: draft.aspectRatio,
        fps: draft.fps,
        workflowProfile: draft.workflowProfile,
        keyframeMode: draft.keyframeMode,
        researchStepEnabled: draft.researchStepEnabled,
        roughCutEnabled: draft.roughCutEnabled,
        imageModel: draft.imageModel,
        videoModel: draft.videoModel,
        styleMode: draft.styleMode,
        turnaroundKeepWhiteBg: draft.turnaroundKeepWhiteBg,
        imageAvoidWords: draft.imageAvoidWords,
        videoStyleLimit: draft.videoStyleLimit,
        videoNoMusic: draft.videoNoMusic,
        videoNoSubtitle: draft.videoNoSubtitle,
        videoKeepAmbient: draft.videoKeepAmbient,
        videoIncludeSegDuration: draft.videoIncludeSegDuration,
        overwriteCustomizedShots: draft.overwriteCustomizedShots,
        ...(draft.overwriteCustomizedShots ? { overwriteScope: "models" as const } : {}),
      });
      if (!mountedRef.current || seq !== mutationSeqRef.current) return false;
      loadSeqRef.current += 1;
      setConfig(updated);
      setDraft(draftFromConfig(updated));
      setPendingResetScope(null);
      setNotice("已保存");
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: updated }));
      refreshShellStatus();
      return true;
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== mutationSeqRef.current) return false;
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      if (seq === mutationSeqRef.current) mutatingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [draft, isReadOnly, mutating]);

  const handleConfirmReset = useCallback(async (scope: ProjectConfigResetScope) => {
    if (isReadOnly || mutatingRef.current || mutating) return;
    const seq = ++mutationSeqRef.current;
    mutatingRef.current = true;
    setResetBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await projectConfigClient.resetOverrides(scope);
      if (!mountedRef.current || seq !== mutationSeqRef.current) return;
      loadSeqRef.current += 1;
      const prevBaseline = configRef.current ? draftFromConfig(configRef.current) : null;
      const nextBaseline = draftFromConfig(updated);
      setConfig(updated);
      // U-086: 三方合并重置后的磁盘基线，既同步未改动字段消除假脏状态，又保留用户其他页签的本地未保存修改。
      setDraft((prevDraft) => {
        if (!prevDraft || !prevBaseline) return nextBaseline;
        const merged: ConfigDraft = { ...nextBaseline };
        const keys = Object.keys(nextBaseline) as Array<keyof ConfigDraft>;
        for (const key of keys) {
          if (prevDraft[key] !== prevBaseline[key]) {
            (merged as unknown as Record<string, unknown>)[key] = prevDraft[key];
          }
        }
        if (scope === "models" || scope === "all") {
          merged.overwriteCustomizedShots = false;
        }
        return merged;
      });
      setPendingResetScope(null);
      setNotice(
        scope === "image-avoid"
          ? "已重置图片避免词"
          : scope === "video-style"
            ? "已重置视频规范"
            : "已重置单镜改写",
      );
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: updated }));
      refreshShellStatus();
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== mutationSeqRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === mutationSeqRef.current) mutatingRef.current = false;
      if (mountedRef.current) setResetBusy(false);
    }
  }, [isReadOnly, mutating]);

  const totalShots = config?.overrides.totalShots ?? 0;
  const imageModelOverrides = config?.overrides.imageModelOverrides ?? 0;
  const videoModelOverrides = config?.overrides.videoModelOverrides ?? 0;
  const imageAvoidOverrides = config?.overrides.imageAvoidOverrides ?? 0;
  const videoStyleOverrides = config?.overrides.videoStyleOverrides ?? 0;
  const modelOverrideTotal = imageModelOverrides + videoModelOverrides;

  const aspectOptions = useMemo(() => {
    if (!draft) return [...ASPECT_RATIO_OPTIONS];
    return ASPECT_RATIO_OPTIONS.includes(draft.aspectRatio as (typeof ASPECT_RATIO_OPTIONS)[number])
      ? [...ASPECT_RATIO_OPTIONS]
      : [draft.aspectRatio, ...ASPECT_RATIO_OPTIONS];
  }, [draft]);

  const fpsOptions = useMemo(() => {
    if (!draft) return [...FPS_OPTIONS];
    return FPS_OPTIONS.includes(draft.fps as (typeof FPS_OPTIONS)[number])
      ? [...FPS_OPTIONS]
      : [draft.fps, ...FPS_OPTIONS];
  }, [draft]);

  return (
    <div
      className="settings-overlay"
      data-testid="project-config-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleRequestClose();
      }}
    >
      <FocusTrapDialog
        label="项目配置"
        onClose={handleRequestClose}
        className="settings-dialog"
        testId="project-config-modal"
      >
        <header className="settings-dialog__head">
          <div className="flex items-center gap-2">
            <SlidersHorizontal aria-hidden size={16} />
            <h1 className="settings-dialog__title">项目配置</h1>
          </div>
          <button
            type="button"
            className="settings-dialog__close"
            aria-label="关闭项目配置"
            disabled={mutating}
            onClick={handleRequestClose}
            data-testid="project-config-close"
          >
            <X aria-hidden size={15} />
          </button>
        </header>

        {isReadOnly && (
          <div
            role="status"
            data-testid="project-config-readonly-banner"
            className="mx-4 mt-3 flex items-center gap-2 rounded-md border border-[var(--wb-warn)]/40 bg-[var(--wb-warn)]/12 px-3 py-1.5 text-xs text-[var(--wb-warn)]"
          >
            <Lock aria-hidden size={13} />
            <span>只读模式：仅可查看，不可修改项目配置</span>
          </div>
        )}

        {loading && (
          <div className="p-6 text-sm text-[var(--wb-ink-secondary)]" data-testid="project-config-loading">
            加载中…
          </div>
        )}

        {!loading && loadError !== null && (
          <div className="p-6 space-y-3" data-testid="project-config-load-error">
            <p className="settings-error" role="alert">{loadError}</p>
            <button
              type="button"
              className="settings-btn inline-flex items-center gap-1.5"
              onClick={() => void loadConfig()}
              data-testid="project-config-retry"
            >
              <RefreshCw aria-hidden size={14} />
              <span>刷新</span>
            </button>
          </div>
        )}

        {!loading && loadError === null && config !== null && draft !== null && (
          <>
            <div className="settings-body">
              <nav className="settings-nav" aria-label="项目配置分类" data-testid="project-config-nav">
                {TABS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="settings-nav__item"
                      disabled={mutating}
                      data-testid={`project-config-tab-${item.id}`}
                      data-active={tab === item.id ? "true" : "false"}
                      aria-current={tab === item.id ? "true" : undefined}
                      onClick={() => {
                        if (mutatingRef.current || collabSyncingRef.current || mutating) return;
                        setTab(item.id);
                        setPendingResetScope(null);
                      }}
                    >
                      <Icon aria-hidden size={15} strokeWidth={1.7} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
                <div className="mt-auto pt-3 border-t border-[var(--wb-hairline)] text-[11px] text-[var(--wb-ink-2)] px-2">
                  <span>价目 {config.pricingUpdatedAt}</span>
                </div>
              </nav>

              <div className="settings-main">
                {tab === "specs" && (
                  <fieldset
                    disabled={isReadOnly || mutating}
                    className="settings-stack m-0 min-w-0 space-y-4 border-0 p-0"
                    data-testid="project-config-pane-specs"
                  >
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="settings-field">
                        <span>画面比例</span>
                        <select
                          value={draft.aspectRatio}
                          data-testid="project-config-aspect-ratio"
                          onChange={(event) => updateDraft({ aspectRatio: event.target.value })}
                        >
                          {aspectOptions.map((ratio) => (
                            <option key={ratio} value={ratio}>{ratio}</option>
                          ))}
                        </select>
                      </label>

                      <label className="settings-field">
                        <span>时间线帧率</span>
                        <select
                          value={String(draft.fps)}
                          data-testid="project-config-fps"
                          onChange={(event) => updateDraft({ fps: Number(event.target.value) })}
                        >
                          {fpsOptions.map((fps) => (
                            <option key={fps} value={String(fps)}>{fps} fps</option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="settings-field">
                        <span>流程模式</span>
                        <select
                          value={draft.workflowProfile}
                          data-testid="project-config-workflow-profile"
                          onChange={(event) =>
                            updateDraft({ workflowProfile: event.target.value === "agile" ? "agile" : "standard" })
                          }
                        >
                          <option value="standard">标准模式</option>
                          <option value="agile">敏捷模式</option>
                        </select>
                      </label>

                      <label className="settings-field">
                        <span>关键帧策略</span>
                        <select
                          value={draft.keyframeMode}
                          data-testid="project-config-keyframe-mode"
                          onChange={(event) => {
                            const val = event.target.value;
                            updateDraft({
                              keyframeMode: val === "skip" || val === "all" ? val : "on_demand",
                            });
                          }}
                        >
                          <option value="on_demand">按需关键帧</option>
                          <option value="skip">跳过关键帧</option>
                          <option value="all">逐镜关键帧</option>
                        </select>
                      </label>
                    </div>

                    <div className="pt-3 border-t border-[var(--wb-hairline)] space-y-2.5">
                      <label className="settings-enable__switch">
                        <input
                          type="checkbox"
                          checked={draft.researchStepEnabled}
                          data-testid="project-config-research-step"
                          onChange={(event) => updateDraft({ researchStepEnabled: event.target.checked })}
                        />
                        <span>启用第 0 步前期研究</span>
                      </label>
                      <div className="project-config-roughcut-card pt-2 border-t border-[var(--wb-hairline)]">
                        <label className="settings-enable__switch">
                          <input
                            type="checkbox"
                            checked={draft.roughCutEnabled}
                            data-testid="project-config-rough-cut-toggle"
                            onChange={(event) => updateDraft({ roughCutEnabled: event.target.checked })}
                          />
                          <span>内置粗剪</span>
                        </label>
                      </div>
                    </div>

                    <div className="space-y-3 pt-3 border-t border-[var(--wb-hairline)]">
                      <label className="settings-field">
                        <span>默认生图模型</span>
                        <select
                          value={draft.imageModel}
                          data-testid="project-config-image-model"
                          onChange={(event) => updateDraft({ imageModel: event.target.value })}
                        >
                          {draft.imageModel && selectedImageModel === undefined && (
                            <option value={draft.imageModel}>{draft.imageModel}（自定义模型）</option>
                          )}
                          {LIBTV_IMAGE_MODELS.map((model) => (
                            <option key={model.key} value={model.key}>
                              {model.name}（{model.vendor}）
                            </option>
                          ))}
                        </select>
                      </label>
                      {selectedImageModel !== undefined && (
                        <p className="text-xs text-[var(--wb-ink-secondary)]" data-testid="project-config-image-model-desc">
                          {describeImageModel(selectedImageModel)}
                        </p>
                      )}

                      <label className="settings-field">
                        <span>默认生视频模型</span>
                        <select
                          value={draft.videoModel}
                          data-testid="project-config-video-model"
                          onChange={(event) => updateDraft({ videoModel: event.target.value })}
                        >
                          {draft.videoModel && selectedVideoModel === undefined && (
                            <option value={draft.videoModel}>{draft.videoModel}（自定义模型）</option>
                          )}
                          {LIBTV_VIDEO_MODELS.map((model) => (
                            <option key={model.key} value={model.key}>
                              {model.name}（{model.vendor}）
                            </option>
                          ))}
                        </select>
                      </label>
                      {selectedVideoModel !== undefined && (
                        <p className="text-xs text-[var(--wb-ink-secondary)]" data-testid="project-config-video-model-desc">
                          {describeVideoModel(selectedVideoModel)}
                        </p>
                      )}

                      <div className="pt-2 border-t border-[var(--wb-hairline)]">
                        <label className="settings-enable__switch">
                          <input
                            type="checkbox"
                            checked={draft.overwriteCustomizedShots}
                            data-testid="project-config-overwrite-shots"
                            onChange={(event) => updateDraft({ overwriteCustomizedShots: event.target.checked })}
                          />
                          <span>
                            保存时覆盖单镜改写
                            {modelOverrideTotal > 0 ? `（生图 ${imageModelOverrides} · 生视频 ${videoModelOverrides}）` : ""}
                          </span>
                        </label>
                      </div>
                    </div>
                  </fieldset>
                )}

                {tab === "style" && (
                  <fieldset
                    disabled={isReadOnly || mutating}
                    className="settings-stack m-0 min-w-0 space-y-4 border-0 p-0"
                    data-testid="project-config-pane-style"
                  >
                    <div className="settings-choices" role="radiogroup" aria-label="风格参考策略">
                      <label
                        className="settings-choice"
                        data-checked={draft.styleMode === "text" ? "true" : "false"}
                      >
                        <input
                          type="radio"
                          name="project-style-mode"
                          value="text"
                          checked={draft.styleMode === "text"}
                          data-testid="project-config-style-text"
                          onChange={() => updateDraft({ styleMode: "text" })}
                        />
                        <span className="settings-choice__text">
                          <span className="settings-choice__title">纯文字</span>
                          <span className="settings-choice__detail">只用文字描述画风</span>
                        </span>
                      </label>
                      <label
                        className="settings-choice"
                        data-checked={draft.styleMode === "reference" ? "true" : "false"}
                      >
                        <input
                          type="radio"
                          name="project-style-mode"
                          value="reference"
                          checked={draft.styleMode === "reference"}
                          data-testid="project-config-style-reference"
                          onChange={() => updateDraft({ styleMode: "reference" })}
                        />
                        <span className="settings-choice__text">
                          <span className="settings-choice__title">附带参考图</span>
                          <span className="settings-choice__detail">每镜默认附带风格参考图</span>
                        </span>
                      </label>
                    </div>

                    <div className="pt-3 border-t border-[var(--wb-hairline)]">
                      <label className="settings-enable__switch">
                        <input
                          type="checkbox"
                          checked={draft.turnaroundKeepWhiteBg}
                          data-testid="project-config-turnaround-white-bg"
                          onChange={(event) => updateDraft({ turnaroundKeepWhiteBg: event.target.checked })}
                        />
                        <span>三视图保留纯白底</span>
                      </label>
                    </div>
                  </fieldset>
                )}

                {tab === "image" && (
                  <fieldset
                    disabled={isReadOnly || mutating}
                    className="settings-stack m-0 min-w-0 space-y-4 border-0 p-0"
                    data-testid="project-config-pane-image"
                  >
                    <label className="settings-field">
                      <span>默认图片避免词</span>
                      <textarea
                        rows={4}
                        value={draft.imageAvoidWords}
                        placeholder="水印、文字、畸形手指、低画质"
                        data-testid="project-config-image-avoid"
                        className="field-textarea w-full text-sm"
                        onChange={(event) => updateDraft({ imageAvoidWords: event.target.value })}
                      />
                    </label>

                    <div
                      className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[var(--wb-hairline)]"
                      data-testid="project-config-image-overrides-bar"
                    >
                      <span className="text-xs text-[var(--wb-ink)]" data-testid="project-config-image-override-count">
                        {imageAvoidOverrides}/{totalShots} 镜已改写
                      </span>
                      {pendingResetScope === "image-avoid" ? (
                        <div className="flex items-center gap-2" data-testid="project-config-reset-image-confirm-box">
                          <button
                            type="button"
                            className="settings-btn settings-btn--ghost inline-flex items-center gap-1"
                            disabled={isReadOnly || mutating}
                            data-testid="project-config-reset-image-cancel"
                            onClick={() => setPendingResetScope(null)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="settings-btn inline-flex items-center gap-1"
                            disabled={isReadOnly || mutating}
                            data-testid="project-config-reset-image-confirm"
                            onClick={() => void handleConfirmReset("image-avoid")}
                          >
                            <Check aria-hidden size={13} />
                            <span>{resetBusy ? "重置中…" : "确认重置"}</span>
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
                          disabled={isReadOnly || mutating || imageAvoidOverrides === 0}
                          data-testid="project-config-reset-image-avoid"
                          onClick={() => setPendingResetScope("image-avoid")}
                        >
                          <RotateCcw aria-hidden size={13} />
                          <span>重置改写</span>
                        </button>
                      )}
                    </div>
                  </fieldset>
                )}

                {tab === "video" && (
                  <fieldset
                    disabled={isReadOnly || mutating}
                    className="settings-stack m-0 min-w-0 space-y-4 border-0 p-0"
                    data-testid="project-config-pane-video"
                  >
                    <label className="settings-field">
                      <span>默认风格限制</span>
                      <textarea
                        rows={3}
                        value={draft.videoStyleLimit}
                        placeholder="写实电影光影，禁止卡通化、闪切"
                        data-testid="project-config-video-style-limit"
                        className="field-textarea w-full text-sm"
                        onChange={(event) => updateDraft({ videoStyleLimit: event.target.value })}
                      />
                    </label>

                    <div className="space-y-2 pt-3 border-t border-[var(--wb-hairline)]">
                      <label className="settings-enable__switch">
                        <input
                          type="checkbox"
                          checked={draft.videoNoMusic}
                          data-testid="project-config-video-no-music"
                          onChange={(event) => updateDraft({ videoNoMusic: event.target.checked })}
                        />
                        <span>无配乐</span>
                      </label>
                      <label className="settings-enable__switch">
                        <input
                          type="checkbox"
                          checked={draft.videoNoSubtitle}
                          data-testid="project-config-video-no-subtitle"
                          onChange={(event) => updateDraft({ videoNoSubtitle: event.target.checked })}
                        />
                        <span>无字幕</span>
                      </label>
                      <label className="settings-enable__switch">
                        <input
                          type="checkbox"
                          checked={draft.videoKeepAmbient}
                          data-testid="project-config-video-keep-ambient"
                          onChange={(event) => updateDraft({ videoKeepAmbient: event.target.checked })}
                        />
                        <span>保留环境声</span>
                      </label>
                      <label className="settings-enable__switch">
                        <input
                          type="checkbox"
                          checked={draft.videoIncludeSegDuration}
                          data-testid="project-config-video-seg-duration"
                          onChange={(event) => updateDraft({ videoIncludeSegDuration: event.target.checked })}
                        />
                        <span>附带分段时长</span>
                      </label>
                    </div>

                    <div
                      className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[var(--wb-hairline)]"
                      data-testid="project-config-video-overrides-bar"
                    >
                      <span className="text-xs text-[var(--wb-ink)]" data-testid="project-config-video-override-count">
                        {videoStyleOverrides}/{totalShots} 镜已改写
                      </span>
                      {pendingResetScope === "video-style" ? (
                        <div className="flex items-center gap-2" data-testid="project-config-reset-video-confirm-box">
                          <button
                            type="button"
                            className="settings-btn settings-btn--ghost inline-flex items-center gap-1"
                            disabled={isReadOnly || mutating}
                            data-testid="project-config-reset-video-cancel"
                            onClick={() => setPendingResetScope(null)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="settings-btn inline-flex items-center gap-1"
                            disabled={isReadOnly || mutating}
                            data-testid="project-config-reset-video-confirm"
                            onClick={() => void handleConfirmReset("video-style")}
                          >
                            <Check aria-hidden size={13} />
                            <span>{resetBusy ? "重置中…" : "确认重置"}</span>
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
                          disabled={isReadOnly || mutating || videoStyleOverrides === 0}
                          data-testid="project-config-reset-video-style"
                          onClick={() => setPendingResetScope("video-style")}
                        >
                          <RotateCcw aria-hidden size={13} />
                          <span>重置改写</span>
                        </button>
                      )}
                    </div>
                  </fieldset>
                )}
                {tab === "collab" && (
                  <CollabCenterPane
                    isReadOnly={isReadOnly}
                    onSyncingChange={handleCollabSyncingChange}
                    onPrimaryIdeUpdated={(nextIde) => {
                      if (mountedRef.current) {
                        setConfig((prev) => (prev ? { ...prev, ide: nextIde } : prev));
                      }
                    }}
                  />
                )}
              </div>
            </div>

            {error !== null && tab !== "collab" && (
              <p className="settings-error" role="alert" data-testid="project-config-error">
                {error}
              </p>
            )}

            <footer className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--wb-hairline)] px-4 py-3">
              <div className="min-h-[1.25rem] text-xs">
                {tab !== "collab" && error === null && notice !== null && (
                  <span className="text-[var(--wb-diff-added)]" role="status" data-testid="project-config-notice">
                    {notice}
                  </span>
                )}
                {tab === "collab" && hasUnsavedDraft && (
                  <span className="text-[var(--wb-warn)]" role="status" data-testid="project-config-collab-unsaved-hint">
                    其他页签有未保存修改，关闭弹窗将会丢弃
                  </span>
                )}
              </div>
              {tab === "collab" ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="settings-btn inline-flex items-center gap-1.5"
                    disabled={mutating}
                    onClick={handleRequestClose}
                    data-testid="project-config-collab-close"
                  >
                    <X aria-hidden size={14} />
                    <span>关闭</span>
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="settings-btn settings-btn--ghost inline-flex items-center gap-1.5"
                    disabled={mutating}
                    onClick={handleRequestClose}
                    data-testid="project-config-cancel"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="settings-btn settings-btn--primary inline-flex items-center gap-1.5"
                    disabled={isReadOnly || mutating}
                    onClick={() => void handleSave()}
                    data-testid="project-config-save"
                  >
                    <Save aria-hidden size={14} />
                    <span>{saving ? "保存中…" : "保存"}</span>
                  </button>
                </div>
              )}
            </footer>
          </>
        )}
      </FocusTrapDialog>

      {closeConfirmOpen && (
        <div
          className="wb-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !mutating) setCloseConfirmOpen(false);
          }}
        >
          <FocusTrapDialog
            label="有未保存的修改"
            onClose={() => {
              if (!mutating) setCloseConfirmOpen(false);
            }}
            className="wb-dialog"
            testId="project-config-close-confirm-dialog"
          >
            <h3>有未保存的修改</h3>
            <p>关闭后当前未保存的配置修改将丢失。</p>
            <div className="wb-dialog__actions">
              <button
                type="button"
                className="settings-btn settings-btn--ghost"
                disabled={mutating}
                onClick={() => setCloseConfirmOpen(false)}
                data-testid="project-config-close-continue"
              >
                继续编辑
              </button>
              <button
                type="button"
                className="settings-btn"
                disabled={mutating}
                onClick={() => {
                  setCloseConfirmOpen(false);
                  onClose();
                }}
                data-testid="project-config-close-discard"
              >
                放弃改动
              </button>
              <button
                type="button"
                className="settings-btn settings-btn--primary"
                disabled={isReadOnly || mutating}
                onClick={() => {
                  void handleSave().then((savedOk) => {
                    if (!mountedRef.current) return;
                    setCloseConfirmOpen(false);
                    if (savedOk) onClose();
                  });
                }}
                data-testid="project-config-close-save"
              >
                保存并关闭
              </button>
            </div>
          </FocusTrapDialog>
        </div>
      )}
    </div>
  );
}
