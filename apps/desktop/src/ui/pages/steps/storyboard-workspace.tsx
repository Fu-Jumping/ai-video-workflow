import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import {
  ArrowRight, BookOpen, Camera, Check, ChevronDown, ChevronRight, Clapperboard, Copy, Eye, EyeOff, Film,
  Image as ImageIcon, Link2, MoreHorizontal, PanelLeftClose, PanelLeftOpen, PanelRight, PanelRightClose, PanelRightOpen, Paperclip, Plus, Rows3, Save, Scan, ShieldAlert, SkipForward, SlidersHorizontal, Trash2, X, ZoomIn,
} from "lucide-react";

import allReferencesFan from "../../assets/all-references-fan.png";
import emptyReferenceFrame from "../../assets/empty-reference-frame.png";

import { FocusTrapDialog } from "../../components/focus-trap-dialog.js";
import { Button } from "../../components/ui/button.js";
import { isSettingRefId, isShotRefId, useMarkdownRefPulse } from "../../components/ui/ref-pulse.js";
import { UserText } from "../../components/user-text.js";
import { getDesktopBridge } from "../../lib/desktop.js";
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
import { ExternalHandoffButton } from "../../components/workspace/external-handoff-button.js";
import { hasOpenModalDialog, isImeComposing } from "../../lib/keyboard-guards.js";
import { mediaFileUrl } from "../../lib/media-files.js";
import { setSettingEntityHandoff } from "../../lib/overview-generation-client.js";
import { navigate, registerNavigationGuard } from "../../lib/router.js";
import { promptClient } from "../../lib/prompt-client.js";
import { refreshShellStatus, useWriteMode } from "../../lib/shell-status.js";
import { steps13Client } from "../../lib/steps13-client.js";
import { isViewportNarrow, useNarrowViewport } from "../../lib/use-narrow-viewport.js";
import { cn } from "../../lib/utils.js";
import { StructureEditSection } from "./structure-edit-section.js";
import type {
  PreparedStructurePreview,
  StoryboardBaseline,
  StoryboardCandidateView,
  StoryboardReferenceCategory,
  StoryboardReferenceItem,
  StoryboardSettingReference,
  StoryboardReviewView,
  StoryboardSaveResult,
  StoryboardSegmentView,
  StoryboardShotView,
  StructureOperation,
} from "../../lib/workbench-contracts.js";
import { ApiError, desktopClient } from "../../lib/api-client.js";
import { invalidateWorkspaceDocuments } from "../../components/workspace/workspace-selection.js";
import { setOpenSummary } from "../../lib/session-store.js";
import {
  getStoryboardMemory, rememberStoryboardMode, rememberStoryboardScroll, rememberStoryboardSegment,
  rememberStoryboardShot, type StoryboardMode,
} from "./storyboard-memory.js";

const NAME_LIMIT = 12;
const ENTITY_REF_EXTRACT = /\[@([^\]\r\n]+?)\]\(ref:([A-Za-z0-9_-]+)\)/gu;

interface StoryboardRefCapsuleItem {
  raw: string;
  displayName: string;
  entityId: string;
  prefix: string;
}

function extractInlineEntityCapsules(texts: ReadonlyArray<string | null | undefined>): StoryboardRefCapsuleItem[] {
  const seen = new Set<string>();
  const list: StoryboardRefCapsuleItem[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(ENTITY_REF_EXTRACT)) {
      const entityId = match[2] ?? "";
      if (!entityId || seen.has(entityId)) continue;
      seen.add(entityId);
      const rawName = match[1] ?? "";
      list.push({
        raw: match[0],
        displayName: rawName.startsWith("@") ? rawName.slice(1) : rawName,
        entityId,
        prefix: entityId.split("-")[0] ?? "",
      });
    }
  }
  return list;
}

function capsuleToneClass(prefix: string): string {
  if (prefix === "chr" || prefix === "sta") return "border-[var(--diff-swap-border)] bg-[var(--diff-swap-bg)] text-[var(--diff-swap-ink)]";
  if (prefix === "scn" || prefix === "ang") return "border-[var(--diff-add-border)] bg-[var(--diff-add-bg)] text-[var(--diff-add-ink)]";
  if (prefix === "prop") return "border-[var(--diff-warn-border)] bg-[var(--diff-warn-bg)] text-[var(--diff-warn-ink)]";
  if (prefix === "sty") return "border-[color-mix(in_oklab,var(--wb-accent)_40%,transparent)] bg-[var(--wb-accent-wash)] text-[var(--wb-accent)]";
  return "border-border bg-secondary/70 text-secondary-foreground";
}

function replaceShotInView(view: StoryboardReviewView, updated: StoryboardShotView): StoryboardReviewView {
  return {
    ...view,
    scenes: view.scenes.map((scene) => ({
      ...scene,
      groups: scene.groups.map((group) => ({
        ...group,
        shots: group.shots.map((item) => (item.shotId === updated.shotId ? updated : item)),
      })),
    })),
  };
}

function similarityScore(a: string, b: string): number {
  const s1 = a.trim().toLowerCase();
  const s2 = b.trim().toLowerCase();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 100;
  if (s1.includes(s2) || s2.includes(s1)) return 60;
  const set1 = new Set(Array.from(s1));
  let overlap = 0;
  for (const ch of Array.from(s2)) if (set1.has(ch)) overlap += 1;
  return overlap;
}

type ExtendedStoryboardReviewView = StoryboardReviewView & {
  videoModelLimit?: {
    model: string;
    resolvedModel: string;
    modelName?: string;
    displayName?: string;
    maxSeconds: number | null;
  };
  declaredSettings?: Array<{
    entityId: string;
    category: string;
    categoryLabel: string;
    name: string;
    parentId: string | null;
    parentName: string | null;
    relPath: string;
    hasImage: boolean;
  }>;
};

type ExtendedSettingRef = StoryboardSettingReference & {
  statusKind?: "ready" | "missing-image" | "dangling-ref" | "ambiguous";
  dangling?: boolean;
  entityId?: string | null;
  refSyntax?: string | null;
};

interface SegmentDraft {
  relPath: string;
  number: number;
  shotSize: string;
  camera: string;
  action: string;
  movementType: string;
  movement: string;
  sound: string;
  durationSeconds: number | null;
}

interface SegmentViewModel extends SegmentDraft {
  notes: string[];
  candidates: StoryboardCandidateView[];
  keyframes: StoryboardSegmentView["keyframes"];
  candidateKeyframe: string | null;
  videoPrompt: string | null;
}

interface ShotDraft {
  name: string;
  introduction: string;
  segments: SegmentDraft[];
}

function normalizeSegmentDraft(segment: SegmentDraft): SegmentDraft {
  return {
    relPath: segment.relPath,
    number: segment.number,
    shotSize: segment.shotSize,
    camera: segment.camera,
    action: segment.action,
    movementType: segment.movementType,
    movement: segment.movement,
    sound: segment.sound,
    durationSeconds: segment.durationSeconds,
  };
}

function normalizeShotDraft(draft: ShotDraft): ShotDraft {
  return {
    name: draft.name,
    introduction: draft.introduction,
    segments: Array.isArray(draft.segments) ? draft.segments.map(normalizeSegmentDraft) : [],
  };
}

interface StoryboardDocDraft {
  relPath: string;
  sha256: string;
  content: string;
}

interface StoryboardStashPayload {
  baseSha256?: string;
  draft: ShotDraft;
  docDraft?: StoryboardDocDraft | null;
}

function segmentIdentityKey(segment: { relPath: string; number: number }): string {
  return `${segment.relPath}#${segment.number}`;
}

function isSameSegment(
  a: { relPath: string; number: number },
  b: { relPath: string; number: number },
): boolean {
  return a.relPath === b.relPath && a.number === b.number;
}

function isSegmentDraft(value: unknown): value is SegmentDraft {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.relPath === "string"
    && typeof value.number === "number"
    && Number.isInteger(value.number)
    && typeof value.shotSize === "string"
    && typeof value.camera === "string"
    && typeof value.action === "string"
    && typeof value.movementType === "string"
    && typeof value.movement === "string"
    && typeof value.sound === "string"
    && (value.durationSeconds === null || typeof value.durationSeconds === "number")
  );
}

function isShotDraft(value: unknown): value is ShotDraft {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.name === "string"
    && typeof value.introduction === "string"
    && Array.isArray(value.segments)
    && value.segments.every(isSegmentDraft)
  );
}

function isStoryboardDocDraft(value: unknown): value is StoryboardDocDraft {
  if (!isPlainObject(value)) return false;
  return typeof value.relPath === "string" && typeof value.sha256 === "string" && typeof value.content === "string";
}

function isStoryboardStashPayload(value: unknown): value is StoryboardStashPayload {
  if (!isPlainObject(value)) return false;
  if (value.baseSha256 !== undefined && typeof value.baseSha256 !== "string") return false;
  if (!isShotDraft(value.draft)) return false;
  if (value.docDraft !== undefined && value.docDraft !== null && !isStoryboardDocDraft(value.docDraft)) return false;
  return true;
}

function computeShotStashBaseHash(shot: StoryboardShotView): string {
  return computeHotExitBaseHash({
    baseline: baselineOf(shot),
    draft: draftFromShot(shot),
  });
}

function hasStaleDocDraft(shot: StoryboardShotView, docDraft: StoryboardDocDraft | null): boolean {
  if (docDraft === null) return false;
  const diskSha =
    docDraft.relPath === shot.summaryRelPath
      ? shot.summarySha256
      : shot.segments.find((seg) => seg.relPath === docDraft.relPath)?.sha256;
  return diskSha !== undefined && diskSha !== docDraft.sha256;
}

function draftFromShot(shot: StoryboardShotView): ShotDraft {
  return {
    name: shot.name,
    introduction: shot.introduction ?? "",
    segments: shot.segments.map((segment) => ({
      relPath: segment.relPath,
      number: segment.number,
      shotSize: segment.fields.shotSize,
      camera: segment.fields.camera,
      action: segment.fields.action,
      movementType: segment.fields.movementType,
      movement: segment.fields.movement,
      sound: segment.fields.sound,
      durationSeconds: segment.durationSeconds,
    })),
  };
}

function baselineOf(shot: StoryboardShotView): StoryboardBaseline {
  return { summarySha256: shot.summarySha256, segments: shot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };
}

function flatShots(view: StoryboardReviewView | null): Array<{ shot: StoryboardShotView; sceneName: string; groupName: string }> {
  const shots: Array<{ shot: StoryboardShotView; sceneName: string; groupName: string }> = [];
  for (const scene of view?.scenes ?? []) for (const group of scene.groups) for (const shot of group.shots) shots.push({ shot, sceneName: scene.name, groupName: group.name });
  return shots;
}

function findShot(view: StoryboardReviewView | null, shotId: string | null): StoryboardShotView | null {
  if (shotId === null) return null;
  return flatShots(view).find((entry) => entry.shot.shotId === shotId)?.shot ?? null;
}

function durationTotal(draft: ShotDraft | null): { total: number; known: number; missing: number } {
  const values = draft?.segments.map((segment) => segment.durationSeconds) ?? [];
  const known = values.filter((value): value is number => value !== null);
  return { total: known.reduce((sum, value) => sum + value, 0), known: known.length, missing: values.length - known.length };
}

function friendlyKeyframeLabel(id: string): string {
  const matched = id.match(/(\d+)/u);
  return matched ? `关键帧 ${matched[1]!.padStart(2, "0")}` : id;
}

function friendlyStructureReceiptStatus(status: string): string {
  if (status === "rejected" || status === "cancelled") return "新增操作已取消，未写入文件。";
  if (status === "rolled-back") return "结构写入未完成，已恢复原状。";
  if (status === "self-check-failed") return "结构写入后自检未通过，请重试。";
  return "结构写入未完成，请稍后重试。";
}

function previewStatusOf(
  segment: SegmentDraft | null,
  keyframe: StoryboardSegmentView["keyframes"][number] | null,
  candidates: StoryboardCandidateView[],
  candidate: StoryboardCandidateView | null,
): { label: string; detail: string; tone: "ok" | "warn" | "muted" } {
  if (segment === null) return { label: "无分镜", detail: "", tone: "muted" };
  if (keyframe === null) return { label: "直出视频", detail: "", tone: "muted" };
  if (candidates.length === 0) return { label: "待生成", detail: "", tone: "warn" };
  if (!candidates.some((entry) => entry.fileFound && entry.absolutePath !== undefined)) {
    return { label: "文件缺失", detail: "候选文件读取失败", tone: "warn" };
  }
  if (candidate !== null && (!candidate.fileFound || candidate.absolutePath === undefined)) {
    return { label: "文件缺失", detail: "候选文件读取失败", tone: "warn" };
  }
  // 自动归档会把新候选标成 selected 但保持未审；selected 不能等同于「用户已确认选用」。
  if (candidate?.humanState === "needs-recheck") {
    return { label: "需重看", detail: candidate.humanStateLabel || "文件变化，需重看", tone: "warn" };
  }
  if (candidate?.selected === true && candidate.humanState === "accepted") {
    return { label: "已选用", detail: `v${candidate.version}c${candidate.candidate}`, tone: "ok" };
  }
  if (candidate?.selected === true) {
    return { label: "候选预览", detail: "", tone: "muted" };
  }
  return { label: "候选预览", detail: "", tone: "muted" };
}

