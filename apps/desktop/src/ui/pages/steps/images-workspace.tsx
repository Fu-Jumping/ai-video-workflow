// Step 4 关键帧图片工作台（单列流畅版）：
// - 左栏：可折展 3 级目录树（场 → 镜头组 → 镜头 → 关键帧子行）+ 就绪状态徽章；
// - 中栏：镜头/关键帧头 + 1..4 胶囊 + 5 个顺序面板（信息 / 导读 / 提示词 / 复制 / 生成）+ 四态候选图与「确认仍用」；
// - 右栏：参数面板（规格 + 参考槽位双向同步 Step 5 + 裁剪框 + 成品暗房预览）。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ClipboardList,
  Copy,
  Expand,
  ExternalLink,
  Eye,
  Folder,
  FolderPlus,
  GitCompare,
  ImagePlus,
  Layers,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Wand2,
  X,
} from "lucide-react";

import { FocusTrapDialog } from "../../components/focus-trap-dialog.js";
import { GenerationExtensionSlot } from "../../components/extensions/generation-extension-slot.js";
import { UserText } from "../../components/user-text.js";
import {
  CropDialog,
  LightboxCompare,
  ReferenceSlotBar,
  type AttachedReferenceSlot,
  type LightboxImageItem,
} from "../../components/references/index.js";
import { Button } from "../../components/ui/button.js";
import { ApiError } from "../../lib/api-client.js";
import { consumePendingRefJump, isShotRefId, triggerRefPulseById } from "../../components/ui/ref-pulse.js";
import {
  clearHotExitStash,
  computeHotExitBaseHash,
  isPlainObject,
  readHotExitStash,
  registerUnsavedSource,
  saveHotExitStash,
} from "../../lib/hot-exit-stash.js";
import {
  eventMatchesWorkspacePaths,
  ExternalFilesChangedBanner,
  useExternalWorkspaceSync,
} from "../../components/workspace/external-files-changed-banner.js";
import { hasOpenModalDialog, isImeComposing } from "../../lib/keyboard-guards.js";
import { mediaFileUrl } from "../../lib/media-files.js";
import {
  copyTextToClipboard,
  formatCanvasCardAndNegativesCopyText,
  formatExternalAiRepairCopyText,
  promptClient,
  type MediaAssetView,
  type PromptOverrideMode,
  type PromptReferenceSlot,
  type Step4KeyframeView,
  type Step4ShotWorkspaceView,
  type Step4WorkspaceView,
} from "../../lib/prompt-client.js";
import { type ReferenceViewItem } from "../../lib/references-client.js";
import { navigate, registerNavigationGuard } from "../../lib/router.js";
import { refreshShellStatus, useWriteMode } from "../../lib/shell-status.js";
import { useNarrowViewport } from "../../lib/use-narrow-viewport.js";
import { cn } from "../../lib/utils.js";

function candidateStateBadge(
  humanState: string,
  fallbackLabel?: string,
  selected?: boolean,
  reviewStatusLabel?: string,
): { label: string; tone: string } {
  if (fallbackLabel === "已淘汰" || reviewStatusLabel === "不采用") {
    return { label: "已淘汰", tone: "m4-mini-tag--bad" };
  }
  if (humanState === "needs-recheck") {
    return { label: "待重看", tone: "m4-mini-tag--warn" };
  }
  if (selected === true) {
    return { label: "已选用", tone: "m4-mini-tag--ok" };
  }
  if (humanState === "accepted") {
    return { label: "已通过", tone: "m4-mini-tag--accent" };
  }
  if (humanState === "waiting" || humanState === "unreviewed") {
    return { label: "待审", tone: "" };
  }
  return { label: fallbackLabel || "待审", tone: "" };
}

interface Step4Draft {
  modelKey: string;
  platform: "gpt-image-2" | "midjourney";
  params: Record<string, unknown>;
  avoidMode: PromptOverrideMode;
  avoidTermsText: string;
  avoidTermsEnText: string;
  leadText: string;
  visualBody: string;
  assembledPrompt: string;
  manualFullPromptEdited: boolean;
  referenceOrder: PromptReferenceSlot[];
}

const STEP4_MASTER_SHEET_REL_PATH = "04_关键帧生成/00_图片发片提示词总单.md";
const DEFAULT_ENGLISH_AVOID_TERMS = ["watermark", "text", "blurry"] as const;

function resolveDefaultEnglishAvoidTerms(activeKf: Step4KeyframeView): string[] {
  const englishFromProject = activeKf.projectDefaultAvoidTerms
    .map((term) => term.trim())
    .filter((term) => term.length > 0 && !/[\u4e00-\u9fff]/u.test(term));
  return englishFromProject.length > 0 ? englishFromProject : [...DEFAULT_ENGLISH_AVOID_TERMS];
}

function withStep4MasterAnchor(relPath: string, shotId: string, keyframeId: string): string {
  const norm = relPath.replace(/\\/gu, "/");
  if (norm.includes("#") || norm !== STEP4_MASTER_SHEET_REL_PATH) return norm;
  return `${norm}#${shotId}-${keyframeId}`;
}

function isLegacyMissingEndpointError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { status?: unknown }).status === 404;
}