/** 预览、放大、对照是界面临时状态；只有明确「确认选用」才写素材记录。 */
export function StoryboardWorkspace({ projectRoot, initialShotId, onShotChange }: {
  projectRoot: string;
  initialShotId?: string | undefined;
  onShotChange?: ((shotId: string) => void) | undefined;
  fallbackView?: ReactNode;
}) {
  const memory = getStoryboardMemory(projectRoot);
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const [loadedRoot, setLoadedRoot] = useState(projectRoot);
  const rootSwitching = loadedRoot !== projectRoot;
  const isFirstRootMountRef = useRef(true);
  const initialShotIdRef = useRef(initialShotId);
  initialShotIdRef.current = initialShotId;
  const prevInitialShotIdRef = useRef(initialShotId);
  const currentRootRef = useRef(projectRoot);
  const loadSeqRef = useRef(0);
  const editSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const retryingSelfCheckRef = useRef(false);
  const danglingBusyRef = useRef(false);
  const settingBusyRef = useRef(false);
  const previewAddSeqRef = useRef(0);
  const previewAddBusyRef = useRef(false);
  const structureApplyingRef = useRef(false);
  const selectCandidateBusyRef = useRef(false);
  const kfToggleBusyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [view, setView] = useState<StoryboardReviewView | null>(null);
  const [documents, setDocuments] = useState<Record<string, string>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<StoryboardMode>(memory.mode);
  const [shotId, setShotId] = useState<string | null>(initialShotId ?? memory.shotId);
  const [segmentNumber, setSegmentNumber] = useState(1);
  const [activeKeyframeId, setActiveKeyframeId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ShotDraft | null>(null);
  const [baseline, setBaseline] = useState<StoryboardBaseline | null>(null);
  const [hydratedStashKey, setHydratedStashKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [selfCheckFailed, setSelfCheckFailed] = useState(false);
  const [retryingSelfCheck, setRetryingSelfCheck] = useState(false);
  const [structureModalOpen, setStructureModalOpen] = useState(false);
  const [settingPickerOpen, setSettingPickerOpen] = useState(false);
  const [settingBusyId, setSettingBusyId] = useState<string | null>(null);
  const [danglingDialog, setDanglingDialog] = useState<{
    reference: ExtendedSettingRef;
    action: "rebind" | "create-setting" | "strip-ref";
    targetEntityId: string;
    createCategory: "character" | "scene" | "prop" | "style";
    createName: string;
    busy: boolean;
    error: string | null;
  } | null>(null);
  const [leave, setLeave] = useState<null | { proceed: () => void; over: boolean; target: "segment" | "shot" | "mode" | "add" | "route" | "setting" | "structure" | "keyframes" }>(null);
  const allowLeaveRef = useRef(false);
  const [durationLimit, setDurationLimit] = useState<null | { relPath: string; number: number; previous: number | null; attempted: number; total: number }>(null);
  const [candidateDialog, setCandidateDialog] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [kfToggleBusy, setKfToggleBusy] = useState(false);
  const [confirmSkipOpen, setConfirmSkipOpen] = useState(false);
  const previewToggleRef = useRef<HTMLButtonElement | null>(null);
  const candidateEntryRef = useRef<HTMLButtonElement | null>(null);
  const [previewCandidate, setPreviewCandidate] = useState<StoryboardCandidateView | null>(null);
  const [compare, setCompare] = useState<StoryboardCandidateView | null>(null);
  const [viewer, setViewer] = useState<StoryboardCandidateView | null>(null);
  const [referenceDialog, setReferenceDialog] = useState<{ category: StoryboardReferenceCategory["category"] | "all"; item: StoryboardReferenceItem | null } | null>(null);
  const [materialDialog, setMaterialDialog] = useState<"script" | "raw" | "image" | null>(null);
  const [addState, setAddState] = useState<{ kind: "scene" | "group" | "shot" | "storyboard"; parentId: string; parentLabel: string; name: string } | null>(null);
  const [addDialogError, setAddDialogError] = useState<string | null>(null);
  const [previewAddBusy, setPreviewAddBusy] = useState(false);
  const [structurePreview, setStructurePreview] = useState<PreparedStructurePreview | null>(null);
  const [structureApplying, setStructureApplying] = useState(false);
  const [docTarget, setDocTarget] = useState<string | null>(null);
  const [docDraft, setDocDraft] = useState<{ relPath: string; sha256: string; content: string } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [rootNode, setRootNode] = useState<HTMLDivElement | null>(null);
  const attachRootRef = useCallback((node: HTMLDivElement | null) => {
    rootRef.current = node;
    setRootNode(node);
  }, []);
  const narrowViewport = useNarrowViewport(920);
  const [narrowState, setNarrowState] = useState(false);
  const [directoryOpen, setDirectoryOpen] = useState(() => !isViewportNarrow(920));
  const [leftDrawer, setLeftDrawer] = useState(false);
  const [directoryWidth, setDirectoryWidth] = useState(248);
  const [rightOpen, setRightOpen] = useState(true);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const materialsMenuRef = useRef<HTMLDetailsElement | null>(null);
  const narrow = narrowViewport || narrowState;
  useEffect(() => {
    if (rootNode === null || typeof ResizeObserver === "undefined") {
      setNarrowState(false);
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? rootNode.getBoundingClientRect().width;
      setNarrowState(width > 0 && width < 720);
    });
    observer.observe(rootNode);
    return () => observer.disconnect();
  }, [rootNode]);

  useEffect(() => {
    setLeftDrawer(false);
  }, [narrow]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dirtyRef = useRef(false);
  const quotaWarnedRef = useRef(false);
  const [stashedConflict, setStashedConflict] = useState<{
    key: string;
    draft: ShotDraft;
    docDraft: StoryboardDocDraft | null;
  } | null>(null);

  const selectedShot = useMemo(() => findShot(view, shotId), [view, shotId]);
  const extView = view as ExtendedStoryboardReviewView | null;
  const videoModelLimit = extView?.videoModelLimit ?? null;
  const declaredSettings = extView?.declaredSettings ?? [];
  const effectiveModelMax = videoModelLimit?.maxShotSeconds ?? videoModelLimit?.maxSeconds ?? null;
  const creativeDurationLimit = Math.max(selectedShot?.duration.limit ?? 30, effectiveModelMax ?? 30);
  const currentDraft = draft;
  const dirty = useMemo(() => {
    if (selectedShot === null || draft === null) return false;
    return JSON.stringify(draft) !== JSON.stringify(draftFromShot(selectedShot));
  }, [draft, selectedShot]);
  dirtyRef.current = dirty || docDraft !== null;
  const currentShotId = selectedShot?.shotId ?? null;
  useEffect(() => {
    if (!(dirty || docDraft !== null)) return;
    return registerUnsavedSource(`step-storyboard:${projectRoot}`);
  }, [dirty, docDraft, projectRoot]);
  const activeStashKey = currentShotId === null ? null : `storyboard:${projectRoot}:${currentShotId}`;
  useEffect(() => {
    if (rootSwitching || currentShotId === null || activeStashKey === null || hydratedStashKey !== activeStashKey) return;
    if (stashedConflict !== null && stashedConflict.key === activeStashKey) return;
    if ((dirty || docDraft !== null) && draft !== null) {
      const baseSha256 = selectedShot !== null ? computeShotStashBaseHash(selectedShot) : undefined;
      const ok = saveHotExitStash(
        activeStashKey,
        { ...(baseSha256 ? { baseSha256 } : {}), draft, docDraft },
        { protectPrefix: `storyboard:${projectRoot}:` },
      );
      if (ok) {
        quotaWarnedRef.current = false;
      } else if (!quotaWarnedRef.current) {
        quotaWarnedRef.current = true;
        setBanner({ tone: "error", text: "本地暂存空间已满，请尽快保存" });
      }
    } else {
      clearHotExitStash(activeStashKey);
    }
  }, [activeStashKey, currentShotId, dirty, docDraft, draft, hydratedStashKey, projectRoot, rootSwitching, selectedShot, stashedConflict]);
  const total = durationTotal(currentDraft);
  const singleOver = (currentDraft?.segments ?? []).some(
    (segment) => segment.durationSeconds !== null && segment.durationSeconds > creativeDurationLimit,
  );
  const over = total.total > creativeDurationLimit || singleOver || (selectedShot?.duration.overBy ?? 0) > 0;
  const docDurationValues = useMemo(
    () => (docDraft === null ? [] : [...docDraft.content.matchAll(/分镜时长\s*[：:]\s*(-?\d+(?:\.\d+)?)\s*秒?/gu)].map((m) => Number(m[1]))),
    [docDraft],
  );
  const docInvalidDuration = docDurationValues.some(
    (n) => !Number.isInteger(n) || n < 1 || n > creativeDurationLimit,
  );
  const invalidDuration = (currentDraft?.segments ?? []).some(
    (segment) =>
      segment.durationSeconds !== null
      && (!Number.isInteger(segment.durationSeconds) || segment.durationSeconds < 1 || segment.durationSeconds > creativeDurationLimit),
  ) || docInvalidDuration;
  const docOver = useMemo(() => {
    if (docDraft === null || selectedShot === null) return false;
    if (docDurationValues.some((n) => n > creativeDurationLimit)) return true;
    const matchingSegments = selectedShot.segments.filter((s) => s.relPath === docDraft.relPath);
    if (matchingSegments.length === 0 || docDurationValues.length === 0) return false;
    const otherSegSum = selectedShot.segments
      .filter((s) => s.relPath !== docDraft.relPath)
      .reduce((sum, s) => sum + (s.durationSeconds ?? 0), 0);
    // U-112: 单文件多段共享 relPath 时应累加该文件内解析出的全部段时长，避免把第 1 段重复相加 N 次。
    const editedFileSum =
      matchingSegments.length > 1
        ? docDurationValues.reduce((sum, n) => sum + n, 0)
        : docDurationValues[0]!;
    return otherSegSum + editedFileSum > creativeDurationLimit;
  }, [creativeDurationLimit, docDraft, docDurationValues, selectedShot]);
  const effectiveOver = over || docOver;
  const hasDurationBlock = effectiveOver || invalidDuration;
  const canSave = !isReadOnly && (dirty || docDraft !== null) && !hasDurationBlock && !saving && selectedShot !== null;

  useEffect(() => {
    if (!(dirty || docDraft !== null || hasDurationBlock)) {
      allowLeaveRef.current = false;
      return;
    }
    return registerNavigationGuard((proceed) => {
      if (allowLeaveRef.current) {
        allowLeaveRef.current = false;
        proceed();
        return;
      }
      setLeave({ proceed, over: hasDurationBlock, target: "route" });
    });
  }, [dirty, docDraft, hasDurationBlock]);

  const viewRef = useRef(view);
  viewRef.current = view;
  const onShotRefSwitchRef = useRef<(targetShotId: string) => void>(() => {});
  useMarkdownRefPulse({
    rootRef,
    currentStep: "storyboard",
    onRefTarget: (refId) => {
      if (isShotRefId(refId) && viewRef.current !== null && findShot(viewRef.current, refId) !== null) {
        onShotRefSwitchRef.current(refId);
      }
    },
  });

  const currentSegmentDraft = currentDraft?.segments.find((segment) => segment.number === segmentNumber) ?? currentDraft?.segments[0] ?? null;
  const liveServerSegment = currentSegmentDraft === null || selectedShot === null
    ? null
    : selectedShot.segments.find((segment) => isSameSegment(segment, currentSegmentDraft)) ?? null;
  const currentSegment: SegmentViewModel | null = currentSegmentDraft === null
    ? null
    : {
        ...currentSegmentDraft,
        notes: liveServerSegment?.notes ?? [],
        candidates: liveServerSegment?.candidates ?? [],
        keyframes: liveServerSegment?.keyframes ?? [],
        candidateKeyframe: liveServerSegment?.candidateKeyframe ?? null,
        videoPrompt: liveServerSegment?.videoPrompt ?? null,
      };
  const activeKeyframe = currentSegment?.keyframes.find((keyframe) => keyframe.id === activeKeyframeId) ?? currentSegment?.keyframes[0] ?? null;
  const activeCandidates = currentSegment === null
    ? []
    : currentSegment.keyframes.length <= 1
      ? currentSegment.candidates
      : currentSegment.candidates.filter((candidate) => candidate.matchedKeyframe === activeKeyframe?.id);
  const candidateSegment: SegmentViewModel | null = currentSegment === null
    ? null
    : { ...currentSegment, candidates: activeCandidates, candidateKeyframe: activeKeyframe?.id ?? null };
  useEffect(() => {
    if (currentSegment === null) { setActiveKeyframeId(null); setConfirmSkipOpen(false); return; }
    setActiveKeyframeId((current) => current !== null && currentSegment.keyframes.some((keyframe) => keyframe.id === current)
      ? current
      : currentSegment.candidateKeyframe ?? currentSegment.keyframes[0]?.id ?? null);
    setPreviewCandidate(null);
    setCompare(null);
    setConfirmSkipOpen(false);
  }, [currentSegment?.relPath, currentSegment?.number, selectedShot?.shotId]);

  const selectedCandidate = activeCandidates.find((candidate) => candidate.selected && candidate.fileFound && candidate.absolutePath !== undefined) ?? null;
  const readableCandidate = activeCandidates.find((candidate) => candidate.fileFound && candidate.absolutePath !== undefined) ?? null;
  const shownCandidate = previewCandidate ?? selectedCandidate ?? readableCandidate;
  const previewStatus = previewStatusOf(currentSegment, activeKeyframe, activeCandidates, shownCandidate);
  const shotSettingRefs = (selectedShot?.settingReferences ?? []) as ExtendedSettingRef[];
  const refChangeTarget = shotSettingRefs.find((ref) => ref.statusKind === "dangling-ref" || ref.dangling === true || ref.statusKind === "ambiguous" || ref.ambiguous === true);

  const load = useCallback(async (preferred?: string | null, replaceDraft = false, expectedEditSeq?: number): Promise<StoryboardShotView | null> => {
    const seq = ++loadSeqRef.current;
    const reqRoot = projectRoot;
    setLoading(true);
    try {
      const [review, docs] = await Promise.all([desktopClient.storyboardReview(), desktopClient.projectDocuments("storyboard")]);
      if (!mountedRef.current || seq !== loadSeqRef.current || currentRootRef.current !== reqRoot) return null;
      setView(review);
      setLoadedRoot(reqRoot);
      setDocuments(Object.fromEntries(docs.documents.map((document) => [document.id, document.content])));
      const all = flatShots(review).map((entry) => entry.shot.shotId);
      const chosen = [preferred, shotId, initialShotIdRef.current, memory.shotId].find((candidate): candidate is string => candidate !== null && candidate !== undefined && all.includes(candidate)) ?? all[0] ?? null;
      setShotId(chosen);
      const shot = findShot(review, chosen);
      const editUnchanged = expectedEditSeq === undefined || editSeqRef.current === expectedEditSeq;
      if (shot !== null && editUnchanged && (replaceDraft || dirtyRef.current === false)) {
        const nextStashKey = `storyboard:${reqRoot}:${shot.shotId}`;
        const stashed = replaceDraft
          ? null
          : readHotExitStash(nextStashKey, isStoryboardStashPayload);
        if (stashed !== null) {
          const diskBaseSha = computeShotStashBaseHash(shot);
          const stashDoc = stashed.docDraft ?? null;
          const isMismatch =
            (typeof stashed.baseSha256 === "string" && stashed.baseSha256 !== diskBaseSha)
            || hasStaleDocDraft(shot, stashDoc);
          if (isMismatch) {
            setDraft(draftFromShot(shot));
            setBaseline(baselineOf(shot));
            setDocDraft(null);
            setStashedConflict({ key: nextStashKey, draft: normalizeShotDraft(stashed.draft), docDraft: stashDoc });
          } else {
            setStashedConflict(null);
            setDraft(normalizeShotDraft(stashed.draft));
            setBaseline(baselineOf(shot));
            setDocDraft(stashDoc);
            setBanner({ tone: "ok", text: "已恢复未保存草稿" });
          }
        } else {
          setStashedConflict(null);
          setDraft(draftFromShot(shot));
          setBaseline(baselineOf(shot));
          setDocDraft(null);
        }
        setHydratedStashKey(nextStashKey);
        const remembered = memory.segmentByShot[shot.shotId];
        setSegmentNumber((current) => (remembered !== undefined ? remembered : Math.min(current, Math.max(shot.segments.length, 1))));
      } else if (shot !== null && !editUnchanged) {
        setBaseline(baselineOf(shot));
      }
      setLoadError(null);
      return shot;
    } catch (error: unknown) {
      if (!mountedRef.current || seq !== loadSeqRef.current || currentRootRef.current !== reqRoot) return null;
      setLoadedRoot(reqRoot);
      setLoadError(error instanceof ApiError ? error.message : String(error));
      return null;
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current && currentRootRef.current === reqRoot) {
        setLoading(false);
      }
    }
  }, [memory, projectRoot, shotId]);

  currentRootRef.current = projectRoot;
  const selectedShotIdRef = useRef<string | null>(null);
  selectedShotIdRef.current = selectedShot?.shotId ?? null;

  // 切换 projectRoot 时清理旧状态并立即重载；首屏挂载由下方 mount 逻辑负责
  useEffect(() => {
    if (isFirstRootMountRef.current) {
      isFirstRootMountRef.current = false;
      void load();
      return;
    }
    currentRootRef.current = projectRoot;
    loadSeqRef.current += 1;
    editSeqRef.current += 1;
    previewAddSeqRef.current += 1;
    savingRef.current = false;
    retryingSelfCheckRef.current = false;
    danglingBusyRef.current = false;
    settingBusyRef.current = false;
    previewAddBusyRef.current = false;
    structureApplyingRef.current = false;
    selectCandidateBusyRef.current = false;
    kfToggleBusyRef.current = false;
    setSaving(false);
    setRetryingSelfCheck(false);
    setStructureApplying(false);
    setPreviewOpen(false);
    const nextMem = getStoryboardMemory(projectRoot);
    const nextInitial = initialShotIdRef.current ?? nextMem.shotId;
    setView(null);
    setDocuments({});
    setLoadError(null);
    setLoading(true);
    setMode(nextMem.mode);
    setShotId(nextInitial);
    setSegmentNumber(1);
    setActiveKeyframeId(null);
    setDraft(null);
    setBaseline(null);
    setHydratedStashKey(null);
    setDocDraft(null);
    setDocTarget(null);
    setBanner(null);
    setStashedConflict(null);
    quotaWarnedRef.current = false;
    setSelfCheckFailed(false);
    setDanglingDialog(null);
    setLeave(null);
    allowLeaveRef.current = false;
    setDurationLimit(null);
    setCandidateDialog(false);
    setPreviewCandidate(null);
    setCompare(null);
    setViewer(null);
    setReferenceDialog(null);
    setMaterialDialog(null);
    setAddState(null);
    setAddDialogError(null);
    setPreviewAddBusy(false);
    setStructurePreview(null);
    setStructureModalOpen(false);
    setSettingPickerOpen(false);
    setSettingBusyId(null);
    setKfToggleBusy(false);
    setConfirmSkipOpen(false);
    setMoreOpen(false);
    if (materialsMenuRef.current) materialsMenuRef.current.open = false;
    void load(nextInitial, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRoot]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (moreOpen && moreMenuRef.current !== null && !moreMenuRef.current.contains(target)) {
        setMoreOpen(false);
      }
      if (materialsMenuRef.current?.open && !materialsMenuRef.current.contains(target)) {
        materialsMenuRef.current.open = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event) || hasOpenModalDialog()) return;
      if (moreOpen) { setMoreOpen(false); return; }
      if (materialsMenuRef.current?.open) { materialsMenuRef.current.open = false; return; }
      const modalOpen = previewOpen
        || durationLimit !== null
        || leave !== null
        || candidateDialog
        || viewer !== null
        || referenceDialog !== null
        || materialDialog !== null
        || danglingDialog !== null
        || structureModalOpen
        || addState !== null
        || structurePreview !== null;
      if (!modalOpen && narrow && leftDrawer) {
        setLeftDrawer(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen, narrow, leftDrawer, previewOpen, durationLimit, leave, candidateDialog, viewer, referenceDialog, materialDialog, danglingDialog, structureModalOpen, addState, structurePreview]);

  useEffect(() => {
    const onConfigUpdated = () => {
      void load(shotId, false);
    };
    window.addEventListener("avw:project-config-updated", onConfigUpdated);
    return () => window.removeEventListener("avw:project-config-updated", onConfigUpdated);
  }, [load, shotId]);

  const externalSync = useExternalWorkspaceSync({
    projectRoot,
    isDirty: () => dirtyRef.current,
    isBusy: () => saving || loading,
    matchesEvent: (event) =>
      eventMatchesWorkspacePaths(event, {
        categories: ["config", "media"],
        relPathPrefixes: ["03_分镜与镜头/", "02_世界设定/"],
        exactRelPaths: [".cranefilm/shot-overrides.json"],
      }),
    onSilentRefresh: () => {
      void load(shotId, false);
    },
    onDiscardAndReload: () => {
      if (selectedShot !== null) {
        clearHotExitStash(`storyboard:${projectRoot}:${selectedShot.shotId}`);
      }
      setDocDraft(null);
      dirtyRef.current = false;
      void load(shotId, true);
    },
  });
  useEffect(() => {
    if (selectedShot === null) return;
    if (dirtyRef.current) return;
    setDraft(draftFromShot(selectedShot));
    setBaseline(baselineOf(selectedShot));
    setSegmentNumber((current) => {
      const remembered = memory.segmentByShot[selectedShot.shotId];
      if (remembered !== undefined) return Math.max(1, Math.min(remembered, Math.max(selectedShot.segments.length, 1)));
      return Math.max(1, Math.min(current, Math.max(selectedShot.segments.length, 1)));
    });
  }, [selectedShot?.shotId, selectedShot?.summarySha256, selectedShot?.segments.map((segment) => segment.sha256).join(",")]);
  const hasShotCandidates = selectedShot !== null
    && selectedShot.segments.some((seg) => seg.candidates.length > 0);
  const boundSettingPreviews = selectedShot?.boundSettingPreviews ?? [];

  const runToggleShotKeyframes = useCallback(async (action: "skip" | "enable") => {
    if (isReadOnly || kfToggleBusyRef.current || kfToggleBusy || selectedShot === null) return;
    const startedRoot = currentRootRef.current;
    const startedShotId = selectedShot.shotId;
    kfToggleBusyRef.current = true;
    setKfToggleBusy(true);
    setBanner(null);
    try {
      await promptClient.toggleShotKeyframes({
        shotId: startedShotId,
        action,
        ...(action === "enable" ? { segmentNumber: currentSegment?.number ?? 1 } : {}),
      });
      if (!mountedRef.current || currentRootRef.current !== startedRoot || selectedShotIdRef.current !== startedShotId) return;
      setConfirmSkipOpen(false);
      await load(startedShotId, false);
      if (!mountedRef.current || currentRootRef.current !== startedRoot || selectedShotIdRef.current !== startedShotId) return;
      refreshShellStatus();
      setBanner({ tone: "ok", text: action === "skip" ? "已改为直出视频" : "已补回关键帧" });
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== startedRoot || selectedShotIdRef.current !== startedShotId) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (currentRootRef.current === startedRoot) {
        kfToggleBusyRef.current = false;
        if (mountedRef.current) setKfToggleBusy(false);
      }
    }
  }, [isReadOnly, kfToggleBusy, selectedShot, currentSegment?.number, load]);

  const onShotChangeRef = useRef(onShotChange);
  onShotChangeRef.current = onShotChange;
  useEffect(() => {
    if (selectedShot === null) return;
    if (selectedShot.shotId !== initialShotIdRef.current) onShotChangeRef.current?.(selectedShot.shotId);
  }, [selectedShot?.shotId]);
  useEffect(() => {
    const prev = prevInitialShotIdRef.current;
    prevInitialShotIdRef.current = initialShotId;
    if (initialShotId === undefined || initialShotId === prev) return;
    if (viewRef.current !== null && findShot(viewRef.current, initialShotId) !== null && initialShotId !== shotId) {
      requestShot(initialShotId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialShotId]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const shotKey = selectedShot?.shotId;
    if (shotKey === undefined) return;
    const top = memory.scrollByShot[shotKey]?.[mode] ?? 0;
    element.scrollTop = top;
  }, [mode, segmentNumber, selectedShot?.shotId, memory, documents]);
  useEffect(() => {
    if (selectedShot === null || mode !== "document") return;
    const target = selectedShot.segments.find((segment) => segment.number === segmentNumber)?.relPath ?? selectedShot.summaryRelPath;
    setDocTarget((current) => current !== null && documents[current] !== undefined ? current : target);
  }, [mode, selectedShot?.shotId, selectedShot?.segments.map((segment) => segment.number).join(",")]);

  const selectShotNow = (nextId: string | null): void => {
    loadSeqRef.current += 1;
    editSeqRef.current += 1;
    setLoading(false);
    quotaWarnedRef.current = false;
    const nextShot = findShot(viewRef.current, nextId);
    if (nextShot !== null) {
      const nextStashKey = `storyboard:${projectRoot}:${nextShot.shotId}`;
      const stashed = readHotExitStash(nextStashKey, isStoryboardStashPayload);
      if (stashed !== null) {
        const diskBaseSha = computeShotStashBaseHash(nextShot);
        const stashDoc = stashed.docDraft ?? null;
        const isMismatch =
          (typeof stashed.baseSha256 === "string" && stashed.baseSha256 !== diskBaseSha)
          || hasStaleDocDraft(nextShot, stashDoc);
        if (isMismatch) {
          setDraft(draftFromShot(nextShot));
          setDocDraft(null);
          setStashedConflict({ key: nextStashKey, draft: normalizeShotDraft(stashed.draft), docDraft: stashDoc });
          setBanner(null);
        } else {
          setStashedConflict(null);
          setDraft(normalizeShotDraft(stashed.draft));
          setDocDraft(stashDoc);
          setBanner({ tone: "ok", text: "已恢复未保存草稿" });
        }
      } else {
        setStashedConflict(null);
        setDraft(draftFromShot(nextShot));
        setDocDraft(null);
        setBanner(null);
      }
      setBaseline(baselineOf(nextShot));
      setHydratedStashKey(nextStashKey);
      setDocTarget(null);
    } else {
      setDraft(null);
      setBaseline(null);
      setDocDraft(null);
      setStashedConflict(null);
      setHydratedStashKey(null);
      setDocTarget(null);
      setBanner(null);
    }
    setSelfCheckFailed(false);
    setShotId(nextId);
    rememberStoryboardShot(projectRoot, nextId);
    setPreviewCandidate(null); setCompare(null);
    if (nextId !== null) onShotChange?.(nextId);
    setSegmentNumber(1);
    if (narrow) setLeftDrawer(false);
  };

  const shouldGuardSwitch = dirty || docDraft !== null || hasDurationBlock;

  const handleToggleShotKeyframes = useCallback((action: "skip" | "enable") => {
    if (isReadOnly || kfToggleBusy || selectedShot === null) return;
    if (shouldGuardSwitch) {
      setConfirmSkipOpen(false);
      setLeave({ proceed: () => { void runToggleShotKeyframes(action); }, over: hasDurationBlock, target: "keyframes" });
      return;
    }
    void runToggleShotKeyframes(action);
  }, [isReadOnly, kfToggleBusy, selectedShot, shouldGuardSwitch, hasDurationBlock, runToggleShotKeyframes]);

  const openStructureModal = (): void => {
    if (isReadOnly) return;
    if (shouldGuardSwitch) {
      setLeave({ proceed: () => setStructureModalOpen(true), over: hasDurationBlock, target: "structure" });
      return;
    }
    setStructureModalOpen(true);
  };

  const requestShot = (nextId: string | null): void => {
    if (nextId === shotId) return;
    if (shouldGuardSwitch) { setLeave({ proceed: () => selectShotNow(nextId), over: hasDurationBlock, target: "shot" }); return; }
    selectShotNow(nextId);
  };
  onShotRefSwitchRef.current = (targetShotId) => requestShot(targetShotId);

  const selectSegmentNow = (number: number): void => {
    setSegmentNumber(number);
    if (shotId !== null) rememberStoryboardSegment(projectRoot, shotId, number);
    setPreviewCandidate(null); setCompare(null);
  };

  const requestSegment = (number: number): void => {
    if (number === segmentNumber) return;
    if (shouldGuardSwitch) { setLeave({ proceed: () => selectSegmentNow(number), over: hasDurationBlock, target: "segment" }); return; }
    selectSegmentNow(number);
  };

  const requestMode = (next: StoryboardMode): void => {
    if (next === mode) return;
    if (shouldGuardSwitch) { setLeave({ proceed: () => { setMode(next); rememberStoryboardMode(projectRoot, next); }, over: hasDurationBlock, target: "mode" }); return; }
    setMode(next);
    rememberStoryboardMode(projectRoot, next);
  };

  const requestDocTarget = (next: string): void => {
    if (next === docTarget) return;
    if (docDraft !== null || hasDurationBlock) {
      setLeave({ proceed: () => { setDocTarget(next); setDocDraft(null); }, over: hasDurationBlock, target: "mode" });
      return;
    }
    setDocTarget(next);
  };

  const discardDraft = (): void => {
    editSeqRef.current += 1;
    if (selectedShot !== null) {
      clearHotExitStash(`storyboard:${projectRoot}:${selectedShot.shotId}`);
      setDraft(draftFromShot(selectedShot));
      setBaseline(baselineOf(selectedShot));
    }
    setDocDraft(null);
  };

  const refreshStoryboardDocuments = async (): Promise<void> => {
    const startedRoot = currentRootRef.current;
    invalidateWorkspaceDocuments();
    const docs = await desktopClient.projectDocuments("storyboard").catch(() => null);
    if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
    if (docs !== null) {
      setDocuments(Object.fromEntries(docs.documents.map((document) => [document.id, document.content])));
    }
  };

  async function save(): Promise<boolean> {
    if (isReadOnly || selectedShot === null || baseline === null || hasDurationBlock || savingRef.current) return false;
    const startedRoot = currentRootRef.current;
    const startedShotId = selectedShot.shotId;
    const editSeqAtStart = editSeqRef.current;
    savingRef.current = true;
    setSaving(true);
    setBanner(null);
    try {
      let result: StoryboardSaveResult;
      if (docDraft !== null) {
        if (docDraft.relPath !== docTarget) {
          setBanner({ tone: "error", text: "文档已切换，当前草稿属于另一份原文；请回到该文档再保存。" });
          return false;
        }
        result = await desktopClient.saveStoryboard({
          shotId: startedShotId,
          baseline,
          documentEdit: docDraft,
        });
      } else {
        if (draft === null) return false;
        const base = draftFromShot(selectedShot);
        const changedFields = (segment: SegmentDraft, baseSegment: SegmentDraft | undefined): Record<string, string | number | null> => {
          const fields: Record<string, string | number | null> = {};
          const keys = ["shotSize", "camera", "action", "movementType", "movement", "sound"] as const;
          for (const key of keys) if (baseSegment === undefined || segment[key] !== baseSegment[key]) fields[key] = segment[key];
          if (baseSegment === undefined || segment.durationSeconds !== baseSegment.durationSeconds) fields.durationSeconds = segment.durationSeconds;
          return fields;
        };
        result = await desktopClient.saveStoryboard({
          shotId: startedShotId,
          baseline,
          shot: {
            ...(draft.name !== base.name ? { name: draft.name } : {}),
            ...(draft.introduction !== base.introduction ? { introduction: draft.introduction } : {}),
          },
          segments: draft.segments
            .map((segment) => ({
              relPath: segment.relPath,
              storyboardNumber: segment.number,
              fields: changedFields(segment, base.segments.find((entry) => isSameSegment(entry, segment))),
            }))
            .filter((segment) => Object.keys(segment.fields).length > 0),
        });
      }
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return false;
      // 无论成功、partial 还是 self-check-failed，一律无条件同步服务端返回的最新 baseline 与 shot，绝不卡死在 storyboard-stale。
      if (result.baseline !== undefined) {
        setBaseline(result.baseline);
      }
      if (result.shot !== null && result.shot !== undefined) {
        setView((prev) => (prev === null ? prev : replaceShotInView(prev, result.shot!)));
      }
      if (result.receipt.status === "success") {
        setSelfCheckFailed(false);
        const concurrentBeforeReload = editSeqRef.current !== editSeqAtStart || selectedShotIdRef.current !== startedShotId;
        if (!concurrentBeforeReload) {
          const refreshed = await load(startedShotId, true, editSeqAtStart);
          if (!mountedRef.current || currentRootRef.current !== startedRoot) return false;
          const concurrentAfterReload = editSeqRef.current !== editSeqAtStart || selectedShotIdRef.current !== startedShotId;
          if (!concurrentAfterReload) {
            if (refreshed !== null) {
              setDraft(draftFromShot(refreshed));
              setBaseline(baselineOf(refreshed));
            }
            clearHotExitStash(`storyboard:${startedRoot}:${startedShotId}`);
            setDocDraft(null);
            setBanner({ tone: "ok", text: result.notes.length > 0 ? result.notes.join(" ") : "已保存" });
            return true;
          }
          if (refreshed !== null && selectedShotIdRef.current === startedShotId) {
            setBaseline(baselineOf(refreshed));
          }
        } else {
          await refreshStoryboardDocuments();
          if (!mountedRef.current || currentRootRef.current !== startedRoot) return false;
        }
        setBanner({ tone: "ok", text: result.notes.length > 0 ? result.notes.join(" ") : "已保存" });
        return false;
      }
      if (result.receipt.status === "self-check-failed") {
        setSelfCheckFailed(true);
        const concurrentEdit = editSeqRef.current !== editSeqAtStart || selectedShotIdRef.current !== startedShotId;
        if (!concurrentEdit) {
          if (result.shot !== null && result.shot !== undefined) {
            setDraft(draftFromShot(result.shot));
          }
          setDocDraft(null);
          clearHotExitStash(`storyboard:${startedRoot}:${startedShotId}`);
        }
        await refreshStoryboardDocuments();
        if (!mountedRef.current || currentRootRef.current !== startedRoot) return false;
        setBanner({
          tone: "error",
          text: `${result.receipt.error ?? "自检未通过"}；可点「重试整理」恢复`,
        });
        return false;
      }
      setSelfCheckFailed(false);
      await refreshStoryboardDocuments();
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return false;
      setBanner({ tone: "error", text: result.receipt.error ?? "保存未完成，请重试" });
      return false;
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return false;
      const message = error instanceof ApiError ? error.message : String(error);
      setBanner({ tone: "error", text: `保存失败：${message}` });
      return false;
    } finally {
      if (currentRootRef.current === startedRoot) {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    }
  }

  async function retryAssembleAndSelfCheck(): Promise<void> {
    if (isReadOnly || selectedShot === null || baseline === null || retryingSelfCheckRef.current) return;
    const startedRoot = currentRootRef.current;
    const startedShotId = selectedShot.shotId;
    retryingSelfCheckRef.current = true;
    setRetryingSelfCheck(true);
    setBanner(null);
    try {
      const res = await getDesktopBridge().apiRequest("POST", "/api/project/storyboard/save", {
        shotId: startedShotId,
        baseline,
        shot: {},
        segments: [],
        retrySelfCheck: true,
      });
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      const payload = res.body as { ok?: boolean; data?: StoryboardSaveResult; error?: { message?: string } };
      if (!payload || payload.ok === false || !payload.data) {
        throw new Error(payload?.error?.message ?? "重试整理失败");
      }
      const result = payload.data;
      if (result.baseline !== undefined) setBaseline(result.baseline);
      if (result.shot !== null && result.shot !== undefined) {
        setView((prev) => (prev === null ? prev : replaceShotInView(prev, result.shot!)));
      }
      if (result.receipt.status === "success") {
        setSelfCheckFailed(false);
        const refreshed = await load(startedShotId, true);
        if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
        if (refreshed !== null) {
          setBaseline(baselineOf(refreshed));
        }
        setBanner({ tone: "ok", text: "已通过自检" });
      } else {
        setSelfCheckFailed(result.receipt.status === "self-check-failed");
        await refreshStoryboardDocuments();
        if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
        setBanner({ tone: "error", text: result.receipt.error ?? "自检未通过，请查看报错" });
      }
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: `重试失败：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      if (currentRootRef.current === startedRoot) {
        retryingSelfCheckRef.current = false;
        if (mountedRef.current) setRetryingSelfCheck(false);
      }
    }
  }

  function openDanglingResolverNow(ref: ExtendedSettingRef): void {
    const guessCategory: "character" | "scene" | "prop" | "style" =
      ref.category === "scene" ? "scene" : ref.category === "prop" ? "prop" : ref.category === "style" ? "style" : "character";
    const sorted = [...declaredSettings].sort((a, b) => similarityScore(b.name, ref.name) - similarityScore(a.name, ref.name));
    setDanglingDialog({
      reference: ref,
      action: sorted.length > 0 ? "rebind" : "create-setting",
      targetEntityId: sorted[0]?.entityId ?? "",
      createCategory: guessCategory,
      createName: ref.name,
      busy: false,
      error: null,
    });
  }

  function openDanglingResolver(ref: ExtendedSettingRef): void {
    if (isReadOnly) return;
    if (shouldGuardSwitch) {
      setLeave({
        proceed: () => openDanglingResolverNow(ref),
        over: hasDurationBlock,
        target: "setting",
      });
      return;
    }
    openDanglingResolverNow(ref);
  }

  async function applyDanglingResolution(): Promise<void> {
    if (isReadOnly || danglingDialog === null || selectedShot === null || danglingBusyRef.current) return;
    const startedRoot = currentRootRef.current;
    const startedShotId = selectedShot.shotId;
    const refName = danglingDialog.reference.name;
    danglingBusyRef.current = true;
    setDanglingDialog((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      const ref = danglingDialog.reference;
      const isFormalRef = Boolean(ref.refSyntax) || (ref.dangling === true && ref.identityKey.startsWith("dangling:"));
      const refIdOrToken = isFormalRef
        ? (ref.entityId ?? ref.token ?? ref.name)
        : (ref.token ?? ref.entityId ?? ref.name);
      const body = {
        shotId: startedShotId,
        danglingRef: refIdOrToken,
        displayName: refName,
        action: danglingDialog.action,
        ...(danglingDialog.action === "rebind" ? { targetEntityId: danglingDialog.targetEntityId } : {}),
        ...(danglingDialog.action === "create-setting"
          ? { createCategory: danglingDialog.createCategory, createName: danglingDialog.createName.trim() }
          : {}),
      };
      const res = await getDesktopBridge().apiRequest("POST", "/api/project/storyboard/resolve-dangling", body);
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      const payload = res.body as {
        ok?: boolean;
        data?: { view?: StoryboardReviewView; resolvedEntityId?: string | null; resolvedName?: string; snapshotRelPath?: string };
        error?: { message?: string };
      };
      if (!payload || payload.ok === false || !payload.data) {
        throw new Error(payload?.error?.message ?? "悬空引用修复失败");
      }
      setDanglingDialog(null);
      await load(startedShotId, true);
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setBanner({
        tone: "ok",
        text: `已修复引用「${refName}」`,
      });
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setDanglingDialog((prev) => (prev ? { ...prev, busy: false, error: error instanceof Error ? error.message : String(error) } : null));
    } finally {
      if (currentRootRef.current === startedRoot) {
        danglingBusyRef.current = false;
      }
    }
  }

  async function executeSettingBinding(entityId: string, currentlyBound: boolean): Promise<void> {
    if (isReadOnly || selectedShot === null || settingBusyRef.current) return;
    const startedRoot = currentRootRef.current;
    const startedShotId = selectedShot.shotId;
    settingBusyRef.current = true;
    setSettingBusyId(entityId);
    setBanner(null);
    try {
      const result = await steps13Client.updateStoryboardSettingRef({
        shotId: startedShotId,
        action: currentlyBound ? "unbind" : "bind",
        entityId,
      });
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setView(result.view);
      clearHotExitStash(`storyboard:${startedRoot}:${startedShotId}`);
      setDocDraft(null);
      if (result.shot !== null) {
        setDraft(draftFromShot(result.shot));
        setBaseline(baselineOf(result.shot));
      }
      await refreshStoryboardDocuments();
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setBanner({
        tone: "ok",
        text: currentlyBound
          ? `已解绑「${result.entityName || "该设定"}」`
          : `已绑定「${result.entityName}」`,
      });
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: `设定引用更新失败：${error instanceof ApiError ? error.message : String(error)}` });
    } finally {
      if (currentRootRef.current === startedRoot) {
        settingBusyRef.current = false;
        if (mountedRef.current) setSettingBusyId(null);
      }
    }
  }

  function toggleSettingBinding(entityId: string, currentlyBound: boolean): void {
    if (isReadOnly || selectedShot === null) return;
    if (shouldGuardSwitch) {
      setLeave({
        proceed: () => { void executeSettingBinding(entityId, currentlyBound); },
        over: hasDurationBlock,
        target: "setting",
      });
      return;
    }
    void executeSettingBinding(entityId, currentlyBound);
  }

  const updateSegmentField = (
    relPath: string,
    number: number,
    field: keyof Omit<SegmentDraft, "relPath" | "number">,
    value: string | number | null,
    skipLimitDialog = false,
  ): void => {
    if (isReadOnly) return;
    const target = { relPath, number };
    if (field === "durationSeconds" && typeof value === "number" && draft !== null && !skipLimitDialog) {
      const currentSegment = draft.segments.find((segment) => isSameSegment(segment, target));
      if (currentSegment !== undefined) {
        const previous = currentSegment.durationSeconds;
        const nextTotal = total.total - (previous ?? 0) + value;
        if (nextTotal > creativeDurationLimit) {
          setDurationLimit({ relPath, number: currentSegment.number, previous, attempted: value, total: nextTotal });
          return;
        }
      }
    }
    editSeqRef.current += 1;
    setDraft((current) => current === null ? current : {
      ...current,
      segments: current.segments.map((segment) => isSameSegment(segment, target) ? { ...segment, [field]: value } : segment),
    });
  };

  const closeDurationLimit = (): void => {
    setDurationLimit(null);
  };

  const openAdd = (kind: "scene" | "group" | "shot" | "storyboard", parentId: string, parentLabel: string): void => {
    if (isReadOnly) return;
    setLeftDrawer(false);
    const go = (): void => {
      setAddDialogError(null);
      setPreviewAddBusy(false);
      setAddState({ kind, parentId, parentLabel, name: "" });
    };
    if (shouldGuardSwitch) { setLeave({ proceed: go, over: hasDurationBlock, target: "add" }); return; }
    go();
  };

  async function previewAdd(): Promise<void> {
    if (isReadOnly || addState === null || previewAddBusyRef.current) return;
    const name = addState.name.trim();
    if (addState.kind !== "storyboard" && name.length === 0) {
      setAddDialogError("请填写名称");
      return;
    }
    if ((addState.kind === "scene" || addState.kind === "group") && Array.from(name).length > NAME_LIMIT) {
      setAddDialogError(`最多 ${NAME_LIMIT} 字`);
      return;
    }
    let position: number | undefined;
    if (addState.kind === "storyboard" && selectedShot !== null) position = Math.max(...selectedShot.segments.map((segment) => segment.number), 0) + 1;
    const operation: StructureOperation = {
      type: "add",
      parentId: addState.parentId,
      kind: addState.kind,
      id: crypto.randomUUID(),
      name: name.length > 0 ? name : `第 ${position ?? 1} 段`,
      ...(position === undefined ? {} : { position }),
    };
    const startedRoot = currentRootRef.current;
    const seq = ++previewAddSeqRef.current;
    previewAddBusyRef.current = true;
    setPreviewAddBusy(true);
    setAddDialogError(null);
    try {
      const preview = await desktopClient.previewStructure([operation]);
      if (!mountedRef.current || currentRootRef.current !== startedRoot || seq !== previewAddSeqRef.current) return;
      setStructurePreview(preview);
      setAddState(null);
      setAddDialogError(null);
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== startedRoot || seq !== previewAddSeqRef.current) return;
      setAddDialogError(`新增预览没有完成：${error instanceof ApiError ? error.message : String(error)}`);
    } finally {
      if (seq === previewAddSeqRef.current) {
        previewAddBusyRef.current = false;
        if (mountedRef.current) setPreviewAddBusy(false);
      }
    }
  }

  async function applyAdd(): Promise<void> {
    if (isReadOnly || structurePreview === null || structureApplyingRef.current) return;
    const startedRoot = currentRootRef.current;
    const startedShotId = shotId;
    structureApplyingRef.current = true;
    setStructureApplying(true);
    try {
      const receipt = await desktopClient.applyStructure(structurePreview);
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      if (receipt.status !== "success") {
        setBanner({ tone: "error", text: receipt.error ?? friendlyStructureReceiptStatus(receipt.status) });
        setStructurePreview(null);
        return;
      }
      const writtenFiles = receipt.files.filter((file) => file.status === "written");
      setStructurePreview(null);
      invalidateWorkspaceDocuments();
      const summary = await desktopClient.refreshProject();
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setOpenSummary(summary);
      const [review, docs] = await Promise.all([desktopClient.storyboardReview(), desktopClient.projectDocuments("storyboard")]);
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setView(review);
      setDocuments(Object.fromEntries(docs.documents.map((document) => [document.id, document.content])));
      let matchedShotId: string | null = null;
      let matchedSegmentNumber: number | null = null;
      for (const file of writtenFiles) {
        const segMatch = file.relPath.match(/分镜-(\d{1,3})/iu);
        const shotMatch = file.relPath.match(/镜头-(\d{1,4})([a-z])?/iu);
        if (shotMatch?.[1]) {
          const candidateId = `shot-${shotMatch[1].padStart(3, "0")}${(shotMatch[2] ?? "").toLowerCase()}`;
          if (segMatch?.[1]) {
            matchedShotId = candidateId;
            matchedSegmentNumber = Number.parseInt(segMatch[1], 10);
            break;
          }
          if (matchedShotId === null) {
            matchedShotId = candidateId;
          }
        }
      }
      const targetShot =
        (matchedShotId !== null ? findShot(review, matchedShotId) : null)
        ?? (startedShotId !== null ? findShot(review, startedShotId) : null)
        ?? flatShots(review)[0]?.shot
        ?? null;
      if (targetShot !== null) {
        const shotChanged = targetShot.shotId !== startedShotId;
        setShotId(targetShot.shotId);
        rememberStoryboardShot(startedRoot, targetShot.shotId);
        if (shotChanged) onShotChange?.(targetShot.shotId);
        setDraft(draftFromShot(targetShot));
        setBaseline(baselineOf(targetShot));
        setHydratedStashKey(`storyboard:${startedRoot}:${targetShot.shotId}`);
        if (matchedSegmentNumber !== null && targetShot.segments.some((s) => s.number === matchedSegmentNumber)) {
          setSegmentNumber(matchedSegmentNumber);
          rememberStoryboardSegment(startedRoot, targetShot.shotId, matchedSegmentNumber);
        } else if (shotChanged) {
          setSegmentNumber(targetShot.segments[0]?.number ?? 1);
        }
      } else {
        setShotId(null);
      }
      setBanner({ tone: "ok", text: "已新增" });
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: `新增失败：${error instanceof ApiError ? error.message : String(error)}` });
      setStructurePreview(null);
    } finally {
      if (currentRootRef.current === startedRoot) {
        structureApplyingRef.current = false;
        if (mountedRef.current) setStructureApplying(false);
      }
    }
  }

  async function selectCandidate(candidate: StoryboardCandidateView): Promise<void> {
    if (isReadOnly || selectedShot === null || selectCandidateBusyRef.current) return;
    const startedRoot = currentRootRef.current;
    const startedShotId = selectedShot.shotId;
    selectCandidateBusyRef.current = true;
    try {
      await desktopClient.mediaSelect({ shotId: startedShotId, identityKey: candidate.identityKey, version: candidate.version, candidate: candidate.candidate });
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setPreviewCandidate(null);
      setCompare(null);
      setCandidateDialog(false);
      await load(startedShotId, false);
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setBanner({ tone: "ok", text: `已选用 v${candidate.version}c${candidate.candidate}` });
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: `选用失败：${error instanceof ApiError ? error.message : String(error)}` });
    } finally {
      if (currentRootRef.current === startedRoot) {
        selectCandidateBusyRef.current = false;
      }
    }
  }

  if (loadError !== null) {
    return <div className="p-4" data-testid="storyboard-workspace"><p role="alert" className="text-destructive text-body-sm">分镜读取失败：{loadError}</p><Button variant="outline" size="sm" onClick={() => void load()}>重试</Button></div>;
  }
  if ((loading && view === null) || rootSwitching) {
    return <div className="p-4" data-testid="storyboard-workspace"><p className="text-ink-muted text-body-sm">加载中…</p></div>;
  }

  const shots = flatShots(view);
  const currentShotMeta = shots.find((entry) => entry.shot.shotId === selectedShot?.shotId) ?? null;
  const segments = selectedShot?.segments ?? [];
  const otherSegmentsSum = currentDraft === null || currentSegment === null
    ? 0
    : currentDraft.segments
        .filter((seg) => seg.relPath !== currentSegment.relPath)
        .reduce((sum, seg) => sum + (seg.durationSeconds ?? 0), 0);
  const modelLimitDisplayName = videoModelLimit === null ? "" : (videoModelLimit.displayName ?? videoModelLimit.modelName ?? videoModelLimit.model);
  const maxSliderForSegment = Math.max(1, creativeDurationLimit - otherSegmentsSum);
  const showModelDurationWarning = !hasDurationBlock && videoModelLimit !== null && videoModelLimit.maxSeconds !== null && total.total > videoModelLimit.maxSeconds;
  const shotIndex = shots.findIndex((entry) => entry.shot.shotId === selectedShot?.shotId);
  const shotNo = selectedShot
    ? (selectedShot.shotNumberLabel ?? (shotIndex >= 0 ? String(shotIndex + 1).padStart(2, "0") : "--"))
    : "--";
  const sceneCount = view?.scenes?.length ?? 0;
  const shotCount = view?.shotCount ?? shots.length;
  const selectedDocument = docTarget === null ? null : documents[docTarget] ?? null;
  const activeDocDraft = docDraft !== null && docDraft.relPath === docTarget ? docDraft : null;
  const currentDocumentSha = docTarget === selectedShot?.summaryRelPath
    ? selectedShot?.summarySha256
    : docTarget === selectedShot?.sceneOverviewRelPath
      ? selectedShot?.sceneOverviewSha256
      : docTarget === selectedShot?.groupOverviewRelPath
        ? selectedShot?.groupOverviewSha256
        : segments.find((segment) => segment.relPath === docTarget)?.sha256;
  const docEditable = docTarget === selectedShot?.summaryRelPath || docTarget === selectedShot?.sceneOverviewRelPath ||
    docTarget === selectedShot?.groupOverviewRelPath || segments.some((segment) => segment.relPath === docTarget);

  const workflowTitleText = [
    view?.workflowProfile === "agile" ? "敏捷模式" : "标准模式",
    view?.keyframeMode === "skip"
      ? "跳过关键帧"
      : view?.keyframeMode === "on_demand"
        ? "按需关键帧"
        : "全关键帧",
    modelLimitDisplayName || null,
  ].filter((part): part is string => part !== null).join(" · ")
    + (effectiveModelMax !== null ? `（单镜上限 ${effectiveModelMax}s）` : "");
  const workflowBadgeText = [
    modelLimitDisplayName || (view?.workflowProfile === "agile" ? "敏捷" : "标准"),
    effectiveModelMax !== null ? `单镜上限 ${effectiveModelMax}s` : null,
  ].filter((part): part is string => part !== null).join(" · ");

  return (
    <div ref={attachRootRef} className="pg-storyboard storyboard-workspace flex min-h-0 flex-1 flex-col" data-testid="storyboard-workspace" data-narrow={narrow}>
      <div className="ws-toolbar" data-testid="storyboard-toolbar">
        <div className="ws-toolbar-left">
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            data-testid="storyboard-directory-toggle"
            aria-label={(narrow ? leftDrawer : directoryOpen) ? "折叠分镜目录" : "展开分镜目录"}
            aria-expanded={narrow ? leftDrawer : directoryOpen}
            title={(narrow ? leftDrawer : directoryOpen) ? "折叠分镜目录" : "展开分镜目录"}
            onClick={() => {
              if (narrow) {
                setLeftDrawer((current) => {
                  const next = !current;
                  if (next) setPreviewOpen(false);
                  return next;
                });
                return;
              }
              setDirectoryOpen((current) => !current);
            }}
          >
            {(narrow ? leftDrawer : directoryOpen) ? <PanelLeftClose aria-hidden size={15} /> : <PanelLeftOpen aria-hidden size={15} />}
          </button>
          <h1 className="toolbar-section-title">第 3 步 分镜与镜头</h1>
          <span className="ws-subtle m3-sans-num text-[11px]" data-testid="storyboard-stats">{sceneCount} 场 {shotCount} 镜 · {total.total}s</span>
          {(view?.workflowProfile || view?.keyframeMode || modelLimitDisplayName) && (
            <span className="ws-subtle text-[11px] m3-sb-workflow-badge" title={workflowTitleText} data-testid="storyboard-workflow-badge">
              <span className="min-w-0 truncate">{workflowBadgeText}</span>
            </span>
          )}
          <div className="seg-control" role="tablist" aria-label="分镜视图">
            <button type="button" role="tab" className="seg-btn" aria-selected={mode === "review"} aria-label="审阅视图" onClick={() => requestMode("review")}>编辑</button>
            <button type="button" role="tab" className="seg-btn" aria-selected={mode === "document"} aria-label="文档视图" onClick={() => requestMode("document")}>文档</button>
          </div>
          {(dirty || docDraft !== null) && (
            <span className="status-mini status-mini--warn" data-testid="storyboard-dirty-dot" aria-label="有未保存修改">● 未保存</span>
          )}
        </div>
        <div className="ws-toolbar-right">
          {selectedShot !== null && (
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label="结构编辑"
              title="结构编辑"
              data-testid="storyboard-compact-structure-bar"
              disabled={isReadOnly}
              onClick={openStructureModal}
            >
              <Rows3 aria-hidden size={15} />
            </button>
          )}
          {selectedShot !== null && currentSegment !== null && (
            <details className="ws-more" ref={materialsMenuRef} data-testid="storyboard-materials-menu">
              <summary className="icon-btn icon-btn--sm" aria-label="资料" title="资料" data-testid="storyboard-materials-toggle"><BookOpen aria-hidden size={15} /></summary>
              <div role="menu" className="popover-menu" aria-label="资料">
                <button type="button" role="menuitem" className="menu-item" onClick={() => { if (materialsMenuRef.current) materialsMenuRef.current.open = false; setMaterialDialog("script"); }}>剧本段落</button>
                <button type="button" role="menuitem" className="menu-item" onClick={() => { if (materialsMenuRef.current) materialsMenuRef.current.open = false; setMaterialDialog("raw"); }}>分镜原文</button>
                <button type="button" role="menuitem" className="menu-item" onClick={() => { if (materialsMenuRef.current) materialsMenuRef.current.open = false; setMaterialDialog("image"); }}>图片提示词</button>
              </div>
            </details>
          )}
          <button
            type="button"
            className={cn("icon-btn icon-btn--sm", canSave && "is-dirty")}
            aria-label={saving ? "保存中…" : "保存"}
            title={saving ? "保存中…" : "保存"}
            data-testid="storyboard-save"
            disabled={!canSave}
            onClick={() => void save()}
          >
            <Save aria-hidden size={15} />
          </button>
          {narrow ? (
            <button
              ref={previewToggleRef}
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={previewOpen ? "收起关键帧预览" : "展开关键帧预览"}
              aria-expanded={previewOpen}
              title="关键帧预览"
              data-testid="storyboard-preview-toggle"
              onClick={() => {
                setPreviewOpen((current) => {
                  const next = !current;
                  if (next) setLeftDrawer(false);
                  return next;
                });
              }}
            >
              <PanelRight aria-hidden size={15} />
            </button>
          ) : (
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={rightOpen ? "收起关键帧预览" : "展开关键帧预览"}
              aria-expanded={rightOpen}
              title={rightOpen ? "收起关键帧预览" : "展开关键帧预览"}
              data-testid="storyboard-right-toggle"
              onClick={() => setRightOpen((open) => !open)}
            >
              {rightOpen ? <PanelRightClose aria-hidden size={15} /> : <PanelRightOpen aria-hidden size={15} />}
            </button>
          )}
          <div className="ws-more" ref={moreMenuRef}>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              data-testid="storyboard-more-toggle"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              title="更多操作"
              onClick={() => setMoreOpen((open) => !open)}
            >
              <MoreHorizontal aria-hidden size={16} />
            </button>
            <div className="popover-menu" role="menu" aria-label="更多操作" hidden={!moreOpen}>
              {selfCheckFailed && (
                <button type="button" role="menuitem" className="menu-item" disabled={isReadOnly || retryingSelfCheck} data-testid="storyboard-retry-self-check" onClick={() => { setMoreOpen(false); void retryAssembleAndSelfCheck(); }}>
                  {retryingSelfCheck ? "重试中…" : "重试整理"}
                </button>
              )}
              {selectedShot !== null && (
                <>
                  <button type="button" role="menuitem" className="menu-item" disabled={isReadOnly} data-testid="storyboard-bar-add-group" onClick={() => { setMoreOpen(false); openAdd("group", `scene:${selectedShot.sceneId}`, currentShotMeta?.sceneName ?? "当前场"); }}>
                    <Plus aria-hidden size={13} />新增镜头组
                  </button>
                  <button type="button" role="menuitem" className="menu-item" disabled={isReadOnly} data-testid="storyboard-bar-add-shot" onClick={() => { setMoreOpen(false); openAdd("shot", `group:${selectedShot.sceneId}/${selectedShot.groupId}`, currentShotMeta?.groupName ?? "当前组"); }}>
                    <Plus aria-hidden size={13} />新增镜头
                  </button>
                  <button type="button" role="menuitem" className="menu-item" disabled={isReadOnly} data-testid="storyboard-bar-add-segment" onClick={() => { setMoreOpen(false); openAdd("storyboard", `shot:${selectedShot.sceneId}/${selectedShot.groupId}/${selectedShot.shotId}`, selectedShot.name); }}>
                    <Plus aria-hidden size={13} />新增分镜段
                  </button>
                </>
              )}
              {selectedShot !== null && (
                <button type="button" role="menuitem" className="menu-item" disabled={isReadOnly} data-testid="storyboard-structure-more-btn" onClick={() => { setMoreOpen(false); openStructureModal(); }}>
                  <SlidersHorizontal aria-hidden size={13} />调整结构
                </button>
              )}
            </div>
          </div>
          <ExternalHandoffButton
            target="step3"
            {...(selectedShot?.shotId ? { shotId: selectedShot.shotId } : {})}
            testId="storyboard-handoff-btn"
          />
          <Button
            type="button"
            size="sm"
            className="btn-primary"
            data-testid="storyboard-next-step"
            onClick={() => {
              navigate(view?.keyframeMode === "skip" ? "videos" : "images", selectedShot ? { shot: selectedShot.shotId } : undefined);
            }}
          >
            下一步
            <ArrowRight aria-hidden size={14} />
          </Button>
        </div>
      </div>
      <ExternalFilesChangedBanner
        notice={externalSync.notice}
        onKeepLocal={externalSync.dismissNotice}
        onRefresh={externalSync.applyRefresh}
        onDiscardAndReload={externalSync.discardAndReload}
      />
      {hasDurationBlock && (
        <p role="alert" className="sb-error-banner border-destructive/40 bg-destructive/10 text-destructive border-b px-3 py-1.5 text-body-sm" data-testid="storyboard-duration-error">
          {invalidDuration && !effectiveOver
            ? `分镜时长须为 1–${creativeDurationLimit} 秒整数`
            : `时长超出 ${creativeDurationLimit} 秒上限，无法保存`}
        </p>
      )}
      {showModelDurationWarning && (
        <p role="status" className="sb-warn-banner border-[var(--diff-warn-border)] bg-[var(--diff-warn-bg)] text-[var(--diff-warn-ink)] border-b px-3 py-1.5 text-body-sm" data-testid="storyboard-model-duration-warning">
          合计 {total.total} 秒，超出 {modelLimitDisplayName} 单段上限 {videoModelLimit!.maxSeconds} 秒，建议拆分
        </p>
      )}
      {isReadOnly && (
        <p role="status" className="sb-warn-banner flex items-center gap-1.5 border-b border-[var(--diff-warn-border)] bg-[var(--diff-warn-bg)] px-3 py-1.5 text-body-sm text-[var(--diff-warn-ink)]" data-testid="storyboard-readonly-banner">
          <ShieldAlert aria-hidden size={14} />
          只读模式：仅可查看与复制
        </p>
      )}
      {stashedConflict !== null && (
        <div
          role="status"
          className="sb-warn-banner flex flex-wrap items-center justify-between gap-2 border-b border-[var(--diff-warn-border)] bg-[var(--diff-warn-bg)] px-3 py-1.5 text-body-sm text-[var(--diff-warn-ink)]"
          data-testid="storyboard-stash-conflict-banner"
        >
          <span>磁盘文件已更新，检测到旧未保存草稿</span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="storyboard-stash-keep-disk"
              onClick={() => {
                clearHotExitStash(stashedConflict.key);
                setStashedConflict(null);
              }}
            >
              保留新版
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              data-testid="storyboard-stash-restore-draft"
              onClick={() => {
                setDraft(stashedConflict.draft);
                setDocDraft(stashedConflict.docDraft);
                setStashedConflict(null);
                setBanner({ tone: "ok", text: "已恢复未保存草稿" });
              }}
            >
              恢复草稿
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="storyboard-stash-discard-draft"
              onClick={() => {
                clearHotExitStash(stashedConflict.key);
                setStashedConflict(null);
              }}
            >
              丢弃草稿
            </Button>
          </div>
        </div>
      )}
      {banner !== null && (
        <p role={banner.tone === "error" ? "alert" : "status"} className={cn("border-b border-[var(--wb-hairline)] px-3 py-1.5 text-body-sm", banner.tone === "error" ? "text-destructive" : "text-ink-secondary")} data-testid="storyboard-banner">
          {banner.text}
        </p>
      )}
      <div className="ws-body">
        {narrow && leftDrawer && (
          <button
            type="button"
            className="m3-drawer-backdrop is-open"
            data-testid="storyboard-backdrop"
            aria-label="关闭分镜目录"
            onClick={() => setLeftDrawer(false)}
          />
        )}
        <StoryboardDirectory
          view={view}
          shotId={shotId}
          segmentNumber={segmentNumber}
          open={narrow ? leftDrawer : directoryOpen}
          narrow={narrow}
          width={directoryWidth}
          readOnly={isReadOnly}
          onResize={setDirectoryWidth}
          onClose={() => setLeftDrawer(false)}
          onSelectShot={requestShot}
          onSelectSegment={requestSegment}
          onAddScene={() => openAdd("scene", "root", "分镜与镜头根")}
          onAddChild={(kind, parentId, label) => openAdd(kind, parentId, label)}
        />
        <div className="ws-center" data-testid="storyboard-center-pane">
        <div ref={scrollRef} className="ws-center-scroll" data-testid="storyboard-scroll" onScroll={(event) => {
          if (selectedShot !== null) rememberStoryboardScroll(projectRoot, selectedShot.shotId, mode, event.currentTarget.scrollTop);
        }}>
          {selectedShot === null ? (
            <div className="p-6" data-testid="storyboard-empty">
              <p className="text-body-md mb-3">暂无镜头</p>
              <Button size="sm" disabled={isReadOnly} onClick={() => openAdd("scene", "root", "分镜与镜头根")}><Plus size={14} />新增场</Button>
            </div>
          ) : mode === "review" ? (
            <div className="storyboard-review m3-sb-page" data-testid="storyboard-review-text">
              <div className="panel-head m3-sb-head">
                <h2 className="panel-head__title" data-testid="storyboard-shot-title">
                  <span>{`镜头-${shotNo}`}</span>
                  {selectedShot.name.trim().length > 0 && <UserText as="span" className="m3-sb-head-name">{selectedShot.name}</UserText>}
                </h2>
                {selectedShot.status !== "complete" && (
                  <span className="status-mini status-mini--warn">待处理</span>
                )}
                <span className="ws-subtle m3-sans-num text-[11px]" data-testid="shot-duration-total" title={`镜头时长 ${total.total} / ${creativeDurationLimit} 秒`}>
                  <span className="sr-only">镜头时长 {total.total} / {creativeDurationLimit} 秒{total.missing > 0 ? `（${total.missing} 段未填）` : ""}</span>
                  {total.total}s
                </span>
                {!hasDurationBlock && videoModelLimit !== null && videoModelLimit.maxSeconds !== null && total.total > videoModelLimit.maxSeconds && (
                  <span className="status-mini status-mini--warn" data-testid="shot-duration-model-badge">超 {videoModelLimit.maxSeconds}s</span>
                )}
              </div>
              <div className="panel-body m3-sb-body">
                <section className="cc-sec" aria-label="概览">
                  <div className="cc-sec__head"><h3 className="cc-sec__title">概览</h3></div>
                  <div className="cc-sec__body">
                    <div className="cc-kv-list m3-sb-overview">
                      <div className="cc-kv-row">
                        <span className="cc-kv-label">名称</span>
                        <div className="cc-kv-ctrl">
                          <input aria-label="镜头名" className="field-input" value={currentDraft?.name ?? ""} readOnly={isReadOnly}
                            onChange={(event) => {
                              if (isReadOnly) return;
                              editSeqRef.current += 1;
                              setDraft((current) => current === null ? current : { ...current, name: event.target.value });
                            }} />
                        </div>
                      </div>
                      <div className="cc-kv-row">
                        <span className="cc-kv-label">镜头组</span>
                        <div className="cc-kv-ctrl">
                          {currentShotMeta?.groupName ? (
                            <UserText as="span" className="m3-sb-ro-pill" title={currentShotMeta.groupName}>{currentShotMeta.groupName}</UserText>
                          ) : (
                            <span className="m3-sb-ro-pill" title="未分组">未分组</span>
                          )}
                        </div>
                      </div>
                      <div className="cc-kv-row cc-kv-row--top">
                        <span className="cc-kv-label">介绍</span>
                        <div className="cc-kv-ctrl">
                          <textarea aria-label="整镜介绍" rows={2} className="field-input field-textarea" value={currentDraft?.introduction ?? ""} readOnly={isReadOnly}
                            onChange={(event) => {
                              if (isReadOnly) return;
                              editSeqRef.current += 1;
                              setDraft((current) => current === null ? current : { ...current, introduction: event.target.value });
                            }}
                            placeholder="镜头摘要（可选）" />
                        </div>
                      </div>
                    </div>
                    {total.missing > 0 && <p className="text-ink-secondary text-body-sm mt-1" data-testid="duration-gap">{total.missing} 段未填时长</p>}
                  </div>
                </section>
                <section className="cc-sec" aria-label="分镜小段">
                  <div className="cc-sec__head">
                    <h3 className="cc-sec__title">分镜</h3>
                    <span className="cc-sec__count">{segments.length} 段 · {total.total}s</span>
                  </div>
                  <div className="cc-sec__body">
                    {currentSegment === null ? (
                      <p className="text-ink-muted text-body-sm">暂无分镜</p>
                    ) : (
                      <>
                        <div className="m3-sb-seg-row">
                          <div className="m3-sb-seg-list" role="group" aria-label="分镜段序">
                            {(currentDraft?.segments ?? segments).map((segment) => (
                              <button key={segmentIdentityKey(segment)} type="button" aria-label={`第 ${segment.number} 段`} aria-pressed={segment.number === segmentNumber}
                                onClick={() => requestSegment(segment.number)} className="m3-sb-seg-pill">
                                <span className="m3-sb-seg-no">{String(segment.number).padStart(2, "0")}</span>
                                <span className="m3-sb-seg-dur">{segment.durationSeconds === null ? "—" : `${segment.durationSeconds}s`}</span>
                              </button>
                            ))}
                          </div>
                          <div className="m3-sb-seg-ops">
                            <button type="button" className="cc-icon-btn" aria-label="新增分镜" title="新增分镜" disabled={isReadOnly}
                              onClick={() => openAdd("storyboard", `shot:${selectedShot.sceneId}/${selectedShot.groupId}/${selectedShot.shotId}`, selectedShot.name)}>
                              <Plus aria-hidden size={13} />
                            </button>
                            <button type="button" className="cc-icon-btn icon-btn--danger" aria-label="删除当前段" title="删除当前段（在结构编辑中确认）"
                              disabled={isReadOnly || currentSegment === null} onClick={openStructureModal}>
                              <Trash2 aria-hidden size={13} />
                            </button>
                          </div>
                        </div>
                        <div className="mt-3">
                          <SegmentText
                            key={segmentIdentityKey(currentSegment)}
                            segment={currentSegment}
                            maxSlider={maxSliderForSegment}
                            creativeLimit={creativeDurationLimit}
                            shotTotal={total.total}
                            readOnly={isReadOnly}
                            onRefCapsuleClick={(refId) => {
                              window.dispatchEvent(new CustomEvent("avw:markdown-ref-click", { bubbles: true, detail: { refId, href: `ref:${refId}` } }));
                            }}
                            onChange={(field, value, skipLimitDialog) => updateSegmentField(currentSegment.relPath, currentSegment.number, field, value, skipLimitDialog)}
                          />
                        </div>
                      </>
                    )}
                  </div>
                </section>
                <SettingSummary
                  projectRoot={projectRoot}
                  shotId={selectedShot.shotId}
                  references={(selectedShot.settingReferences ?? []) as ExtendedSettingRef[]}
                  categories={selectedShot.referenceCategories}
                  declaredSettings={declaredSettings}
                  settingPickerOpen={settingPickerOpen}
                  settingBusyId={settingBusyId}
                  readOnly={isReadOnly}
                  onToggleSettingPicker={() => setSettingPickerOpen((prev) => !prev)}
                  onToggleSettingBinding={(entityId, bound) => void toggleSettingBinding(entityId, bound)}
                  onOpen={(category, item) => setReferenceDialog({ category, item })}
                  onResolveDangling={(reference) => openDanglingResolver(reference)}
                />
              </div>
            </div>
          ) : (
            <DocumentEditor shot={selectedShot} documents={documents} docTarget={docTarget} setDocTarget={requestDocTarget}
              value={activeDocDraft?.content ?? selectedDocument ?? ""} editable={!isReadOnly && docEditable && currentDocumentSha !== undefined && selectedDocument !== null} readOnly={isReadOnly}
              onChange={(content) => {
                if (isReadOnly || docTarget === null || currentDocumentSha === undefined) return;
                editSeqRef.current += 1;
                setDocDraft({ relPath: docTarget, sha256: currentDocumentSha, content });
              }}
              onReset={() => {
                editSeqRef.current += 1;
                setDocDraft(null);
              }}
            />
          )}
        </div>
        </div>
        {!narrow && mode === "review" && selectedShot !== null && (
          <PreviewPanel projectRoot={projectRoot} shotId={selectedShot.shotId} open={rightOpen} readOnly={isReadOnly} onToggle={() => setPreviewOpen((current) => !current)} toggleRef={previewToggleRef} candidateRef={candidateEntryRef}
            keyframe={activeKeyframe} keyframes={currentSegment?.keyframes ?? []} candidates={activeCandidates}
            candidate={shownCandidate} status={previewStatus}
            videoStatus={selectedShot.videoStatus ?? { label: "待同步", tone: "muted" }}
            hasRefChanges={refChangeTarget !== undefined}
            boundSettingPreviews={boundSettingPreviews}
            kfToggleBusy={kfToggleBusy}
            confirmSkipOpen={confirmSkipOpen}
            onRequestSkip={() => {
              if (hasShotCandidates) setConfirmSkipOpen(true);
              else void handleToggleShotKeyframes("skip");
            }}
            onCancelSkip={() => setConfirmSkipOpen(false)}
            onConfirmSkip={() => void handleToggleShotKeyframes("skip")}
            onEnableKeyframe={() => void handleToggleShotKeyframes("enable")}
            onResolveRefs={refChangeTarget === undefined ? undefined : () => openDanglingResolver(refChangeTarget)}
            onSelectKeyframe={(id) => { setActiveKeyframeId(id); setPreviewCandidate(null); setCompare(null); }}
            onOpenCandidates={() => setCandidateDialog(true)} onZoom={(candidate) => setViewer(candidate)} />
        )}
        {!narrow && selectedShot === null && (
          <aside aria-label="关键帧预览" data-testid="storyboard-preview-empty" className={cn("ws-right-rail m3-sb-inspector", !rightOpen && "is-collapsed-desktop")}>
            <div className="panel-head">
              <h2 className="panel-head__title">关键帧</h2>
            </div>
            <div className="panel-body">
              <p className="text-ink-muted text-body-sm">暂无预览</p>
            </div>
          </aside>
        )}
      </div>

      {durationLimit !== null && (
        <div
          className="wb-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => { if (event.target === event.currentTarget) closeDurationLimit(); }}
        >
          <FocusTrapDialog label="分镜时长超出上限" onClose={closeDurationLimit}
            className="wave3a-dialog h-fit max-h-[calc(100dvh-60px)] w-[min(92vw,420px)] overflow-y-auto p-4 shadow-xl"
            testId="storyboard-duration-limit-dialog">
            <h2 className="text-headline-sm mb-1">分镜时长超出上限</h2>
            <p className="text-ink-secondary text-body-sm mb-3">
              第 {durationLimit.number} 段设为 {durationLimit.attempted} 秒后合计 {durationLimit.total} 秒，超出上限 {creativeDurationLimit} 秒，已保留为 {durationLimit.previous === null ? "未填" : `${durationLimit.previous} 秒`}。
            </p>
            <div className="flex justify-end"><Button onClick={closeDurationLimit}>关闭</Button></div>
          </FocusTrapDialog>
        </div>
      )}
      {leave !== null && (
        <LeaveDialog over={leave.over} creativeLimit={creativeDurationLimit} target={leave.target} saving={saving}
          onContinue={() => setLeave(null)}
          onDiscard={() => {
            const pending = leave;
            setLeave(null);
            discardDraft();
            if (pending.target === "route") allowLeaveRef.current = true;
            pending.proceed();
          }}
          onKeepDraft={() => {
            const pending = leave;
            setLeave(null);
            if (pending.target === "route") allowLeaveRef.current = true;
            pending.proceed();
          }}
          onSave={async () => {
            const pending = leave;
            if (await save()) {
              setLeave(null);
              if (pending.target === "route") allowLeaveRef.current = true;
              pending.proceed();
            }
          }}
        />
      )}
      {narrow && previewOpen && (
        <button
          type="button"
          className="m3-drawer-backdrop is-open"
          data-testid="storyboard-preview-backdrop"
          aria-label="关闭关键帧预览"
          onClick={() => setPreviewOpen(false)}
        />
      )}
      {narrow && previewOpen && selectedShot === null && (
        <FocusTrapDialog label="关键帧预览" onClose={() => setPreviewOpen(false)} returnFocusRef={previewToggleRef}
          className="bg-[var(--wb-panel)] fixed top-[var(--app-titlebar-h,38px)] bottom-0 right-0 z-[60] flex w-[min(94vw,480px)] flex-col overflow-y-auto p-4 shadow-xl"
          testId="storyboard-preview-overlay">
          <div className="mb-2 flex items-center gap-2">
            <h2 className="text-headline-sm">关键帧预览</h2>
            <button type="button" aria-label="关闭关键帧预览" onClick={() => setPreviewOpen(false)} className="icon-btn icon-btn--sm ml-auto"><X size={18} /></button>
          </div>
          <p className="text-ink-muted text-body-sm">新增场次与镜头后，可在此预览关键帧与状态。</p>
        </FocusTrapDialog>
      )}
      {narrow && previewOpen && selectedShot !== null && (
        <FocusTrapDialog label="关键帧预览" onClose={() => setPreviewOpen(false)} returnFocusRef={previewToggleRef}
          className="bg-[var(--wb-panel)] fixed top-[var(--app-titlebar-h,38px)] bottom-0 right-0 z-[60] flex w-[min(94vw,480px)] flex-col overflow-y-auto p-4 shadow-xl"
          testId="storyboard-preview-overlay">
          <div className="mb-2 flex items-center gap-2">
            <h2 className="text-headline-sm">关键帧预览</h2>
            <button type="button" aria-label="关闭关键帧预览" onClick={() => setPreviewOpen(false)} className="icon-btn icon-btn--sm ml-auto"><X size={18} /></button>
          </div>
          <PreviewPanel projectRoot={projectRoot} shotId={selectedShot.shotId} open inOverlay readOnly={isReadOnly} keyframe={activeKeyframe} keyframes={currentSegment?.keyframes ?? []}
            candidates={activeCandidates} candidate={shownCandidate} status={previewStatus}
            videoStatus={selectedShot.videoStatus ?? { label: "待同步", tone: "muted" }}
            hasRefChanges={refChangeTarget !== undefined}
            boundSettingPreviews={boundSettingPreviews}
            kfToggleBusy={kfToggleBusy}
            confirmSkipOpen={confirmSkipOpen}
            onRequestSkip={() => {
              if (hasShotCandidates) setConfirmSkipOpen(true);
              else void handleToggleShotKeyframes("skip");
            }}
            onCancelSkip={() => setConfirmSkipOpen(false)}
            onConfirmSkip={() => void handleToggleShotKeyframes("skip")}
            onEnableKeyframe={() => void handleToggleShotKeyframes("enable")}
            onResolveRefs={refChangeTarget === undefined ? undefined : () => openDanglingResolver(refChangeTarget)}
            toggleRef={undefined} candidateRef={candidateEntryRef}
            onToggle={() => setPreviewOpen(false)}
            onSelectKeyframe={(id) => { setActiveKeyframeId(id); setPreviewCandidate(null); setCompare(null); }}
            onOpenCandidates={() => setCandidateDialog(true)} onZoom={(candidate) => setViewer(candidate)} />
        </FocusTrapDialog>
      )}
      {candidateDialog && candidateSegment !== null && selectedShot !== null && (
        <CandidateDialog projectRoot={projectRoot} shot={selectedShot} segment={candidateSegment} preview={previewCandidate} compare={compare}
          readOnly={isReadOnly}
          returnFocusRef={candidateEntryRef}
          onPreview={setPreviewCandidate} onCompare={setCompare} onSelect={(candidate) => void selectCandidate(candidate)}
          onZoom={setViewer} onClose={() => setCandidateDialog(false)} />
      )}
      {viewer !== null && (() => {
        const viewerSrc = viewer.absolutePath ? mediaFileUrl(viewer.absolutePath, projectRoot) : "";
        return (
          <FocusTrapDialog
            label="查看候选大图"
            onClose={() => setViewer(null)}
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setViewer(null);
            }}
            className="fixed top-[var(--app-titlebar-h,38px)] bottom-0 inset-x-0 z-[85] flex items-center justify-center bg-black/70 p-6"
            testId="storyboard-viewer"
          >
            <div className="relative max-h-full max-w-full">
              <button type="button" aria-label="关闭大图" className="icon-btn icon-btn--sm absolute -top-9 right-0 bg-[var(--wb-panel)] text-[var(--wb-ink)]" onClick={() => setViewer(null)}><X size={22} /></button>
              {viewerSrc.length > 0
                ? <img src={viewerSrc} alt={`候选图 v${viewer.version}c${viewer.candidate}`} className="max-h-[85vh] max-w-[90vw] object-contain" />
                : (
                  <div className="bg-[var(--wb-panel)] rounded p-4 text-body-sm">
                    <p>候选图文件缺失</p>
                    <details className="mt-1 text-label-xs text-ink-muted">
                      <summary className="cursor-pointer">技术信息</summary>
                      <p className="mt-1 font-mono">{viewer.fileName}</p>
                    </details>
                  </div>
                )}
            </div>
          </FocusTrapDialog>
        );
      })()}
      {referenceDialog !== null && selectedShot !== null && (
        <ReferenceDialog projectRoot={projectRoot} state={referenceDialog} categories={selectedShot.referenceCategories} tokens={selectedShot.referenceTokens}
          onChange={(next) => setReferenceDialog(next)} onClose={() => setReferenceDialog(null)} />
      )}
      {materialDialog !== null && selectedShot !== null && currentSegment !== null && (
        <MaterialDialog kind={materialDialog} shot={selectedShot} segment={currentSegment} keyframe={activeKeyframe} documents={documents} onClose={() => setMaterialDialog(null)} />
      )}
      {danglingDialog !== null && (
        <div
          className="wb-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => { if (event.target === event.currentTarget && !danglingDialog.busy) setDanglingDialog(null); }}
        >
          <FocusTrapDialog
            label="修复悬空引用"
            onClose={() => { if (!danglingDialog.busy) setDanglingDialog(null); }}
            testId="storyboard-dangling-dialog"
            className="wave3a-dialog h-fit max-h-[calc(100dvh-60px)] w-[min(94vw,480px)] overflow-y-auto p-4 shadow-xl space-y-3"
          >
          <h2 className="text-headline-sm">修复引用：{danglingDialog.reference.name}</h2>
          <p className="text-ink-secondary text-body-sm" data-testid="dangling-dialog-desc">
            {danglingDialog.reference.statusKind === "ambiguous" || danglingDialog.reference.ambiguous === true
              ? `设定「${danglingDialog.reference.name}」存在同名歧义，请选择要绑定的具体设定：`
              : `设定「${danglingDialog.reference.name}」不存在，选择修复方式：`}
          </p>
          <div className="space-y-2">
            <label className="flex items-start gap-2 rounded-md bg-[var(--wb-panel-2)] p-2 text-body-sm cursor-pointer">
              <input
                type="radio"
                name="dangling-action"
                checked={danglingDialog.action === "rebind"}
                onChange={() => setDanglingDialog((prev) => (prev ? { ...prev, action: "rebind" } : null))}
                data-testid="dangling-option-rebind"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <span className="font-medium">1. 改绑已有设定</span>
                <select
                  value={danglingDialog.targetEntityId}
                  disabled={danglingDialog.action !== "rebind" || declaredSettings.length === 0}
                  onChange={(event) => setDanglingDialog((prev) => (prev ? { ...prev, targetEntityId: event.target.value } : null))}
                  data-testid="dangling-rebind-select"
                  className="field-select w-full text-body-sm"
                >
                  {declaredSettings.length === 0 ? (
                    <option value="">暂无可选第 2 步设定</option>
                  ) : (
                    [...declaredSettings]
                      .sort((a, b) => similarityScore(b.name, danglingDialog.reference.name) - similarityScore(a.name, danglingDialog.reference.name))
                      .map((item) => (
                        <option key={item.entityId} value={item.entityId}>
                          {item.categoryLabel} · {item.name}
                        </option>
                      ))
                  )}
                </select>
              </div>
            </label>
            <label className="flex items-start gap-2 rounded-md bg-[var(--wb-panel-2)] p-2 text-body-sm cursor-pointer">
              <input
                type="radio"
                name="dangling-action"
                checked={danglingDialog.action === "create-setting"}
                onChange={() => setDanglingDialog((prev) => (prev ? { ...prev, action: "create-setting" } : null))}
                data-testid="dangling-option-create"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <span className="font-medium">2. 去第 2 步新建</span>
                <div className="flex flex-wrap gap-1.5">
                  <select
                    value={danglingDialog.createCategory}
                    disabled={danglingDialog.action !== "create-setting"}
                    onChange={(event) => setDanglingDialog((prev) => (prev ? { ...prev, createCategory: event.target.value as "character" | "scene" | "prop" | "style" } : null))}
                    data-testid="dangling-create-category"
                    className="field-select text-body-sm"
                  >
                    <option value="character">角色</option>
                    <option value="scene">场景</option>
                    <option value="prop">道具</option>
                    <option value="style">风格</option>
                  </select>
                  <input
                    value={danglingDialog.createName}
                    disabled={danglingDialog.action !== "create-setting"}
                    onChange={(event) => setDanglingDialog((prev) => (prev ? { ...prev, createName: event.target.value } : null))}
                    data-testid="dangling-create-name"
                    className="field-input min-w-0 flex-1 text-body-sm"
                  />
                </div>
              </div>
            </label>
            <label className="flex items-start gap-2 rounded-md bg-[var(--wb-panel-2)] p-2 text-body-sm cursor-pointer">
              <input
                type="radio"
                name="dangling-action"
                checked={danglingDialog.action === "strip-ref"}
                onChange={() => setDanglingDialog((prev) => (prev ? { ...prev, action: "strip-ref" } : null))}
                data-testid="dangling-option-strip"
              />
              <div>
                <span className="font-medium">3. 移除引用，保留文字</span>
                <p className="text-ink-muted text-label-xs">正文保留「{danglingDialog.reference.name}」</p>
              </div>
            </label>
          </div>
          {danglingDialog.error !== null && <p role="alert" className="text-destructive text-label-xs">{danglingDialog.error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" disabled={danglingDialog.busy} onClick={() => setDanglingDialog(null)}>取消</Button>
            <Button
              size="sm"
              disabled={danglingDialog.busy || (danglingDialog.action === "rebind" && !danglingDialog.targetEntityId) || (danglingDialog.action === "create-setting" && !danglingDialog.createName.trim())}
              onClick={() => void applyDanglingResolution()}
              data-testid="dangling-apply-btn"
            >
              {danglingDialog.busy ? "修复中…" : "修复"}
            </Button>
          </div>
        </FocusTrapDialog>
        </div>
      )}
      {addState !== null && (
        <AddDialog
          state={addState}
          busy={previewAddBusy}
          error={addDialogError}
          onChange={(name) => {
            setAddDialogError(null);
            setAddState({ ...addState, name });
          }}
          onCancel={() => {
            previewAddSeqRef.current += 1;
            previewAddBusyRef.current = false;
            setPreviewAddBusy(false);
            setAddDialogError(null);
            setAddState(null);
          }}
          onConfirm={() => void previewAdd()}
        />
      )}
      {structurePreview !== null && (
        <StructureConfirmDialog preview={structurePreview} applying={structureApplying} onCancel={() => setStructurePreview(null)} onConfirm={() => void applyAdd()} />
      )}
      {structureModalOpen && selectedShot !== null && (
        <div
          className="wb-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => { if (event.target === event.currentTarget) setStructureModalOpen(false); }}
        >
          <FocusTrapDialog
            label="结构编辑"
            onClose={() => setStructureModalOpen(false)}
            testId="storyboard-structure-dialog"
            className="wave3a-dialog h-fit max-h-[calc(100dvh-60px)] w-[min(94vw,680px)] overflow-y-auto p-4 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-headline-sm">调整结构</h2>
              <button type="button" className="icon-btn icon-btn--sm" aria-label="关闭结构编辑" onClick={() => setStructureModalOpen(false)}>
                <X aria-hidden size={16} />
              </button>
            </div>
            <StructureEditSection
              defaultOpen
              shotId={selectedShot.shotId}
              contextLabel={selectedShot.name}
              onApplied={() => {
                void load(selectedShot.shotId, true);
              }}
            />
          </FocusTrapDialog>
        </div>
      )}
    </div>
  );
}

function StoryboardDirectory({ view, shotId, segmentNumber, open, narrow, width, readOnly = false, onResize, onClose, onSelectShot, onSelectSegment, onAddScene, onAddChild }: {
  view: StoryboardReviewView | null;
  shotId: string | null;
  segmentNumber: number;
  open: boolean;
  narrow: boolean;
  width: number;
  readOnly?: boolean;
  onResize: (width: number) => void;
  onClose: () => void;
  onSelectShot: (shotId: string | null) => void;
  onSelectSegment: (number: number) => void;
  onAddScene: () => void;
  onAddChild: (kind: "group" | "shot" | "storyboard", parentId: string, label: string) => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | "pending" | "complete">("");
  const [menu, setMenu] = useState<string | null>(null);
  const [resizing, setResizing] = useState(false);
  const asideRef = useRef<HTMLElement | null>(null);
  const toggle = (id: string): void => setCollapsed((current) => ({ ...current, [id]: !current[id] }));
  const query = filter.trim().toLowerCase();
  const sceneMatches = (sceneId: string): boolean => (view?.scenes?.find((scene) => scene.sceneId === sceneId)?.name ?? "").toLowerCase().includes(query);
  const matchesStatus = (status: "complete" | "pending"): boolean => statusFilter === "" || statusFilter === status;
  const shotOrder = new Map<string, number>();
  let order = 0;
  for (const scene of view?.scenes ?? []) for (const group of scene.groups) for (const shot of group.shots) shotOrder.set(shot.shotId, ++order);
  useEffect(() => {
    if (!resizing) return;
    const onMove = (event: PointerEvent): void => {
      const left = asideRef.current?.getBoundingClientRect().left ?? 0;
      onResize(Math.max(220, Math.min(420, Math.round(event.clientX - left))));
    };
    const onUp = (): void => setResizing(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    window.addEventListener("pointercancel", onUp, { once: true });
    window.addEventListener("blur", onUp, { once: true });
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
    };
  }, [resizing, onResize]);
  return (
    <aside ref={asideRef} className={cn("ws-left-rail storyboard-directory", !open && "is-collapsed-desktop", narrow && open && "is-drawer-open")} style={!narrow ? { width } : undefined} data-testid="storyboard-directory" aria-label="分镜目录">
      <div className="panel-head m3-sb-tree-head">
        <span className="panel-head__title">分镜</span>
        <span className="wb-tree-scene-count">{view?.scenes?.length ?? 0} 场 / {view?.shotCount ?? 0} 镜</span>
        <div className="m3-inline-actions">
          <button type="button" className="icon-btn icon-btn--sm" aria-label="新增场" title="新增场" data-testid="storyboard-bar-add-scene" disabled={readOnly} onClick={onAddScene}>
            <Plus aria-hidden size={14} />
          </button>
          {narrow && (
            <button type="button" className="icon-btn icon-btn--sm" aria-label="收起分镜目录" title="收起分镜目录" onClick={onClose}>
              <X aria-hidden size={15} />
            </button>
          )}
        </div>
      </div>
      {!open && <p className="text-ink-muted px-3 pt-1 text-label-xs" data-testid="storyboard-directory-collapsed-hint">目录已折叠</p>}
      {open && (
        <>
          <div className="m3-sb-tree-filter">
            <input className="field-input" aria-label="筛选场名" placeholder="筛选场名" value={filter} onChange={(event) => setFilter(event.target.value)} />
            <select className="field-select" aria-label="筛选" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as "" | "pending" | "complete")}>
              <option value="">全部</option>
              <option value="pending">待补</option>
              <option value="complete">完整</option>
            </select>
          </div>
          <div className="m3-sb-tree-scroll" data-testid="storyboard-tree-body">
        {(view?.scenes ?? []).map((scene, sceneIndex) => {
          const sceneOpen = collapsed[scene.sceneId] !== true;
          const sceneShotCount = scene.groups.reduce((sum, group) => sum + group.shots.length, 0);
          const visibleGroups = scene.groups
            .map((group) => ({
              group,
              shots: group.shots.filter((shot) => matchesStatus(shot.status) && (
                query.length === 0
                || sceneMatches(scene.sceneId)
                || group.name.toLowerCase().includes(query)
                || shot.name.toLowerCase().includes(query)
                || shot.shotId.toLowerCase().includes(query)
                || (shot.shotNumberLabel ?? "").toLowerCase().includes(query)
              )),
            }))
            .filter((entry) => (query.length === 0 && statusFilter === "") || entry.shots.length > 0 || (statusFilter === "" && entry.group.name.toLowerCase().includes(query)));
          if ((query.length > 0 || statusFilter !== "") && visibleGroups.length === 0 && !(statusFilter === "" && query.length > 0 && sceneMatches(scene.sceneId))) {
            return null;
          }
          return (
            <div key={scene.sceneId} className="wb-tree-scene relative" data-testid="storyboard-scene">
              <div className="wb-tree-scene-row">
                <button type="button" className="wb-tree-scene-head" aria-expanded={sceneOpen} aria-label={`${sceneOpen ? "收起场" : "展开场"} ${scene.name}`}
                  onClick={() => toggle(scene.sceneId)}
                  onContextMenu={(event) => { event.preventDefault(); setMenu(`scene:${scene.sceneId}`); }}>
                  <span className="wb-tree-scene-label">
                    {sceneOpen ? <ChevronDown aria-hidden size={12} /> : <ChevronRight aria-hidden size={12} />}
                    <span className="wb-tree-scene-title">
                      <span>{`第 ${String(sceneIndex + 1).padStart(2, "0")} 场`}</span>{" "}
                      <UserText>{scene.name}</UserText>
                    </span>
                  </span>
                  <span className="wb-tree-scene-count">{sceneShotCount} 镜</span>
                </button>
                <button type="button" className="icon-btn icon-btn--sm wb-tree-scene-attach" aria-label={`场次操作 ${scene.name}`} title="场次操作"
                  onClick={() => setMenu(menu === `scene:${scene.sceneId}` ? null : `scene:${scene.sceneId}`)}>
                  <MoreHorizontal aria-hidden size={14} />
                </button>
              </div>
              {menu === `scene:${scene.sceneId}` && <RowMenu items={[{ label: "新增镜头组", disabled: readOnly, run: () => onAddChild("group", `scene:${scene.sceneId}`, scene.name) }]} onClose={() => setMenu(null)} />}
              <div className="tree-children" data-collapsed={!sceneOpen || undefined}>
                {visibleGroups.map(({ group, shots }) => {
                  const groupKey = `${scene.sceneId}/${group.groupId}`;
                  const groupOpen = collapsed[groupKey] !== true;
                  return (
                    <div key={group.groupId} className="wb-tree-group relative" data-testid="storyboard-group">
                      <div className="wb-tree-group-head" onContextMenu={(event) => { event.preventDefault(); setMenu(groupKey); }}>
                        <button type="button" className="wb-tree-group-label" aria-label={`${groupOpen ? "收起组" : "展开组"} ${group.name}`} aria-expanded={groupOpen} title={group.name} onClick={() => toggle(groupKey)}>
                          {groupOpen ? <ChevronDown aria-hidden size={12} /> : <ChevronRight aria-hidden size={12} />}
                          <UserText as="span" className="wb-tree-group-title m3-ellipsis">{group.name}</UserText>
                        </button>
                        <span className="wb-tree-group-count">{group.shots.length}</span>
                        <button type="button" className="icon-btn icon-btn--sm" aria-label={`组操作 ${group.name}`} title="组操作"
                          onClick={() => setMenu(menu === groupKey ? null : groupKey)}>
                          <MoreHorizontal aria-hidden size={14} />
                        </button>
                      </div>
                      {menu === groupKey && <RowMenu items={[{ label: "新增镜头", disabled: readOnly, run: () => onAddChild("shot", `group:${groupKey}`, group.name) }]} onClose={() => setMenu(null)} />}
                      <div className="tree-children wb-tree-group-children" data-collapsed={!groupOpen || undefined}>
                        {shots.map((shot) => {
                          const active = shot.shotId === shotId;
                          const shotDuration = shot.segments.reduce((sum, segment) => sum + (segment.durationSeconds ?? 0), 0);
                          return (
                            <div key={shot.shotId} className="wb-tree-shot-item" data-testid="storyboard-shot-row" data-shot-id={shot.shotId}>
                              <button type="button" className="tree-row" aria-current={active ? "true" : undefined} title={shot.name}
                                onClick={() => onSelectShot(shot.shotId)}
                                onContextMenu={(event) => { event.preventDefault(); setMenu(`shot:${shot.shotId}`); }}>
                                <span className="wb-tree-no">{shot.shotNumberLabel ?? String(shotOrder.get(shot.shotId) ?? 0).padStart(2, "0")}</span>
                                <UserText as="span" className="wb-tree-title">{shot.name}</UserText>
                                <span className="wb-tree-meta-group">
                                  {shot.status === "pending" && <span className="wb-tree-meta wb-tree-meta--warn">待补</span>}
                                  <span className="wb-tree-meta m3-sans-num">{shotDuration}s</span>
                                </span>
                              </button>
                              {menu === `shot:${shot.shotId}` && <RowMenu items={[{ label: "新增分镜", disabled: readOnly, run: () => onAddChild("storyboard", `shot:${scene.sceneId}/${group.groupId}/${shot.shotId}`, shot.name) }]} onClose={() => setMenu(null)} />}
                              {active && shot.segments.length > 0 && (
                                <div className="tree-children wb-tree-sublist">
                                  {shot.segments.map((segment) => (
                                    <button key={segmentIdentityKey(segment)} type="button" className="tree-row wb-tree-sub"
                                      aria-current={segment.number === segmentNumber ? "true" : undefined}
                                      aria-label={`第 ${segment.number} 段分镜`}
                                      onClick={() => onSelectSegment(segment.number)}>
                                      <span className="wb-tree-no">{String(segment.number).padStart(2, "0")}</span>
                                      {(() => {
                                        const segSummary = [segment.fields.shotSize, segment.fields.movementType].filter((value) => value.length > 0).join(" · ") || segment.name;
                                        return segSummary ? (
                                          <UserText as="span" className="wb-tree-title m3-ellipsis">{segSummary}</UserText>
                                        ) : (
                                          <span className="wb-tree-title m3-ellipsis">未填写</span>
                                        );
                                      })()}
                                      <span className="wb-tree-meta m3-sans-num">{segment.durationSeconds === null ? "—" : `${segment.durationSeconds}s`}</span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
        {(view?.scenes?.length ?? 0) === 0 && <p className="text-ink-muted px-2 py-3 text-body-sm">暂无场次</p>}
          </div>
        </>
      )}
      {open && (
        <div role="separator" aria-orientation="vertical" aria-label="调整分镜目录宽度"
          aria-valuemin={220} aria-valuemax={420} aria-valuenow={Math.round(width)} tabIndex={0}
          data-testid="storyboard-directory-resizer"
          className={cn("absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize touch-none", resizing && "bg-primary/20")}
          onPointerDown={(event) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); setResizing(true); }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            onResize(Math.max(220, Math.min(420, width + (event.key === "ArrowRight" ? 16 : -16))));
          }} />
      )}
    </aside>
  );
}

function RowMenu({ items, onClose }: { items: Array<{ label: string; disabled?: boolean; run: () => void }>; onClose: () => void }) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !isImeComposing(event) && !hasOpenModalDialog()) onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);
  return (
    <div
      ref={menuRef}
      role="menu"
      className="popover-menu"
      style={{ insetInlineEnd: 4, insetInlineStart: "auto", insetBlockStart: "100%" }}
    >
      {items.map((item) => (
        <button key={item.label} type="button" role="menuitem" className="menu-item" disabled={item.disabled} onClick={() => { onClose(); item.run(); }}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

function SegmentText({ segment, maxSlider = 30, creativeLimit = 30, shotTotal = 0, readOnly = false, onChange, onRefCapsuleClick }: {
  segment: SegmentViewModel;
  maxSlider?: number;
  creativeLimit?: number;
  shotTotal?: number;
  readOnly?: boolean;
  onChange: (field: "shotSize" | "camera" | "action" | "movementType" | "movement" | "sound" | "durationSeconds", value: string | number | null, skipLimitDialog?: boolean) => void;
  onRefCapsuleClick?: (refId: string) => void;
}) {
  const safeMax = Math.max(1, maxSlider);
  const sliderValue = Math.max(1, Math.min(safeMax, segment.durationSeconds ?? Math.min(15, safeMax)));
  const sliderProgress = safeMax <= 1 ? 100 : ((sliderValue - 1) / (safeMax - 1)) * 100;
  const capsules = extractInlineEntityCapsules([segment.action, segment.videoPrompt]);
  return (
    <section aria-label="当段正文" className="m3-sb-segment">
      <div className="cc-kv-list">
        <div className="cc-kv-row cc-kv-row--top">
          <span className="cc-kv-label">动作</span>
          <div className="cc-kv-ctrl">
            <textarea aria-label="画面与动作" value={segment.action} readOnly={readOnly} onChange={(event) => onChange("action", event.target.value)} rows={4}
              className="field-input field-textarea m3-sb-action" />
            {capsules.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1.5" data-testid="storyboard-ref-capsules">
                {capsules.map((capsule) => (
                  <button
                    key={capsule.entityId}
                    type="button"
                    data-testid="storyboard-ref-capsule"
                    data-markdown-ref={capsule.entityId}
                    className={cn(
                      "markdown-ref-capsule inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-label-xs font-medium cursor-pointer",
                      capsuleToneClass(capsule.prefix),
                    )}
                    onClick={() => onRefCapsuleClick?.(capsule.entityId)}
                  >
                    @{capsule.displayName}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="m3-sb-ctl-row">
        <div className="m3-sb-ctl">
          <span className="m3-sb-ctl-label">景别</span>
          <PresetField ariaLabel="景别" value={segment.shotSize} presets={["远景", "全景", "中景", "中近景", "近景", "特写"]} readOnly={readOnly} onChange={(value) => onChange("shotSize", value)} />
        </div>
        <div className="m3-sb-ctl">
          <span className="m3-sb-ctl-label">机位</span>
          <input aria-label="机位与角度" value={segment.camera} readOnly={readOnly} onChange={(event) => onChange("camera", event.target.value)} className="field-input" />
        </div>
        <div className="m3-sb-ctl">
          <span className="m3-sb-ctl-label">运镜</span>
          <PresetField ariaLabel="运镜类型" value={segment.movementType} presets={["固定", "摇", "推", "拉", "移", "跟"]} readOnly={readOnly} onChange={(value) => onChange("movementType", value)} />
        </div>
        <div className="m3-sb-ctl m3-sb-ctl--wide">
          <span className="m3-sb-ctl-label">描述</span>
          <input aria-label="运镜描述" value={segment.movement} readOnly={readOnly} onChange={(event) => onChange("movement", event.target.value)} className="field-input" />
        </div>
        <div className="m3-sb-ctl m3-sb-ctl--dur">
          <span className="m3-sb-ctl-label">时长</span>
          <div className="m3-sb-dur-row">
            <input type="range" aria-label="分镜时长" min={1} max={safeMax} step={1} value={sliderValue} disabled={readOnly}
              style={{ "--storyboard-progress": `${sliderProgress}%` } as CSSProperties}
              onChange={(event) => onChange("durationSeconds", Number(event.target.value))} className="cc-slider m3-sb-range" />
            <input
              type="number"
              aria-label="分镜时长秒数"
              data-testid="segment-duration-input"
              min={1}
              max={creativeLimit}
              disabled={readOnly}
              value={segment.durationSeconds ?? ""}
              onChange={(event) => {
                const raw = event.target.value.trim();
                if (!raw) { onChange("durationSeconds", null, true); return; }
                const n = Number(raw);
                if (Number.isFinite(n)) onChange("durationSeconds", Math.round(n), true);
              }}
              className="field-input m3-sb-dur-num"
            />
            <span className="m3-sb-dur-hint" data-testid="segment-duration">{segment.durationSeconds === null ? `限 ${creativeLimit}s` : `${segment.durationSeconds} 秒 · 限 ${creativeLimit}s`}</span>
          </div>
        </div>
      </div>
      <div className="cc-kv-list">
        <div className="cc-kv-row">
          <span className="cc-kv-label">声音</span>
          <div className="cc-kv-ctrl">
            <input aria-label="声音" value={segment.sound} readOnly={readOnly} onChange={(event) => onChange("sound", event.target.value)} className="field-input" />
          </div>
        </div>
      </div>
      {segment.notes.length > 0 && <ul className="text-ink-muted text-label-xs list-inside list-disc">{segment.notes.map((note) => <li key={note}>{note}</li>)}</ul>}
    </section>
  );
}

function PresetField({ ariaLabel, value, presets, readOnly = false, onChange }: { ariaLabel: string; value: string; presets: string[]; readOnly?: boolean; onChange: (value: string) => void }) {
  const [custom, setCustom] = useState(false);
  const selectRef = useRef<HTMLSelectElement>(null);
  const fullWidth = value.length > 10;
  useEffect(() => {
    if (presets.includes(value)) setCustom(false);
  }, [presets, value]);
  if (custom) {
    return (
      <div className="flex max-w-full items-center gap-1">
        <input autoFocus aria-label={ariaLabel} value={value} readOnly={readOnly} onChange={(event) => onChange(event.target.value)}
          onBlur={() => { if (value.trim().length === 0) setCustom(false); }}
          className="field-input min-w-0 flex-1" />
        <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2 text-label-xs" onClick={() => setCustom(false)}>收起</Button>
      </div>
    );
  }
  return (
    <div className={cn("relative items-center min-w-0 flex-1", fullWidth ? "w-full" : "inline-flex max-w-full")}>
      <select ref={selectRef} aria-label={ariaLabel} value={value} title={value || undefined} disabled={readOnly}
        onChange={(event) => {
          if (event.target.value === "__custom__") { setCustom(true); onChange(""); return; }
          onChange(event.target.value);
        }}
        className={cn("field-select appearance-none pr-6", fullWidth ? "w-full" : "max-w-full")}>
        <option value="">未填写</option>
        {!presets.includes(value) && value.length > 0 && <option value={value}>{value}</option>}
        {presets.map((preset) => <option key={preset} value={preset}>{preset}</option>)}
        <option value="__custom__">自定义…</option>
      </select>
      <button type="button" tabIndex={-1} aria-hidden="true" disabled={readOnly} className="absolute right-0 top-0 h-full w-5 cursor-pointer"
        onClick={() => {
          const select = selectRef.current;
          if (select === null) return;
          try { select.showPicker(); } catch { select.focus(); }
        }} />
      <ChevronDown aria-hidden size={12} className="text-ink-muted pointer-events-none absolute right-1 top-1/2 -translate-y-1/2" />
    </div>
  );
}

function MainFrame({ projectRoot, candidate, keyframe, onZoom }: {
  projectRoot: string;
  candidate: StoryboardCandidateView | null;
  keyframe: StoryboardSegmentView["keyframes"][number] | null;
  onZoom: (candidate: StoryboardCandidateView) => void;
}) {
  const [ratio, setRatio] = useState("16 / 9");
  const emptyTitle = keyframe === null ? "无关键帧" : candidate === null ? "暂无候选图" : "文件缺失";
  const candidateSrc = candidate?.absolutePath ? mediaFileUrl(candidate.absolutePath, projectRoot) : "";
  return (
    <div className="m3-sb-art-frame" style={{ aspectRatio: ratio }}>
      {candidate !== null && candidateSrc.length > 0 ? (
        <button type="button" className="m3-sb-art-btn" onClick={() => onZoom(candidate)} aria-label="放大候选图">
          <img src={candidateSrc} alt={`关键帧候选图 v${candidate.version}c${candidate.candidate}`} className="h-full w-full object-contain"
            onLoad={(event) => {
              const width = event.currentTarget.naturalWidth;
              const height = event.currentTarget.naturalHeight;
              if (width > 0 && height > 0) setRatio(`${width} / ${height}`);
            }} />
        </button>
      ) : (
        <div className="m3-sb-art-empty">
          <img src={emptyReferenceFrame} alt="" draggable={false} />
          <p className="text-ink-secondary text-body-sm">{emptyTitle}</p>
        </div>
      )}
      <span className="m3-sb-art-guides" aria-hidden="true" />
      <div className="m3-sb-art-caption" aria-hidden="true">
        <span className="m3-sb-art-id">{keyframe ? String(keyframe.number).padStart(2, "0") : "无"}</span>
      </div>
    </div>
  );
}

function referenceIcon(category: StoryboardReferenceCategory["category"]): ReactNode {
  return category === "character" ? <Camera size={12} aria-hidden /> : category === "scene" ? <Clapperboard size={12} aria-hidden /> : category === "prop" ? <Paperclip size={12} aria-hidden /> : <Scan size={12} aria-hidden />;
}

function SettingSummary({
  projectRoot, shotId, references, categories, declaredSettings, settingPickerOpen, settingBusyId, readOnly = false,
  onToggleSettingPicker, onToggleSettingBinding, onOpen, onResolveDangling,
}: {
  projectRoot: string;
  shotId: string;
  references: ExtendedSettingRef[];
  categories: StoryboardReferenceCategory[];
  declaredSettings: NonNullable<ExtendedStoryboardReviewView["declaredSettings"]>;
  settingPickerOpen: boolean;
  settingBusyId: string | null;
  readOnly?: boolean;
  onToggleSettingPicker: () => void;
  onToggleSettingBinding: (entityId: string, currentlyBound: boolean) => void;
  onOpen: (category: StoryboardReferenceCategory["category"] | "all", item: StoryboardReferenceItem | null) => void;
  onResolveDangling?: (reference: ExtendedSettingRef) => void;
}) {
  const total = categories.reduce((sum, category) => sum + category.items.length, 0);
  const boundIds = new Set(
    references
      .filter((r) => !(r.statusKind === "dangling-ref" || r.dangling === true))
      .map((r) => r.entityId ?? r.objectId ?? "")
      .filter((id) => id.length > 0),
  );
  const itemOf = (reference: ExtendedSettingRef): StoryboardReferenceItem => {
    const found = categories.flatMap((category) => category.items).find((item) => item.identityKey === reference.identityKey);
    if (found !== undefined) return found;
    // 已声明引用但无素材记录：用同一个详情弹层呈现名称和缺图状态。
    return {
      identityKey: reference.identityKey,
      category: reference.category,
      categoryLabel: reference.categoryLabel,
      displayName: reference.name,
      objectId: reference.objectId ?? "",
      version: reference.version ?? 0,
      candidate: reference.candidate ?? 0,
      fileName: reference.fileName ?? "",
      selected: false,
      fileFound: false,
      humanState: "waiting",
      stateLabel: reference.stateLabel,
      matched: true,
      ...(reference.absolutePath === undefined ? {} : { absolutePath: reference.absolutePath }),
    };
  };
  return (
    <section className="cc-sec m3-sb-ref-sec" aria-label="本镜设定" data-testid="storyboard-setting-summary">
      <div className="cc-sec__head">
        <h3 className="cc-sec__title">设定</h3>
        <span className="cc-sec__count">{references.length} 项</span>
        <div className="cc-sec__actions">
          <button type="button" onClick={() => onOpen("all", null)} aria-label="全部参考" data-testid="storyboard-all-references"
            className="btn btn-soft btn-sm">
            <img src={allReferencesFan} alt="" className="m3-sb-ref-fan-icon h-4 w-5 object-fill" draggable={false} />全部参考 <span className="font-medium">{total}</span>
          </button>
        </div>
      </div>

      <div className="cc-sec__body">
      {settingPickerOpen && declaredSettings.length > 0 && (
        <div className="mt-2 space-y-1.5 rounded-md bg-[var(--wb-panel-2)] p-2" data-testid="storyboard-setting-picker">
          <p className="text-label-xs text-ink-muted">选择关联设定</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            {declaredSettings.map((setting) => {
              const bound = boundIds.has(setting.entityId);
              const busy = settingBusyId === setting.entityId;
              return (
                <div key={setting.entityId} className={cn("sb-setting-bind-row", bound && "is-bound")}>
                  <div className="min-w-0">
                    <span className="text-body-sm font-medium block truncate">{setting.categoryLabel} · {setting.name}</span>
                    <span className="text-label-xs text-ink-muted">{setting.hasImage ? "已有定妆图" : "待生图"}</span>
                  </div>
                  <Button
                    variant={bound ? "outline" : "default"}
                    size="sm"
                    disabled={readOnly || busy}
                    data-testid={`setting-picker-toggle-${setting.entityId}`}
                    onClick={() => onToggleSettingBinding(setting.entityId, bound)}
                  >
                    {busy ? "处理中…" : bound ? "解绑" : "绑定"}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {references.length === 0 ? (
        <p className="text-ink-muted text-label-xs">暂无关联设定</p>
      ) : (
        <div className="m3-sb-ref-grid">
          {references.map((reference) => {
            const isDangling = reference.statusKind === "dangling-ref" || reference.dangling === true;
            const isAmbiguous = !isDangling && (reference.statusKind === "ambiguous" || reference.ambiguous === true);
            const isMissingImage = !isDangling && !isAmbiguous && (reference.statusKind === "missing-image" || reference.missingImage);
            const targetId = reference.entityId ?? reference.objectId ?? undefined;
            const badgeText = isDangling
              ? "悬空引用"
              : isAmbiguous
                ? "同名歧义"
                : reference.statusKind === "missing-image"
                  ? "待生图"
                  : reference.missingImage
                    ? (reference.stateLabel || "图片缺失")
                    : reference.stateLabel;
            const canUnbind = !isDangling && !isAmbiguous && targetId !== undefined && isSettingRefId(targetId);
            return (
              <div key={reference.identityKey} className={cn("m3-sb-ref-card", (isDangling || isAmbiguous) && "is-dangling", isMissingImage && "is-missing")}>
                <button
                  type="button"
                  data-ref-target={targetId}
                  data-testid={isDangling ? "setting-summary-dangling" : isAmbiguous ? "setting-summary-ambiguous" : isMissingImage ? "setting-summary-missing" : "setting-summary-ready"}
                  onClick={() => {
                    if ((isDangling || isAmbiguous) && onResolveDangling) {
                      onResolveDangling(reference);
                      return;
                    }
                    onOpen(reference.category, itemOf(reference));
                  }}
                  aria-label={`本镜设定 ${reference.categoryLabel} ${reference.name}，${badgeText}`}
                  className="m3-sb-ref-main focus-visible:ring-2 focus-visible:ring-ring/70 outline-none">
                  <span className="m3-sb-ref-thumb">
                    {(() => {
                      const refSrc = reference.absolutePath ? mediaFileUrl(reference.absolutePath, projectRoot) : "";
                      return refSrc.length > 0
                        ? <img src={refSrc} alt={reference.name} />
                        : <span className="m3-sb-ref-ph">{referenceIcon(reference.category)}</span>;
                    })()}
                  </span>
                  <span className="m3-sb-ref-text">
                    <span className="m3-sb-ref-cat">{reference.categoryLabel}</span>
                    <span className="m3-sb-ref-name m3-ellipsis">@{reference.name}</span>
                    <span className="m3-sb-ref-sub">{badgeText}</span>
                  </span>
                </button>
                {canUnbind && (
                  <button
                    type="button"
                    disabled={readOnly || settingBusyId === targetId}
                    aria-label={`解绑设定 ${reference.name}`}
                    title={`解绑设定 ${reference.name}`}
                    data-testid={`setting-unbind-${targetId}`}
                    onClick={() => onToggleSettingBinding(targetId!, true)}
                    className="m3-sb-ref-x"
                  >
                    <X aria-hidden size={11} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="m3-sb-ref-tools">
        {declaredSettings.length > 0 && (
          <button type="button" disabled={readOnly} onClick={onToggleSettingPicker} aria-expanded={settingPickerOpen}
            data-testid="storyboard-bind-setting-toggle" className="m3-sb-ref-select">
            <Link2 aria-hidden size={12} />选择设定
          </button>
        )}
        <span className="m3-sb-ref-links">
          <button type="button" className="icon-btn icon-btn--sm" aria-label="去世界设定" title="去第 2 步世界设定"
            onClick={() => { navigate("settings"); }}>
            <SlidersHorizontal size={13} aria-hidden />
          </button>
          <button type="button" className="icon-btn icon-btn--sm" aria-label="去图片" title="去第 4 步图片"
            onClick={() => { navigate("images", { shot: shotId }); }}>
            <ImageIcon size={13} aria-hidden />
          </button>
          <button type="button" className="icon-btn icon-btn--sm" aria-label="去视频" title="去第 5 步视频"
            onClick={() => { navigate("videos", { shot: shotId }); }}>
            <Clapperboard size={13} aria-hidden />
          </button>
        </span>
      </div>
      </div>
    </section>
  );
}

function PreviewToggle({ expanded, onToggle, toggleRef, inOverlay }: {
  expanded: boolean;
  onToggle: () => void;
  toggleRef?: RefObject<HTMLButtonElement | null>;
  inOverlay?: boolean;
}) {
  return (
    <button type="button" ref={toggleRef} onClick={onToggle} aria-expanded={expanded}
      aria-label={expanded ? "收起关键帧预览" : "展开关键帧预览"}
      data-testid={inOverlay === true ? "storyboard-preview-toggle-overlay" : "storyboard-preview-toggle"}
      className="btn btn-soft btn-sm">
      {expanded ? <EyeOff size={13} aria-hidden /> : <Eye size={13} aria-hidden />}{expanded ? "收起预览" : "展开预览"}
    </button>
  );
}

function PreviewPanel({
  projectRoot,
  shotId,
  open,
  readOnly = false,
  onToggle,
  toggleRef,
  candidateRef,
  keyframe,
  keyframes,
  candidates,
  candidate,
  status,
  videoStatus,
  hasRefChanges,
  boundSettingPreviews = [],
  kfToggleBusy = false,
  confirmSkipOpen = false,
  onRequestSkip,
  onCancelSkip,
  onConfirmSkip,
  onEnableKeyframe,
  onResolveRefs,
  onSelectKeyframe,
  onOpenCandidates,
  onZoom,
  inOverlay,
}: {
  projectRoot: string;
  shotId: string;
  open: boolean;
  readOnly?: boolean;
  onToggle: () => void;
  toggleRef?: RefObject<HTMLButtonElement | null>;
  candidateRef?: RefObject<HTMLButtonElement | null>;
  keyframe: StoryboardSegmentView["keyframes"][number] | null;
  keyframes: StoryboardSegmentView["keyframes"];
  candidates: StoryboardCandidateView[];
  candidate: StoryboardCandidateView | null;
  status: { label: string; detail: string; tone: "ok" | "warn" | "muted" };
  videoStatus: { label: string; tone: "ok" | "warn" | "muted" };
  hasRefChanges: boolean;
  boundSettingPreviews?: StoryboardShotView["boundSettingPreviews"];
  kfToggleBusy?: boolean;
  confirmSkipOpen?: boolean;
  onRequestSkip?: () => void;
  onCancelSkip?: () => void;
  onConfirmSkip?: () => void;
  onEnableKeyframe?: () => void;
  onResolveRefs?: () => void;
  onSelectKeyframe: (id: string) => void;
  onOpenCandidates: () => void;
  onZoom: (candidate: StoryboardCandidateView) => void;
  inOverlay?: boolean;
}) {
  const isDirectVideo = keyframes.length === 0;
  return (
    <aside aria-label="关键帧预览" data-testid="storyboard-preview-panel"
      className={cn(inOverlay === true ? "m3-sb-inspector m3-sb-inspector--overlay" : "ws-right-rail m3-sb-inspector", inOverlay !== true && !open && "is-collapsed-desktop")}>
      <section className="m3-sb-kf-card" aria-label={isDirectVideo ? "直出参考" : "关键帧画面"} data-testid={isDirectVideo ? "storyboard-direct-ref-card" : undefined}>
        <div className="panel-head m3-sb-insp-head">
          <h2 className="panel-head__title">{isDirectVideo ? "直出参考" : "关键帧"}</h2>
          {inOverlay === true && (
            <div className="m3-sb-insp-actions">
              <PreviewToggle expanded={open} onToggle={onToggle} toggleRef={toggleRef} inOverlay />
            </div>
          )}
        </div>
        {isDirectVideo ? (
          <>
            {boundSettingPreviews.length === 0 ? (
              <p className="m3-sb-direct-empty" data-testid="storyboard-direct-ref-empty">暂无绑定设定图</p>
            ) : (
              <div className="m3-sb-direct-grid" data-testid="storyboard-direct-ref-list">
                {boundSettingPreviews.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="m3-sb-direct-item"
                    title={`去第 2 步查看 ${item.title}`}
                    data-testid={`storyboard-direct-ref-${item.id}`}
                    onClick={() => {
                      navigate("settings", {}, { onProceed: () => setSettingEntityHandoff(item.id) });
                    }}
                  >
                    <span className="m3-sb-direct-thumb" aria-hidden="true">
                      {(() => {
                        const thumbSrc = item.fileFound && item.relativePath ? mediaFileUrl(item.relativePath, projectRoot) : "";
                        return thumbSrc.length > 0 ? (
                          <img
                            src={thumbSrc}
                            alt={item.title}
                            className="m3-sb-direct-thumb__img"
                          />
                        ) : (
                          <ImageIcon size={15} />
                        );
                      })()}
                    </span>
                    <span className="m3-sb-direct-title">{item.title}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="m3-sb-direct-actions">
              <button
                type="button"
                className="btn btn-soft btn-sm"
                data-testid="storyboard-enable-keyframe"
                disabled={readOnly || kfToggleBusy}
                onClick={onEnableKeyframe}
              >
                <Plus size={13} aria-hidden />
                <span>补关键帧</span>
              </button>
              <button
                type="button"
                className="btn btn-soft btn-sm"
                data-testid="storyboard-goto-video"
                onClick={() => navigate("videos", { shot: shotId })}
              >
                <Clapperboard size={13} aria-hidden />
                <span>去生视频</span>
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="m3-sb-kf-tabs" role="tablist" aria-label="关键帧选择">
              {keyframes.map((frame) => (
                <button key={frame.id} type="button" role="tab" aria-selected={frame.id === keyframe?.id}
                  aria-label={`关键帧 ${frame.id}`} onClick={() => onSelectKeyframe(frame.id)}
                  className="m3-sb-kf-tab">
                  {String(frame.number).padStart(2, "0")}
                </button>
              ))}
            </div>
            <div className="m3-sb-kf-stage">
              <MainFrame projectRoot={projectRoot} candidate={candidate} keyframe={keyframe} onZoom={onZoom} />
            </div>
            <div className="m3-sb-kf-links">
              <button type="button" className="icon-btn icon-btn--sm" aria-label="去设定" title="去第 2 步世界设定"
                onClick={() => { navigate("settings"); }}>
                <SlidersHorizontal size={14} aria-hidden />
              </button>
              <button type="button" className="icon-btn icon-btn--sm" aria-label="去生图" title="去第 4 步图片"
                onClick={() => { navigate("images", { shot: shotId }); }}>
                <ImageIcon size={14} aria-hidden />
              </button>
              <button type="button" className="icon-btn icon-btn--sm" aria-label="去生视频" title="去第 5 步视频"
                onClick={() => { navigate("videos", { shot: shotId }); }}>
                <Clapperboard size={14} aria-hidden />
              </button>
              <button type="button" className="icon-btn icon-btn--sm" aria-label="去成片" title="去第 6 步成片"
                onClick={() => { navigate("production"); }}>
                <Film size={14} aria-hidden />
              </button>
              <button
                type="button"
                className="btn btn-soft btn-sm ml-auto"
                data-testid="storyboard-skip-keyframe"
                disabled={readOnly || kfToggleBusy}
                onClick={onRequestSkip}
              >
                <SkipForward size={13} aria-hidden />
                <span>跳过出图</span>
              </button>
            </div>
            {confirmSkipOpen && (
              <div className="m3-sb-skip-confirm" role="alert" data-testid="storyboard-skip-confirm-box">
                <p className="m3-sb-skip-confirm__text">仅移除关键帧任务，历史图片保留在素材库</p>
                <div className="m3-sb-skip-confirm__actions">
                  <button
                    type="button"
                    className="btn btn-soft btn-sm"
                    data-testid="storyboard-skip-cancel"
                    disabled={kfToggleBusy}
                    onClick={onCancelSkip}
                  >
                    <X size={12} aria-hidden />
                    <span>取消</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    data-testid="storyboard-skip-confirm"
                    disabled={readOnly || kfToggleBusy}
                    onClick={onConfirmSkip}
                  >
                    <Check size={12} aria-hidden />
                    <span>确认跳过</span>
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>
      <section className="m3-sb-state-card" aria-label="状态">
        <h3 className="m3-sb-state-title">状态</h3>
        <div className="m3-sb-status-list" data-testid="storyboard-preview-status">
          <div className="m3-sb-status-row">
            <span className="m3-sb-status-k">关键帧</span>
            <span className={cn("m3-sb-status-v", status.tone === "warn" && "is-warn", status.tone === "ok" && "is-ok")}>{status.label}</span>
          </div>
          <div className="m3-sb-status-row">
            <span className="m3-sb-status-k">视频</span>
            <span className={cn("m3-sb-status-v", videoStatus.tone === "warn" && "is-warn", videoStatus.tone === "ok" && "is-ok")}>{videoStatus.label}</span>
          </div>
          <div className="m3-sb-status-row">
            <span className="m3-sb-status-k">引用</span>
            <span className="m3-sb-status-v">
              <span className={cn(hasRefChanges && "is-warn")}>{hasRefChanges ? "有变动" : "无变动"}</span>
              {hasRefChanges && onResolveRefs !== undefined && (
                <button type="button" className="m3-sb-status-fix" disabled={readOnly} onClick={onResolveRefs}>
                  <Check aria-hidden size={11} />
                  确认仍用
                </button>
              )}
            </span>
          </div>
          {status.detail && <p className="m3-sb-status-detail">{status.detail}</p>}
        </div>
        {!isDirectVideo && (
          <div className="m3-sb-insp-cands">
            <button type="button" ref={candidateRef} onClick={onOpenCandidates} aria-label={`候选图（${candidates.length}）`}
              data-testid="storyboard-preview-candidates"
              className="btn btn-soft btn-sm w-full">
              <ImageIcon size={13} aria-hidden />候选图 {candidates.length}
            </button>
          </div>
        )}
      </section>
    </aside>
  );
}

function DocumentEditor({ shot, documents, docTarget, setDocTarget, value, editable, readOnly = false, onChange, onReset }: {
  shot: StoryboardShotView;
  documents: Record<string, string>;
  docTarget: string | null;
  setDocTarget: (id: string) => void;
  value: string;
  editable: boolean;
  readOnly?: boolean;
  onChange: (content: string) => void;
  onReset: () => void;
}) {
  const rawDocs = [
    { relPath: shot.sceneOverviewRelPath, label: "场总览" },
    { relPath: shot.groupOverviewRelPath, label: "组总览" },
    { relPath: shot.summaryRelPath, label: "镜头汇总" },
    ...shot.segments.map((segment) => ({ relPath: segment.relPath, label: `分镜 ${String(segment.number).padStart(2, "0")}` })),
  ];
  const seenDocRelPaths = new Set<string>();
  const docs = rawDocs.filter((doc) => {
    if (seenDocRelPaths.has(doc.relPath)) return false;
    seenDocRelPaths.add(doc.relPath);
    return true;
  });
  return (
    <div className="flex h-full min-h-0 flex-col p-3" data-testid="storyboard-document-view">
      <div className="mb-2 flex flex-wrap items-center gap-1">
        {docs.map((doc) => (
          <button key={doc.relPath} type="button" onClick={() => setDocTarget(doc.relPath)} aria-current={docTarget === doc.relPath ? "true" : undefined}
            className={cn("btn btn-sm", docTarget === doc.relPath ? "btn-primary" : "btn-soft")}>{doc.label}</button>
        ))}
      </div>
      <p className="text-ink-muted text-label-xs mb-1">
        {docTarget === shot.summaryRelPath
          ? "直接编辑原文，编号与引用由系统保护；其中「完整视频提示词预览」为自动生成，重新汇编时会被覆盖。"
          : "直接编辑原文，编号与引用由系统保护"}
      </p>
      <textarea aria-label="正式 Markdown 原文" value={value} onChange={(event) => onChange(event.target.value)} readOnly={readOnly} disabled={!readOnly && !editable}
        className="field-textarea text-body-sm min-h-0 flex-1 resize-none p-3 font-mono leading-relaxed outline-none" />
      <div className="mt-1 flex items-center gap-2">
        {readOnly ? (
          <span className="text-ink-muted text-label-xs">只读模式：仅可查看，不可修改</span>
        ) : !editable && (
          <span className="text-destructive text-label-xs">该文件不可编辑</span>
        )}
        <Button variant="outline" size="sm" className="ml-auto" disabled={readOnly || !editable} onClick={onReset}>放弃改动</Button>
      </div>
    </div>
  );
}

function LeaveDialog({ over, creativeLimit = 30, target, saving, onContinue, onDiscard, onKeepDraft, onSave }: {
  over: boolean; creativeLimit?: number; target: "segment" | "shot" | "mode" | "add" | "route" | "setting" | "structure" | "keyframes"; saving: boolean;
  onContinue: () => void; onDiscard: () => void; onKeepDraft: () => void; onSave: () => void;
}) {
  const sameShotSegment = target === "segment";
  return (
    <div
      className="wb-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onContinue(); }}
    >
      <FocusTrapDialog label="有未保存的修改" onClose={() => { if (!saving) onContinue(); }} className="wave3a-dialog h-fit max-h-[calc(100dvh-60px)] w-[min(92vw,420px)] overflow-y-auto p-4 shadow-xl" testId="storyboard-leave-dialog">
        <h2 className="text-headline-sm mb-1">有未保存的修改</h2>
        <p className="text-ink-secondary text-body-sm mb-3">
          {over
            ? `合计超出 ${creativeLimit} 秒或存在非法时长，无法保存`
            : "离开后当前修改不会写入文件。"}
        </p>
        <div className="flex flex-col gap-1.5">
          <Button variant="outline" disabled={saving} onClick={onContinue} data-testid="storyboard-leave-continue">留在此页</Button>
          {!over && <Button onClick={onSave} disabled={saving} data-testid="storyboard-leave-save">{saving ? "保存中…" : "保存离开"}</Button>}
          {over && sameShotSegment && <Button variant="outline" disabled={saving} onClick={onKeepDraft}>保留草稿</Button>}
          <Button variant="outline" disabled={saving} className="border-destructive/40 text-destructive hover:bg-destructive/10" onClick={onDiscard} data-testid="storyboard-leave-discard">不保存</Button>
        </div>
      </FocusTrapDialog>
    </div>
  );
}

function CandidateDialog({ projectRoot, shot, segment, preview, compare, readOnly = false, returnFocusRef, onPreview, onCompare, onSelect, onZoom, onClose }: {
  projectRoot: string;
  shot: StoryboardShotView; segment: SegmentViewModel;
  preview: StoryboardCandidateView | null; compare: StoryboardCandidateView | null;
  readOnly?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onPreview: (candidate: StoryboardCandidateView) => void;
  onCompare: (candidate: StoryboardCandidateView | null) => void;
  onSelect: (candidate: StoryboardCandidateView) => void;
  onZoom: (candidate: StoryboardCandidateView) => void;
  onClose: () => void;
}) {
  const candidates = segment.candidates;
  const current = preview ?? candidates.find((candidate) => candidate.selected) ?? candidates[0] ?? null;
  return (
    <div
      className="wb-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <FocusTrapDialog label="分镜候选" onClose={onClose} returnFocusRef={returnFocusRef} testId="storyboard-candidates"
        className="wave3a-dialog h-fit max-h-[calc(100dvh-60px)] w-[min(94vw,760px)] overflow-y-auto p-4 shadow-xl">
        <div className="mb-2 flex items-center gap-2">
          <h2 className="text-headline-sm">第 {segment.number} 段候选</h2>
          <span className="text-ink-muted text-label-xs">{candidates.length} 张{segment.candidateKeyframe === null ? "" : ` · ${friendlyKeyframeLabel(segment.candidateKeyframe)}`}</span>
          <button type="button" aria-label="关闭候选" className="icon-btn icon-btn--sm ml-auto" onClick={onClose}><X size={18} /></button>
        </div>
        {candidates.length === 0 ? (
          <p className="text-ink-secondary text-body-sm">{segment.keyframes.length === 0 ? "无关键帧" : "暂无候选图"}</p>
        ) : (
          <>
            {current !== null && (
              <div className="mb-2 flex gap-2">
                <div className="bg-[var(--wb-stage)] flex min-h-[180px] flex-1 items-center justify-center overflow-hidden rounded-md">
                  {(() => {
                    const currentSrc = current.absolutePath ? mediaFileUrl(current.absolutePath, projectRoot) : "";
                    return currentSrc.length > 0
                      ? <img src={currentSrc} alt={`候选图 v${current.version}c${current.candidate}`} className="max-h-[42vh] w-full object-contain" />
                      : <p className="text-ink-muted p-3 text-body-sm">候选图文件读取失败</p>;
                  })()}
                </div>
                {compare !== null && (
                  <div className="bg-[var(--wb-stage)] flex min-h-[180px] flex-1 items-center justify-center overflow-hidden rounded-md">
                    {(() => {
                      const compareSrc = compare.absolutePath ? mediaFileUrl(compare.absolutePath, projectRoot) : "";
                      return compareSrc.length > 0
                        ? <img src={compareSrc} alt={`对照：v${compare.version}c${compare.candidate}`} className="max-h-[42vh] w-full object-contain" />
                        : <p className="text-ink-muted p-3 text-body-sm">对照文件读取不到。</p>;
                    })()}
                  </div>
                )}
              </div>
            )}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {candidates.map((candidate) => {
                const candidateSrc = candidate.absolutePath ? mediaFileUrl(candidate.absolutePath, projectRoot) : "";
                return (
                <div key={`${candidate.identityKey}-${candidate.version}-${candidate.candidate}`} className="rounded-md bg-[var(--wb-panel-2)] p-1.5">
                  <button type="button" className="bg-surface-container-low block aspect-video w-full overflow-hidden rounded" onClick={() => onPreview(candidate)} aria-label={`预览候选 v${candidate.version}c${candidate.candidate}`}>
                    {candidateSrc.length > 0 ? <img src={candidateSrc} alt={`候选图 v${candidate.version}c${candidate.candidate}`} className="h-full w-full object-cover" /> : <span className="text-ink-muted grid h-full place-items-center text-label-xs">文件缺失</span>}
                  </button>
                  <div className="mt-1 flex items-center justify-between gap-1">
                    <label className="text-label-xs flex items-center gap-1"><input type="checkbox" aria-label={`对照候选 v${candidate.version}c${candidate.candidate}`} checked={compare === candidate} onChange={(event) => onCompare(event.target.checked ? candidate : null)} />对照</label>
                    {candidate.selected && <span className="text-label-xs">已选用</span>}
                  </div>
                  <Button type="button" variant="outline" size="sm" className="mt-1 h-6 w-full px-2 text-label-xs" onClick={() => onZoom(candidate)}>
                    <ZoomIn aria-hidden size={12} />
                    放大
                  </Button>
                </div>
                );
              })}
            </div>
            {current !== null && (
              <div className="mt-3 flex items-center gap-2">
                <span className="text-ink-muted text-label-xs">v{current.version}c{current.candidate} · {current.reviewStatusLabel}</span>
                <Button size="sm" className="ml-auto" onClick={() => onSelect(current)} disabled={readOnly || !current.fileFound} data-testid="storyboard-select-candidate">选用</Button>
              </div>
            )}
            {(segment.candidateKeyframe !== null || current !== null) && (
              <details className="mt-2 text-label-xs text-ink-muted">
                <summary className="cursor-pointer">技术信息</summary>
                <p className="mt-1 font-mono">
                  {[segment.candidateKeyframe, current?.fileName].filter(Boolean).join(" · ")}
                </p>
              </details>
            )}
          </>
        )}
      </FocusTrapDialog>
    </div>
  );
}

function ReferenceDialog({ projectRoot, state, categories, tokens, onChange, onClose }: {
  projectRoot: string;
  state: { category: StoryboardReferenceCategory["category"] | "all"; item: StoryboardReferenceItem | null };
  categories: StoryboardReferenceCategory[];
  tokens: string[];
  onChange: (next: { category: StoryboardReferenceCategory["category"] | "all"; item: StoryboardReferenceItem | null }) => void;
  onClose: () => void;
}) {
  const items = state.category === "all" ? categories.flatMap((category) => category.items) : categories.find((category) => category.category === state.category)?.items ?? [];
  return (
    <div
      className="wb-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <FocusTrapDialog label="设定参考" onClose={onClose} testId="storyboard-references-dialog"
        className="wave3a-dialog h-fit max-h-[calc(100dvh-60px)] w-[min(94vw,680px)] overflow-y-auto p-4 shadow-xl">
        <div className="mb-2 flex items-center gap-1">
          {state.item !== null && <button type="button" className="icon-btn icon-btn--sm" aria-label="返回参考列表" onClick={() => onChange({ category: state.category, item: null })}><ChevronRight className="rotate-180" size={18} /></button>}
          <h2 className="text-headline-sm">{state.item === null ? "设定参考" : state.item.categoryLabel}</h2>
          <button type="button" aria-label="关闭参考" className="icon-btn icon-btn--sm ml-auto" onClick={onClose}><X size={18} /></button>
        </div>
        {state.item === null ? (
          <>
            <div className="mb-2 flex flex-wrap gap-1">
              {([["all", "全部"], ...categories.map((category) => [category.category, category.label] as const)] as const).map(([value, label]) => (
                <button key={value} type="button" onClick={() => onChange({ category: value, item: null })}
                  className={cn("btn btn-sm", state.category === value ? "btn-primary" : "btn-soft")}>{label}</button>
              ))}
            </div>
            {items.length === 0 ? <p className="text-ink-secondary text-body-sm">暂无参考图</p> : (
              <div className="grid gap-2 sm:grid-cols-3">
                {items.map((item) => {
                  const itemSrc = item.absolutePath ? mediaFileUrl(item.absolutePath, projectRoot) : "";
                  return (
                  <button key={item.identityKey} type="button" onClick={() => onChange({ category: state.category, item })} className="bg-[var(--wb-panel-2)] hover:bg-[var(--wb-hover)] rounded-md p-2 text-left">
                    {itemSrc.length > 0 ? <img src={itemSrc} alt={item.displayName} className="mb-1 aspect-video w-full rounded object-cover" /> : <span className="bg-surface-container-low mb-1 grid aspect-video w-full place-items-center rounded text-label-xs">无缩略图</span>}
                    <span className="block truncate text-body-sm">{item.displayName}</span>
                    <span className="text-ink-muted block text-label-xs">{item.matched ? "本镜引用" : "项目素材"} · v{item.version}c{item.candidate}</span>
                  </button>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <div className="max-w-[420px]">
            {(() => {
              const detailSrc = state.item.absolutePath ? mediaFileUrl(state.item.absolutePath, projectRoot) : "";
              return detailSrc.length > 0
                ? <img src={detailSrc} alt={state.item.displayName} className="mb-2 w-full rounded object-contain" />
                : <p className="text-ink-muted mb-2 text-body-sm">图片缺失</p>;
            })()}
            <p className="text-body-md font-medium">{state.item.displayName}</p>
            <p className="text-ink-muted text-label-xs">{state.item.categoryLabel} · v{state.item.version}c{state.item.candidate}{state.item.matched ? " · 本镜引用" : ""}</p>
            <details className="mt-2">
              <summary className="text-body-sm cursor-pointer">技术与引用详情</summary>
              <p className="text-ink-secondary text-label-xs mt-1">引用原文：{tokens.length > 0 ? tokens.join("、") : "无 @ 引用"}</p>
              {state.item.fileName && <p className="text-ink-muted text-label-xs mt-1 font-mono">文件：{state.item.fileName}</p>}
            </details>
          </div>
        )}
      </FocusTrapDialog>
    </div>
  );
}

function MaterialDialog({ kind, shot, segment, keyframe, documents, onClose }: {
  kind: "script" | "raw" | "image";
  shot: StoryboardShotView;
  segment: SegmentViewModel;
  keyframe: StoryboardSegmentView["keyframes"][number] | null;
  documents: Record<string, string>;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [script, setScript] = useState<{ relPath: string; content: string } | null>(null);
  const [scriptError, setScriptError] = useState<string | null>(null);
  useEffect(() => {
    if (kind !== "script" || shot.script === null) return;
    let cancelled = false;
    desktopClient.projectDocuments("planning")
      .then((view) => {
        if (cancelled) return;
        const found = view.documents.find((document) => document.id === shot.script!.relPath);
        if (found === undefined) setScriptError("无法读取剧本文件");
        else setScript({ relPath: found.id, content: found.content });
      })
      .catch((error: unknown) => { if (!cancelled) setScriptError(error instanceof ApiError ? error.message : String(error)); });
    return () => { cancelled = true; };
  }, [kind, shot.script?.relPath]);
  const prompt = keyframe?.prompt ?? null;
  const promptValue = keyframe?.copyablePrompt ?? prompt;
  const videoPromptPreview =
    (shot as { videoPromptPreview?: string | null }).videoPromptPreview?.trim() ?? "";
  const title = kind === "script" ? "剧本段落" : kind === "raw" ? "分镜原文" : "图片提示词";
  return (
    <div
      className="wb-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <FocusTrapDialog label={title} onClose={onClose} testId="storyboard-material"
        className="wave3a-dialog h-fit max-h-[calc(100dvh-60px)] w-[min(94vw,720px)] overflow-y-auto p-4 shadow-xl">
        <div className="mb-2 flex items-center gap-2">
          <h2 className="text-headline-sm">{title}</h2>
          <button type="button" aria-label={`关闭${title}`} className="icon-btn icon-btn--sm ml-auto" onClick={onClose}><X size={18} /></button>
        </div>
        {kind === "image" && keyframe !== null && (
          <div className="mb-1 flex flex-wrap items-center gap-2 text-ink-muted text-label-xs">
            <span>当前关键帧：{friendlyKeyframeLabel(keyframe.id)}</span>
            <details>
              <summary className="cursor-pointer">技术信息</summary>
              <span className="font-mono">{keyframe.id}</span>
            </details>
          </div>
        )}
        {kind === "script" ? (
          shot.script === null ? <p className="text-ink-secondary text-body-sm">未关联剧本段落</p> : (
            <>
              <details className="text-ink-muted text-label-xs mb-1">
                <summary className="cursor-pointer">剧本来源</summary>
                <p className="mt-1 font-mono">{shot.script.relPath}{shot.script.range === null ? "" : ` · ${shot.script.range}`}</p>
              </details>
              {scriptError !== null ? <p role="alert" className="text-destructive text-body-sm">{scriptError}</p> : script === null ? <p className="text-ink-muted text-body-sm">加载中…</p> : (
                <pre className="bg-[var(--wb-panel-2)] max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md p-3 text-body-sm">{script.content}</pre>
              )}
            </>
          )
        ) : kind === "raw" ? (
          <>
            <pre className="bg-[var(--wb-panel-2)] max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md p-3 font-mono text-body-sm">{documents[segment.relPath] ?? "无法读取原文"}</pre>
            {videoPromptPreview ? (
              <div className="mt-3" data-testid="storyboard-material-video-preview">
                <p className="text-ink-muted text-label-xs mb-1">完整视频提示词预览（只读，自动生成）</p>
                <textarea
                  readOnly
                  aria-label="完整视频提示词预览"
                  value={videoPromptPreview}
                  rows={6}
                  className="field-textarea text-body-sm w-full resize-y p-3 font-mono"
                />
              </div>
            ) : null}
          </>
        ) : prompt === null ? (
          <p className="text-ink-secondary text-body-sm">暂无提示词</p>
        ) : (
          <>
            <textarea readOnly aria-label="完整图片提示词" value={promptValue ?? ""} rows={10}
              className="field-textarea text-body-sm w-full resize-y p-3 font-mono" />
            <div className="mt-2 flex justify-end">
              <Button size="sm" onClick={() => { void navigator.clipboard?.writeText(promptValue ?? "").then(() => setCopied(true)).catch(() => setCopied(false)); }}>
                <Copy size={13} />{copied ? "已复制" : "复制"}
              </Button>
            </div>
          </>
        )}
      </FocusTrapDialog>
    </div>
  );
}

function AddDialog({ state, busy, error, onChange, onCancel, onConfirm }: {
  state: { kind: "scene" | "group" | "shot" | "storyboard"; parentId: string; parentLabel: string; name: string };
  busy: boolean;
  error: string | null;
  onChange: (name: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const kindLabel = state.kind === "scene" ? "场" : state.kind === "group" ? "镜头组" : state.kind === "shot" ? "镜头" : "分镜";
  return (
    <div
      className="wb-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}
    >
      <FocusTrapDialog label={`新增${kindLabel}`} onClose={onCancel} testId="storyboard-add-dialog"
        className="wave3a-dialog h-fit max-h-[calc(100dvh-60px)] w-[min(92vw,420px)] overflow-y-auto p-4 shadow-xl">
        <h2 className="text-headline-sm mb-1">新增{kindLabel}</h2>
        <p className="text-ink-secondary text-body-sm mb-2">目标：{state.parentLabel}</p>
        <label className="block">
          <span className="text-ink-muted text-label-xs">名称</span>
          <input autoFocus value={state.name} onChange={(event) => onChange(event.target.value)} aria-label="新增名称"
            className="field-input mt-1 w-full text-body-md" placeholder={state.kind === "scene" || state.kind === "group" ? "12 字以内" : "名称（可选）"} />
        </label>
        {(state.kind === "scene" || state.kind === "group") && <p className="text-ink-muted text-label-xs mt-1">{Array.from(state.name.trim()).length} / 12 字</p>}
        {error !== null && (
          <p role="alert" data-testid="storyboard-add-error" className="mt-2 rounded border border-[var(--wb-danger)] bg-[var(--wb-danger-wash)] px-2.5 py-1.5 text-label-xs text-[var(--wb-danger)]">
            {error}
          </p>
        )}
        <div className="mt-3 flex justify-end gap-1.5">
          <Button variant="outline" size="sm" onClick={onCancel}>取消</Button>
          <Button size="sm" disabled={busy} onClick={onConfirm}>{busy ? "预览中…" : "预览"}</Button>
        </div>
      </FocusTrapDialog>
    </div>
  );
}

function StructureConfirmDialog({ preview, applying, onCancel, onConfirm }: {
  preview: PreparedStructurePreview;
  applying: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      className="wb-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !applying) onCancel(); }}
    >
      <FocusTrapDialog label="确认新增" onClose={() => { if (!applying) onCancel(); }} testId="storyboard-structure-confirm"
        className="wave3a-dialog h-fit max-h-[calc(100dvh-60px)] w-[min(94vw,520px)] overflow-y-auto p-4 shadow-xl">
        <h2 className="text-headline-sm mb-1">确认新增</h2>
        <p className="text-ink-secondary text-body-sm mb-2">将修改以下文件，写入前自动备份：</p>
        <ul className="bg-[var(--wb-panel-2)] mb-2 max-h-48 overflow-auto rounded-md p-2 font-mono text-label-xs">
          {preview.confirmationScope.map((relPath) => <li key={relPath}>{relPath}</li>)}
        </ul>
        {preview.impact.needsRecheck.length > 0 && <p className="text-ink-secondary text-body-sm mb-2">会影响 {preview.impact.needsRecheck.length} 个分镜</p>}
        <div className="flex justify-end gap-1.5">
          <Button variant="outline" size="sm" onClick={onCancel} disabled={applying}>取消</Button>
          <Button size="sm" onClick={onConfirm} disabled={applying}>{applying ? "写入中…" : "确认"}</Button>
        </div>
      </FocusTrapDialog>
    </div>
  );
}