function splitTermsInput(raw: string): string[] {
  return raw
    .split(/[,，、;\n]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

function promptSlotsEqual(a: readonly PromptReferenceSlot[], b: readonly PromptReferenceSlot[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((slot, idx) => {
    const other = b[idx];
    return other !== undefined && slot.id === other.id && slot.path === other.path && slot.sha256 === other.sha256;
  });
}

function readStep4Ratio(params: Record<string, unknown> | undefined, fallback: string): string {
  if (typeof params?.ratio === "string" && params.ratio !== "auto") return params.ratio;
  if (typeof params?.ratio_auto === "string" && params.ratio_auto !== "auto") return params.ratio_auto;
  return fallback;
}

function hasStep4StructuredChanges(activeKf: Step4KeyframeView, draft: Step4Draft): boolean {
  const avoidChanged =
    draft.avoidMode !== activeKf.avoidMode ||
    draft.avoidTermsText !== activeKf.avoidTerms.join("、") ||
    draft.avoidTermsEnText !== activeKf.avoidTermsEn.join(", ");
  return draft.leadText !== activeKf.leadText || draft.visualBody !== activeKf.visualBody || avoidChanged;
}

function computeLiveStep4PromptText(
  workspace: Step4WorkspaceView,
  activeKf: Step4KeyframeView,
  draft: Step4Draft,
): string {
  if (draft.manualFullPromptEdited) {
    return draft.assembledPrompt;
  }
  const ratioStr = readStep4Ratio(draft.params, workspace.aspectRatio ?? "16:9");
  const liveAvoidTerms =
    draft.avoidMode === "inherit" ? activeKf.projectDefaultAvoidTerms : splitTermsInput(draft.avoidTermsText);
  const liveAvoidTermsEn =
    draft.avoidMode === "inherit"
      ? resolveDefaultEnglishAvoidTerms(activeKf)
      : splitTermsInput(draft.avoidTermsEnText);
  const liveAvoidTail =
    draft.platform === "midjourney"
      ? [
          liveAvoidTermsEn.length > 0 ? `--no ${liveAvoidTermsEn.join(", ")}` : "",
          `--ar ${ratioStr}`,
          typeof draft.params.stylize === "number"
            ? `--stylize ${Math.max(0, Math.min(1000, Math.round(draft.params.stylize)))}`
            : "--stylize 200",
        ]
          .filter(Boolean)
          .join(" ")
      : liveAvoidTerms.length > 0
        ? `避免：${liveAvoidTerms.join("、")}。`
        : "";
  return (
    [draft.leadText.trim(), draft.visualBody.trim(), liveAvoidTail].filter(Boolean).join("\n\n") ||
    draft.assembledPrompt
  );
}

function buildLiveStep4CopyPayload(
  workspace: Step4WorkspaceView,
  activeKf: Step4KeyframeView,
  draft: Step4Draft,
): {
  promptText: string;
  canvasCardText: string;
  negativeConstraints: string[];
  negativeConstraintsText: string;
} {
  const ratioStr = readStep4Ratio(draft.params, workspace.aspectRatio ?? "16:9");
  const serverRatioStr = readStep4Ratio(activeKf.params, workspace.aspectRatio ?? "16:9");
  const refsChanged = !promptSlotsEqual(draft.referenceOrder, activeKf.referenceOrder);
  const modelOrRatioChanged =
    draft.modelKey !== activeKf.modelKey || draft.platform !== activeKf.platform || ratioStr !== serverRatioStr;
  const avoidChanged =
    draft.avoidMode !== activeKf.avoidMode ||
    draft.avoidTermsText !== activeKf.avoidTerms.join("、") ||
    draft.avoidTermsEnText !== activeKf.avoidTermsEn.join(", ");
  const textPartsChanged =
    draft.leadText !== activeKf.leadText || draft.visualBody !== activeKf.visualBody || avoidChanged;

  const liveAvoidTerms =
    draft.avoidMode === "inherit" ? activeKf.projectDefaultAvoidTerms : splitTermsInput(draft.avoidTermsText);
  const liveAvoidTermsEn =
    draft.avoidMode === "inherit"
      ? resolveDefaultEnglishAvoidTerms(activeKf)
      : splitTermsInput(draft.avoidTermsEnText);
  const liveAvoidTail =
    draft.platform === "midjourney"
      ? [
          liveAvoidTermsEn.length > 0 ? `--no ${liveAvoidTermsEn.join(", ")}` : "",
          `--ar ${ratioStr}`,
          typeof draft.params.stylize === "number"
            ? `--stylize ${Math.max(0, Math.min(1000, Math.round(draft.params.stylize)))}`
            : "--stylize 200",
        ]
          .filter(Boolean)
          .join(" ")
      : liveAvoidTerms.length > 0
        ? `避免：${liveAvoidTerms.join("、")}。`
        : "";

  const promptText = draft.manualFullPromptEdited
    ? draft.assembledPrompt
    : textPartsChanged
      ? computeLiveStep4PromptText(workspace, activeKf, draft)
      : draft.assembledPrompt || activeKf.copyablePromptSection || "";

  let canvasCardText = activeKf.canvasCardText ?? "";
  if (refsChanged || modelOrRatioChanged || !canvasCardText) {
    const slotLines =
      draft.referenceOrder.length > 0
        ? draft.referenceOrder.map(
            (slot, idx) => `- {{Image ${idx + 1}}}：${stripTechnicalEntityCodes(slot.title)}（${slot.path}）`,
          )
        : ["- 本关键帧无额外上传参考图，可直接按提示词生图。"];
    canvasCardText = [
      `- 生图平台 / 模型：${draft.platform === "midjourney" ? "Midjourney" : "LibTV / GPT Image 2"}（${draft.modelKey}）`,
      `- 画幅比例：${ratioStr}`,
      "- 参考图上传顺序：",
      ...slotLines,
    ].join("\n");
  }

  let negativeConstraints = activeKf.negativeConstraints ? [...activeKf.negativeConstraints] : [];
  let negativeConstraintsText = activeKf.negativeConstraintsText ?? "";
  if (avoidChanged || negativeConstraints.length === 0) {
    const nonAvoidExisting = negativeConstraints.filter(
      (line) => !line.startsWith("避免：") && !line.startsWith("--no "),
    );
    const liveNegs: string[] = [];
    const pushNeg = (value: string) => {
      const cleaned = value.trim();
      if (cleaned && !liveNegs.includes(cleaned)) liveNegs.push(cleaned);
    };
    if (draft.platform === "midjourney") {
      if (liveAvoidTermsEn.length > 0) pushNeg(`--no ${liveAvoidTermsEn.join(", ")}`);
    } else {
      if (liveAvoidTail) pushNeg(liveAvoidTail);
      for (const term of liveAvoidTerms) pushNeg(`避免：${term}`);
    }
    for (const item of nonAvoidExisting) pushNeg(item);
    negativeConstraints = liveNegs;
    negativeConstraintsText = liveNegs.map((item) => `- ${item}`).join("\n");
  }

  return {
    promptText,
    canvasCardText,
    negativeConstraints,
    negativeConstraintsText,
  };
}

function normalizePromptTextForCompare(text: string): string {
  return text.replace(/\r\n/gu, "\n").trim();
}

function step4StructuredCandidates(
  kf: Step4KeyframeView,
  draft: Pick<
    Step4Draft,
    "platform" | "params" | "avoidMode" | "avoidTermsText" | "avoidTermsEnText" | "leadText" | "visualBody"
  >,
  aspectRatioFallback: string,
): string[] {
  const ratioStr = readStep4Ratio(draft.params, aspectRatioFallback);
  const liveAvoidTerms =
    draft.avoidMode === "inherit" ? kf.projectDefaultAvoidTerms : splitTermsInput(draft.avoidTermsText);
  const liveAvoidTermsEn =
    draft.avoidMode === "inherit"
      ? resolveDefaultEnglishAvoidTerms(kf)
      : splitTermsInput(draft.avoidTermsEnText);
  const tails = new Set<string>();
  if (draft.platform === "midjourney") {
    const baseParts = [
      liveAvoidTermsEn.length > 0 ? `--no ${liveAvoidTermsEn.join(", ")}` : "",
      `--ar ${ratioStr}`,
    ];
    const stylizeVal =
      typeof draft.params.stylize === "number"
        ? `--stylize ${Math.max(0, Math.min(1000, Math.round(draft.params.stylize)))}`
        : "";
    tails.add([...baseParts, stylizeVal].filter(Boolean).join(" "));
    if (!stylizeVal) {
      tails.add([...baseParts, "--stylize 200"].filter(Boolean).join(" "));
    }
  } else {
    tails.add(liveAvoidTerms.length > 0 ? `避免：${liveAvoidTerms.join("、")}。` : "");
    if (kf.avoidTerms.length > 0) {
      tails.add(`避免：${kf.avoidTerms.join("、")}。`);
    }
  }
  const candidates = new Set<string>();
  for (const tail of tails) {
    const joined = [draft.leadText.trim(), draft.visualBody.trim(), tail].filter(Boolean).join("\n\n");
    candidates.add(normalizePromptTextForCompare(joined));
  }
  return [...candidates];
}

function isStep4AssembledMatchingStructured(
  kf: Step4KeyframeView,
  draft: Pick<
    Step4Draft,
    "platform" | "params" | "avoidMode" | "avoidTermsText" | "avoidTermsEnText" | "leadText" | "visualBody"
  >,
  candidateText: string,
  aspectRatioFallback: string,
): boolean {
  const actual = normalizePromptTextForCompare(candidateText);
  if (!actual) return true;
  return step4StructuredCandidates(kf, draft, aspectRatioFallback).includes(actual);
}

function draftFromKeyframe(kf: Step4KeyframeView, aspectRatioFallback = "16:9"): Step4Draft {
  const baseDraft: Step4Draft = {
    modelKey: kf.modelKey,
    platform: kf.platform,
    params: { ...(kf.params ?? {}) },
    avoidMode: kf.avoidMode,
    avoidTermsText: kf.avoidTerms.join("、"),
    avoidTermsEnText: kf.avoidTermsEn.join(", "),
    leadText: kf.leadText,
    visualBody: kf.visualBody,
    assembledPrompt: kf.assembledPrompt,
    manualFullPromptEdited: false,
    referenceOrder: kf.referenceOrder.map((s) => ({ ...s })),
  };
  if (kf.syncState !== "auto") {
    const divergesFromStructured = !isStep4AssembledMatchingStructured(
      kf,
      baseDraft,
      kf.assembledPrompt,
      aspectRatioFallback,
    );
    if (divergesFromStructured) {
      baseDraft.manualFullPromptEdited = true;
    }
  }
  return baseDraft;
}

function toAttachedSlots(slots: readonly PromptReferenceSlot[]): AttachedReferenceSlot[] {
  return slots.map((s) => ({
    id: s.id,
    ...(s.referenceId ? { referenceId: s.referenceId } : {}),
    ...(s.cropId ? { cropId: s.cropId } : {}),
    path: s.path,
    sha256: s.sha256,
    title: stripTechnicalEntityCodes(s.title),
    intent: s.intent,
    ...(s.characterSubtype ? { characterSubtype: s.characterSubtype } : {}),
    strength: s.strength,
    ...(s.realisticFaceNotice ? { realisticFaceNotice: s.realisticFaceNotice } : {}),
  }));
}

function toPromptSlots(slots: readonly AttachedReferenceSlot[]): PromptReferenceSlot[] {
  return slots.map((s) => ({
    id: s.id,
    ...(s.referenceId ? { referenceId: s.referenceId } : {}),
    ...(s.cropId ? { cropId: s.cropId } : {}),
    path: s.path,
    sha256: s.sha256,
    title: s.title,
    intent: s.intent,
    ...(s.characterSubtype ? { characterSubtype: s.characterSubtype } : {}),
    strength: s.strength,
    ...(s.realisticFaceNotice ? { realisticFaceNotice: s.realisticFaceNotice } : {}),
  }));
}

function friendlySceneLabel(sceneId: string): string {
  const num = sceneId.match(/(\d+)/u)?.[1];
  return num ? `第 ${Number.parseInt(num, 10)} 场` : "当前场次";
}

function friendlyGroupLabel(groupId: string): string {
  const num = groupId.match(/(\d+)/u)?.[1];
  return num ? `镜头组 ${num}` : "镜头组";
}

function stripTechnicalEntityCodes(text: string): string {
  return text.replace(/\b(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}\b/giu, "已绑定设定");
}

function formatUnlinkedRefLabel(token: string, name: string): string {
  const mdMatch = token.match(/^\[([^\]]+)\]\(ref:[^)]*\)$/u);
  if (mdMatch) {
    const inner = stripTechnicalEntityCodes(mdMatch[1]!).replace(/^@/u, "").trim();
    const cleanName = stripTechnicalEntityCodes(name).trim();
    return cleanName || inner || "设定";
  }
  if (/\b(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}\b/iu.test(token)) {
    const cleanName = stripTechnicalEntityCodes(name).trim();
    return cleanName || stripTechnicalEntityCodes(token).trim() || "设定";
  }
  return stripTechnicalEntityCodes(token).trim() || stripTechnicalEntityCodes(name).trim() || "设定";
}

function syncBadgeText(state: Step4KeyframeView["syncState"]): { text: string; tone: string } {
  if (state === "manual-upstream-changed") {
    return { text: "上游有新变动", tone: "m4-mini-tag m4-mini-tag--warn" };
  }
  if (state === "manual-locked") {
    return { text: "手改锁定", tone: "m4-mini-tag m4-mini-tag--accent" };
  }
  return { text: "自动同步", tone: "m4-toolbar-meta" };
}

function formatImageModeLabel(modeType: string | undefined): string {
  if (modeType === "text2image") return "文生图";
  if (modeType === "image2image") return "图生图";
  return modeType || "默认";
}

function computeStep4BaseHash(kf: Step4KeyframeView, aspectRatioFallback: string): string {
  return computeHotExitBaseHash({
    syncState: kf.syncState,
    draft: draftFromKeyframe(kf, aspectRatioFallback),
  });
}

export function ImagesWorkspace({
  projectRoot,
  initialShotId,
  onShotChange,
}: {
  projectRoot: string;
  initialShotId?: string | undefined;
  onShotChange?: ((shotId: string) => void) | undefined;
  // 测试桩兼容保留
  fallbackView?: ReactNode;
}) {
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const mountedRef = useRef(true);
  const prevRootRef = useRef(projectRoot);
  const rootRef = useRef(projectRoot);
  const workspaceRootRef = useRef<HTMLDivElement | null>(null);
  const loadSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const saveBusyRef = useRef(false);
  const keyframeBusyRef = useRef(false);
  const conflictBusyRef = useRef(false);
  const ackBusyRef = useRef(false);
  const resetBusyRef = useRef(false);
  const candBusyRef = useRef(false);
  const navSaveLockRef = useRef(false);
  const quotaWarnedRef = useRef(false);
  const syncedInitialShotRef = useRef<string | undefined>(initialShotId);
  const initialShotRef = useRef<string | undefined>(initialShotId);
  initialShotRef.current = initialShotId;

  const [workspace, setWorkspace] = useState<Step4WorkspaceView | null>(null);
  const [loadedRoot, setLoadedRoot] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeShotId, setActiveShotId] = useState<string>(initialShotId ?? "");
  const [activeKeyframeId, setActiveKeyframeId] = useState<string>("keyframe-01");
  const activeShotIdRef = useRef(activeShotId);
  activeShotIdRef.current = activeShotId;
  const activeKeyframeIdRef = useRef(activeKeyframeId);
  activeKeyframeIdRef.current = activeKeyframeId;
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const narrow = useNarrowViewport(920);
  const [leftDrawer, setLeftDrawer] = useState(false);
  const [rightDrawer, setRightDrawer] = useState(false);
  const [promptLang, setPromptLang] = useState<"zh" | "en">("zh");
  const [collapsedScenes, setCollapsedScenes] = useState<Record<string, boolean>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [draft, setDraft] = useState<Step4Draft | null>(null);
  const draftRef = useRef<Step4Draft | null>(null);
  draftRef.current = draft;
  const activeKfSyncRef = useRef<Step4KeyframeView["syncState"]>("auto");
  const workspaceAspectRatioRef = useRef<string>("16:9");
  const commitDraft = useCallback((next: Step4Draft | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [keyframeBusy, setKeyframeBusy] = useState(false);
  const [confirmDeleteLastOpen, setConfirmDeleteLastOpen] = useState(false);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [candBusy, setCandBusy] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [ackBusy, setAckBusy] = useState(false);
  const [banner, setBanner] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [stashedConflict, setStashedConflict] = useState<{ key: string; draft: Step4Draft } | null>(null);
  const [lastSnapshotRelPath, setLastSnapshotRelPath] = useState<string | null>(null);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const [libraryQuery, setLibraryQuery] = useState("");
  const shouldScrollPickerRef = useRef(false);

  useEffect(() => {
    if (!libraryPickerOpen || collapsedSections.refs || !shouldScrollPickerRef.current) return;
    shouldScrollPickerRef.current = false;
    if (typeof window === "undefined") return;
    window.requestAnimationFrame?.(() => {
      const picker =
        workspaceRootRef.current?.querySelector<HTMLElement>('[data-testid="step4-library-picker"]')
        ?? document.querySelector<HTMLElement>('[data-testid="step4-library-picker"]');
      picker?.scrollIntoView?.({ block: "nearest" });
    });
  }, [libraryPickerOpen, collapsedSections.refs]);

  const [conflictOpen, setConflictOpen] = useState(false);
  const [mergedText, setMergedText] = useState("");
  const [cropTarget, setCropTarget] = useState<{ item: ReferenceViewItem; slotIndex: number } | null>(null);
  const [lightboxState, setLightboxState] = useState<{ items: LightboxImageItem[]; initialIndex: number } | null>(null);
  const [navConfirmProceed, setNavConfirmProceed] = useState<(() => void) | null>(null);
  const [navSaveError, setNavSaveError] = useState<string | null>(null);
  const lastSaveErrorRef = useRef<string | null>(null);
  const [copiedAction, setCopiedAction] = useState<"prompt" | "canvas" | "external" | "relpath" | null>(null);

  const markDirty = useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
  }, []);

  useEffect(() => {
    setLeftDrawer(false);
    setRightDrawer(false);
  }, [narrow]);

  useEffect(() => {
    if (!narrow || (!leftDrawer && !rightDrawer)) return;
    if (conflictOpen || cropTarget !== null || lightboxState !== null || navConfirmProceed !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape" && !hasOpenModalDialog()) {
        setLibraryPickerOpen(false);
        setLeftDrawer(false);
        setRightDrawer(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [narrow, leftDrawer, rightDrawer, conflictOpen, cropTarget, lightboxState, navConfirmProceed]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      previewSeqRef.current += 1;
      selectionSeqRef.current += 1;
    };
  }, []);

  const stashKey = `step4:${projectRoot}:${activeShotId}:${activeKeyframeId}`;

  const applyKeyframeWithStash = useCallback(
    (shotId: string, kf: Step4KeyframeView | null, aspectRatioOverride?: string) => {
      const aspectRatioFallback = aspectRatioOverride ?? workspaceAspectRatioRef.current;
      quotaWarnedRef.current = false;
      if (kf) {
        activeKfSyncRef.current = kf.syncState;
        setActiveKeyframeId(kf.id);
        const key = `step4:${projectRoot}:${shotId}:${kf.id}`;
        const stashed = readHotExitStash<Record<string, unknown>>(key, isPlainObject);
        const baseDraft = draftFromKeyframe(kf, aspectRatioFallback);
        const diskBaseSha = computeStep4BaseHash(kf, aspectRatioFallback);
        if (stashed) {
          const hasFullDraft =
            typeof stashed.visualBody === "string"
            || typeof stashed.leadText === "string"
            || typeof stashed.manualFullPromptEdited === "boolean"
            || Array.isArray(stashed.referenceOrder);
          let restored: Step4Draft | null = null;
          if (hasFullDraft) {
            restored = {
              modelKey: typeof stashed.modelKey === "string" ? stashed.modelKey : baseDraft.modelKey,
              platform: stashed.platform === "midjourney" || stashed.platform === "gpt-image-2" ? stashed.platform : baseDraft.platform,
              params: isPlainObject(stashed.params) ? { ...(stashed.params as Step4Draft["params"]) } : baseDraft.params,
              avoidMode: stashed.avoidMode === "inherit" || stashed.avoidMode === "override" ? stashed.avoidMode : baseDraft.avoidMode,
              avoidTermsText: typeof stashed.avoidTermsText === "string" ? stashed.avoidTermsText : baseDraft.avoidTermsText,
              avoidTermsEnText: typeof stashed.avoidTermsEnText === "string" ? stashed.avoidTermsEnText : baseDraft.avoidTermsEnText,
              leadText: typeof stashed.leadText === "string" ? stashed.leadText : baseDraft.leadText,
              visualBody: typeof stashed.visualBody === "string" ? stashed.visualBody : baseDraft.visualBody,
              assembledPrompt: typeof stashed.assembledPrompt === "string" ? stashed.assembledPrompt : baseDraft.assembledPrompt,
              manualFullPromptEdited: typeof stashed.manualFullPromptEdited === "boolean" ? stashed.manualFullPromptEdited : baseDraft.manualFullPromptEdited,
              referenceOrder: Array.isArray(stashed.referenceOrder)
                ? (stashed.referenceOrder.filter(isPlainObject) as unknown as PromptReferenceSlot[]).map((s) => ({ ...s }))
                : baseDraft.referenceOrder,
            };
          } else if (typeof stashed.assembledPrompt === "string") {
            restored = {
              ...baseDraft,
              assembledPrompt: stashed.assembledPrompt,
              manualFullPromptEdited:
                stashed.assembledPrompt !== baseDraft.assembledPrompt
                  ? !isStep4AssembledMatchingStructured(kf, baseDraft, stashed.assembledPrompt, aspectRatioFallback)
                  : baseDraft.manualFullPromptEdited,
            };
          }
          if (restored) {
            if (typeof stashed.baseSha256 === "string" && stashed.baseSha256 !== diskBaseSha) {
              commitDraft(baseDraft);
              markDirty(false);
              setStashedConflict({ key, draft: restored });
            } else {
              setStashedConflict(null);
              commitDraft(restored);
              markDirty(true);
              setBanner({ tone: "warn", text: "已恢复未保存内容" });
            }
          } else {
            clearHotExitStash(key);
            setStashedConflict(null);
            commitDraft(baseDraft);
            markDirty(false);
          }
        } else {
          setStashedConflict(null);
          commitDraft(baseDraft);
          markDirty(false);
        }
      } else {
        activeKfSyncRef.current = "auto";
        setActiveKeyframeId("keyframe-01");
        setStashedConflict(null);
        commitDraft(null);
        markDirty(false);
      }
    },
    [commitDraft, markDirty, projectRoot],
  );

  const hydrateSelection = useCallback(
    (data: Step4WorkspaceView, preferShotId?: string, preferKeyframeId?: string) => {
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      const pendingRef = consumePendingRefJump();
      const pendingShot = pendingRef && isShotRefId(pendingRef) ? pendingRef : undefined;
      const requestedShotId = preferShotId || initialShotRef.current || pendingShot;
      const targetShot =
        data.shots.find((s) => s.shotId === requestedShotId)
        ?? data.shots[0]
        ?? null;
      if (!targetShot) {
        activeKfSyncRef.current = "auto";
        setActiveShotId("");
        setActiveKeyframeId("keyframe-01");
        commitDraft(null);
        markDirty(false);
        return;
      }
      const targetKf =
        targetShot.keyframes.find((k) => k.id === preferKeyframeId)
        ?? targetShot.keyframes.find((k) => k.id === targetShot.activeKeyframeId)
        ?? targetShot.keyframes[0]
        ?? null;
      setActiveShotId(targetShot.shotId);
      setCopiedAction(null);
      applyKeyframeWithStash(targetShot.shotId, targetKf, data.aspectRatio ?? "16:9");
      if (requestedShotId && targetShot.shotId === requestedShotId && typeof window !== "undefined") {
        window.requestAnimationFrame?.(() => {
          triggerRefPulseById(targetShot.shotId, workspaceRootRef.current);
        });
      }
    },
    [applyKeyframeWithStash, commitDraft, markDirty],
  );

  const loadWorkspace = useCallback(
    async (
      preferShotId?: string,
      preferKeyframeId?: string,
      options?: { preserveDirtyDraft?: boolean; suppressDirtyConfigBanner?: boolean },
    ) => {
      const seq = ++loadSeqRef.current;
      const selSeq = selectionSeqRef.current;
      const startedRoot = projectRoot;
      const keepDirty = Boolean(options?.preserveDirtyDraft && dirtyRef.current && draftRef.current);
      if (!keepDirty) {
        setLoading(true);
      }
      setLoadError(null);
      try {
        const data = await promptClient.getStep4();
        if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
        if (!data || !Array.isArray(data.shots)) {
          throw new Error("第 4 步工作台接口返回结构无效。");
        }
        workspaceAspectRatioRef.current = data.aspectRatio ?? "16:9";
        setWorkspace(data);
        setLoadedRoot(startedRoot);
        if (options?.preserveDirtyDraft && dirtyRef.current && draftRef.current) {
          if (!options.suppressDirtyConfigBanner) {
            setBanner({ tone: "warn", text: "配置已更新，已保留未保存修改" });
          }
        } else if (selSeq === selectionSeqRef.current) {
          hydrateSelection(data, preferShotId, preferKeyframeId);
        }
      } catch (error: unknown) {
        if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
        setLoadedRoot(startedRoot);
        if (keepDirty) {
          setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
        } else {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current && rootRef.current === startedRoot) {
          setLoading(false);
        }
      }
    },
    [hydrateSelection, projectRoot],
  );

  // U-082: projectRoot 切换重置与首次加载合并在同一 effect，避免 render 期改 ref/state，同时兼容原地 rerender。
  useEffect(() => {
    rootRef.current = projectRoot;
    if (prevRootRef.current !== projectRoot) {
      prevRootRef.current = projectRoot;
      loadSeqRef.current += 1;
      previewSeqRef.current += 1;
      selectionSeqRef.current += 1;
      saveBusyRef.current = false;
      keyframeBusyRef.current = false;
      conflictBusyRef.current = false;
      ackBusyRef.current = false;
      resetBusyRef.current = false;
      candBusyRef.current = false;
      navSaveLockRef.current = false;
      quotaWarnedRef.current = false;
      syncedInitialShotRef.current = undefined;
      dirtyRef.current = false;
      draftRef.current = null;
      activeKfSyncRef.current = "auto";
      setWorkspace(null);
      setLoading(true);
      setLoadError(null);
      setActiveShotId(initialShotRef.current ?? "");
      setActiveKeyframeId("keyframe-01");
      setPromptLang("zh");
      setCollapsedScenes({});
      setCollapsedGroups({});
      setCollapsedSections({});
      setCopiedAction(null);
      setMergedText("");
      setLibraryQuery("");
      setDraft(null);
      setDirty(false);
      setSaving(false);
      setKeyframeBusy(false);
      setConflictBusy(false);
      setCandBusy(false);
      setResetBusy(false);
      setAckBusy(false);
      setLastSnapshotRelPath(null);
      setLibraryPickerOpen(false);
      setBanner(null);
      setStashedConflict(null);
      setConflictOpen(false);
      setConfirmDeleteLastOpen(false);
      setCropTarget(null);
      setLightboxState(null);
      setNavConfirmProceed(null);
      setNavSaveError(null);
      lastSaveErrorRef.current = null;
      setLeftDrawer(false);
      setRightDrawer(false);
    }
    void loadWorkspace(initialShotRef.current);
  }, [loadWorkspace, projectRoot]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onConfigUpdated = () => {
      void loadWorkspace(activeShotIdRef.current || initialShotRef.current, activeKeyframeIdRef.current, {
        preserveDirtyDraft: true,
      });
    };
    window.addEventListener("avw:project-config-updated", onConfigUpdated);
    return () => window.removeEventListener("avw:project-config-updated", onConfigUpdated);
  }, [loadWorkspace]);

  const externalSync = useExternalWorkspaceSync({
    projectRoot,
    isDirty: () => dirtyRef.current,
    isBusy: () =>
      saving
      || loading
      || keyframeBusy
      || conflictBusy
      || resetBusy
      || candBusy
      || ackBusy
      || saveBusyRef.current
      || keyframeBusyRef.current
      || conflictBusyRef.current
      || resetBusyRef.current
      || candBusyRef.current
      || ackBusyRef.current,
    matchesEvent: (event) =>
      eventMatchesWorkspacePaths(event, {
        categories: ["config", "media"],
        relPathPrefixes: ["04_关键帧生成/", "03_分镜与镜头/", "02_世界设定/"],
        exactRelPaths: [".cranefilm/shot-overrides.json"],
      }),
    onSilentRefresh: () => {
      void loadWorkspace(activeShotIdRef.current || initialShotRef.current, activeKeyframeIdRef.current, {
        preserveDirtyDraft: true,
        suppressDirtyConfigBanner: true,
      });
    },
    onDiscardAndReload: () => {
      clearHotExitStash(stashKey);
      markDirty(false);
      void loadWorkspace(activeShotIdRef.current || initialShotRef.current, activeKeyframeIdRef.current);
    },
  });

  const requestDiscardOrRun = useCallback((action: () => void) => {
    if (!dirtyRef.current) {
      action();
      return;
    }
    setNavConfirmProceed(() => action);
  }, []);

  useEffect(() => {
    if (!workspace || !Array.isArray(workspace.shots) || !initialShotId) return;
    if (syncedInitialShotRef.current === initialShotId) return;
    syncedInitialShotRef.current = initialShotId;
    if (initialShotId === activeShotId) return;
    const shot = workspace.shots.find((s) => s.shotId === initialShotId);
    if (!shot) return;
    requestDiscardOrRun(() => {
      const kf = shot.keyframes.find((k) => k.id === shot.activeKeyframeId) ?? shot.keyframes[0] ?? null;
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setActiveShotId(shot.shotId);
      setCopiedAction(null);
      setConflictOpen(false);
      setCropTarget(null);
      setLightboxState(null);
      setLibraryPickerOpen(false);
      setBanner(null);
      setConfirmDeleteLastOpen(false);
      applyKeyframeWithStash(shot.shotId, kf);
      window.requestAnimationFrame?.(() => {
        triggerRefPulseById(shot.shotId, workspaceRootRef.current);
      });
    });
  }, [activeShotId, applyKeyframeWithStash, initialShotId, requestDiscardOrRun, workspace]);

  const activeShot: Step4ShotWorkspaceView | null = useMemo(
    () =>
      Array.isArray(workspace?.shots)
        ? workspace.shots.find((s) => s.shotId === activeShotId) ?? workspace.shots[0] ?? null
        : null,
    [workspace, activeShotId],
  );

  const activeKf: Step4KeyframeView | null = useMemo(
    () => activeShot?.keyframes.find((k) => k.id === activeKeyframeId) ?? activeShot?.keyframes[0] ?? null,
    [activeShot, activeKeyframeId],
  );
  activeKfSyncRef.current = activeKf?.syncState ?? "auto";

  // 仅当 dirty === true 时注册导航离开守卫与崩溃暂存源，确保干净态零拦路
  useEffect(() => {
    if (!dirty) return;
    return registerNavigationGuard((proceed) => {
      if (!dirtyRef.current) {
        proceed();
        return;
      }
      setNavConfirmProceed(() => proceed);
    });
  }, [dirty]);

  useEffect(() => {
    if (!dirty || !draft) return;
    const baseSha256 = activeKf ? computeStep4BaseHash(activeKf, workspaceAspectRatioRef.current) : undefined;
    const ok = saveHotExitStash(
      stashKey,
      {
        ...(baseSha256 ? { baseSha256 } : {}),
        modelKey: draft.modelKey,
        platform: draft.platform,
        params: draft.params,
        avoidMode: draft.avoidMode,
        avoidTermsText: draft.avoidTermsText,
        avoidTermsEnText: draft.avoidTermsEnText,
        leadText: draft.leadText,
        visualBody: draft.visualBody,
        assembledPrompt: draft.assembledPrompt,
        manualFullPromptEdited: draft.manualFullPromptEdited,
        referenceOrder: draft.referenceOrder,
      },
      { protectPrefix: `step4:${projectRoot}:` },
    );
    if (ok) {
      quotaWarnedRef.current = false;
    } else if (!quotaWarnedRef.current) {
      quotaWarnedRef.current = true;
      setBanner({ tone: "warn", text: "本地暂存空间已满，请尽快保存" });
    }
    return registerUnsavedSource(stashKey, `第 4 步关键帧生成（${activeShotId}）`);
  }, [dirty, draft, stashKey, activeShotId, activeKf, projectRoot]);

  // 三级目录树：场 → 镜头组 → 镜头
  const sceneTree = useMemo(() => {
    const scenes = new Map<string, { sceneName?: string; groups: Map<string, { groupName?: string; shots: Step4ShotWorkspaceView[] }> }>();
    const shots = Array.isArray(workspace?.shots) ? workspace.shots : [];
    for (const shot of shots) {
      const sceneEntry = scenes.get(shot.sceneId) ?? { sceneName: shot.sceneName, groups: new Map() };
      if (!sceneEntry.sceneName && shot.sceneName) sceneEntry.sceneName = shot.sceneName;
      const groupEntry = sceneEntry.groups.get(shot.groupId) ?? { groupName: shot.groupName, shots: [] };
      if (!groupEntry.groupName && shot.groupName) groupEntry.groupName = shot.groupName;
      groupEntry.shots.push(shot);
      sceneEntry.groups.set(shot.groupId, groupEntry);
      scenes.set(shot.sceneId, sceneEntry);
    }
    return [...scenes.entries()].map(([sceneId, sceneEntry]) => ({
      sceneId,
      label: sceneEntry.sceneName
        ? `${friendlySceneLabel(sceneId)} ${sceneEntry.sceneName}`
        : friendlySceneLabel(sceneId),
      shotCount: [...sceneEntry.groups.values()].reduce((acc, g) => acc + g.shots.length, 0),
      groups: [...sceneEntry.groups.entries()].map(([groupId, groupEntry]) => ({
        groupId,
        label: groupEntry.groupName || friendlyGroupLabel(groupId),
        shots: groupEntry.shots,
      })),
    }));
  }, [workspace]);

  const replaceKeyframeInWorkspace = useCallback((shotId: string, updated: Step4KeyframeView) => {
    setWorkspace((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        shots: prev.shots.map((shot) => {
          if (shot.shotId !== shotId) return shot;
          const nextKfs = shot.keyframes.map((k) => (k.id === updated.id ? updated : k));
          return {
            ...shot,
            isOverridden: nextKfs.some((k) => k.isOverridden),
            keyframes: nextKfs,
          };
        }),
      };
    });
  }, []);

  const refreshPreview = useCallback(
    async (
      nextDraft: Step4Draft,
      shotId: string,
      keyframeId: string,
      options?: { preserveManualPrompt?: boolean; markDirtyOnContentChange?: boolean },
    ) => {
      const startedRoot = projectRoot;
      const seq = loadSeqRef.current;
      const selSeq = selectionSeqRef.current;
      const previewSeq = ++previewSeqRef.current;
      const preservePrompt = options?.preserveManualPrompt ?? nextDraft.manualFullPromptEdited;
      try {
        const previewed = await promptClient.previewStep4({
          shotId,
          keyframeId,
          modelKey: nextDraft.modelKey,
          platform: nextDraft.platform,
          params: nextDraft.params,
          avoidMode: nextDraft.avoidMode,
          avoidTerms: splitTermsInput(nextDraft.avoidTermsText),
          avoidTermsEn: splitTermsInput(nextDraft.avoidTermsEnText),
          referenceOrder: nextDraft.referenceOrder,
          leadText: nextDraft.leadText,
          visualBody: nextDraft.visualBody,
          ...(preservePrompt ? { assembledPrompt: nextDraft.assembledPrompt } : {}),
          manualEdit: preservePrompt,
        });
        if (
          !mountedRef.current
          || previewSeq !== previewSeqRef.current
          || selSeq !== selectionSeqRef.current
          || seq !== loadSeqRef.current
          || rootRef.current !== startedRoot
        ) {
          return;
        }
        const curr = draftRef.current;
        if (curr) {
          const nextAssembled =
            preservePrompt || curr.manualFullPromptEdited
              ? curr.assembledPrompt
              : previewed.assembledPrompt;
          if (options?.markDirtyOnContentChange && nextAssembled !== curr.assembledPrompt) {
            markDirty(true);
          }
          commitDraft({
            ...curr,
            modelKey: previewed.modelKey,
            platform: previewed.platform,
            params: previewed.params,
            leadText: previewed.leadText,
            visualBody: previewed.visualBody,
            assembledPrompt: nextAssembled,
          });
        }
        replaceKeyframeInWorkspace(shotId, previewed);
      } catch (error: unknown) {
        if (
          !mountedRef.current
          || previewSeq !== previewSeqRef.current
          || selSeq !== selectionSeqRef.current
          || seq !== loadSeqRef.current
          || rootRef.current !== startedRoot
        ) {
          return;
        }
        setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
      }
    },
    [commitDraft, markDirty, projectRoot, replaceKeyframeInWorkspace],
  );

  const handleSave = useCallback(async (): Promise<boolean> => {
    const baseDraft = draftRef.current;
    if (isReadOnly || saveBusyRef.current || !workspace || !activeShot || !activeKf || !baseDraft) return false;
    saveBusyRef.current = true;
    lastSaveErrorRef.current = null;
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    setSaving(true);
    try {
      const liveAssembled =
        !baseDraft.manualFullPromptEdited && (activeKf.syncState === "auto" || hasStep4StructuredChanges(activeKf, baseDraft))
          ? computeLiveStep4PromptText(workspace, activeKf, baseDraft)
          : baseDraft.assembledPrompt;
      const res = await promptClient.saveStep4({
        shotId: activeShot.shotId,
        keyframeId: activeKf.id,
        modelKey: baseDraft.modelKey,
        platform: baseDraft.platform,
        params: baseDraft.params,
        avoidMode: baseDraft.avoidMode,
        avoidTerms: splitTermsInput(baseDraft.avoidTermsText),
        avoidTermsEn: splitTermsInput(baseDraft.avoidTermsEnText),
        referenceOrder: baseDraft.referenceOrder,
        leadText: baseDraft.leadText,
        visualBody: baseDraft.visualBody,
        assembledPrompt: liveAssembled,
        manualEdit: baseDraft.manualFullPromptEdited,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return false;
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setConflictOpen(false);
      setLibraryPickerOpen(false);
      setStashedConflict(null);
      activeKfSyncRef.current = res.keyframe.syncState;
      replaceKeyframeInWorkspace(activeShot.shotId, res.keyframe);
      commitDraft(draftFromKeyframe(res.keyframe, workspaceAspectRatioRef.current));
      setLastSnapshotRelPath(res.snapshotRelPath);
      clearHotExitStash(stashKey);
      markDirty(false);
      if (res.summaryWarnings && res.summaryWarnings.length > 0) {
        setBanner({ tone: "warn", text: `已保存，但汇总刷新有提醒：${res.summaryWarnings.join("；")}` });
      } else {
        setBanner({ tone: "ok", text: "已保存" });
      }
      return true;
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return false;
      const errMsg = error instanceof ApiError ? error.message : error instanceof Error ? error.message : String(error);
      lastSaveErrorRef.current = errMsg;
      setBanner({
        tone: "error",
        text: errMsg,
      });
      return false;
    } finally {
      if (rootRef.current === startedRoot) {
        saveBusyRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    }
  }, [activeKf, activeShot, commitDraft, isReadOnly, markDirty, projectRoot, replaceKeyframeInWorkspace, stashKey, workspace]);

  const handleSelectShot = (shot: Step4ShotWorkspaceView) => {
    if (shot.shotId === activeShot?.shotId) return;
    requestDiscardOrRun(() => {
      const kf = shot.keyframes.find((k) => k.id === shot.activeKeyframeId) ?? shot.keyframes[0] ?? null;
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setActiveShotId(shot.shotId);
      setCopiedAction(null);
      setConflictOpen(false);
      setCropTarget(null);
      setLightboxState(null);
      setLibraryPickerOpen(false);
      setBanner(null);
      setConfirmDeleteLastOpen(false);
      applyKeyframeWithStash(shot.shotId, kf);
      onShotChange?.(shot.shotId);
    });
  };

  const handleSelectKeyframe = (kf: Step4KeyframeView) => {
    if (kf.id === activeKf?.id || !activeShot) return;
    requestDiscardOrRun(() => {
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setConflictOpen(false);
      setCropTarget(null);
      setLightboxState(null);
      setLibraryPickerOpen(false);
      setCopiedAction(null);
      setBanner(null);
      setConfirmDeleteLastOpen(false);
      applyKeyframeWithStash(activeShot.shotId, kf);
    });
  };

  const handleAddKeyframe = async () => {
    if (isReadOnly || keyframeBusyRef.current || !activeShot) return;
    const executeAdd = async () => {
      if (keyframeBusyRef.current) return;
      keyframeBusyRef.current = true;
      setKeyframeBusy(true);
      const startedRoot = projectRoot;
      const seq = loadSeqRef.current;
      const selSeq = selectionSeqRef.current;
      try {
        const updatedShot = await promptClient.addKeyframe({
          shotId: activeShot.shotId,
          segmentNumber: Math.min(6, activeShot.keyframes.length + 1),
          moment: `补充关键帧 0${activeShot.keyframes.length + 1}`,
        });
        if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
        setWorkspace((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.shotId === updatedShot.shotId ? updatedShot : s)) } : prev,
        );
        refreshShellStatus();
        if (selSeq !== selectionSeqRef.current) return;
        const createdKf = updatedShot.keyframes.find((k) => k.id === updatedShot.activeKeyframeId) ?? updatedShot.keyframes.at(-1);
        if (createdKf) {
          selectionSeqRef.current += 1;
          previewSeqRef.current += 1;
          setConflictOpen(false);
          setCropTarget(null);
          setLightboxState(null);
          setLibraryPickerOpen(false);
          setStashedConflict(null);
          activeKfSyncRef.current = createdKf.syncState;
          setActiveKeyframeId(createdKf.id);
          commitDraft(draftFromKeyframe(createdKf, workspaceAspectRatioRef.current));
          markDirty(false);
        }
        if (updatedShot.summaryWarnings && updatedShot.summaryWarnings.length > 0) {
          setBanner({ tone: "warn", text: `已添加关键帧，但汇总刷新有提醒：${updatedShot.summaryWarnings.join("；")}` });
        } else {
          setBanner({ tone: "ok", text: "已添加关键帧" });
        }
      } catch (error: unknown) {
        if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
        setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
      } finally {
        if (rootRef.current === startedRoot) {
          keyframeBusyRef.current = false;
          if (mountedRef.current) setKeyframeBusy(false);
        }
      }
    };
    requestDiscardOrRun(() => {
      clearHotExitStash(stashKey);
      markDirty(false);
      void executeAdd();
    });
  };

  const handleDeleteKeyframe = async (confirmed = false) => {
    if (isReadOnly || keyframeBusyRef.current || !activeShot || !activeKf) return;
    if (!confirmed && activeShot.keyframes.length === 1 && activeKf.candidates.length > 0) {
      setConfirmDeleteLastOpen(true);
      return;
    }
    setConfirmDeleteLastOpen(false);
    const deletedShotId = activeShot.shotId;
    const deletedKfId = activeKf.id;
    const executeDelete = async () => {
      if (keyframeBusyRef.current) return;
      keyframeBusyRef.current = true;
      setKeyframeBusy(true);
      const startedRoot = projectRoot;
      const seq = loadSeqRef.current;
      const selSeq = selectionSeqRef.current;
      try {
        const updatedShot = await promptClient.deleteKeyframe({ shotId: deletedShotId, keyframeId: deletedKfId });
        if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
        clearHotExitStash(`step4:${startedRoot}:${deletedShotId}:${deletedKfId}`);
        setWorkspace((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.shotId === updatedShot.shotId ? updatedShot : s)) } : prev,
        );
        refreshShellStatus();
        if (selSeq !== selectionSeqRef.current) return;
        selectionSeqRef.current += 1;
        previewSeqRef.current += 1;
        setConflictOpen(false);
        setCropTarget(null);
        setLightboxState(null);
        setLibraryPickerOpen(false);
        setStashedConflict(null);
        const nextKf = updatedShot.keyframes.find((k) => k.id === updatedShot.activeKeyframeId) ?? updatedShot.keyframes[0];
        if (nextKf) {
          activeKfSyncRef.current = nextKf.syncState;
          setActiveKeyframeId(nextKf.id);
          commitDraft(draftFromKeyframe(nextKf, workspaceAspectRatioRef.current));
          markDirty(false);
        } else {
          activeKfSyncRef.current = "auto";
          setActiveKeyframeId("keyframe-01");
          commitDraft(null);
          markDirty(false);
        }
        if (updatedShot.summaryWarnings && updatedShot.summaryWarnings.length > 0) {
          setBanner({ tone: "warn", text: `已删除关键帧，但汇总刷新有提醒：${updatedShot.summaryWarnings.join("；")}` });
        } else {
          setBanner({ tone: "ok", text: "已删除关键帧" });
        }
      } catch (error: unknown) {
        if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
        setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
      } finally {
        if (rootRef.current === startedRoot) {
          keyframeBusyRef.current = false;
          if (mountedRef.current) setKeyframeBusy(false);
        }
      }
    };
    requestDiscardOrRun(() => {
      clearHotExitStash(stashKey);
      markDirty(false);
      void executeDelete();
    });
  };

  const handleAcknowledgeRecheck = async () => {
    if (isReadOnly || ackBusyRef.current || !activeShot) return;
    ackBusyRef.current = true;
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    setAckBusy(true);
    try {
      await promptClient.acknowledgeRecheck({ shotId: activeShot.shotId, scope: "step4" });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              shots: prev.shots.map((shot) =>
                shot.shotId === activeShot.shotId
                  ? {
                      ...shot,
                      recheckReasons: [],
                      keyframes: shot.keyframes.map((k) => ({ ...k, recheckReasons: [] })),
                    }
                  : shot,
              ),
            }
          : prev,
      );
      setBanner({ tone: "ok", text: "已确认" });
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        ackBusyRef.current = false;
        if (mountedRef.current) setAckBusy(false);
      }
    }
  };

  const handleResetShotOverride = async () => {
    if (isReadOnly || resetBusyRef.current || !activeShot || !activeKf) return;
    resetBusyRef.current = true;
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    setResetBusy(true);
    try {
      const res = await promptClient.resetShotOverride({
        shotId: activeShot.shotId,
        step: "step4",
        keyframeId: activeKf.id,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setConflictOpen(false);
      setCropTarget(null);
      setLightboxState(null);
      setLibraryPickerOpen(false);
      setStashedConflict(null);
      if (res.step4Shot) {
        setWorkspace((prev) =>
          prev
            ? { ...prev, shots: prev.shots.map((s) => (s.shotId === res.step4Shot!.shotId ? res.step4Shot! : s)) }
            : prev,
        );
        const resetKf = res.step4Shot.keyframes.find((k) => k.id === activeKf.id) ?? res.step4Shot.keyframes[0];
        if (resetKf) {
          activeKfSyncRef.current = resetKf.syncState;
          commitDraft(draftFromKeyframe(resetKf, workspaceAspectRatioRef.current));
          clearHotExitStash(stashKey);
          markDirty(false);
        }
      }
      if (res.summaryWarnings && res.summaryWarnings.length > 0) {
        setBanner({ tone: "warn", text: `已恢复默认，但汇总刷新有提醒：${res.summaryWarnings.join("；")}` });
      } else {
        setBanner({ tone: "ok", text: "已恢复默认" });
      }
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        resetBusyRef.current = false;
        if (mountedRef.current) setResetBusy(false);
      }
    }
  };

  const persistSyncedReferenceOrder = useCallback(
    async (promptSlots: PromptReferenceSlot[], shotId: string, keyframeId: string) => {
      const startedRoot = projectRoot;
      const seq = loadSeqRef.current;
      const selSeq = selectionSeqRef.current;
      try {
        await promptClient.syncReferenceOrder({
          shotId,
          sourceStep: "step4",
          keyframeId,
          referenceOrder: promptSlots,
        });
        if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      } catch (error: unknown) {
        if (isLegacyMissingEndpointError(error)) return;
        if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
        setBanner({
          tone: "error",
          text: `参考顺序保存失败：${error instanceof Error ? error.message : String(error)}`,
        });
      }
    },
    [projectRoot],
  );

  const syncReferenceSlots = async (
    nextSlots: AttachedReferenceSlot[],
    options?: { refresh?: boolean },
  ) => {
    const baseDraft = draftRef.current;
    if (isReadOnly || !activeShot || !activeKf || !baseDraft) return;
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    const shotId = activeShot.shotId;
    const keyframeId = activeKf.id;
    const promptSlots = toPromptSlots(nextSlots);
    const nextDraft: Step4Draft = {
      ...baseDraft,
      referenceOrder: promptSlots,
    };
    commitDraft(nextDraft);
    markDirty(true);
    const opPreviewSeq = previewSeqRef.current;
    await persistSyncedReferenceOrder(promptSlots, shotId, keyframeId);
    if (
      !mountedRef.current ||
      selSeq !== selectionSeqRef.current ||
      seq !== loadSeqRef.current ||
      rootRef.current !== startedRoot ||
      opPreviewSeq !== previewSeqRef.current
    ) {
      return;
    }
    if (options?.refresh !== false) {
      void refreshPreview(draftRef.current ?? nextDraft, shotId, keyframeId);
    }
  };

  const handleAttachLibraryItem = (item: ReferenceViewItem) => {
    if (isReadOnly || !draft) return;
    if (draft.referenceOrder.some((s) => (s.referenceId ?? s.id) === item.id)) {
      setLibraryPickerOpen(false);
      return;
    }
    const slot: AttachedReferenceSlot = {
      id: item.id,
      referenceId: item.id,
      path: item.relativePath,
      sha256: item.sha256,
      title: stripTechnicalEntityCodes(item.creatorView.title || item.fileName),
      intent: item.intent ?? "scene_mood",
      ...(item.characterSubtype ? { characterSubtype: item.characterSubtype } : {}),
      strength: item.strength ?? "balanced",
      ...(item.realisticFaceNotice ? { realisticFaceNotice: true } : {}),
    };
    const next = [...toAttachedSlots(draft.referenceOrder), slot];
    setLibraryPickerOpen(false);
    setLibraryQuery("");
    void syncReferenceSlots(next);
  };

  const handleCropCompleted = (
    updatedItem: ReferenceViewItem,
    crop?: { id: string; relativePath: string; sha256: string },
  ) => {
    if (isReadOnly || !draft || !cropTarget) return;
    const appliedCrop = crop ?? updatedItem.crops.at(-1);
    const nextSlots = draft.referenceOrder.map((s, idx) => {
      if (idx !== cropTarget.slotIndex) return s;
      return {
        ...s,
        referenceId: updatedItem.id,
        ...(appliedCrop ? { cropId: appliedCrop.id, path: appliedCrop.relativePath, sha256: appliedCrop.sha256 } : {}),
      };
    });
    setWorkspace((prev) => {
      if (!prev) return prev;
      const exists = prev.libraryItems.some((it) => it.id === updatedItem.id);
      return {
        ...prev,
        libraryItems: exists
          ? prev.libraryItems.map((it) => (it.id === updatedItem.id ? updatedItem : it))
          : [updatedItem, ...prev.libraryItems],
      };
    });
    setCropTarget(null);
    void syncReferenceSlots(toAttachedSlots(nextSlots));
    setBanner({ tone: "ok", text: "已裁切" });
  };

  const handleConflictAction = async (action: "merge" | "reset-to-upstream" | "acknowledge-upstream") => {
    if (isReadOnly || conflictBusyRef.current || !activeShot || !activeKf) return;
    conflictBusyRef.current = true;
    setConflictBusy(true);
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    try {
      const res = await promptClient.resolveStep4Conflict({
        shotId: activeShot.shotId,
        keyframeId: activeKf.id,
        action,
        ...(action === "merge" ? { mergedPrompt: mergedText } : {}),
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setConflictOpen(false);
      setLibraryPickerOpen(false);
      setStashedConflict(null);
      activeKfSyncRef.current = res.keyframe.syncState;
      replaceKeyframeInWorkspace(activeShot.shotId, res.keyframe);
      commitDraft(draftFromKeyframe(res.keyframe, workspaceAspectRatioRef.current));
      setLastSnapshotRelPath(res.snapshotRelPath);
      clearHotExitStash(stashKey);
      markDirty(false);
      const baseMsg =
        action === "reset-to-upstream"
          ? "已按分镜更新"
          : action === "merge"
            ? "已保存合并"
            : "已保留当前版";
      if (res.summaryWarnings && res.summaryWarnings.length > 0) {
        setBanner({ tone: "warn", text: `${baseMsg}，但汇总刷新有提醒：${res.summaryWarnings.join("；")}` });
      } else {
        setBanner({ tone: "ok", text: baseMsg });
      }
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        conflictBusyRef.current = false;
        if (mountedRef.current) setConflictBusy(false);
      }
    }
  };

  const handleCandidateSelect = async (cand: MediaAssetView) => {
    if (isReadOnly || candBusyRef.current || !activeShot || !activeKf) return;
    candBusyRef.current = true;
    setCandBusy(true);
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    const shotId = activeShot.shotId;
    const keyframeId = activeKf.id;
    try {
      await promptClient.selectCandidate({
        shotId,
        identityKey: cand.identityKey,
        version: cand.version,
        candidate: cand.candidate,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              shots: prev.shots.map((shot) =>
                shot.shotId !== shotId
                  ? shot
                  : {
                      ...shot,
                      keyframes: shot.keyframes.map((kf) =>
                        kf.id !== keyframeId
                          ? kf
                          : {
                              ...kf,
                              candidates: kf.candidates.map((item) => {
                                const isTarget =
                                  item.identityKey === cand.identityKey
                                  && item.version === cand.version
                                  && item.candidate === cand.candidate;
                                return {
                                  ...item,
                                  selected: isTarget,
                                  ...(isTarget
                                    ? { humanState: "accepted", humanStateLabel: "已选用", reviewStatusLabel: "可用" }
                                    : {}),
                                };
                              }),
                            },
                      ),
                    },
              ),
            }
          : prev,
      );
      setBanner({ tone: "ok", text: `已选用 v${cand.version}c${cand.candidate}` });
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        candBusyRef.current = false;
        if (mountedRef.current) setCandBusy(false);
      }
    }
  };

  const handleReviewCandidate = async (
    cand: MediaAssetView,
    decision: "accepted" | "needs-recheck" | "rejected",
  ) => {
    if (isReadOnly || candBusyRef.current || !activeShot || !activeKf) return;
    candBusyRef.current = true;
    setCandBusy(true);
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    const shotId = activeShot.shotId;
    const keyframeId = activeKf.id;
    try {
      const res = await promptClient.reviewCandidate({
        shotId,
        identityKey: cand.identityKey,
        version: cand.version,
        candidate: cand.candidate,
        decision,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      const nextHumanState: MediaAssetView["humanState"] =
        res?.candidate?.humanState === "accepted"
        || res?.candidate?.humanState === "needs-recheck"
        || res?.candidate?.humanState === "waiting"
        || res?.candidate?.humanState === "not-ready"
          ? res.candidate.humanState
          : decision === "accepted"
            ? "accepted"
            : decision === "needs-recheck"
              ? "needs-recheck"
              : "not-ready";
      const nextHumanLabel =
        res?.candidate?.humanStateLabel
        ?? (decision === "accepted" ? "已通过" : decision === "needs-recheck" ? "待重看" : "已淘汰");
      const nextReviewStatusLabel =
        res?.candidate?.reviewStatusLabel
        ?? (decision === "accepted" ? "可用" : decision === "needs-recheck" ? "待重看" : "不采用");
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              shots: prev.shots.map((shot) =>
                shot.shotId !== shotId
                  ? shot
                  : {
                      ...shot,
                      keyframes: shot.keyframes.map((kf) =>
                        kf.id !== keyframeId
                          ? kf
                          : {
                              ...kf,
                              candidates: kf.candidates.map((item) =>
                                item.identityKey === cand.identityKey
                                && item.version === cand.version
                                && item.candidate === cand.candidate
                                  ? {
                                      ...item,
                                      selected:
                                        res?.candidate?.selected !== undefined
                                          ? res.candidate.selected
                                          : decision === "rejected"
                                            ? false
                                            : item.selected,
                                      humanState: nextHumanState,
                                      humanStateLabel: nextHumanLabel,
                                      reviewStatusLabel: nextReviewStatusLabel,
                                    }
                                  : item,
                              ),
                            },
                      ),
                    },
              ),
            }
          : prev,
      );
      setBanner({ tone: "ok", text: `已标记 v${cand.version}c${cand.candidate} 为「${nextHumanLabel}」` });
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        candBusyRef.current = false;
        if (mountedRef.current) setCandBusy(false);
      }
    }
  };

  const handlePromoteCandidate = async (cand: MediaAssetView, action: "attach-as-ref" | "save-to-library") => {
    const baseDraft = draftRef.current;
    if (isReadOnly || candBusyRef.current || !activeShot || !activeKf || !baseDraft) return;
    candBusyRef.current = true;
    setCandBusy(true);
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    try {
      const res = await promptClient.promoteCandidate({
        shotId: activeShot.shotId,
        identityKey: cand.identityKey,
        version: cand.version,
        candidate: cand.candidate,
        action,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      if (res.item) {
        setWorkspace((prev) => {
          if (!prev) return prev;
          const exists = prev.libraryItems.some((it) => it.id === res.item.id);
          return {
            ...prev,
            libraryItems: exists
              ? prev.libraryItems.map((it) => (it.id === res.item.id ? res.item : it))
              : [res.item, ...prev.libraryItems],
          };
        });
      }
      if (action === "attach-as-ref") {
        const latestDraft = draftRef.current ?? baseDraft;
        const alreadyAttached = latestDraft.referenceOrder.some(
          (slot) =>
            (slot.referenceId ?? slot.id) === (res.slot.referenceId ?? res.slot.id)
            || (Boolean(slot.path) && slot.path === res.slot.path),
        );
        if (!alreadyAttached) {
          const nextSlots = [...latestDraft.referenceOrder, res.slot];
          void syncReferenceSlots(toAttachedSlots(nextSlots));
        }
        setBanner({ tone: "ok", text: alreadyAttached ? "该图已在参考列表中" : "已设为参考" });
      } else {
        setBanner({ tone: "ok", text: "已存至素材库" });
      }
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        candBusyRef.current = false;
        if (mountedRef.current) setCandBusy(false);
      }
    }
  };

  const pickedCandidate = useMemo(() => {
    const list = activeKf?.candidates ?? [];
    return list.find((c) => c.selected) ?? list[0] ?? null;
  }, [activeKf]);

  const pickedCandidateUrl = useMemo(() => {
    if (!pickedCandidate?.relativePath) return null;
    return mediaFileUrl(pickedCandidate.relativePath, projectRoot) || null;
  }, [pickedCandidate, projectRoot]);

  const lightboxItems = useMemo<LightboxImageItem[]>(() => {
    const out: LightboxImageItem[] = [];
    for (const c of activeKf?.candidates ?? []) {
      const src = c.relativePath ? mediaFileUrl(c.relativePath, projectRoot) : "";
      if (!src) continue;
      const badge = candidateStateBadge(c.humanState, c.humanStateLabel, c.selected, c.reviewStatusLabel);
      out.push({
        label: `${stripTechnicalEntityCodes(activeShot?.displayName ?? "当前镜头")} 第${activeKf?.no ?? "01"}帧 · v${c.version}c${c.candidate} · ${badge.label}`,
        src,
      });
    }
    return out;
  }, [activeKf, activeShot?.displayName, projectRoot]);

  const toggleLeftRail = () => {
    if (narrow) {
      setRightDrawer(false);
      setLeftDrawer((v) => !v);
    } else {
      setLeftOpen((v) => !v);
    }
  };

  const toggleRightRail = () => {
    if (narrow) {
      setLeftDrawer(false);
      setRightDrawer((v) => !v);
    } else {
      setRightOpen((v) => !v);
    }
  };

  const isLeftVisible = narrow ? leftDrawer : leftOpen;
  const isRightVisible = narrow ? rightDrawer : rightOpen;
  const rootSwitching = loadedRoot !== null && loadedRoot !== projectRoot;

  if ((loading && !workspace) || rootSwitching) {
    return (
      <div className="pg-images p-4 text-xs text-[var(--wb-ink-2)]" data-testid="images-workspace-loading">
        加载中…
      </div>
    );
  }

  if ((loadError && !workspace) || !workspace || !activeShot) {
    const isErrorState = Boolean(loadError && !workspace);
    return (
      <div className="pg-images" data-testid="images-workspace">
        <header className="ws-toolbar">
          <div className="ws-toolbar-left">
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              data-testid="images-directory-toggle"
              aria-pressed={isLeftVisible}
              aria-label={isLeftVisible ? "收起目录" : "展开目录"}
              title={isLeftVisible ? "收起目录" : "展开目录"}
              onClick={toggleLeftRail}
            >
              {isLeftVisible ? <PanelLeftClose size={14} aria-hidden /> : <PanelLeftOpen size={14} aria-hidden />}
            </button>
            <h2 className="toolbar-section-title">第 4 步 关键帧生成</h2>
            <span className="m4-toolbar-meta">0 / 0 镜</span>
          </div>
          <div className="ws-toolbar-right">
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              data-testid="images-right-toggle"
              aria-pressed={isRightVisible}
              aria-label={isRightVisible ? "收起参数" : "展开参数"}
              title={isRightVisible ? "收起参数" : "展开参数"}
              onClick={toggleRightRail}
            >
              {isRightVisible ? <PanelRightClose size={14} aria-hidden /> : <PanelRightOpen size={14} aria-hidden />}
            </button>
            <Button
              size="sm"
              variant="default"
              className="btn-primary"
              data-testid="step4-next-step"
              onClick={() => navigate("videos")}
            >
              <span>下一步</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </div>
        </header>

        <div className="ws-body">
          {narrow && (leftDrawer || rightDrawer) ? (
            <button
              type="button"
              className="m3-drawer-backdrop is-open"
              aria-label="关闭抽屉"
              onClick={() => {
                setLeftDrawer(false);
                setRightDrawer(false);
              }}
            />
          ) : null}

          <aside
            className={cn(
              "ws-left-rail",
              !leftOpen && "is-collapsed-desktop",
              narrow && leftDrawer && "is-drawer-open",
            )}
            data-testid="step4-left-rail"
            aria-label="镜头目录"
          >
            <div className="panel-head">
              <h3 className="panel-head__title">目录</h3>
              <span className="m4-toolbar-meta">0 镜</span>
            </div>
            <div className="panel-body">
              <p className="p-2 text-xs text-[var(--wb-ink-3)]">暂无镜头</p>
            </div>
          </aside>

          <main className="ws-center" data-testid="step4-center-pane">
            <div className="ws-center-scroll">
              <div className="m4-center-stack">
                {isErrorState ? (
                  <div className="m4-empty-card" data-testid="images-workspace-error">
                    <p className="text-xs text-[var(--wb-danger)]">{loadError}</p>
                    <div className="mt-3 flex justify-center gap-2">
                      <Button size="sm" onClick={() => void loadWorkspace()}>
                        重试
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="m4-empty-card" data-testid="images-workspace-empty">
                    <p className="text-xs text-[var(--wb-ink-2)]">
                      暂无分镜镜头
                    </p>
                    <div className="mt-3 flex justify-center gap-2">
                      <Button size="sm" variant="outline" onClick={() => navigate("storyboard")}>
                        去分镜
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => void loadWorkspace()}>
                        <RefreshCw size={13} className="size-3.5" aria-hidden />
                        刷新
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </main>

          <aside
            className={cn(
              "ws-right-rail",
              !rightOpen && "is-collapsed-desktop",
              narrow && rightDrawer && "is-drawer-open",
            )}
            data-testid="step4-right-pane"
            aria-label="生图参数与参考资产"
          >
            <div className="panel-head">
              <h3 className="panel-head__title">参数</h3>
              {narrow && rightDrawer ? (
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  data-testid="step4-right-drawer-close"
                  aria-label="关闭参数面板"
                  title="关闭参数面板"
                  onClick={() => setRightDrawer(false)}
                >
                  <X size={14} aria-hidden />
                </button>
              ) : null}
            </div>
            <div className="panel-body">
              <p className="text-xs text-[var(--wb-ink-3)]">未选中镜头</p>
            </div>
          </aside>
        </div>
      </div>
    );
  }

  const toggleSection = (key: string) => {
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const isZeroKeyframeShot = activeShot.keyframes.length === 0 || !activeKf || !draft;
  const recheckList = activeKf?.recheckReasons ?? activeShot.recheckReasons ?? [];
  const syncBadge = syncBadgeText(activeKf?.syncState ?? "auto");
  const keyframeShots = workspace.shots.filter((shot) => shot.keyframes.length > 0);
  const readyShotCount = keyframeShots.filter((shot) =>
    shot.keyframes.every((k) => k.candidates.some((c) => c.selected && c.humanState === "accepted")),
  ).length;
  const activeShotIndex = workspace.shots.findIndex((s) => s.shotId === activeShot.shotId);
  const activeShotNo = activeShot.shotNumberLabel ?? String(Math.max(1, activeShotIndex + 1)).padStart(2, "0");
  const liveAssembledPrompt =
    draft && activeKf
      ? !draft.manualFullPromptEdited && (activeKf.syncState === "auto" || hasStep4StructuredChanges(activeKf, draft))
        ? computeLiveStep4PromptText(workspace, activeKf, draft)
        : draft.assembledPrompt
      : "";
  const ratioStrForPreview = draft ? readStep4Ratio(draft.params, workspace.aspectRatio ?? "16:9") : workspace.aspectRatio ?? "16:9";
  const hasCjkVisualBody = draft ? /[\u4e00-\u9fff]/u.test(draft.visualBody) : false;
  const activeEnAvoidText = draft && activeKf && draft.platform === "midjourney"
    ? draft.avoidMode === "inherit"
      ? resolveDefaultEnglishAvoidTerms(activeKf).join(", ")
      : draft.avoidTermsEnText.trim()
    : "";
  const enPreviewPrompt = draft
    ? [
        !hasCjkVisualBody ? draft.visualBody.trim() : "",
        activeEnAvoidText ? `--no ${activeEnAvoidText}` : "",
        activeEnAvoidText || !hasCjkVisualBody ? `--ar ${ratioStrForPreview}` : "",
      ].filter(Boolean).join(" ")
    : "";
  const activeKfDisplayRelPath = activeKf ? withStep4MasterAnchor(activeKf.relPath, activeShot.shotId, activeKf.id) : "";
  const promptCharCount = liveAssembledPrompt.length;
  const filteredLibraryItems = workspace.libraryItems.filter((item) => {
    if (item.missingOnDisk) return false;
    if (item.mediaKind && item.mediaKind !== "image") return false;
    const q = libraryQuery.trim().toLowerCase();
    if (!q) return true;
    const label = stripTechnicalEntityCodes(item.creatorView?.title || item.fileName).toLowerCase();
    return label.includes(q);
  });

  return (
    <div ref={workspaceRootRef} className="pg-images" data-testid="images-workspace">
      {/* 顶栏工具栏（左栏折叠 + 步骤标题 + 进度胶囊 | 右栏折叠 + 动作 + 下一步） */}
      <header className="ws-toolbar">
        <div className="ws-toolbar-left">
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            data-testid="images-directory-toggle"
            aria-pressed={isLeftVisible}
            aria-label={isLeftVisible ? "收起目录" : "展开目录"}
            title={isLeftVisible ? "收起目录" : "展开目录"}
            onClick={toggleLeftRail}
          >
            {isLeftVisible ? <PanelLeftClose size={14} aria-hidden /> : <PanelLeftOpen size={14} aria-hidden />}
          </button>
          <h2 className="toolbar-section-title">第 4 步 关键帧生成</h2>
          <span className="m4-toolbar-meta">{`${readyShotCount} / ${keyframeShots.length} 镜`}</span>
          {!isZeroKeyframeShot && (
            <span className={syncBadge.tone} data-testid="step4-sync-badge">
              {syncBadge.text}
            </span>
          )}
          {(workspace.workflowProfile || workspace.keyframeMode) ? (
            <span className="m4-toolbar-meta" data-testid="step4-workflow-badge">
              {workspace.workflowProfile === "agile" ? "敏捷" : "标准"}
              {workspace.keyframeMode === "skip"
                ? " · 跳过"
                : workspace.keyframeMode === "on_demand"
                  ? " · 按需"
                  : " · 全关键帧"}
            </span>
          ) : null}
          {dirty ? (
            <span className="m4-mini-tag m4-mini-tag--warn" data-testid="step4-dirty-dot">
              未保存
            </span>
          ) : null}
        </div>

        <div className="ws-toolbar-right">
          {activeKf && draft && activeKf.syncState === "manual-upstream-changed" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={isReadOnly}
              data-testid="step4-open-conflict-btn"
              onClick={() => {
                setMergedText(activeKf.manualText || draft.assembledPrompt);
                setConflictOpen(true);
              }}
            >
              <GitCompare className="h-3.5 w-3.5" aria-hidden />
              <span>对比合并</span>
            </Button>
          ) : null}
          {activeKf && draft ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={isReadOnly}
                data-testid="step4-reassemble-preview"
                onClick={() => {
                  const baseDraft = draftRef.current ?? draft;
                  const cleared: Step4Draft = { ...baseDraft, manualFullPromptEdited: false };
                  commitDraft(cleared);
                  void refreshPreview(cleared, activeShot.shotId, activeKf.id, {
                    preserveManualPrompt: false,
                    markDirtyOnContentChange: true,
                  });
                }}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                <span>刷新预览</span>
              </Button>
              <Button
                size="sm"
                variant="default"
                data-testid="step4-save-btn"
                disabled={isReadOnly || saving}
                onClick={() => void handleSave()}
              >
                <Save className="h-3.5 w-3.5" aria-hidden />
                <span>{saving ? "保存中…" : "保存"}</span>
              </Button>
            </>
          ) : null}
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            data-testid="images-right-toggle"
            aria-pressed={isRightVisible}
            aria-label={isRightVisible ? "收起参数" : "展开参数"}
            title={isRightVisible ? "收起参数" : "展开参数"}
            onClick={toggleRightRail}
          >
            {isRightVisible ? <PanelRightClose size={14} aria-hidden /> : <PanelRightOpen size={14} aria-hidden />}
          </button>
          <Button
            size="sm"
            variant="default"
            className="btn-primary"
            data-testid="step4-next-step"
            onClick={() => navigate("videos", { shot: activeShot.shotId })}
          >
            <span>下一步</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </div>
      </header>

      <ExternalFilesChangedBanner
        notice={externalSync.notice}
        onKeepLocal={externalSync.dismissNotice}
        onRefresh={externalSync.applyRefresh}
        onDiscardAndReload={externalSync.discardAndReload}
      />

      {isReadOnly ? (
        <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step4-readonly-banner">
          <span className="flex items-center gap-1.5">
            <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>只读模式：仅可查看与复制</span>
          </span>
        </div>
      ) : null}

      {/* 待重看消标提示与反馈横幅 */}
      {recheckList.length > 0 ? (
        <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step4-recheck-banner">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              {stripTechnicalEntityCodes(recheckList.map((r) => r.label).join("；"))}
            </span>
          </span>
          <Button
            size="sm"
            variant="outline"
            data-testid="step4-ack-recheck-btn"
            aria-label="确认仍用"
            disabled={isReadOnly || ackBusy}
            onClick={() => void handleAcknowledgeRecheck()}
          >
            <Check className="h-3.5 w-3.5" aria-hidden />
            <span>确认</span>
          </Button>
        </div>
      ) : null}

      {stashedConflict ? (
        <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step4-stash-conflict-banner">
          <span>磁盘文件已更新，检测到旧未保存草稿</span>
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              data-testid="step4-stash-keep-disk"
              onClick={() => {
                clearHotExitStash(stashedConflict.key);
                setStashedConflict(null);
              }}
            >
              保留新版
            </Button>
            <Button
              size="sm"
              variant="default"
              data-testid="step4-stash-restore-draft"
              onClick={() => {
                commitDraft(stashedConflict.draft);
                markDirty(true);
                setStashedConflict(null);
                setBanner({ tone: "warn", text: "已恢复未保存内容" });
              }}
            >
              恢复草稿
            </Button>
            <Button
              size="sm"
              variant="outline"
              data-testid="step4-stash-discard-draft"
              onClick={() => {
                clearHotExitStash(stashedConflict.key);
                setStashedConflict(null);
              }}
            >
              丢弃草稿
            </Button>
          </div>
        </div>
      ) : null}

      {banner ? (
        <div
          className={`m4-notice-bar ${banner.tone === "error" || banner.tone === "warn" ? "m4-notice-bar--warn" : "m4-notice-bar--accent"}`}
          data-testid="step4-banner"
        >
          <span>{stripTechnicalEntityCodes(banner.text)}</span>
          <Button size="sm" variant="outline" onClick={() => setBanner(null)}>
            <X className="h-3.5 w-3.5" aria-hidden />
            <span>关闭</span>
          </Button>
        </div>
      ) : null}

      {/* 三栏暗房工作台主体 */}
      <div className="ws-body">
        {narrow && (leftDrawer || rightDrawer) ? (
          <button
            type="button"
            className="m3-drawer-backdrop is-open"
            aria-label="关闭抽屉"
            onClick={() => {
              setLeftDrawer(false);
              setRightDrawer(false);
            }}
          />
        ) : null}

        {/* 左栏：场 → 镜头组 → 镜头 → 关键帧 三级可折展目录树 */}
        <aside
          className={cn(
            "ws-left-rail",
            !leftOpen && "is-collapsed-desktop",
            narrow && leftDrawer && "is-drawer-open",
          )}
          data-testid="step4-left-rail"
          aria-label="镜头目录"
        >
            <div className="panel-head">
              <h3 className="panel-head__title">目录</h3>
              <span className="m4-toolbar-meta">{`${workspace.shots.length} 镜`}</span>
            </div>
            <div className="panel-body">
              {sceneTree.map((scene) => {
                const sceneCollapsed = collapsedScenes[scene.sceneId] === true;
                return (
                  <div key={scene.sceneId} className="wb-tree-scene" data-scene-id={scene.sceneId}>
                    <div className="wb-tree-scene-row">
                      <button
                        type="button"
                        data-nav-item="scene"
                        className="wb-tree-scene-head"
                        aria-expanded={!sceneCollapsed}
                        onClick={() => setCollapsedScenes((prev) => ({ ...prev, [scene.sceneId]: !sceneCollapsed }))}
                      >
                        <span className="wb-tree-scene-label">
                          <ChevronDown size={13} aria-hidden className={sceneCollapsed ? "-rotate-90 transition-transform" : "transition-transform"} />
                          <UserText as="span" className="wb-tree-scene-title">{scene.label}</UserText>
                        </span>
                        <span className="wb-tree-scene-count">{scene.shotCount}</span>
                      </button>
                    </div>
                    {!sceneCollapsed ? (
                      <div className="flex flex-col gap-0.5">
                        {scene.groups.map((group) => {
                          const groupKey = `${scene.sceneId}/${group.groupId}`;
                          const groupCollapsed = collapsedGroups[groupKey] === true;
                          return (
                            <div key={groupKey} className="wb-tree-group">
                              <button
                                type="button"
                                data-nav-item="group"
                                className="wb-tree-group-head"
                                aria-expanded={!groupCollapsed}
                                onClick={() => setCollapsedGroups((prev) => ({ ...prev, [groupKey]: !groupCollapsed }))}
                              >
                                <span className="wb-tree-group-label">
                                  <Folder size={12} aria-hidden />
                                  <UserText as="span" className="wb-tree-group-title">{group.label}</UserText>
                                </span>
                                <span className="wb-tree-group-count">{group.shots.length}</span>
                              </button>
                              {!groupCollapsed ? (
                                <div className="wb-tree-group-children">
                                  {group.shots.map((shot, sIdx) => {
                                    const active = shot.shotId === activeShot.shotId;
                                    const hasRecheck = (shot.recheckReasons?.length ?? 0) > 0;
                                    const hasConflict = shot.keyframes.some((k) => k.syncState === "manual-upstream-changed");
                                    const allAccepted =
                                      shot.keyframes.length > 0 &&
                                      shot.keyframes.every((k) => k.candidates.some((c) => c.selected && c.humanState === "accepted"));
                                    const hasAnyPicked = shot.keyframes.some((k) => k.candidates.some((c) => c.selected));
                                    const shotZeroKf = shot.keyframes.length === 0;
                                    const metaLabel = hasRecheck
                                      ? "待重看"
                                      : hasConflict
                                        ? "有冲突"
                                        : shotZeroKf
                                          ? "跳过"
                                          : allAccepted
                                            ? "就绪"
                                            : hasAnyPicked
                                              ? "已选"
                                              : "待补";
                                    const metaTone = hasRecheck || hasConflict
                                      ? "wb-tree-meta--warn"
                                      : allAccepted
                                        ? "wb-tree-meta--ok"
                                        : hasAnyPicked
                                          ? "wb-tree-meta--accent"
                                          : "";
                                    const shotNo = shot.shotNumberLabel ?? String(sIdx + 1).padStart(2, "0");
                                    return (
                                      <div key={shot.shotId} className="wb-tree-shot-item" data-shot-id={shot.shotId}>
                                        <button
                                          type="button"
                                          data-nav-item="shot"
                                          data-testid={`step4-shot-${shot.shotId}`}
                                          aria-current={active && shotZeroKf ? "true" : undefined}
                                          className={`tree-row ${active ? (shotZeroKf ? "is-selected" : "is-parent-active") : ""}`}
                                          onClick={() => handleSelectShot(shot)}
                                        >
                                          <span className="wb-tree-no">{shotNo}</span>
                                          <UserText as="span" className="wb-tree-title">{stripTechnicalEntityCodes(shot.displayName)}</UserText>
                                          <span className="wb-tree-meta-group">
                                            {shot.isOverridden ? <span className="wb-tree-meta wb-tree-meta--accent">单镜</span> : null}
                                            <span className={`wb-tree-meta ${metaTone}`}>{metaLabel}</span>
                                          </span>
                                        </button>
                                        {active && shot.keyframes.length > 0 ? (
                                          <div className="wb-tree-sublist">
                                            {shot.keyframes.map((kf) => {
                                              const kfSelected = kf.id === activeKf?.id;
                                              const kfPicked = kf.candidates.some((c) => c.selected);
                                              return (
                                                <button
                                                  key={kf.id}
                                                  type="button"
                                                  data-nav-item="keyframe"
                                                  aria-current={kfSelected ? "true" : undefined}
                                                  className={`tree-row wb-tree-sub ${kfSelected ? "is-selected" : ""}`}
                                                  onClick={() => handleSelectKeyframe(kf)}
                                                >
                                                  <span className="wb-tree-title">{`关键帧 ${kf.no}`}</span>
                                                  <span className={`wb-tree-meta ${kfPicked ? "wb-tree-meta--ok" : ""}`}>
                                                    {kfPicked ? "已选" : "待选"}
                                                  </span>
                                                </button>
                                              );
                                            })}
                                          </div>
                                        ) : null}
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </aside>

        {/* 中栏：1:1 单列顺排工作台（零关键帧模式展示按需/跳过说明，有帧时展示信息/导读/提示词/复制/生成） */}
        <main className="ws-center" data-testid="step4-center-pane">
          <div className="ws-center-scroll">
            {activeShot.keyframes.length === 0 || !activeKf || !draft ? (
              <div className="m4-center-stack">
                <div className="m4-head-row">
                  <div className="m4-head-main">
                    <h1 className="m4-head-title">
                      <span>{`镜头-${activeShotNo}`}</span>{" "}
                      <UserText>{stripTechnicalEntityCodes(activeShot.displayName)}</UserText>
                    </h1>
                  </div>
                  <div className="m4-head-actions">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isReadOnly || keyframeBusy}
                      data-testid="add-keyframe-btn"
                      onClick={() => void handleAddKeyframe()}
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden />
                      <span>补帧</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigate("videos", { shot: activeShot.shotId })}
                    >
                      <span>去视频</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                  </div>
                </div>
                <div className="m4-notice-bar m4-notice-bar--accent" data-testid="step4-keyframe-mode-notice">
                  {workspace.keyframeMode === "skip"
                    ? "已跳过关键帧，可点「补帧」为此镜加图，或去第 5 步"
                    : workspace.keyframeMode === "all"
                      ? "本镜已跳过关键帧，可点「补帧」恢复，或去第 5 步"
                      : "按需关键帧：可点「补帧」添加，或直接去第 5 步"}
                </div>
              </div>
            ) : (
            <div className="m4-center-stack">
              {/* 顶部镜头/关键帧头 + 01/02 胶囊 + 补帧/删帧 */}
              <div className="m4-head-row">
                <div className="m4-head-main">
                  <h1 className="m4-head-title">
                    <span>{`镜头-${activeShotNo}`}</span>{" "}
                    <UserText>{stripTechnicalEntityCodes(activeShot.displayName)}</UserText>
                    <span className="m4-head-sep">/</span>
                    <span className="m4-head-sub">{`关键帧 ${activeKf.no}`}</span>
                  </h1>
                </div>
                <div className="m4-head-actions">
                  <div className="m4-img-kf-pills" aria-label="关键帧切换">
                    {activeShot.keyframes.map((kf) => (
                      <button
                        key={kf.id}
                        type="button"
                        data-testid={`select-keyframe-${kf.id}`}
                        aria-pressed={kf.id === activeKf.id}
                        className={`m4-img-kf-pill ${kf.id === activeKf.id ? "is-active" : ""}`}
                        onClick={() => handleSelectKeyframe(kf)}
                      >
                        {kf.no}
                      </button>
                    ))}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="add-keyframe-btn"
                    disabled={isReadOnly || keyframeBusy || activeShot.keyframes.length >= 4}
                    onClick={() => void handleAddKeyframe()}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden />
                    <span>补帧</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={isReadOnly || keyframeBusy}
                    data-testid="delete-keyframe-btn"
                    aria-label="删帧"
                    onClick={() => void handleDeleteKeyframe()}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden />
                    <span>删帧</span>
                  </Button>
                </div>
              </div>

              {confirmDeleteLastOpen ? (
                <div className="m4-notice-bar m4-notice-bar--warn" role="alert" data-testid="step4-delete-last-confirm">
                  <span>仅移除关键帧任务，历史候选图保留在素材库</span>
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={keyframeBusy}
                      data-testid="step4-delete-last-cancel"
                      onClick={() => setConfirmDeleteLastOpen(false)}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden />
                      <span>取消</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="default"
                      disabled={isReadOnly || keyframeBusy}
                      data-testid="step4-delete-last-confirm-btn"
                      onClick={() => void handleDeleteKeyframe(true)}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      <span>确认删帧</span>
                    </Button>
                  </div>
                </div>
              ) : null}

              {/* 区块 1：信息（4 格紧凑栅格 + 回第 3 步分镜按钮） */}
              <section className={`cc-sec ${collapsedSections.info ? "is-collapsed" : ""}`} aria-label="信息">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.info}
                    onClick={() => toggleSection("info")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">信息</span>
                  </button>
                  <div className="cc-sec__actions">
                    <button
                      type="button"
                      className="icon-btn icon-btn--sm"
                      aria-label="回第 3 步分镜"
                      title="跳转到第 3 步分镜"
                      onClick={() => navigate("storyboard", { shot: activeShot.shotId })}
                    >
                      <ArrowLeft size={13} aria-hidden />
                    </button>
                  </div>
                </div>
                <div className="cc-sec__body">
                  <div className="m4-meta-grid" style={{ gridTemplateColumns: "repeat(2, minmax(0, 1fr))" }}>
                    <div className="m4-meta-cell">
                      <span className="m4-meta-k">分镜</span>
                      <span className="m4-meta-v">{`分镜 ${String(activeKf.segmentNumber).padStart(2, "0")}`}</span>
                    </div>
                    <div className="m4-meta-cell">
                      <span className="m4-meta-k">时刻</span>
                      <span className="m4-meta-v">{activeKf.moment || `第 ${activeKf.no} 帧`}</span>
                    </div>
                  </div>
                </div>
              </section>

              {/* 区块 2：导读（画面 / 机位 / 主体 + 参考引导编辑） */}
              <section className={`cc-sec ${collapsedSections.guide ? "is-collapsed" : ""}`} aria-label="导读">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.guide}
                    onClick={() => toggleSection("guide")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">导读</span>
                  </button>
                </div>
                <div className="cc-sec__body">
                  <div className="m4-guide-rows">
                    <div className="m4-guide-row">
                      <span className="m4-guide-k">机位</span>
                      <span className="m4-guide-v">{[activeKf.shotSize, activeKf.camera].filter(Boolean).join(" · ") || "按分镜机位"}</span>
                    </div>
                    <div className="m4-guide-row">
                      <span className="m4-guide-k">主体</span>
                      <span className="m4-guide-v">
                        {draft.referenceOrder.length > 0
                          ? draft.referenceOrder.map((s) => stripTechnicalEntityCodes(s.title)).join("、")
                          : activeKf.unlinkedRefs.length > 0
                            ? activeKf.unlinkedRefs.map((u) => formatUnlinkedRefLabel(u.token, u.name)).join("、")
                            : (draft.visualBody.match(/@[\p{L}\p{N}_-]+/gu)?.join("、") || "无")}
                      </span>
                    </div>
                    <div className="m4-field-row">
                      <label htmlFor="step4-lead-input" className="m4-field-label">引导</label>
                      <textarea
                        id="step4-lead-input"
                        data-testid="step4-lead-input"
                        rows={1}
                        readOnly={isReadOnly}
                        placeholder="参考 {{Image 1}} 构图（可选）"
                        value={draft.leadText}
                        onChange={(e) => {
                          if (isReadOnly) return;
                          previewSeqRef.current += 1;
                          const base = draftRef.current ?? draft;
                          const next: Step4Draft = { ...base, leadText: e.target.value };
                          if (!next.manualFullPromptEdited) {
                            next.assembledPrompt = computeLiveStep4PromptText(workspace, activeKf, next);
                          }
                          commitDraft(next);
                          markDirty(true);
                        }}
                        className="m4-composer-textarea"
                        style={{ minBlockSize: "34px" }}
                      />
                    </div>
                  </div>
                </div>
              </section>

              {/* 区块 3：提示词（画面正文 + 避免规避词控制） */}
              <section className={`cc-sec ${collapsedSections.prompt ? "is-collapsed" : ""}`} aria-label="提示词">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.prompt}
                    onClick={() => toggleSection("prompt")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">提示词</span>
                  </button>
                  <div className="cc-sec__actions" />
                </div>
                <div className="cc-sec__body">
                  <div className="m4-field-row">
                    <label htmlFor="step4-visual-body-input" className="m4-field-label">画面</label>
                    <textarea
                      id="step4-visual-body-input"
                      data-testid="step4-visual-body-input"
                      rows={4}
                      readOnly={isReadOnly}
                      value={draft.visualBody}
                      onChange={(e) => {
                        if (isReadOnly) return;
                        previewSeqRef.current += 1;
                        const base = draftRef.current ?? draft;
                        const next: Step4Draft = { ...base, visualBody: e.target.value };
                        if (!next.manualFullPromptEdited) {
                          next.assembledPrompt = computeLiveStep4PromptText(workspace, activeKf, next);
                        }
                        commitDraft(next);
                        markDirty(true);
                      }}
                      className="m4-composer-textarea"
                      style={{ minBlockSize: "98px" }}
                    />
                  </div>
                  <div className="m4-field-row">
                    <span className="m4-field-label">避免</span>
                    <div className="flex flex-col gap-1.5">
                      <input
                        type="text"
                        aria-label="规避词"
                        disabled={isReadOnly || draft.avoidMode === "inherit"}
                        value={draft.platform === "midjourney" ? draft.avoidTermsEnText : draft.avoidTermsText}
                        onChange={(e) => {
                          if (isReadOnly) return;
                          previewSeqRef.current += 1;
                          const baseDraft = draftRef.current ?? draft;
                          const next: Step4Draft =
                            baseDraft.platform === "midjourney"
                              ? { ...baseDraft, avoidMode: "override" as const, avoidTermsEnText: e.target.value }
                              : { ...baseDraft, avoidMode: "override" as const, avoidTermsText: e.target.value };
                          if (!next.manualFullPromptEdited) {
                            next.assembledPrompt = computeLiveStep4PromptText(workspace, activeKf, next);
                          }
                          commitDraft(next);
                          markDirty(true);
                        }}
                        placeholder={draft.platform === "midjourney" ? "watermark, text" : "现代文字、水印"}
                        className="m4-composer-input disabled:opacity-65"
                      />
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="sm"
                          disabled={isReadOnly}
                          title="沿用全片默认避免词"
                          variant={draft.avoidMode === "inherit" ? "default" : "outline"}
                          onClick={() => {
                            if (isReadOnly) return;
                            const baseDraft = draftRef.current ?? draft;
                            const next: Step4Draft = {
                              ...baseDraft,
                              avoidMode: "inherit",
                              avoidTermsText: activeKf.projectDefaultAvoidTerms.join("、"),
                              avoidTermsEnText: resolveDefaultEnglishAvoidTerms(activeKf).join(", "),
                            };
                            if (!next.manualFullPromptEdited) {
                              next.assembledPrompt = computeLiveStep4PromptText(workspace, activeKf, next);
                            }
                            commitDraft(next);
                            markDirty(true);
                            void refreshPreview(next, activeShot.shotId, activeKf.id, {
                              preserveManualPrompt: next.manualFullPromptEdited,
                            });
                          }}
                        >
                          全片
                        </Button>
                        <Button
                          size="sm"
                          disabled={isReadOnly}
                          title="单镜改写避免词"
                          variant={draft.avoidMode === "override" ? "default" : "outline"}
                          onClick={() => {
                            if (isReadOnly) return;
                            const next: Step4Draft = { ...(draftRef.current ?? draft), avoidMode: "override" };
                            if (!next.manualFullPromptEdited) {
                              next.assembledPrompt = computeLiveStep4PromptText(workspace, activeKf, next);
                            }
                            previewSeqRef.current += 1;
                            commitDraft(next);
                            markDirty(true);
                          }}
                        >
                          单镜
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              </section>

              {/* 区块 4：复制（中文 / 英文切换 + 完整拼装框 + 字数/字节计数） */}
              <section className={`cc-sec ${collapsedSections.copy ? "is-collapsed" : ""}`} aria-label="复制">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.copy}
                    onClick={() => toggleSection("copy")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">复制</span>
                  </button>
                  <div className="cc-sec__actions">
                    <div className="m4-lang-seg" role="group" aria-label="提示词语言预览">
                      <button
                        type="button"
                        className={`m4-lang-seg__btn ${promptLang === "zh" ? "is-active" : ""}`}
                        onClick={() => setPromptLang("zh")}
                      >
                        中文
                      </button>
                      <button
                        type="button"
                        className={`m4-lang-seg__btn ${promptLang === "en" ? "is-active" : ""}`}
                        onClick={() => setPromptLang("en")}
                      >
                        英文
                      </button>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={promptLang === "en" && draft.platform !== "midjourney" && enPreviewPrompt.trim().length === 0}
                      title={
                        promptLang === "en" && draft.platform !== "midjourney" && enPreviewPrompt.trim().length === 0
                          ? "当前暂无可复制的英文参数"
                          : "复制提示词"
                      }
                      aria-label="复制提示词"
                      data-testid="step4-copy-prompt"
                      onClick={() => {
                        const textToCopy = promptLang === "en" && draft.platform !== "midjourney" ? enPreviewPrompt : liveAssembledPrompt;
                        void copyTextToClipboard(textToCopy).then((copied) => {
                          if (copied) {
                            setCopiedAction("prompt");
                            setBanner({ tone: "ok", text: "已复制" });
                          } else {
                            setBanner({ tone: "warn", text: "无法写入剪贴板，请手动复制" });
                          }
                        });
                      }}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden />
                      <span>{copiedAction === "prompt" ? "已复制" : "复制"}</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      title="复制执行卡与负面限制"
                      aria-label="复制执行卡与负面限制"
                      data-testid="step4-copy-canvas-card"
                      onClick={() => {
                        const live = buildLiveStep4CopyPayload(workspace, activeKf, draft);
                        const textToCopy = formatCanvasCardAndNegativesCopyText({
                          title: `镜头-${activeShotNo} 关键帧 ${activeKf.no}`,
                          promptText: live.promptText,
                          canvasCardText: live.canvasCardText,
                          negativeConstraints: live.negativeConstraints,
                          negativeConstraintsText: live.negativeConstraintsText,
                        });
                        void copyTextToClipboard(textToCopy).then((copied) => {
                          if (copied) {
                            setCopiedAction("canvas");
                            setBanner({ tone: "ok", text: "已复制执行卡" });
                          } else {
                            setBanner({ tone: "warn", text: "无法写入剪贴板，请手动复制" });
                          }
                        });
                      }}
                    >
                      <ClipboardList className="h-3.5 w-3.5" aria-hidden />
                      <span>{copiedAction === "canvas" ? "已复制" : "执行卡"}</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      title="复制返修指令"
                      aria-label="复制返修指令"
                      data-testid="step4-copy-external-ai"
                      onClick={() => {
                        const live = buildLiveStep4CopyPayload(workspace, activeKf, draft);
                        const textToCopy = formatExternalAiRepairCopyText({
                          stepLabel: "第 4 步关键帧生成",
                          shotLabel: `镜头-${activeShotNo} 关键帧 ${activeKf.no}`,
                          relPath: activeKfDisplayRelPath,
                          currentPrompt: live.promptText,
                          canvasCardText: live.canvasCardText,
                          negativeConstraints: live.negativeConstraints,
                          negativeConstraintsText: live.negativeConstraintsText,
                          warnings: activeKf.warnings,
                        });
                        void copyTextToClipboard(textToCopy).then((copied) => {
                          if (copied) {
                            setCopiedAction("external");
                            setBanner({ tone: "ok", text: "已复制指令" });
                          } else {
                            setBanner({ tone: "warn", text: "无法写入剪贴板，请手动复制" });
                          }
                        });
                      }}
                    >
                      <Wand2 className="h-3.5 w-3.5" aria-hidden />
                      <span>{copiedAction === "external" ? "已复制" : "外部返修"}</span>
                    </Button>
                  </div>
                </div>
                <div className="cc-sec__body">
                  {promptLang === "en" && draft.platform !== "midjourney" ? (
                    <pre className="m4-prompt-pre" data-testid="step4-en-preview">
                      {enPreviewPrompt || "切换 Midjourney 后显示英文参数"}
                    </pre>
                  ) : null}
                  <textarea
                    aria-label="完整关键帧提示词"
                    data-testid="step4-assembled-prompt"
                    rows={4}
                    readOnly={isReadOnly}
                    value={draft.assembledPrompt}
                    onChange={(e) => {
                      if (isReadOnly) return;
                      previewSeqRef.current += 1;
                      const nextValue = e.target.value;
                      const base = draftRef.current ?? draft;
                      const matchesStructured = isStep4AssembledMatchingStructured(
                        activeKf,
                        base,
                        nextValue,
                        workspace.aspectRatio ?? "16:9",
                      );
                      commitDraft({
                        ...base,
                        assembledPrompt: nextValue,
                        manualFullPromptEdited: !matchesStructured,
                      });
                      markDirty(true);
                    }}
                    className="m4-composer-textarea"
                  />
                  {draft.manualFullPromptEdited ? (
                    <div className="m4-notice-bar m4-notice-bar--accent" data-testid="step4-manual-lock-notice">
                      <span>已手动锁定，上方改动需点「刷新预览」合并</span>
                    </div>
                  ) : null}
                  <div className="m4-prompt-foot">
                    <span className="font-mono" data-testid="step4-word-count">
                      {`${promptCharCount} 字`}
                    </span>
                    {liveAssembledPrompt.length > 1000 ? (
                      <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step4-word-warning">
                        {`已超 1000 字（当前 ${liveAssembledPrompt.length} 字），建议精简`}
                      </div>
                    ) : null}
                    {activeKf.warnings.length > 0 ? (
                      <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step4-warnings">
                        {stripTechnicalEntityCodes(activeKf.warnings.join("；"))}
                      </div>
                    ) : null}
                  </div>
                </div>
              </section>

              {/* 区块 5：生成（渠道透明标识 + 触发生成 + 四态候选图网格） */}
              <section className={`cc-sec ${collapsedSections.gen ? "is-collapsed" : ""}`} aria-label="生成">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.gen}
                    onClick={() => toggleSection("gen")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">生成</span>
                    <span className="cc-sec__count">{`${activeKf.candidates.length} 张`}</span>
                  </button>
                  <div className="cc-sec__actions">
                    {activeKf.candidates.length > 0 ? (
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid="step4-compare-all-btn"
                        onClick={() => {
                          if (lightboxItems.length > 0) {
                            setLightboxState({ items: lightboxItems, initialIndex: 0 });
                          }
                        }}
                      >
                        <Expand className="h-3.5 w-3.5" aria-hidden />
                        <span>对比</span>
                      </Button>
                    ) : null}
                    {isReadOnly ? null : (
                      <GenerationExtensionSlot
                        slotId="step4-keyframe"
                        modality="image"
                        category="keyframe"
                        targetId={activeShot.shotId}
                        purpose={activeKf.id}
                        title={`镜头-${activeShotNo} ${stripTechnicalEntityCodes(activeShot.displayName)} · 关键帧 ${activeKf.no}`}
                        prompt={liveAssembledPrompt}
                        modelKey={draft.modelKey}
                        aspect={readStep4Ratio(draft.params, workspace.aspectRatio ?? "16:9")}
                        references={draft.referenceOrder.map((slot) => ({
                          path: slot.path,
                          ...(slot.sha256 ? { sha256: slot.sha256 } : {}),
                          label: stripTechnicalEntityCodes(slot.title),
                          ...(slot.intent ? { intent: slot.intent } : {}),
                          ...(slot.strength ? { strength: slot.strength } : {}),
                          ...(slot.referenceId ? { referenceId: slot.referenceId } : {}),
                          ...(slot.cropId ? { cropId: slot.cropId } : {}),
                        }))}
                        onDispatched={() => {
                          void loadWorkspace(activeShot.shotId, activeKf.id, {
                            preserveDirtyDraft: true,
                            suppressDirtyConfigBanner: true,
                          });
                        }}
                      />
                    )}
                  </div>
                </div>
                <div className="cc-sec__body">
                  {activeKf.candidates.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-[var(--wb-hairline-strong)] bg-[var(--wb-stage)] p-5 text-center text-xs text-[var(--wb-ink-3)]">
                      暂无候选图
                    </div>
                  ) : (
                    <div className="m4-cand-grid-v2">
                      {activeKf.candidates.map((cand) => {
                        const stateInfo = candidateStateBadge(
                          cand.humanState,
                          cand.humanStateLabel,
                          cand.selected,
                          cand.reviewStatusLabel,
                        );
                        const src = cand.relativePath ? mediaFileUrl(cand.relativePath, projectRoot) : "";
                        return (
                          <article
                            key={`${cand.identityKey}-${cand.version}-${cand.candidate}`}
                            className={`m4-cand-tile ${cand.selected ? "is-picked" : ""}`}
                          >
                            <div className="m4-cand-tile__media">
                              {src ? (
                                <img
                                  src={src}
                                  alt={`${stripTechnicalEntityCodes(activeShot.displayName)} v${cand.version}c${cand.candidate}`}
                                />
                              ) : (
                                <span className="text-xs text-[var(--wb-ink-3)]">暂无预览</span>
                              )}
                            </div>
                            <div className="m4-cand-tile__bar">
                              <span className="m4-cand-tile__name font-mono">{`v${cand.version}c${cand.candidate}`}</span>
                              <span className={`m4-mini-tag ${stateInfo.tone}`}>{stateInfo.label}</span>
                            </div>
                            <div className="m4-cand-tile__ops">
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant={cand.selected ? "default" : "outline"}
                                data-testid={`step4-select-candidate-${cand.version}-${cand.candidate}`}
                                onClick={() => void handleCandidateSelect(cand)}
                              >
                                <Check className="h-3.5 w-3.5" aria-hidden />
                                <span>选用</span>
                              </Button>
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant={cand.humanState === "accepted" ? "default" : "outline"}
                                data-testid={`step4-review-accept-${cand.version}-${cand.candidate}`}
                                onClick={() => void handleReviewCandidate(cand, "accepted")}
                              >
                                <Check className="h-3.5 w-3.5" aria-hidden />
                                <span>通过</span>
                              </Button>
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant="outline"
                                data-testid={`step4-review-recheck-${cand.version}-${cand.candidate}`}
                                onClick={() => void handleReviewCandidate(cand, "needs-recheck")}
                              >
                                <Eye className="h-3.5 w-3.5" aria-hidden />
                                <span>重看</span>
                              </Button>
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant="outline"
                                data-testid={`step4-review-reject-${cand.version}-${cand.candidate}`}
                                onClick={() => void handleReviewCandidate(cand, "rejected")}
                              >
                                <X className="h-3.5 w-3.5" aria-hidden />
                                <span>淘汰</span>
                              </Button>
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant="outline"
                                data-testid={`step4-promote-ref-${cand.version}-${cand.candidate}`}
                                onClick={() => void handlePromoteCandidate(cand, "attach-as-ref")}
                              >
                                <ImagePlus className="h-3.5 w-3.5" aria-hidden />
                                <span>设为参考</span>
                              </Button>
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant="outline"
                                data-testid={`step4-save-library-${cand.version}-${cand.candidate}`}
                                onClick={() => void handlePromoteCandidate(cand, "save-to-library")}
                              >
                                <FolderPlus className="h-3.5 w-3.5" aria-hidden />
                                <span>存素材</span>
                              </Button>
                              {src && lightboxItems.length > 0 ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => {
                                    const lbIdx = lightboxItems.findIndex((item) => item.src === src);
                                    setLightboxState({ items: lightboxItems, initialIndex: lbIdx >= 0 ? lbIdx : 0 });
                                  }}
                                >
                                  <Expand className="h-3.5 w-3.5" aria-hidden />
                                  <span>放大</span>
                                </Button>
                              ) : null}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>
            </div>
            )}
          </div>
        </main>

        {/* 右栏：参数检查器（规格 / 高级 / 参考 N） */}
        <aside
          className={cn(
            "ws-right-rail",
            !rightOpen && "is-collapsed-desktop",
            narrow && rightDrawer && "is-drawer-open",
          )}
          data-testid="step4-right-pane"
          aria-label="生图参数与参考资产"
        >
          {activeKf && draft ? (
            <>
              <div className="panel-head">
                <h3 className="panel-head__title">参数</h3>
                <div className="flex items-center gap-1.5">
                  {pickedCandidate ? <span className="m4-mini-tag m4-mini-tag--ok">已选帧</span> : null}
                  {narrow && rightDrawer ? (
                    <button
                      type="button"
                      className="icon-btn icon-btn--sm"
                      data-testid="step4-right-drawer-close"
                      aria-label="关闭参数面板"
                      title="关闭参数面板"
                      onClick={() => setRightDrawer(false)}
                    >
                      <X size={14} aria-hidden />
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="panel-body">
              {/* 区块 1：规格（生图画幅与目标模型 + 单镜重置） */}
              <section className={`cc-sec ${collapsedSections.spec ? "is-collapsed" : ""}`} aria-label="规格">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.spec}
                    onClick={() => toggleSection("spec")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">规格</span>
                  </button>
                </div>
                <div className="cc-sec__body">
                  <div className="cc-kv-list">
                    <div className="cc-kv-row">
                      <span className="cc-kv-label">画幅比例</span>
                      <span className="text-xs text-[var(--wb-ink)]">{readStep4Ratio(draft.params, workspace.aspectRatio ?? "16:9")}</span>
                    </div>
                    <div className="cc-kv-row">
                      <span className="cc-kv-label">模型</span>
                      <span className="text-xs text-[var(--wb-ink)]">{draft.modelKey || "默认"}</span>
                    </div>
                  </div>
                  {activeKf.isOverridden ? (
                    <div className="mt-2 flex justify-end">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isReadOnly || resetBusy}
                        onClick={() => void handleResetShotOverride()}
                        data-testid="step4-reset-override-btn"
                      >
                        恢复默认
                      </Button>
                    </div>
                  ) : null}
                </div>
              </section>

              {/* 区块 2：高级（当前模型详情 + 暗房成品缩略图 + 折叠技术路径） */}
              <section className={`cc-sec ${collapsedSections.adv ? "is-collapsed" : ""}`} aria-label="高级">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.adv}
                    onClick={() => toggleSection("adv")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">高级</span>
                  </button>
                </div>
                <div className="cc-sec__body">
                  <div className="cc-kv-list">
                    <div className="cc-kv-row">
                      <span className="cc-kv-label">模式</span>
                      <span className="text-xs text-[var(--wb-ink)]">{formatImageModeLabel(activeKf.modeType)}</span>
                    </div>
                    <div className="cc-kv-row">
                      <span className="cc-kv-label">画风</span>
                      <span className="text-xs text-[var(--wb-ink)]">{workspace.styleMode === "reference" ? "参考定风" : "文字定风"}</span>
                    </div>
                  </div>
                  <div className="m4-picked-frame">
                    {pickedCandidateUrl && pickedCandidate ? (
                      <button
                        type="button"
                        data-nav-item="preview-zoom"
                        onClick={() => {
                          if (lightboxItems.length > 0) {
                            const pickedIndex = lightboxItems.findIndex((item) => item.src === pickedCandidateUrl);
                            setLightboxState({ items: lightboxItems, initialIndex: pickedIndex >= 0 ? pickedIndex : 0 });
                          }
                        }}
                        className="relative aspect-video w-full cursor-pointer border-0 bg-transparent p-0"
                        aria-label="放大预览关键帧"
                      >
                        <img
                          src={pickedCandidateUrl}
                          alt={`${stripTechnicalEntityCodes(activeShot.displayName)} 关键帧成品`}
                          className="h-full w-full object-cover"
                        />
                      </button>
                    ) : (
                      <div className="flex aspect-video w-full flex-col items-center justify-center gap-1 p-3 text-center text-xs text-[var(--wb-ink-3)]">
                        <ImagePlus className="h-5 w-5" aria-hidden />
                        <span>暂无成品</span>
                      </div>
                    )}
                  </div>
                  <details className="m4-tech-details">
                    <summary className="cursor-pointer text-xs text-[var(--wb-ink-2)]">文件信息</summary>
                    <div className="mt-1.5 flex flex-col gap-1 break-all font-mono text-[11px] text-[var(--wb-ink-3)]">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <span>
                          {activeKfDisplayRelPath.split("#", 1)[0] === STEP4_MASTER_SHEET_REL_PATH
                            ? `总单：${activeKfDisplayRelPath}（只读汇总）`
                            : `文件：${activeKfDisplayRelPath}`}
                        </span>
                        <button
                          type="button"
                          data-testid="step4-copy-relpath"
                          title="复制路径"
                          aria-label="复制文件路径"
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--wb-border)] bg-[var(--wb-panel-2)] px-1.5 py-0.5 font-sans text-[11px] text-[var(--wb-ink-2)] transition-colors hover:border-[var(--wb-accent)] hover:text-[var(--wb-ink)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--wb-accent)]"
                          onClick={() => {
                            void copyTextToClipboard(activeKfDisplayRelPath).then((copied) => {
                              if (copied) {
                                setCopiedAction("relpath");
                                setBanner({ tone: "ok", text: "已复制路径" });
                              } else {
                                setBanner({ tone: "warn", text: "无法写入剪贴板，请手动复制" });
                              }
                            });
                          }}
                        >
                          {copiedAction === "relpath" ? <Check className="h-3 w-3" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
                          <span>{copiedAction === "relpath" ? "已复制" : "复制路径"}</span>
                        </button>
                      </div>
                      {activeKf.mediaDirRelPath ? <div>{`素材目录：${activeKf.mediaDirRelPath}`}</div> : null}
                      {activeKfDisplayRelPath.split("#", 1)[0] === STEP4_MASTER_SHEET_REL_PATH ? (
                        <div>来源：请编辑 03_分镜与镜头/ 或在本工作台调整</div>
                      ) : null}
                      <div>{`模型：${draft.modelKey || "默认"}`}</div>
                      {lastSnapshotRelPath ? <div>{`备份：${lastSnapshotRelPath}`}</div> : null}
                    </div>
                  </details>
                </div>
              </section>

              {/* 区块 3：参考 N（平等有序参考 + 从库添加 + 未绑定提示） */}
              <section className={`cc-sec ${collapsedSections.refs ? "is-collapsed" : ""}`} aria-label="参考资产">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.refs}
                    onClick={() => toggleSection("refs")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">参考</span>
                    <span className="cc-sec__count">{draft.referenceOrder.length}</span>
                  </button>
                  <div className="cc-sec__actions">
                    {workspace.libraryItems.length > 0 ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isReadOnly}
                        onClick={() => {
                          const shouldOpen = collapsedSections.refs || !libraryPickerOpen;
                          if (shouldOpen) {
                            setCollapsedSections((sections) =>
                              sections.refs ? { ...sections, refs: false } : sections,
                            );
                            shouldScrollPickerRef.current = true;
                            setLibraryPickerOpen(true);
                          } else {
                            setLibraryPickerOpen(false);
                          }
                        }}
                      >
                        <Layers className="h-3.5 w-3.5" aria-hidden />
                        <span>从库添加</span>
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className="cc-sec__body">
                  {libraryPickerOpen && !isReadOnly ? (
                    <div
                      className="flex flex-col gap-1.5 rounded-md border border-[var(--wb-hairline-strong)] bg-[var(--wb-panel-2)] p-2"
                      data-testid="step4-library-picker"
                    >
                      <input
                        type="search"
                        value={libraryQuery}
                        onChange={(e) => setLibraryQuery(e.target.value)}
                        placeholder="搜索…"
                        aria-label="筛选参考图"
                        className="field-input text-xs"
                      />
                      <div className="flex max-h-56 flex-col gap-1 overflow-y-auto">
                        {filteredLibraryItems.length === 0 ? (
                          <p className="px-1 py-2 text-[11px] text-[var(--wb-ink-3)]">暂无可用参考图</p>
                        ) : (
                          filteredLibraryItems.map((item) => (
                            <Button
                              key={item.id}
                              size="sm"
                              variant="outline"
                              data-nav-item="library-pick"
                              className="justify-start"
                              onClick={() => handleAttachLibraryItem(item)}
                            >
                              <ImagePlus className="h-3.5 w-3.5 shrink-0" aria-hidden />
                              <UserText as="span" className="truncate">{stripTechnicalEntityCodes(item.creatorView?.title || item.fileName)}</UserText>
                            </Button>
                          ))
                        )}
                      </div>
                    </div>
                  ) : null}

                  <ReferenceSlotBar
                    slots={toAttachedSlots(draft.referenceOrder)}
                    projectRoot={projectRoot}
                    frames2VideoLock={false}
                    readOnly={isReadOnly}
                    disabled={isReadOnly}
                    cropBtnTestIdPrefix="step4-crop-btn-"
                    onCropSlot={(slot, idx) => {
                      if (isReadOnly) return;
                      const refId = slot.referenceId ?? slot.id;
                      const found = workspace.libraryItems.find((item) => item.id === refId);
                      if (found) {
                        setCropTarget({ item: found, slotIndex: idx });
                      } else {
                        setBanner({ tone: "warn", text: "未找到原图，请刷新重试" });
                      }
                    }}
                    onChangeSlots={(next) => {
                      const isMetadataOnlyChange = promptSlotsEqual(toPromptSlots(next), draft.referenceOrder);
                      void syncReferenceSlots(next, { refresh: isMetadataOnlyChange });
                    }}
                    onPromptRemap={(transform) => {
                      const curr = draftRef.current;
                      if (!curr || isReadOnly) return;
                      const nextDraft: Step4Draft = {
                        ...curr,
                        leadText: transform(curr.leadText),
                        visualBody: transform(curr.visualBody),
                        assembledPrompt: transform(curr.assembledPrompt),
                      };
                      commitDraft(nextDraft);
                      markDirty(true);
                      void refreshPreview(nextDraft, activeShot.shotId, activeKf.id, {
                        preserveManualPrompt: nextDraft.manualFullPromptEdited,
                      });
                    }}
                  />

                  {activeKf.unlinkedRefs.length > 0 ? (
                    <div className="m4-notice-bar--flat" data-testid="step4-unlinked-refs">
                      <span className="text-[11px] font-medium text-[var(--wb-warn)]">缺少设定图</span>
                      <div className="flex flex-col gap-1">
                        {activeKf.unlinkedRefs.map((item) => (
                          <Button
                            key={item.token}
                            size="sm"
                            variant="outline"
                            data-nav-item="unlinked"
                            className="justify-between text-left"
                            onClick={() => navigate(item.suggestedRoute === "#/settings" ? "settings" : "library")}
                          >
                            <span>{formatUnlinkedRefLabel(item.token, item.name)}</span>
                            <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
                          </Button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </section>
              </div>
            </>
          ) : (
            <>
              <div className="panel-head">
                <h3 className="panel-head__title">参数</h3>
                {narrow && rightDrawer ? (
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    data-testid="step4-right-drawer-close"
                    aria-label="关闭参数面板"
                    title="关闭参数面板"
                    onClick={() => setRightDrawer(false)}
                  >
                    <X size={14} aria-hidden />
                  </button>
                ) : null}
              </div>
              <div className="panel-body">
                <p className="text-xs text-[var(--wb-ink-3)]">暂无参数</p>
              </div>
            </>
          )}
        </aside>
      </div>

      {/* 三态冲突对比合并弹窗 */}
      {conflictOpen && activeKf ? (
        <FocusTrapDialog
          label="对比合并"
          testId="step4-conflict-dialog"
          onClose={() => {
            if (!conflictBusy) setConflictOpen(false);
          }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !conflictBusy) setConflictOpen(false);
          }}
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4 pt-11"
        >
          <div className="wb-dialog max-h-[85dvh] w-full max-w-2xl overflow-y-auto p-4 text-[var(--wb-ink)]">
            <div className="flex flex-col gap-3 text-xs">
              <h3 className="text-sm font-semibold">对比合并</h3>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <span className="font-medium text-[var(--wb-ink-2)]">分镜新版</span>
                  <pre className="m4-prompt-pre max-h-48 overflow-auto whitespace-pre-wrap p-2 text-[11px]">
                    {activeKf.upstreamText}
                  </pre>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="font-medium text-[var(--wb-ink-2)]">当前版</span>
                  <textarea
                    aria-label="手工合并提示词"
                    rows={8}
                    readOnly={isReadOnly}
                    value={mergedText}
                    onChange={(e) => setMergedText(e.target.value)}
                    className="field-textarea text-[11px]"
                  />
                </div>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button size="sm" variant="outline" disabled={conflictBusy} onClick={() => setConflictOpen(false)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isReadOnly || conflictBusy}
                  onClick={() => void handleConflictAction("acknowledge-upstream")}
                >
                  保留当前
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isReadOnly || conflictBusy}
                  onClick={() => void handleConflictAction("reset-to-upstream")}
                >
                  用分镜版
                </Button>
                <Button
                  size="sm"
                  variant="default"
                  disabled={isReadOnly || conflictBusy}
                  data-testid="step4-dialog-merge-btn"
                  onClick={() => void handleConflictAction("merge")}
                >
                  合并
                </Button>
              </div>
            </div>
          </div>
        </FocusTrapDialog>
      ) : null}

      {/* 非破坏参考裁切弹窗（严格读取 updatedItem.crops.at(-1)） */}
      {cropTarget ? (
        <CropDialog
          item={cropTarget.item}
          projectRoot={projectRoot}
          onClose={() => setCropTarget(null)}
          onCropped={handleCropCompleted}
        />
      ) : null}

      {/* 候选大图对比灯箱 */}
      {lightboxState ? (
        <LightboxCompare
          title={`${stripTechnicalEntityCodes(activeShot.displayName)} · 候选对比`}
          items={lightboxState.items}
          initialIndex={lightboxState.initialIndex}
          onClose={() => setLightboxState(null)}
        />
      ) : null}

      {/* 未保存离开防丢弹窗 */}
      {navConfirmProceed ? (
        <FocusTrapDialog
          label="未保存修改"
          testId="prompt-nav-guard-dialog"
          onClose={() => {
            if (!saving) {
              setNavSaveError(null);
              setNavConfirmProceed(null);
            }
          }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !saving) {
              setNavSaveError(null);
              setNavConfirmProceed(null);
            }
          }}
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4 pt-11"
        >
          <div className="wb-dialog max-h-[85dvh] w-full max-w-md overflow-y-auto p-4 text-[var(--wb-ink)]">
            <div className="flex flex-col gap-3 text-xs">
              <h3 className="text-sm font-semibold">未保存修改</h3>
              <p>有未保存修改，是否先保存？</p>
              {navSaveError ? (
                <p
                  role="alert"
                  data-testid="prompt-nav-save-error"
                  className="rounded-[var(--radius-control)] border border-[var(--wb-danger)] bg-[var(--wb-danger-wash)] px-2.5 py-1.5 text-[12px] text-[var(--wb-danger)]"
                >
                  {navSaveError}
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    setNavSaveError(null);
                    setNavConfirmProceed(null);
                  }}
                >
                  留在此页
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  data-testid="prompt-nav-discard-btn"
                  onClick={() => {
                    const proceed = navConfirmProceed;
                    clearHotExitStash(stashKey);
                    markDirty(false);
                    setNavSaveError(null);
                    setNavConfirmProceed(null);
                    proceed();
                  }}
                >
                  不保存
                </Button>
                <Button
                  size="sm"
                  variant="default"
                  disabled={isReadOnly || saving}
                  data-testid="prompt-nav-save-btn"
                  onClick={async () => {
                    if (navSaveLockRef.current || isReadOnly) return;
                    navSaveLockRef.current = true;
                    setNavSaveError(null);
                    try {
                      const proceed = navConfirmProceed;
                      const ok = await handleSave();
                      if (!mountedRef.current) return;
                      if (ok) {
                        markDirty(false);
                        setNavSaveError(null);
                        setNavConfirmProceed(null);
                        proceed();
                      } else {
                        setNavSaveError(lastSaveErrorRef.current ?? "保存失败");
                      }
                    } finally {
                      navSaveLockRef.current = false;
                    }
                  }}
                >
                  {saving ? "保存中…" : "保存离开"}
                </Button>
              </div>
            </div>
          </div>
        </FocusTrapDialog>
      ) : null}
    </div>
  );
}
