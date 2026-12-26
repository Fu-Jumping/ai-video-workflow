import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  ChevronRight,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  ImagePlus,
  MoreHorizontal,
  NotebookText,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Plus,
  Save,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

import { FocusTrapDialog } from "../../components/focus-trap-dialog.js";
import { Button } from "../../components/ui/button.js";
import { MarkdownView } from "../../components/ui/markdown-view.js";
import { useMarkdownRefPulse } from "../../components/ui/ref-pulse.js";
import { UserText } from "../../components/user-text.js";
import type { DocumentLoader, WorkspaceDocument } from "../../components/workspace/document-source.js";
import {
  eventMatchesWorkspacePaths,
  ExternalFilesChangedBanner,
  isFocusInEditableControl,
  useExternalWorkspaceSync,
} from "../../components/workspace/external-files-changed-banner.js";
import { ExternalHandoffButton } from "../../components/workspace/external-handoff-button.js";
import { ApiError, desktopClient } from "../../lib/api-client.js";
import { getDesktopBridge } from "../../lib/desktop.js";
import { clearHotExitStash, readHotExitStash, registerUnsavedSource, saveHotExitStash } from "../../lib/hot-exit-stash.js";
import { hasOpenModalDialog, isImeComposing } from "../../lib/keyboard-guards.js";
import { markdownOutline } from "../../lib/markdown-outline.js";
import { mediaFileUrl } from "../../lib/media-files.js";
import { referencesClient, type ReferenceViewItem } from "../../lib/references-client.js";
import { navigate, registerNavigationGuard } from "../../lib/router.js";
import { useWriteMode } from "../../lib/shell-status.js";
import { normalizeSpeakerName, parseScriptDocument, type ScriptDocument, type ScriptScene } from "../../lib/script-document.js";
import {
  combineSceneHeadingPrefix,
  parseDecisionLogChecklist,
  parseScriptHeaderFields,
  parseStoryCoreFields,
  sha256HexSync,
  splitSceneHeadingPrefix,
  steps13Client,
  type PlanningCreateInput,
  type PlanningImpactResult,
  type PlanningSaveConflictResult,
  type ScriptHeaderFormState,
  type StoryCoreFormState,
} from "../../lib/steps13-client.js";
import { cn } from "../../lib/utils.js";
import { isViewportNarrow, useNarrowViewport } from "../../lib/use-narrow-viewport.js";
import type { StoryboardReviewView } from "../../lib/workbench-contracts.js";
import { getScriptMemory, rememberScriptFile, rememberScriptPanels, rememberScriptPosition, rememberScriptView, scriptPosition, type ScriptViewMode } from "./script-memory.js";

interface Position { top: number; key: string | null; offset: number; anchor: string | null }
interface DirectoryEntry { key: string; label: string; number?: string; level: number; line: number; anchor?: string }
interface PanelState {
  kind: "original" | "sources" | "document";
  trigger: HTMLElement;
  returnFocus?: HTMLElement;
  position: Position;
  anchor?: string;
  documentId?: string;
  title?: string;
  content?: string;
  relPath?: string;
}

interface InlineSceneDraft {
  anchor: string;
  headingLine: number;
  baseContent: string;
  prefix: string;
  titlePart: string;
  body: string;
}

type PlanningStashPayload =
  | { kind: "full"; baseSha256: string; content: string }
  | { kind: "storyCore"; baseSha256: string; draft: StoryCoreFormState }
  | { kind: "header"; baseSha256: string; draft: ScriptHeaderFormState }
  | { kind: "scene"; baseSha256: string; scene: InlineSceneDraft };

const SCRIPT_PATH = /(?:^|\/)剧本\.md$/u;
const KERNEL_PATH = /(?:^|\/)故事内核\.md$/u;
const DECISION_LOG_PATH = /(?:^|\/)00_决策记录\.md$/u;
const SANDBOX_PATH = /(?:^|\/)(?:01_)?自由抽卡(?:对比)?沙盒\.md$/u;
const RESEARCH_PREFIX = "00_前期研究/";
const RESEARCH_FILES = ["00_研究总览.md", "01_资料索引.md", "02_摘录卡片.md", "03_主题归纳.md", "04_创作简报.md"];

const REF_INTENT_LABELS: Record<string, string> = {
  character: "人物",
  outfit: "装束",
  scene_mood: "氛围",
  object_shape: "造型",
  composition: "构图",
  color_style: "色调",
};

function keyForLine(line: number): string { return `line-${line}`; }

function extractMarkdownH1Title(markdown: string): string | null {
  const line = markdown.replace(/\r\n/gu, "\n").split("\n").find((l) => /^#\s+/u.test(l));
  const trimmed = line?.replace(/^#\s+/u, "").trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function extractSceneMarkdownBody(docContent: string, scene: ScriptScene): string {
  const lines = docContent.replace(/\r\n/gu, "\n").split("\n");
  return lines.slice(scene.line, Math.max(scene.line, scene.endLine - 1)).join("\n").trim();
}

function sceneHeadingLabel(docContent: string, scene: ScriptScene): string {
  const lines = docContent.replace(/\r\n/gu, "\n").split("\n");
  const rawHeading = lines[scene.line - 1] ?? `## 第 ${scene.number} 场 ${scene.place}`;
  return rawHeading.replace(/^\s*#{1,6}\s*/u, "").trim();
}

function buildFallbackMergeText(disk: string, incoming: string): string {
  if (disk === incoming) return disk;
  return `${disk.replace(/\n+$/u, "")}\n\n<!-- 请确认下方待合入修改 -->\n\n${incoming.replace(/^\n+/u, "")}`;
}

/** 第 1 步策划与剧本三栏工作台：支持连续阅读、原地逐场编辑、故事内核结构化卡片、直写与三方冲突解决、研究开关及影响分析。 */
export function ScriptWorkspace({ projectRoot, initialDocumentId, documents: injected, warnings: injectedWarnings, researchEnabled, loadDocuments }: {
  projectRoot: string;
  initialDocumentId?: string;
  fallbackView?: ReactNode;
  documents?: readonly WorkspaceDocument[];
  warnings?: readonly string[];
  researchEnabled?: boolean;
  loadDocuments?: DocumentLoader;
}) {
  const memory = getScriptMemory(projectRoot);
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const initialNarrow = isViewportNarrow(920);
  const isFirstMountRef = useRef(true);
  const currentRootRef = useRef(projectRoot);
  currentRootRef.current = projectRoot;
  const loadSeqRef = useRef(0);
  const refSeqRef = useRef(0);

  const [loadedRoot, setLoadedRoot] = useState(projectRoot);
  const [documents, setDocuments] = useState<readonly WorkspaceDocument[]>(injected ?? []);
  const [warnings, setWarnings] = useState<readonly string[]>(injectedWarnings ?? []);
  const [loadedResearchEnabled, setLoadedResearchEnabled] = useState<boolean | undefined>(researchEnabled);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(injected === undefined);
  const [mode, setMode] = useState<ScriptViewMode>(memory.mode);
  const [fileId, setFileId] = useState<string | null>(initialDocumentId ?? memory.fileId);
  const [filesOpen, setFilesOpen] = useState(!initialNarrow && memory.filesOpen);
  const [directoryOpen, setDirectoryOpen] = useState(!initialNarrow && memory.directoryOpen);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [panel, setPanel] = useState<PanelState | null>(null);
  const [storyboard, setStoryboard] = useState<StoryboardReviewView | null>(null);
  const [storyboardDocs, setStoryboardDocs] = useState<readonly WorkspaceDocument[]>([]);
  const [storyboardDocsLoaded, setStoryboardDocsLoaded] = useState(false);
  const [references, setReferences] = useState<ReferenceViewItem[]>([]);
  const [refsOpen, setRefsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [selectedSrcId, setSelectedSrcId] = useState("SRC-0001");
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [importingRef, setImportingRef] = useState(false);

  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState<string | null>(null);
  const [inlineScene, setInlineScene] = useState<InlineSceneDraft | null>(null);
  const [headerEditing, setHeaderEditing] = useState(false);
  const [headerDraft, setHeaderDraft] = useState<ScriptHeaderFormState | null>(null);
  const [storyCoreDraft, setStoryCoreDraft] = useState<StoryCoreFormState | null>(null);

  const [savingDraft, setSavingDraft] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [pendingLeave, setPendingLeave] = useState<{
    isRouter: boolean;
    run: (latestDoc: WorkspaceDocument | null) => void;
  } | null>(null);
  const allowLeaveRef = useRef(false);
  const recoveringStashKeyRef = useRef<string | null>(null);
  const activeEditingSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const fileIdRef = useRef<string | null>(fileId);
  fileIdRef.current = fileId;
  const modeRef = useRef<ScriptViewMode>(mode);
  modeRef.current = mode;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const headerEditingRef = useRef(headerEditing);
  headerEditingRef.current = headerEditing;
  const inlineSceneRef = useRef<InlineSceneDraft | null>(inlineScene);
  inlineSceneRef.current = inlineScene;
  const externalSyncControlRef = useRef<{
    markUnsavedConflict: () => void;
    markFocusedUpdate: () => void;
  } | null>(null);

  const [conflictDialog, setConflictDialog] = useState<(PlanningSaveConflictResult & { mergedText: string }) | null>(null);
  const [resolvingConflict, setResolvingConflict] = useState(false);

  const [createDialog, setCreateDialog] = useState<{
    kind: PlanningCreateInput["kind"];
    title: string;
    setting: string;
    timeOfDay: string;
    summary: string;
    busy: boolean;
    error: string | null;
  } | null>(null);

  const [impactLoading, setImpactLoading] = useState(false);
  const [impactResult, setImpactResult] = useState<PlanningImpactResult | null>(null);
  const [impactOpen, setImpactOpen] = useState(false);
  const [researchBusy, setResearchBusy] = useState(false);

  const mountedRef = useRef(true);
  const savingDraftRef = useRef(false);
  const resolvingConflictRef = useRef(false);
  const togglingResearchRef = useRef(false);
  const creatingRef = useRef(false);
  const analyzingImpactRef = useRef(false);
  const importingRefsRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const panelRef = useRef<PanelState | null>(null);
  panelRef.current = panel;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const readerRef = useRef<HTMLDivElement | null>(null);
  const panelCloseRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreToggleRef = useRef<HTMLButtonElement | null>(null);
  const positionToken = useRef(0);
  const pendingScrollRestoreRef = useRef<{ fileId: string | null; mode: ScriptViewMode; pos: Position | undefined } | null>(null);
  const narrow = useNarrowViewport(920);
  useMarkdownRefPulse({ rootRef, currentStep: "planning" });

  // 切换 projectRoot 时清理旧状态并重置为新项目基准，避免渲染期 setState
  useEffect(() => {
    if (isFirstMountRef.current) {
      isFirstMountRef.current = false;
      return;
    }
    currentRootRef.current = projectRoot;
    loadSeqRef.current += 1;
    refSeqRef.current += 1;
    savingDraftRef.current = false;
    resolvingConflictRef.current = false;
    togglingResearchRef.current = false;
    creatingRef.current = false;
    analyzingImpactRef.current = false;
    importingRefsRef.current = false;
    const nextMem = getScriptMemory(projectRoot);
    const nextNarrow = isViewportNarrow(920);
    setLoadedRoot(projectRoot);
    setDocuments(injected ?? []);
    setWarnings(injectedWarnings ?? []);
    setLoadedResearchEnabled(researchEnabled);
    setLoadError(null);
    setLoading(injected === undefined);
    setMode(nextMem.mode);
    setFileId(initialDocumentId ?? nextMem.fileId);
    setFilesOpen(!nextNarrow && nextMem.filesOpen);
    setDirectoryOpen(!nextNarrow && nextMem.directoryOpen);
    setActiveKey(null);
    setPanel(null);
    setMoreOpen(false);
    setStoryboard(null);
    setStoryboardDocs([]);
    setStoryboardDocsLoaded(false);
    setReferences([]);
    setEditing(false);
    setDraftContent(null);
    setInlineScene(null);
    setHeaderEditing(false);
    setHeaderDraft(null);
    setStoryCoreDraft(null);
    setSaveError(null);
    setSaveNotice(null);
    setPendingLeave(null);
    setConflictDialog(null);
    setCreateDialog(null);
    setImpactResult(null);
    setImpactOpen(false);
    setSavingDraft(false);
    setResolvingConflict(false);
    setImpactLoading(false);
    setResearchBusy(false);
    setImportingRef(false);
    setImportNotice(null);
    setRefsOpen(false);
    setSelectedSrcId("SRC-0001");
    setExpanded(new Set());
    allowLeaveRef.current = false;
    recoveringStashKeyRef.current = null;
    activeEditingSeqRef.current += 1;
    dirtyRef.current = false;
  }, [projectRoot]);

  useEffect(() => {
    if (narrow) {
      setFilesOpen(false);
      setDirectoryOpen(false);
    }
  }, [narrow]);

  const reloadPlanningDocuments = useCallback(async (
    showSpinner: boolean,
    options?: {
      shouldCommit?: (docs: readonly WorkspaceDocument[]) => boolean;
      onCommitted?: (docs: readonly WorkspaceDocument[]) => void;
    },
  ): Promise<readonly WorkspaceDocument[] | null> => {
    if (injected !== undefined) {
      if (options?.shouldCommit && !options.shouldCommit(injected)) {
        return null;
      }
      setDocuments(injected);
      setWarnings(injectedWarnings ?? []);
      setLoadedResearchEnabled(researchEnabled);
      setLoading(false);
      options?.onCommitted?.(injected);
      return injected;
    }
    const seq = ++loadSeqRef.current;
    const reqRoot = projectRoot;
    if (showSpinner) setLoading(true);
    try {
      const loader = loadDocuments ?? ((step: "planning") => desktopClient.projectDocuments(step));
      const result = await loader("planning");
      if (!mountedRef.current || seq !== loadSeqRef.current || currentRootRef.current !== reqRoot) return null;
      const docs = result.documents ?? [];
      if (options?.shouldCommit && !options.shouldCommit(docs)) {
        setLoading(false);
        return null;
      }
      setDocuments(docs);
      setWarnings(result.warnings ?? []);
      setLoadedResearchEnabled(result.researchEnabled);
      setLoadError(null);
      setLoading(false);
      options?.onCommitted?.(docs);
      return docs;
    } catch (reason: unknown) {
      if (!mountedRef.current || seq !== loadSeqRef.current || currentRootRef.current !== reqRoot) return null;
      setLoadError(reason instanceof ApiError ? reason.message : String(reason));
      setLoading(false);
      return null;
    }
  }, [injected, injectedWarnings, loadDocuments, projectRoot, researchEnabled]);

  useEffect(() => {
    void reloadPlanningDocuments(true);
  }, [reloadPlanningDocuments]);

  useEffect(() => {
    const seq = ++refSeqRef.current;
    const reqRoot = projectRoot;
    void referencesClient.list("all").then((res) => {
      if (!mountedRef.current || seq !== refSeqRef.current || currentRootRef.current !== reqRoot) return;
      if (Array.isArray(res?.items)) setReferences(res.items);
    }).catch(() => undefined);
  }, [projectRoot]);

  // 右栏目录的「N 镜」与来源面板共用同一份分镜视图；进页即取一次，失败静默降级
  useEffect(() => {
    let cancelled = false;
    const reqRoot = projectRoot;
    void desktopClient.storyboardReview().then((view) => {
      if (!cancelled && mountedRef.current && currentRootRef.current === reqRoot) setStoryboard(view);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [projectRoot]);

  const scriptDoc = useMemo(() => documents.find((document) => SCRIPT_PATH.test(document.relPath)) ?? documents.find((document) => document.title === "剧本") ?? null, [documents]);
  const kernelDoc = useMemo(() => documents.find((document) => KERNEL_PATH.test(document.relPath)) ?? null, [documents]);
  const decisionLogDoc = useMemo(() => documents.find((document) => DECISION_LOG_PATH.test(document.relPath)) ?? null, [documents]);
  const sandboxDoc = useMemo(() => documents.find((document) => SANDBOX_PATH.test(document.relPath)) ?? null, [documents]);
  const decisionChecklist = useMemo(() => decisionLogDoc ? parseDecisionLogChecklist(decisionLogDoc.content) : null, [decisionLogDoc?.content]);
  const researchDocs = useMemo(() => documents.filter((document) => document.relPath.startsWith(RESEARCH_PREFIX)), [documents]);
  const otherDocs = useMemo(() => documents.filter((document) => document !== scriptDoc && document !== kernelDoc && document !== decisionLogDoc && document !== sandboxDoc && !researchDocs.includes(document)), [decisionLogDoc, documents, kernelDoc, researchDocs, sandboxDoc, scriptDoc]);
  const otherFolders = useMemo(() => groupByFolder(otherDocs), [otherDocs]);
  const missingResearch = useMemo(() => warnings.filter((warning) => warning.startsWith(RESEARCH_PREFIX)).map((warning) => warning.split("：")[0]?.replace(RESEARCH_PREFIX, "") ?? "").filter((name) => RESEARCH_FILES.includes(name)), [warnings]);
  const showResearch = loadedResearchEnabled ?? (researchDocs.length > 0 || missingResearch.length > 0);
  const selected = useMemo(() => documents.find((document) => document.id === fileId) ?? (initialDocumentId === undefined ? scriptDoc ?? documents[0] ?? null : null), [documents, fileId, initialDocumentId, scriptDoc]);
  const parsed: ScriptDocument | null = useMemo(() => selected === null ? null : parseScriptDocument(selected.content), [selected?.content]);
  const castCount = useMemo(() => {
    if (parsed === null) return 0;
    const names = new Set<string>();
    for (const scene of parsed.scenes) {
      for (const paragraph of scene.paragraphs) {
        if (paragraph.kind === "dialogue" && paragraph.speaker) {
          names.add(normalizeSpeakerName(paragraph.speaker) || paragraph.speaker);
        }
      }
    }
    return names.size;
  }, [parsed]);
  const sceneShotCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const scene of storyboard?.scenes ?? []) {
      counts.set(scene.name, (scene.groups ?? []).reduce((acc, group) => acc + (group.shots?.length ?? 0), 0));
    }
    return counts;
  }, [storyboard]);
  const isScriptReview = mode === "review" && selected !== null && scriptDoc !== null && selected.id === scriptDoc.id && (parsed?.scenes.length ?? 0) > 0;
  const isKernelReview = mode === "review" && selected !== null && kernelDoc !== null && selected.id === kernelDoc.id && !editing;
  const kernelBaseline = useMemo(() => (kernelDoc !== null ? parseStoryCoreFields(kernelDoc.content) : null), [kernelDoc?.content]);
  const scriptHeaderBaseline = useMemo(() => (selected !== null ? parseScriptHeaderFields(selected.content, selected.title) : null), [selected?.content, selected?.title]);

  const storyCoreDirty = useMemo(() => {
    if (!isKernelReview || storyCoreDraft === null || kernelBaseline === null) return false;
    return JSON.stringify(storyCoreDraft) !== JSON.stringify(kernelBaseline);
  }, [isKernelReview, storyCoreDraft, kernelBaseline]);

  const headerDirty = useMemo(() => {
    if (!headerEditing || headerDraft === null || scriptHeaderBaseline === null) return false;
    return JSON.stringify(headerDraft) !== JSON.stringify(scriptHeaderBaseline);
  }, [headerEditing, headerDraft, scriptHeaderBaseline]);

  const inlineSceneDirty = useMemo(() => {
    if (inlineScene === null || parsed === null) return false;
    const orig = parsed.scenes.find((s) => s.anchor === inlineScene.anchor);
    if (!orig || selected === null) return false;
    const origParts = splitSceneHeadingPrefix(sceneHeadingLabel(selected.content, orig));
    return (
      inlineScene.titlePart !== origParts.title
      || inlineScene.body !== extractSceneMarkdownBody(selected.content, orig)
    );
  }, [inlineScene, parsed, selected]);

  const fullDocDirty = editing && selected !== null && draftContent !== null && draftContent !== selected.content;
  const dirty = fullDocDirty || storyCoreDirty || headerDirty || inlineSceneDirty;
  dirtyRef.current = dirty;
  const selectedRef = useRef<WorkspaceDocument | null>(selected);
  selectedRef.current = selected;
  const kernelBaselineRef = useRef<StoryCoreFormState | null>(kernelBaseline);
  kernelBaselineRef.current = kernelBaseline;
  const stashKey = selected === null ? null : `planning:${projectRoot}:${selected.relPath}`;

  const availableSrcIds = useMemo(() => {
    const ids = new Set<string>();
    for (const doc of researchDocs) {
      for (const m of doc.content.matchAll(/\b(SRC-\d{4})\b/gu)) {
        ids.add(m[1]!);
      }
    }
    for (const item of references) {
      for (const m of (item.sourceNote ?? "").matchAll(/\b(SRC-\d{4})\b/gu)) {
        ids.add(m[1]!);
      }
    }
    if (ids.size === 0) ids.add("SRC-0001");
    return [...ids].sort();
  }, [researchDocs, references]);

  useEffect(() => {
    if (availableSrcIds.length > 0 && !availableSrcIds.includes(selectedSrcId)) {
      setSelectedSrcId(availableSrcIds[0]!);
    }
  }, [availableSrcIds, selectedSrcId]);

  useEffect(() => {
    if (loadedRoot !== projectRoot) return;
    if (selected === null || stashKey === null) {
      setEditing(false);
      setDraftContent(null);
      setStoryCoreDraft(null);
      setHeaderEditing(false);
      setHeaderDraft(null);
      setInlineScene(null);
      return;
    }
    const baseSha = sha256HexSync(selected.content);
    const recovered = readHotExitStash<string | PlanningStashPayload>(stashKey);
    let nextEditing = false;
    let nextDraftContent: string | null = null;
    let nextHeaderEditing = false;
    let nextHeaderDraft: ScriptHeaderFormState | null = null;
    let nextInlineScene: InlineSceneDraft | null = null;
    let nextStoryCore = KERNEL_PATH.test(selected.relPath) ? parseStoryCoreFields(selected.content) : null;
    let recoveredReviewKind = false;

    if (typeof recovered === "string" && recovered !== selected.content) {
      nextEditing = true;
      nextDraftContent = recovered;
    } else if (recovered !== null && typeof recovered === "object" && "kind" in recovered && recovered.baseSha256 === baseSha) {
      if (recovered.kind === "full" && recovered.content !== selected.content) {
        nextEditing = true;
        nextDraftContent = recovered.content;
      } else if (recovered.kind === "storyCore" && KERNEL_PATH.test(selected.relPath)) {
        nextStoryCore = recovered.draft;
        recoveredReviewKind = true;
      } else if (recovered.kind === "header") {
        nextHeaderEditing = true;
        nextHeaderDraft = recovered.draft;
        recoveredReviewKind = true;
      } else if (recovered.kind === "scene") {
        nextInlineScene = recovered.scene;
        recoveredReviewKind = true;
      }
    }

    recoveringStashKeyRef.current = (nextEditing || recoveredReviewKind) ? stashKey : null;
    setEditing(nextEditing);
    setDraftContent(nextDraftContent);
    setStoryCoreDraft(nextStoryCore);
    setHeaderEditing(nextHeaderEditing);
    setHeaderDraft(nextHeaderDraft);
    setInlineScene(nextInlineScene);
    if (nextEditing) setMode("draft");
    else if (recoveredReviewKind) setMode("review");
    setSaveError(null);
  }, [loadedRoot, projectRoot, selected?.id, selected?.relPath, stashKey]);

  useEffect(() => {
    if (loadedRoot !== projectRoot) return;
    if (selected === null || stashKey === null) return;
    const baseSha256 = sha256HexSync(selected.content);
    if (fullDocDirty && draftContent !== null) {
      recoveringStashKeyRef.current = null;
      saveHotExitStash(stashKey, { kind: "full", baseSha256, content: draftContent } satisfies PlanningStashPayload);
    } else if (storyCoreDirty && storyCoreDraft !== null) {
      recoveringStashKeyRef.current = null;
      saveHotExitStash(stashKey, { kind: "storyCore", baseSha256, draft: storyCoreDraft } satisfies PlanningStashPayload);
    } else if (inlineSceneDirty && inlineScene !== null) {
      recoveringStashKeyRef.current = null;
      saveHotExitStash(stashKey, { kind: "scene", baseSha256, scene: inlineScene } satisfies PlanningStashPayload);
    } else if (headerDirty && headerDraft !== null) {
      recoveringStashKeyRef.current = null;
      saveHotExitStash(stashKey, { kind: "header", baseSha256, draft: headerDraft } satisfies PlanningStashPayload);
    } else if (recoveringStashKeyRef.current === stashKey) {
      recoveringStashKeyRef.current = null;
    } else {
      clearHotExitStash(stashKey);
    }
  }, [
    selected?.content,
    stashKey,
    fullDocDirty,
    draftContent,
    storyCoreDirty,
    storyCoreDraft,
    inlineSceneDirty,
    inlineScene,
    headerDirty,
    headerDraft,
    loadedRoot,
    projectRoot,
  ]);

  useEffect(() => {
    if (!dirty) {
      allowLeaveRef.current = false;
      return;
    }
    const unregisterUnsaved = registerUnsavedSource(`step-planning:${projectRoot}`);
    const unregisterGuard = registerNavigationGuard((proceed) => {
      if (allowLeaveRef.current) {
        allowLeaveRef.current = false;
        proceed();
        return;
      }
      setPendingLeave({ isRouter: true, run: () => proceed() });
    });
    return () => {
      unregisterUnsaved();
      unregisterGuard();
    };
  }, [dirty, projectRoot]);

  useEffect(() => {
    if (loadedRoot !== projectRoot) return;
    const id = selected?.id ?? null;
    if (id !== null && id !== fileId) {
      setFileId((curr) => (curr !== null && documents.some((doc) => doc.id === curr) ? curr : id));
    }
    if (id !== null) rememberScriptFile(projectRoot, id);
  }, [documents, selected?.id, fileId, loadedRoot, projectRoot]);

  useEffect(() => {
    setExpanded(new Set(parsed?.scenes.map((scene) => scene.anchor) ?? []));
  }, [selected?.id, parsed?.scenes.map((scene) => scene.anchor).join(",")]);

  const entries: DirectoryEntry[] = useMemo(() => {
    if (isScriptReview && parsed !== null) return parsed.scenes.map((scene) => ({ key: scene.anchor, label: scene.place, number: scene.number, level: 3, line: scene.line, anchor: scene.anchor }));
    if (selected === null) return [];
    return markdownOutline(selected.content).map((heading) => ({ key: keyForLine(heading.line), label: heading.text, level: heading.level, line: heading.line }));
  }, [isScriptReview, parsed, selected]);

  const capture = useCallback((): Position => {
    const element = readerRef.current;
    if (element === null) return { top: 0, key: null, offset: 0, anchor: null };
    const top = element.getBoundingClientRect().top;
    const blocks = Array.from(element.querySelectorAll<HTMLElement>("[data-read-key], [data-document-line]"));
    const index = blocks.findIndex((block) => block.getBoundingClientRect().bottom > top + 4);
    const block = index >= 0 ? blocks[index]! : null;
    const key = block?.dataset.readKey ?? (block?.dataset.documentLine ? keyForLine(Number(block.dataset.documentLine)) : null);
    return { top: element.scrollTop, key, offset: block === null || block === undefined ? 0 : block.getBoundingClientRect().top - top, anchor: activeKey };
  }, [activeKey]);

  const applyPosition = useCallback((position: Position | undefined): void => {
    const element = readerRef.current;
    if (element === null) return;
    if (position === undefined || position.top === 0) { element.scrollTop = 0; return; }
    let target: HTMLElement | null = null;
    if (position.key !== null) {
      const line = position.key.replace("line-", "");
      target = element.querySelector<HTMLElement>(`[data-read-key="${position.key}"], [data-document-line="${line}"]`) ?? null;
    }
    if (target === null && position.anchor !== null) {
      const byAnchor = element.querySelector<HTMLElement>(`[data-scene-anchor="${position.anchor}"]`);
      const line = byAnchor?.getAttribute("data-document-line");
      target = byAnchor ?? (line ? element.querySelector<HTMLElement>(`[data-document-line="${line}"]`) : null);
    }
    if (target !== null) {
      const top = element.getBoundingClientRect().top;
      element.scrollTop = Math.max(0, element.scrollTop + target.getBoundingClientRect().top - top - Math.max(0, position.offset));
    } else {
      element.scrollTop = position.top;
    }
  }, []);

  const restore = useCallback((position: Position | undefined): void => {
    const element = readerRef.current;
    const token = ++positionToken.current;
    let needsExpand = false;
    if (position?.key !== undefined && position.key !== null) {
      const line = position.key.replace("line-", "");
      const node = element?.querySelector<HTMLElement>(`[data-read-key="${position.key}"], [data-document-line="${line}"]`);
      const hidden = node?.closest<HTMLElement>("[data-scene-body][hidden]");
      if (hidden?.dataset.sceneBody !== undefined) {
        needsExpand = true;
        setExpanded((previous) => new Set(previous).add(hidden.dataset.sceneBody!));
      }
    }
    const run = (): void => { if (token === positionToken.current) applyPosition(position); };
    if (needsExpand) requestAnimationFrame(() => requestAnimationFrame(run));
    else run();
    const animations = element === null || typeof element.getAnimations !== "function"
      ? []
      : [...element.getAnimations(), ...Array.from(element.children).flatMap((child) => Array.from(child.getAnimations()))];
    if (animations.length > 0) void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => { if (token === positionToken.current) applyPosition(position); });
  }, [applyPosition]);

  const syncActive = useCallback((): void => {
    const element = readerRef.current;
    if (element === null) return;
    const threshold = element.getBoundingClientRect().top + 24;
    const headings = Array.from(element.querySelectorAll<HTMLElement>("[data-scene-anchor], h1[data-document-line], h2[data-document-line], h3[data-document-line]"));
    let current: string | null = null;
    for (const heading of headings) {
      if (heading.getBoundingClientRect().top > threshold) break;
      current = heading.dataset.sceneAnchor ?? (heading.dataset.documentLine ? keyForLine(Number(heading.dataset.documentLine)) : null);
    }
    setActiveKey(current ?? headings[0]?.dataset.sceneAnchor ?? (headings[0]?.dataset.documentLine ? keyForLine(Number(headings[0].dataset.documentLine)) : null));
  }, []);

  useEffect(() => {
    if (activeKey !== null && entries.some((entry) => entry.key === activeKey)) return;
    const first = entries[0];
    if (first !== undefined) setActiveKey(first.key);
    else if (activeKey !== null) setActiveKey(null);
  }, [entries, activeKey]);

  const userMoved = (): void => { positionToken.current += 1; };

  const runGuardedSwitch = (action: (latestDoc: WorkspaceDocument | null) => void): void => {
    if (dirty) {
      setPendingLeave({ isRouter: false, run: action });
      return;
    }
    action(selected);
  };

  useLayoutEffect(() => {
    const pending = pendingScrollRestoreRef.current;
    if (pending === null) return;
    if (pending.fileId !== fileId || pending.mode !== mode) return;
    pendingScrollRestoreRef.current = null;
    restore(pending.pos);
    if (pending.pos !== undefined && pending.pos.top > 0) {
      requestAnimationFrame(() => {
        if (readerRef.current && readerRef.current.scrollTop > 0) syncActive();
      });
    }
  }, [fileId, mode, restore, syncActive]);

  const changeFile = (id: string): void => {
    if (id === fileId) { if (narrow) setFilesOpen(false); return; }
    runGuardedSwitch(() => {
      const position = capture();
      closePanel(false);
      if (fileId !== null && selected !== null) rememberScriptPosition(projectRoot, fileId, mode, position);
      const next = documents.find((document) => document.id === id);
      positionToken.current += 1;
      const savedPos = scriptPosition(projectRoot, id, mode);
      pendingScrollRestoreRef.current = { fileId: id, mode, pos: savedPos };
      setFileId(id);
      setActiveKey(null);
      if (next !== null && next !== undefined) rememberScriptFile(projectRoot, id);
      if (narrow) setFilesOpen(false);
    });
  };

  const changeMode = (next: ScriptViewMode): void => {
    if (next === mode) {
      // 草稿段再次点击 = 退出草稿；有未保存改动时走统一离开守卫
      if (next === "draft") runGuardedSwitch(() => exitDraft());
      return;
    }
    if (next === "draft" && isReadOnly) return;
    runGuardedSwitch((latestDoc) => {
      const position = capture();
      closePanel(false);
      if (fileId !== null) rememberScriptPosition(projectRoot, fileId, mode, position);
      setActiveKey(null);
      positionToken.current += 1;
      const savedPos = fileId === null ? undefined : scriptPosition(projectRoot, fileId, next);
      pendingScrollRestoreRef.current = { fileId, mode: next, pos: savedPos };
      if (next === "draft") {
        const target = latestDoc ?? selected;
        if (target === null) return;
        setInlineScene(null);
        setHeaderEditing(false);
        setHeaderDraft(null);
        setDraftContent(target.content);
        setEditing(true);
        setMode("draft");
        rememberScriptView(projectRoot, "review");
      } else {
        setEditing(false);
        setDraftContent(null);
        setMode(next);
        rememberScriptView(projectRoot, next);
      }
    });
  };

  const jump = (entry: DirectoryEntry): void => {
    closePanel(false);
    setActiveKey(entry.key);
    if (entry.anchor !== undefined) setExpanded((previous) => new Set(previous).add(entry.anchor!));
    if (narrow) setDirectoryOpen(false);
    positionToken.current += 1;
    requestAnimationFrame(() => {
      const element = readerRef.current;
      if (element === null) return;
      const target = entry.anchor !== undefined
        ? element.querySelector<HTMLElement>(`[data-scene-anchor="${entry.anchor}"]`)
        : element.querySelector<HTMLElement>(`[data-document-line="${entry.line}"]`);
      if (target === null || target === undefined) return;
      element.scrollTop = Math.max(0, element.scrollTop + target.getBoundingClientRect().top - element.getBoundingClientRect().top - 18);
      target.setAttribute("tabindex", "-1");
      (target as HTMLElement).focus({ preventScroll: true });
      syncActive();
    });
  };

  const toggleFiles = (open: boolean): void => {
    closePanel(false);
    setFilesOpen(open);
    if (narrow && open) setDirectoryOpen(false);
    rememberScriptPanels(projectRoot, open, directoryOpen);
  };

  const toggleDirectory = (open: boolean): void => {
    closePanel(false);
    positionToken.current += 1;
    const position = capture();
    setDirectoryOpen(open);
    if (narrow && open) setFilesOpen(false);
    rememberScriptPanels(projectRoot, filesOpen, open);
    restore(position);
    if (open && narrow) requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-directory-entry][aria-current]")?.focus({ preventScroll: true }));
  };

  const closePanel = (restoreFocus = true): void => {
    const current = panelRef.current;
    if (current === null) return;
    panelRef.current = null;
    setPanel(null);
    restore(current.position);
    if (restoreFocus) {
      const target = current.returnFocus ?? current.trigger;
      requestAnimationFrame(() => target.focus({ preventScroll: true }));
    }
  };

  const openPanel = (trigger: HTMLElement, kind: PanelState["kind"], anchor?: string, returnFocus?: HTMLElement): void => {
    if (panelRef.current?.trigger === trigger) { closePanel(); return; }
    const position = capture();
    panelRef.current?.trigger.setAttribute("aria-expanded", "false");
    if (narrow) { setFilesOpen(false); setDirectoryOpen(false); }
    const next: PanelState = {
      kind,
      trigger,
      ...(returnFocus ? { returnFocus } : {}),
      position,
      anchor: anchor ?? activeKey ?? undefined,
    };
    panelRef.current = next;
    setPanel(next);
    requestAnimationFrame(() => panelCloseRef.current?.focus({ preventScroll: true }));
  };

  useEffect(() => {
    if (panel?.kind !== "sources" || storyboardDocsLoaded) return;
    let cancelled = false;
    const reqRoot = projectRoot;
    void Promise.all([
      storyboard !== null ? Promise.resolve(storyboard) : desktopClient.storyboardReview(),
      desktopClient.projectDocuments("storyboard"),
    ]).then(([view, docs]) => {
      if (cancelled || currentRootRef.current !== reqRoot) return;
      setStoryboard(view);
      setStoryboardDocs(docs.documents ?? []);
      setStoryboardDocsLoaded(true);
    }).catch(() => {
      if (!cancelled && currentRootRef.current === reqRoot) {
        setStoryboardDocs([]);
      }
    });
    return () => { cancelled = true; };
  }, [panel?.kind, storyboard, storyboardDocsLoaded, projectRoot]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (moreMenuRef.current !== null && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [moreOpen]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event) || hasOpenModalDialog()) return;
      // 模态弹窗打开时由 FocusTrapDialog 优先独占处理 Escape，避免同时关掉底部抽屉或面板
      if (conflictDialog !== null || createDialog !== null || impactOpen || pendingLeave !== null) return;
      if (moreOpen) { setMoreOpen(false); return; }
      if (panel !== null) { closePanel(); return; }
      if (directoryOpen) { toggleDirectory(false); return; }
      if (filesOpen && narrow) toggleFiles(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [conflictDialog, createDialog, impactOpen, pendingLeave, moreOpen, panel, directoryOpen, filesOpen, narrow]);

  const currentScene = useMemo<ScriptScene | null>(() => {
    if (!isScriptReview || parsed === null) return null;
    if (activeKey !== null && parsed.scenes.some((scene) => scene.anchor === activeKey)) return parsed.scenes.find((scene) => scene.anchor === activeKey) ?? null;
    const activeLine = Number(activeKey?.replace("line-", "") ?? NaN);
    return Number.isFinite(activeLine) ? parsed.scenes.filter((scene) => scene.line <= activeLine).at(-1) ?? null : parsed.scenes[0] ?? null;
  }, [activeKey, isScriptReview, parsed]);

  const openSourceDocument = (documentId: string): void => {
    const source = documents.find((document) => document.id === documentId || document.relPath === documentId)
      ?? storyboardDocs.find((document) => document.id === documentId || document.relPath === documentId);
    if (source === undefined) return;
    setPanel((current) => current === null ? null : { ...current, kind: "document", documentId: source.id, title: source.title, content: source.content, relPath: source.relPath });
    requestAnimationFrame(() => panelCloseRef.current?.focus({ preventScroll: true }));
  };

  const sourceLinks = useMemo(() => {
    const links: Array<{ id: string; label: string; detail: string }> = [];
    if (kernelDoc !== null) links.push({ id: kernelDoc.id, label: "故事内核", detail: kernelDoc.relPath });
    const brief = researchDocs.find((document) => /04_创作简报\.md$/u.test(document.relPath));
    if (brief !== undefined) links.push({ id: brief.id, label: "前期研究 · 创作简报", detail: brief.relPath });
    if (currentScene !== null && selected !== null) {
      for (const document of otherDocs) {
        if (document.content.includes(currentScene.title)) links.push({ id: document.id, label: `${document.title}（明确引用）`, detail: document.relPath });
      }
      const shots = (storyboard?.scenes ?? []).flatMap((scene) => (scene.groups ?? []).flatMap((group) => group.shots ?? []));
      for (const shot of shots) {
        const reference = shot.script;
        if (reference === null || reference === undefined) continue;
        if (reference.relPath !== selected.relPath) continue;
        const range = (reference.range ?? "").match(/(\d+)\s*[-~—到]\s*(\d+)/u);
        if (range === null) continue;
        const from = Number(range[1]); const to = Number(range[2]);
        if (from < currentScene.endLine && to >= currentScene.line) links.push({ id: shot.summaryRelPath, label: `下游分镜 · ${shot.name}`, detail: `${reference.range}` });
      }
    }
    const ambiguous = currentScene !== null && selected !== null && ((storyboard?.scenes ?? []).flatMap((scene) => (scene.groups ?? []).flatMap((group) => group.shots ?? [])).some((shot) => shot.script !== null && shot.script !== undefined && shot.script.relPath !== selected.relPath && shot.script.relPath.endsWith("剧本.md")) ?? false);
    const specific = links.some((link) => link.label.includes("下游分镜") || link.label.includes("明确引用"));
    return { links, ambiguous: Boolean(ambiguous), specific };
  }, [kernelDoc, researchDocs, otherDocs, currentScene, selected, storyboard]);

  const panelScene = panel?.anchor === undefined ? null : parsed?.scenes.find((scene) => scene.anchor === panel.anchor) ?? null;
  const originalText = panelScene !== null && selected !== null
    ? selected.content.split(/\r?\n/u).slice(panelScene.line - 1, panelScene.endLine - 1).join("\n")
    : "";

  const clearEditingState = useCallback((): void => {
    setEditing(false);
    setDraftContent(null);
    setInlineScene(null);
    setHeaderEditing(false);
    setHeaderDraft(null);
    if (stashKey !== null) clearHotExitStash(stashKey);
  }, [stashKey]);

  const resolveSelectedDocFromList = useCallback(
    (docs: readonly WorkspaceDocument[]): WorkspaceDocument | null => {
      const nextScriptDoc =
        docs.find((document) => SCRIPT_PATH.test(document.relPath))
        ?? docs.find((document) => document.title === "剧本")
        ?? null;
      return (
        docs.find((document) => document.id === fileIdRef.current)
        ?? (initialDocumentId === undefined ? nextScriptDoc ?? docs[0] ?? null : null)
      );
    },
    [initialDocumentId],
  );

  const syncCleanEditorsWithDocument = useCallback((nextSelected: WorkspaceDocument | null): void => {
    if (nextSelected === null) {
      setStoryCoreDraft(null);
      setEditing(false);
      setDraftContent(null);
      setHeaderEditing(false);
      setHeaderDraft(null);
      setInlineScene(null);
      return;
    }
    setStoryCoreDraft(KERNEL_PATH.test(nextSelected.relPath) ? parseStoryCoreFields(nextSelected.content) : null);
    if (editingRef.current) {
      setDraftContent(nextSelected.content);
    }
    if (headerEditingRef.current) {
      const freshParsed = parseScriptDocument(nextSelected.content);
      setHeaderDraft(parseScriptHeaderFields(nextSelected.content, freshParsed.title || nextSelected.title));
    }
    const curInline = inlineSceneRef.current;
    if (curInline !== null) {
      const freshParsed = parseScriptDocument(nextSelected.content);
      const freshScene = freshParsed.scenes.find((s) => s.anchor === curInline.anchor) ?? null;
      if (freshScene === null) {
        setInlineScene(null);
      } else {
        const parts = splitSceneHeadingPrefix(sceneHeadingLabel(nextSelected.content, freshScene));
        setInlineScene({
          anchor: freshScene.anchor,
          headingLine: freshScene.line,
          baseContent: nextSelected.content,
          prefix: parts.prefix,
          titlePart: parts.title,
          body: extractSceneMarkdownBody(nextSelected.content, freshScene),
        });
      }
    }
  }, []);

  const externalSync = useExternalWorkspaceSync({
    projectRoot,
    isDirty: () => dirtyRef.current,
    isBusy: () => savingDraft || loading,
    matchesEvent: (event) =>
      eventMatchesWorkspacePaths(event, {
        categories: ["config"],
        relPathPrefixes: ["00_前期研究/", "01_概念策划/"],
      }),
    onSilentRefresh: async () => {
      if (injected !== undefined) return;
      const editSeqAtStart = activeEditingSeqRef.current;
      await reloadPlanningDocuments(false, {
        shouldCommit: () => {
          if (dirtyRef.current || activeEditingSeqRef.current !== editSeqAtStart) {
            externalSyncControlRef.current?.markUnsavedConflict();
            return false;
          }
          if (isFocusInEditableControl()) {
            externalSyncControlRef.current?.markFocusedUpdate();
            return false;
          }
          return true;
        },
        onCommitted: (docs) => {
          const nextSelected = resolveSelectedDocFromList(docs);
          syncCleanEditorsWithDocument(nextSelected);
        },
      });
    },
    onDiscardAndReload: async () => {
      clearEditingState();
      if (modeRef.current === "draft") {
        setMode("review");
        rememberScriptView(projectRoot, "review");
      }
      dirtyRef.current = false;
      activeEditingSeqRef.current += 1;
      const currentSelected = selectedRef.current;
      if (currentSelected !== null && KERNEL_PATH.test(currentSelected.relPath)) {
        setStoryCoreDraft(kernelBaselineRef.current ?? parseStoryCoreFields(currentSelected.content));
      } else {
        setStoryCoreDraft(null);
      }
      if (injected === undefined) {
        await reloadPlanningDocuments(false, {
          onCommitted: (docs) => {
            const nextSelected = resolveSelectedDocFromList(docs);
            if (nextSelected !== null) {
              clearHotExitStash(`planning:${projectRoot}:${nextSelected.relPath}`);
            }
            setEditing(false);
            setDraftContent(null);
            setHeaderEditing(false);
            setHeaderDraft(null);
            setInlineScene(null);
            setStoryCoreDraft(
              nextSelected !== null && KERNEL_PATH.test(nextSelected.relPath)
                ? parseStoryCoreFields(nextSelected.content)
                : null,
            );
          },
        });
      }
    },
  });
  externalSyncControlRef.current = {
    markUnsavedConflict: externalSync.markUnsavedConflict,
    markFocusedUpdate: externalSync.markFocusedUpdate,
  };

  const exitDraft = (): void => {
    clearEditingState();
    setMode("review");
    rememberScriptView(projectRoot, "review");
  };

  const saveCurrentDraft = async (): Promise<{ ok: boolean; latestDoc: WorkspaceDocument | null }> => {
    if (isReadOnly) {
      setSaveError("只读模式，不可修改");
      return { ok: false, latestDoc: null };
    }
    if (savingDraftRef.current) return { ok: false, latestDoc: null };
    if (selected === null || !dirty) return { ok: true, latestDoc: selected };
    const reqRoot = projectRoot;
    const editSeqAtStart = activeEditingSeqRef.current;
    savingDraftRef.current = true;
    setSavingDraft(true);
    setSaveError(null);
    setSaveNotice(null);
    try {
      const baseSha256 = sha256HexSync(selected.content);
      const result = await steps13Client.savePlanning(
        fullDocDirty && draftContent !== null
          ? { relPath: selected.relPath, baseSha256, baseContent: selected.content, content: draftContent }
          : storyCoreDirty && storyCoreDraft !== null
            ? { relPath: selected.relPath, baseSha256, baseContent: selected.content, storyCore: storyCoreDraft }
            : inlineSceneDirty && inlineScene !== null
              ? {
                  relPath: selected.relPath,
                  baseSha256,
                  baseContent: selected.content,
                  sceneEdit: {
                    headingLine: inlineScene.headingLine,
                    nextHeading: combineSceneHeadingPrefix(inlineScene.prefix, inlineScene.titlePart),
                    nextBody: inlineScene.body,
                  },
                }
              : {
                  relPath: selected.relPath,
                  baseSha256,
                  baseContent: selected.content,
                  scriptHeader: headerDraft ?? {},
                },
      );
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return { ok: false, latestDoc: null };

      if (result.status === "conflict") {
        setSaveError(null);
        setConflictDialog({
          ...result,
          mergedText: buildFallbackMergeText(result.diskContent, result.incomingContent),
        });
        return { ok: false, latestDoc: null };
      }

      const nextTitle = extractMarkdownH1Title(result.content) ?? selected.title;
      const updatedDoc: WorkspaceDocument = { ...selected, content: result.content, title: nextTitle };
      setDocuments((prev) => prev.map((doc) => (doc.relPath === selected.relPath ? updatedDoc : doc)));
      const hasConcurrentEdit = activeEditingSeqRef.current !== editSeqAtStart;
      if (!hasConcurrentEdit) {
        clearEditingState();
        if (mode === "draft") { setMode("review"); rememberScriptView(projectRoot, "review"); }
        if (KERNEL_PATH.test(selected.relPath)) {
          setStoryCoreDraft(parseStoryCoreFields(result.content));
        }
      }
      setSaveNotice(`已保存「${nextTitle}」`);
      return { ok: !hasConcurrentEdit, latestDoc: updatedDoc };
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return { ok: false, latestDoc: null };
      setSaveError(error instanceof Error ? error.message : String(error));
      return { ok: false, latestDoc: null };
    } finally {
      if (currentRootRef.current === reqRoot) {
        savingDraftRef.current = false;
        if (mountedRef.current) setSavingDraft(false);
      }
    }
  };

  const handleResolveConflict = async (strategy: "keep-disk" | "overwrite" | "merge"): Promise<void> => {
    if (isReadOnly || conflictDialog === null || resolvingConflictRef.current) return;
    const reqRoot = projectRoot;
    resolvingConflictRef.current = true;
    setResolvingConflict(true);
    setSaveError(null);
    try {
      const resolved = await steps13Client.resolvePlanningConflict({
        relPath: conflictDialog.relPath,
        strategy,
        expectedDiskSha256: conflictDialog.diskSha256,
        ...(strategy === "overwrite"
          ? { content: conflictDialog.incomingContent }
          : strategy === "merge"
            ? { content: conflictDialog.mergedText }
            : {}),
      });
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      const currentTarget = documents.find((doc) => doc.relPath === resolved.relPath) ?? (selected?.relPath === resolved.relPath ? selected : null);
      const nextTitle = extractMarkdownH1Title(resolved.content) ?? currentTarget?.title ?? resolved.relPath;
      const updatedDoc: WorkspaceDocument = currentTarget !== null
        ? { ...currentTarget, content: resolved.content, title: nextTitle }
        : { id: resolved.relPath, title: nextTitle, relPath: resolved.relPath, content: resolved.content };
      setDocuments((prev) => prev.map((doc) => (
        doc.relPath === resolved.relPath
          ? { ...doc, content: resolved.content, title: extractMarkdownH1Title(resolved.content) ?? doc.title }
          : doc
      )));
      clearEditingState();
      if (mode === "draft") { setMode("review"); rememberScriptView(projectRoot, "review"); }
      if (KERNEL_PATH.test(resolved.relPath)) {
        setStoryCoreDraft(parseStoryCoreFields(resolved.content));
      }
      setConflictDialog(null);
      setSaveError(null);
      setSaveNotice(strategy === "keep-disk" ? "已用磁盘最新版" : "已保存");
      if (pendingLeave !== null) {
        const pending = pendingLeave;
        setPendingLeave(null);
        if (pending.isRouter) allowLeaveRef.current = true;
        pending.run(updatedDoc);
      }
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      if (currentRootRef.current === reqRoot) {
        resolvingConflictRef.current = false;
        if (mountedRef.current) setResolvingConflict(false);
      }
    }
  };

  const handleToggleResearch = async (): Promise<void> => {
    if (isReadOnly || togglingResearchRef.current) return;
    const reqRoot = projectRoot;
    togglingResearchRef.current = true;
    setResearchBusy(true);
    setSaveError(null);
    try {
      const next = !showResearch;
      const res = await steps13Client.toggleResearch(next);
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      setLoadedResearchEnabled(res.researchEnabled);
      if (injected === undefined) await reloadPlanningDocuments(false);
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      setSaveNotice(res.researchEnabled ? "已开启前期研究" : "已关闭前期研究");
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      if (currentRootRef.current === reqRoot) {
        togglingResearchRef.current = false;
        if (mountedRef.current) setResearchBusy(false);
      }
    }
  };

  const openCreateDialog = (kind: PlanningCreateInput["kind"]): void => {
    if (isReadOnly) return;
    runGuardedSwitch(() => {
      setCreateDialog({ kind, title: "", setting: "", timeOfDay: "", summary: "", busy: false, error: null });
    });
  };

  const handleCreateSubmit = async (): Promise<void> => {
    if (isReadOnly || createDialog === null || creatingRef.current) return;
    if (createDialog.title.trim().length === 0) {
      setCreateDialog((prev) => (prev ? { ...prev, error: "请填写名称" } : null));
      return;
    }
    const reqRoot = projectRoot;
    creatingRef.current = true;
    setCreateDialog((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      const created = await steps13Client.createPlanningItem({
        kind: createDialog.kind,
        title: createDialog.title.trim(),
        ...(createDialog.setting.trim() ? { setting: createDialog.setting.trim() } : {}),
        ...(createDialog.timeOfDay.trim() ? { timeOfDay: createDialog.timeOfDay.trim() } : {}),
        ...(createDialog.summary.trim() ? { summary: createDialog.summary.trim() } : {}),
      });
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      setCreateDialog(null);
      clearEditingState();
      if (mode === "draft") { setMode("review"); rememberScriptView(projectRoot, "review"); }
      clearHotExitStash(`planning:${projectRoot}:${created.relPath}`);
      if (created.kind === "scene") {
        const existingDoc = documents.find((d) => d.relPath === created.relPath);
        const nextTitle = extractMarkdownH1Title(created.content) ?? existingDoc?.title ?? "剧本";
        setDocuments((prev) => {
          const exists = prev.some((d) => d.relPath === created.relPath);
          if (exists) {
            return prev.map((d) => (d.relPath === created.relPath ? { ...d, title: extractMarkdownH1Title(created.content) ?? d.title, content: created.content } : d));
          }
          return [...prev, { id: created.relPath, title: nextTitle, relPath: created.relPath, content: created.content }];
        });
        setFileId(existingDoc?.id ?? created.relPath);
      } else if (injected === undefined) {
        const reloaded = await reloadPlanningDocuments(false);
        if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
        const hit = reloaded?.find((d) => d.relPath === created.relPath);
        if (hit) setFileId(hit.id);
      } else {
        const existingDoc = documents.find((d) => d.relPath === created.relPath);
        const nextTitle = extractMarkdownH1Title(created.content) ?? created.title;
        setDocuments((prev) => {
          const exists = prev.some((d) => d.relPath === created.relPath);
          if (exists) {
            return prev.map((d) => (d.relPath === created.relPath ? { ...d, title: nextTitle, content: created.content } : d));
          }
          return [...prev, { id: created.relPath, title: nextTitle, relPath: created.relPath, content: created.content }];
        });
        setFileId(existingDoc?.id ?? created.relPath);
      }
      setSaveNotice(
        created.kind === "scene" && created.sceneNumber !== undefined
          ? `已新增第 ${created.sceneNumber} 场「${created.title}」`
          : `已新建「${created.title}」`,
      );
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      setCreateDialog((prev) => (prev ? { ...prev, busy: false, error: error instanceof Error ? error.message : String(error) } : null));
    } finally {
      if (currentRootRef.current === reqRoot) {
        creatingRef.current = false;
      }
    }
  };

  const handleAnalyzeImpact = async (): Promise<void> => {
    if (selected === null || analyzingImpactRef.current) return;
    const reqRoot = projectRoot;
    analyzingImpactRef.current = true;
    setImpactLoading(true);
    setSaveError(null);
    try {
      const impactScene = inlineScene !== null
        ? (parsed?.scenes.find((s) => s.anchor === inlineScene.anchor) ?? currentScene)
        : !fullDocDirty && !headerDirty && !storyCoreDirty
          ? currentScene
          : null;
      const res = await steps13Client.analyzeImpact({
        relPath: selected.relPath,
        ...(impactScene !== null
          ? {
              sceneNumber: Number(impactScene.number),
              sceneTitle: impactScene.place,
              sceneLineRange: { startLine: impactScene.line, endLine: impactScene.endLine },
            }
          : {}),
        ...(fullDocDirty && draftContent !== null
          ? { candidateContent: draftContent }
          : storyCoreDirty && storyCoreDraft !== null
            ? { storyCore: storyCoreDraft }
            : inlineSceneDirty && inlineScene !== null
              ? {
                  sceneEdit: {
                    headingLine: inlineScene.headingLine,
                    nextHeading: combineSceneHeadingPrefix(inlineScene.prefix, inlineScene.titlePart),
                    nextBody: inlineScene.body,
                  },
                }
              : headerDirty && headerDraft !== null
                ? { scriptHeader: headerDraft }
                : {}),
      });
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      setImpactResult(res);
      setImpactOpen(true);
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      if (currentRootRef.current === reqRoot) {
        analyzingImpactRef.current = false;
        if (mountedRef.current) setImpactLoading(false);
      }
    }
  };

  const handleImportReferences = async (): Promise<void> => {
    if (isReadOnly || importingRefsRef.current) return;
    const reqRoot = projectRoot;
    importingRefsRef.current = true;
    setImportingRef(true);
    setImportNotice(null);
    const importedItems: ReferenceViewItem[] = [];
    try {
      const files = await getDesktopBridge().selectFiles({
        title: "选择前期研究外部参考图",
        multiple: true,
        filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
      });
      if (!mountedRef.current || currentRootRef.current !== reqRoot || files.length === 0) return;
      const srcTag = selectedSrcId.trim() || "SRC-0001";
      for (const filePath of files) {
        const res = await referencesClient.importAsset({
          sourceFilePath: filePath,
          origin: "external",
          intent: "scene_mood",
          sourceNote: `[${srcTag}] ${selected?.relPath ?? "前期参考"}`,
        });
        if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
        importedItems.push(res.item);
      }
      setRefsOpen(true);
      setImportNotice(`已导入 ${importedItems.length} 张参考图（${srcTag}）`);
    } catch (error: unknown) {
      if (!mountedRef.current || currentRootRef.current !== reqRoot) return;
      const partialNote = importedItems.length > 0 ? `，已导入 ${importedItems.length} 张` : "";
      setImportNotice(`${error instanceof Error ? `导入失败：${error.message}` : "导入失败"}${partialNote}`);
    } finally {
      if (currentRootRef.current === reqRoot) {
        if (mountedRef.current && importedItems.length > 0) {
          const seq = ++refSeqRef.current;
          const listed = await referencesClient.list("all").catch(() => null);
          if (mountedRef.current && currentRootRef.current === reqRoot && seq === refSeqRef.current) {
            if (listed !== null) {
              setReferences(listed.items);
            } else {
              setReferences((prev) => [...prev, ...importedItems]);
            }
          }
        }
        if (currentRootRef.current === reqRoot) {
          importingRefsRef.current = false;
          if (mountedRef.current) setImportingRef(false);
        }
      }
    }
  };

  const rootSwitching = loadedRoot !== projectRoot;
  const isResearchDoc = selected?.relPath.startsWith(RESEARCH_PREFIX) ?? false;

  return (
    <div ref={rootRef} className="pg-planning script-workspace" data-testid="script-workspace" data-narrow={narrow}>
      <div className="ws-toolbar script-toolbar">
        <div className="ws-toolbar-left">
          <button type="button" className="icon-btn icon-btn--sm" data-testid="script-files-toggle"
            aria-label={filesOpen ? "收起策划文件" : "展开策划文件"} aria-expanded={filesOpen} aria-controls="script-files-body"
            title={filesOpen ? "收起策划文件" : "展开策划文件"} onClick={() => toggleFiles(!filesOpen)}>
            {filesOpen ? <PanelLeftClose aria-hidden size={16} /> : <PanelLeftOpen aria-hidden size={16} />}
          </button>
          <h1 className="toolbar-section-title">第 1 步 剧本</h1>
          <div className="seg-control" role="tablist" aria-label="剧本视图">
            {(["review", "document", "draft"] as const).map((value) => (
              <button key={value} type="button" role="tab" className="seg-btn" aria-selected={mode === value} data-view={value}
                {...(value === "draft" ? { "data-testid": "script-edit-toggle", disabled: isReadOnly } : {})}
                onClick={() => changeMode(value)}>
                {value === "review" ? "阅读" : value === "document" ? "文档" : "草稿"}
              </button>
            ))}
          </div>
          {dirty && <span className="status-mini status-mini--warn" data-testid="script-dirty-dot">未保存</span>}
          <span className="ws-subtle script-current-label" data-testid="script-current">
            {isScriptReview && currentScene !== null ? `第 ${currentScene.number.padStart(2, "0")} 场` : selected?.title ?? "策划"}
          </span>
          {isScriptReview && parsed !== null && (
            <span className="ws-subtle m3-sans-num" data-testid="script-stats">{parsed.scenes.length} 场 · {castCount} 人</span>
          )}
        </div>
        <div className="ws-toolbar-right">
          <button type="button" className="icon-btn icon-btn--sm" data-testid="script-directory-toggle"
            aria-label={directoryOpen ? "收起目录" : "展开目录"} aria-expanded={directoryOpen} aria-controls="script-directory"
            title={directoryOpen ? "收起目录" : "展开目录"} onClick={() => toggleDirectory(!directoryOpen)}>
            {directoryOpen ? <PanelRightClose aria-hidden size={16} /> : <PanelRightOpen aria-hidden size={16} />}
          </button>
          <div className="ws-more" ref={moreMenuRef}>
            <button ref={moreToggleRef} type="button" className="icon-btn icon-btn--sm" data-testid="script-more-toggle"
              aria-label="更多操作" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen((prev) => !prev)}>
              <MoreHorizontal aria-hidden size={16} />
            </button>
            <div className="popover-menu" role="menu" aria-label="更多操作" hidden={!moreOpen}>
              {selected !== null && (
                <button type="button" role="menuitem" className="menu-item" data-testid="planning-impact-btn" disabled={impactLoading}
                  onClick={() => { setMoreOpen(false); void handleAnalyzeImpact(); }}>
                  <Sparkles aria-hidden size={14} />{impactLoading ? "检查中…" : "查波及影响"}
                </button>
              )}
              {selected !== null && (
                <button type="button" role="menuitem" className="menu-item" data-testid="script-ref-toggle" aria-expanded={refsOpen}
                  onClick={() => { setMoreOpen(false); setRefsOpen((prev) => !prev); }}>
                  <ImagePlus aria-hidden size={14} />参考图{references.length > 0 ? ` ${references.length}` : ""}
                </button>
              )}
              {selected !== null && (
                <button type="button" role="menuitem" className="menu-item" data-testid="planning-save-btn" disabled={isReadOnly || savingDraft || !dirty}
                  onClick={() => { setMoreOpen(false); void saveCurrentDraft(); }}>
                  <Save aria-hidden size={14} />{savingDraft ? "保存中…" : "保存"}
                </button>
              )}
              {selected !== null && (
                <button type="button" role="menuitem" className="menu-item" data-testid="script-source-toggle" aria-expanded={panel?.kind === "sources"} aria-controls="script-panel"
                  onClick={(event) => { setMoreOpen(false); openPanel(event.currentTarget, "sources", undefined, moreToggleRef.current ?? event.currentTarget); }}>
                  <BookOpen aria-hidden size={14} />关联资料
                </button>
              )}
            </div>
          </div>
          <ExternalHandoffButton
            target={isResearchDoc ? "step0" : "step1"}
            {...(selected?.relPath ? { relPath: selected.relPath } : {})}
            testId="script-handoff-btn"
          />
          <Button size="sm" className="btn-primary" data-testid="script-next-step" onClick={() => { navigate("settings"); }}>
            下一步<ArrowRight aria-hidden size={14} />
          </Button>
        </div>
      </div>

      {isReadOnly && (
        <p className="script-banner" role="status" data-testid="script-readonly-banner">
          只读模式：仅可查看，不可修改
        </p>
      )}
      <ExternalFilesChangedBanner
        notice={externalSync.notice}
        onKeepLocal={externalSync.dismissNotice}
        onRefresh={externalSync.applyRefresh}
        onDiscardAndReload={externalSync.discardAndReload}
      />
      {importNotice !== null && <p className="script-banner" data-testid="script-import-notice">{importNotice}</p>}
      {saveNotice !== null && <p className="script-banner" role="status" data-testid="planning-save-notice">{saveNotice}</p>}
      {saveError !== null && <p className="script-banner script-banner--error" role="alert" data-testid="script-save-error">{saveError}</p>}

      {refsOpen && (
        <section className="bg-[var(--wb-panel-2)] border-b border-[var(--wb-hairline)] px-3 py-2 space-y-1.5" data-testid="script-references-section" aria-label="外部参考图与来源索引">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-label-xs font-medium">参考图</span>
              <label className="flex items-center gap-1 text-label-xs text-ink-muted">
                来源
                <input
                  list="script-src-options"
                  value={selectedSrcId}
                  onChange={(event) => setSelectedSrcId(event.target.value)}
                  data-testid="script-src-input"
                  className="field-input w-24"
                />
                <datalist id="script-src-options">
                  {availableSrcIds.map((src) => <option key={src} value={src} />)}
                </datalist>
              </label>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" data-testid="script-import-reference" disabled={isReadOnly || importingRef} onClick={() => void handleImportReferences()}>
                <ImagePlus aria-hidden size={13} />{importingRef ? "导入中…" : "导入"}
              </Button>
            </div>
          </div>
          {references.length === 0 ? (
            <p className="text-ink-muted text-label-xs">暂无参考图，选择来源后导入</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {references.map((item) => {
                const srcMatch = item.sourceNote?.match(/\b(SRC-\d{4})\b/u)?.[1] ?? null;
                const imgUrl = mediaFileUrl(item.relativePath, projectRoot);
                const refDisplayTitle = item.creatorView?.title?.trim() || item.fileName;
                return (
                  <div key={item.id} className="bg-[var(--wb-panel-2)] flex items-center gap-2 rounded-md px-2 py-1" data-testid="script-ref-item">
                    {imgUrl ? <img src={imgUrl} alt={refDisplayTitle} className="size-8 rounded object-cover" /> : null}
                    <div className="min-w-0">
                      <p className="truncate text-label-xs font-medium max-w-[10rem]">{refDisplayTitle}</p>
                      <div className="flex items-center gap-1.5">
                        {srcMatch !== null && <span className="rounded bg-primary/15 px-1 text-[11px] text-primary" data-testid="script-ref-src-badge">{srcMatch}</span>}
                        {item.intent ? <span className="text-[11px] text-ink-muted">{REF_INTENT_LABELS[item.intent] ?? item.intent}</span> : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {loadError !== null && <p role="alert" className="script-banner script-banner--error">{loadError}</p>}
      {(loading || rootSwitching) && <p className="script-banner">加载中…</p>}

      {!rootSwitching && (
      <div className="ws-body script-body" data-left-open={filesOpen} data-narrow={narrow}>
        {narrow && (filesOpen || directoryOpen) && (
          <button type="button" className="m3-drawer-backdrop is-open" data-testid="script-backdrop" aria-label="关闭抽屉" onClick={() => { if (directoryOpen) toggleDirectory(false); else toggleFiles(false); }} />
        )}

        <aside id="script-files-body" className={cn("ws-left-rail script-files", !filesOpen && "is-collapsed-desktop", narrow && filesOpen && "is-drawer-open")} data-testid="script-files" data-open={filesOpen} aria-label="策划材料">
          <div className="panel-head">
            <h2 className="panel-head__title">剧本</h2>
            <div className="m3-inline-actions">
              <button type="button" className="icon-btn icon-btn--sm" title="新建策划内容" aria-label="新建策划内容" data-testid="planning-create-open" disabled={isReadOnly} onClick={() => openCreateDialog("scene")}>
                <Plus aria-hidden size={15} />
              </button>
              {narrow && (
                <button type="button" className="icon-btn icon-btn--sm" title="收起策划材料" aria-label="收起策划材料" onClick={() => toggleFiles(false)}>
                  <X aria-hidden size={15} />
                </button>
              )}
            </div>
          </div>
          <div className="panel-body planning-files">
            <div className="planning-tree-group">
              <div className="mini-head"><span>文件</span></div>
              <div className="planning-tree-body">
                <FileRow document={scriptDoc} label="剧本" count={scriptDoc !== null && scriptDoc.id === selected?.id ? (parsed?.scenes.length ?? 0) : undefined} selectedId={selected?.id ?? null} onSelect={changeFile} />
                <FileRow document={kernelDoc} label="故事内核" selectedId={selected?.id ?? null} onSelect={changeFile} />
                {decisionLogDoc !== null && (
                  <button
                    type="button"
                    aria-current={decisionLogDoc.id === selected?.id ? "true" : undefined}
                    className={cn("tree-row", decisionLogDoc.id === selected?.id && "is-selected")}
                    data-testid="script-decision-log-row"
                    onClick={() => changeFile(decisionLogDoc.id)}
                  >
                    <FileText aria-hidden size={13} />
                    <span className="wb-tree-title">决策记录</span>
                    {decisionChecklist !== null && decisionChecklist.p0Total > 0 && (
                      <span className="wb-tree-meta m3-sans-num">
                        P0 {decisionChecklist.p0Done}/{decisionChecklist.p0Total}
                      </span>
                    )}
                  </button>
                )}
                {sandboxDoc !== null && (
                  <button
                    type="button"
                    aria-current={sandboxDoc.id === selected?.id ? "true" : undefined}
                    className={cn("tree-row", sandboxDoc.id === selected?.id && "is-selected")}
                    data-testid="script-sandbox-row"
                    onClick={() => changeFile(sandboxDoc.id)}
                  >
                    <Sparkles aria-hidden size={13} />
                    <span className="wb-tree-title">自由抽卡沙盒</span>
                  </button>
                )}
              </div>
            </div>
            {showResearch && (
              <div className="planning-tree-group">
                <div className="mini-head" data-testid="script-research-group">
                  <span>前期研究</span>
                  <button type="button" className="icon-btn icon-btn--sm icon-btn--quiet" title="新建研究报告" aria-label="新建研究报告" data-testid="planning-create-research-btn" disabled={isReadOnly} onClick={() => openCreateDialog("research")}>
                    <Plus aria-hidden size={13} />
                  </button>
                </div>
                <div className="planning-tree-body">
                  {researchDocs.map((document) => <FileRow key={document.id} document={document} selectedId={selected?.id ?? null} onSelect={changeFile} />)}
                  {missingResearch.map((name) => <p key={name} className="script-gap" data-testid="script-research-gap"><span data-i18n-skip="true">{name}</span>（缺失）</p>)}
                  {researchDocs.length === 0 && missingResearch.length === 0 && <p className="planning-empty">暂无</p>}
                </div>
              </div>
            )}
            <div className="planning-tree-group">
              <div className="mini-head" data-testid="script-other-group">
                <span>其他材料</span>
                <button type="button" className="icon-btn icon-btn--sm icon-btn--quiet" title="新建补充材料" aria-label="新建补充材料" data-testid="planning-create-other-btn" disabled={isReadOnly} onClick={() => openCreateDialog("other")}>
                  <Plus aria-hidden size={13} />
                </button>
              </div>
              <div className="planning-tree-body">
                {otherFolders.length === 0 && <p className="planning-empty">暂无</p>}
                {otherFolders.map((folder) => <FolderNode key={folder.path} node={folder} selectedId={selected?.id ?? null} onSelect={changeFile} depth={0} />)}
              </div>
            </div>
            <label className="planning-research-switch" title={showResearch ? "关闭前期研究阶段" : "开启前期研究阶段"}>
              <span>前期研究</span>
              <input type="checkbox" role="switch" className="modern-switch" checked={showResearch} disabled={isReadOnly || researchBusy} data-testid="planning-research-toggle" onChange={() => void handleToggleResearch()} />
            </label>
          </div>
        </aside>

        <section className="ws-center" data-testid="script-reading">
          <div className="panel-head">
            <h2 className="panel-head__title">{mode === "draft" ? "剧本草稿" : selected !== null && scriptDoc !== null && selected.id === scriptDoc.id ? "剧本正文" : selected?.title ?? "策划"}</h2>
            <div className="m3-inline-actions">
              {isScriptReview && currentScene !== null && (() => {
                const sceneMeta = [currentScene.setting, currentScene.time].filter((value): value is string => value !== null && value.length > 0).join(" / ");
                return sceneMeta.length > 0 ? <span className="ws-subtle text-[11px]">{sceneMeta}</span> : null;
              })()}
              {isScriptReview && (
                <button type="button" className="icon-btn icon-btn--sm" title="新增场次" aria-label="新增场次" data-testid="script-add-scene-btn" disabled={isReadOnly} onClick={() => openCreateDialog("scene")}>
                  <Plus aria-hidden size={15} />
                </button>
              )}
            </div>
          </div>
          <div ref={readerRef} role="region" aria-label={`${selected?.title ?? "策划材料"}阅读区`} tabIndex={0} className="panel-body planning-reader" data-testid="script-reader" data-view-mode={mode}
            onScroll={syncActive} onWheel={userMoved} onPointerDown={userMoved} onKeyDown={userMoved}>
              {selected === null ? (
                <div className="planning-empty script-empty">
                  <p>暂无文档</p>
                  <div className="flex flex-wrap gap-2 mt-2">
                    <Button size="sm" disabled={isReadOnly} onClick={() => openCreateDialog("script")} data-testid="planning-empty-create-script">
                      <FilePlus2 aria-hidden size={13} />新建剧本
                    </Button>
                    <Button size="sm" variant="outline" disabled={isReadOnly} onClick={() => openCreateDialog("outline")}>
                      <Plus aria-hidden size={13} />新建故事内核
                    </Button>
                  </div>
                </div>
              ) : mode === "draft" ? (
                <div className="planning-draft" data-testid="script-editor-pane">
                  <div className="planning-draft__bar">
                    <span className="ws-subtle">{selected.title}</span>
                    <div className="m3-inline-actions">
                      <Button variant="outline" size="sm" data-testid="script-edit-cancel" disabled={savingDraft} onClick={exitDraft}>取消</Button>
                      <Button size="sm" data-testid="script-save-draft" disabled={isReadOnly || savingDraft || !fullDocDirty} onClick={() => void saveCurrentDraft()}>
                        {savingDraft ? "保存中…" : "保存"}
                      </Button>
                    </div>
                  </div>
                  <textarea
                    value={draftContent ?? selected.content}
                    readOnly={isReadOnly}
                    onChange={(event) => {
                      activeEditingSeqRef.current += 1;
                      setDraftContent(event.target.value);
                    }}
                    aria-label={`编辑 ${selected.title}`}
                    data-testid="script-editor-input"
                    className="field-textarea planning-draft__area font-mono"
                  />
                </div>
              ) : isKernelReview && storyCoreDraft !== null ? (
                <StoryCoreCards
                  draft={storyCoreDraft}
                  dirty={storyCoreDirty}
                  saving={savingDraft}
                  readOnly={isReadOnly}
                  onChange={(next) => {
                    activeEditingSeqRef.current += 1;
                    setStoryCoreDraft(next);
                  }}
                  onSave={() => void saveCurrentDraft()}
                  onReset={() => kernelBaseline !== null && setStoryCoreDraft(kernelBaseline)}
                />
              ) : isScriptReview && parsed !== null ? (
                <ScriptReviewBody
                  document={selected}
                  parsed={parsed}
                  expanded={expanded}
                  activeKey={activeKey}
                  headerEditing={headerEditing}
                  headerDraft={headerDraft}
                  inlineScene={inlineScene}
                  saving={savingDraft}
                  readOnly={isReadOnly}
                  openOriginalAnchor={panel?.kind === "original" ? panel.anchor ?? null : null}
                  onStartHeaderEdit={() => {
                    runGuardedSwitch((latestDoc) => {
                      const target = latestDoc ?? selected;
                      if (target === null) return;
                      const freshParsed = parseScriptDocument(target.content);
                      setInlineScene(null);
                      setEditing(false);
                      setDraftContent(null);
                      setHeaderDraft(parseScriptHeaderFields(target.content, freshParsed.title || target.title));
                      setHeaderEditing(true);
                    });
                  }}
                  onCancelHeaderEdit={() => { setHeaderEditing(false); setHeaderDraft(null); }}
                  onChangeHeader={(next) => {
                    activeEditingSeqRef.current += 1;
                    setHeaderDraft(next);
                  }}
                  onSaveHeader={() => {
                    if (!headerDirty) {
                      setHeaderEditing(false);
                      setHeaderDraft(null);
                      return;
                    }
                    void saveCurrentDraft();
                  }}
                  onToggle={(anchor) => setExpanded((previous) => { const next = new Set(previous); if (next.has(anchor)) next.delete(anchor); else next.add(anchor); return next; })}
                  onOriginal={(event, anchor) => openPanel(event.currentTarget, "original", anchor)}
                  onStartSceneEdit={(scene) => {
                    const targetAnchor = scene.anchor;
                    const targetNumber = scene.number;
                    const targetPlace = scene.place;
                    const enter = (latestDoc: WorkspaceDocument | null): void => {
                      const target = latestDoc ?? selected;
                      if (target === null) return;
                      const freshParsed = parseScriptDocument(target.content);
                      const freshScene = freshParsed.scenes.find((s) => s.anchor === targetAnchor)
                        ?? freshParsed.scenes.find((s) => s.number === targetNumber)
                        ?? freshParsed.scenes.find((s) => s.place === targetPlace)
                        ?? freshParsed.scenes[0];
                      if (!freshScene) return;
                      const parts = splitSceneHeadingPrefix(sceneHeadingLabel(target.content, freshScene));
                      setHeaderEditing(false);
                      setHeaderDraft(null);
                      setEditing(false);
                      setDraftContent(null);
                      setExpanded((prev) => new Set(prev).add(freshScene.anchor));
                      setInlineScene({
                        anchor: freshScene.anchor,
                        headingLine: freshScene.line,
                        baseContent: target.content,
                        prefix: parts.prefix,
                        titlePart: parts.title,
                        body: extractSceneMarkdownBody(target.content, freshScene),
                      });
                    };
                    if (headerDirty || fullDocDirty || (inlineSceneDirty && inlineScene?.anchor !== targetAnchor)) {
                      runGuardedSwitch(enter);
                    } else {
                      enter(selected);
                    }
                  }}
                  onChangeInlineScene={(next) => {
                    activeEditingSeqRef.current += 1;
                    setInlineScene(next);
                  }}
                  onCancelInlineScene={() => setInlineScene(null)}
                  onSaveInlineScene={() => {
                    if (!inlineSceneDirty) {
                      setInlineScene(null);
                      return;
                    }
                    void saveCurrentDraft();
                  }}
                />
              ) : (
                <article className="document-prose planning-doc script-document" aria-label={selected.title}>
                  {decisionLogDoc !== null && selected.id === decisionLogDoc.id && decisionChecklist !== null && decisionChecklist.items.length > 0 && (
                    <div
                      className="mb-3 flex flex-wrap items-center gap-3 border-b border-[var(--wb-hairline)] pb-2 text-body-sm"
                      data-testid="script-decision-log-summary"
                    >
                      <strong>创作决策</strong>
                      <span className="ws-subtle m3-sans-num">
                        P0 {decisionChecklist.p0Done}/{decisionChecklist.p0Total}
                      </span>
                      <span className="text-ink-muted text-label-xs">
                        总 {decisionChecklist.items.filter((i) => i.checked).length}/{decisionChecklist.items.length}
                      </span>
                    </div>
                  )}
                  <MarkdownView content={selected.content} lineNumbers />
                </article>
              )}
          </div>
        </section>

        <aside className={cn("ws-right-rail", !directoryOpen && "is-collapsed-desktop", narrow && directoryOpen && "is-drawer-open")} aria-label="场次目录" data-testid="planning-context-rail">
          <div className="panel-head">
            <div className="planning-dir-head-left">
              <h2 className="panel-head__title">目录</h2>
              <span className="ws-subtle m3-sans-num text-[11px]">{entries.length} {isScriptReview ? "场" : "节"}</span>
            </div>
            {narrow && (
              <button type="button" className="icon-btn icon-btn--sm" aria-label="收起目录" onClick={() => toggleDirectory(false)}>
                <X aria-hidden size={15} />
              </button>
            )}
          </div>
          <nav className="panel-body script-directory planning-directory" id="script-directory" aria-label="阅读目录" data-testid="script-directory">
            {entries.length === 0 ? (
              <p className="planning-empty">暂无目录</p>
            ) : (
              <div className="planning-dir-list">
                {entries.map((entry) => {
                  const scene = entry.anchor !== undefined ? parsed?.scenes.find((item) => item.anchor === entry.anchor) : undefined;
                  const shotCount = scene !== undefined ? sceneShotCounts.get(scene.place) : undefined;
                  const meta = scene !== undefined
                    ? [scene.setting, scene.time, shotCount !== undefined ? `${shotCount} 镜` : null].filter((value): value is string => value !== null && value.length > 0).join(" / ")
                    : null;
                  return (
                    <button key={entry.key} type="button" className={cn("planning-dir-row", activeKey === entry.key && "is-active")} data-testid="script-directory-entry" data-directory-entry data-level={entry.level}
                      aria-current={activeKey === entry.key ? "location" : undefined} onClick={() => jump(entry)}>
                      <span className="planning-dir-main">
                        <span className="planning-dir-title">{entry.number !== undefined ? `${entry.number} ${entry.label}` : entry.label}</span>
                        {meta !== null && <span className="planning-dir-meta">{meta}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </nav>
        </aside>
      </div>
      )}

      {panel !== null && (
        <div id="script-panel" className="script-panel" data-testid="script-panel" role="region" aria-label="就地资料">
          <div className="script-panel__head">
            <span>{panel.kind === "original" ? "场原文" : panel.kind === "document" ? panel.title : "关联资料"}</span>
            <button ref={panelCloseRef} type="button" className="script-panel__close" aria-label="关闭并返回原文位置" data-testid="script-panel-close" onClick={() => closePanel()}><X aria-hidden size={15} /></button>
          </div>
          <div className="script-panel__body">
            {panel.kind === "original" && (
              <>
                <details className="script-panel__path mb-2">
                  <summary className="cursor-pointer text-label-xs text-ink-muted">来源文件</summary>
                  <p className="mt-1 font-mono text-label-xs">{selected?.relPath}</p>
                </details>
                <MarkdownView content={originalText} />
              </>
            )}
            {panel.kind === "document" && (
              <>
                <details className="script-panel__path mb-2">
                  <summary className="cursor-pointer text-label-xs text-ink-muted">来源文件</summary>
                  <p className="mt-1 font-mono text-label-xs">{panel.relPath}</p>
                </details>
                <MarkdownView content={panel.content ?? ""} />
                {panel.documentId !== undefined && documents.some((document) => document.id === panel.documentId) && (
                  <Button size="sm" variant="outline" onClick={() => { const id = panel.documentId!; closePanel(false); changeFile(id); }}>打开</Button>
                )}
              </>
            )}
            {panel.kind === "sources" && (
              <>
                {sourceLinks.links.length === 0 && <p className="script-panel__gap">暂无关联资料</p>}
                {sourceLinks.ambiguous && <p className="script-panel__gap" data-testid="script-source-ambiguous">发现不一致的剧本路径引用，未自动关联</p>}
                {currentScene !== null && !sourceLinks.specific && <p className="script-panel__gap" data-testid="script-source-gap">暂无关联的研究段落或分镜</p>}
                {sourceLinks.links.map((link) => (
                  <button key={`${link.id}-${link.label}`} type="button" className="script-panel__link" data-testid="script-source-link" onClick={() => {
                    const doc = documents.find((document) => document.id === link.id || document.relPath === link.id)
                      ?? storyboardDocs.find((document) => document.id === link.id || document.relPath === link.id);
                    if (doc !== undefined) openSourceDocument(doc.id);
                  }}><FileText aria-hidden size={13} /><span>{link.label}</span><small>{link.detail}</small></button>
                ))}
              </>
            )}
          </div>
        </div>
      )}

      {pendingLeave !== null && conflictDialog === null && (
        <div className="wb-modal-backdrop" data-testid="script-leave-dialog">
          <FocusTrapDialog label="还有未保存编辑" onClose={() => setPendingLeave(null)} className="wave3a-dialog w-full max-w-md p-4 space-y-3">
            <h3 className="text-headline-sm font-semibold">有未保存的修改</h3>
            <p className="text-body-sm text-ink-secondary">离开后当前修改不会写入文件。</p>
            {saveError !== null && <p role="alert" className="text-destructive text-label-xs">{saveError}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" data-testid="script-leave-continue" onClick={() => setPendingLeave(null)}>留在此页</Button>
              <Button variant="outline" size="sm" data-testid="script-leave-discard" onClick={() => {
                const pending = pendingLeave;
                setPendingLeave(null);
                clearEditingState();
                if (mode === "draft") { setMode("review"); rememberScriptView(projectRoot, "review"); }
                if (KERNEL_PATH.test(selected?.relPath ?? "") && kernelBaseline !== null) {
                  setStoryCoreDraft(kernelBaseline);
                }
                if (pending.isRouter) allowLeaveRef.current = true;
                pending.run(selected);
              }}>不保存</Button>
              <Button size="sm" data-testid="script-leave-save" disabled={isReadOnly || savingDraft} onClick={() => {
                const pending = pendingLeave;
                void saveCurrentDraft().then((res) => {
                  if (res.ok) {
                    setPendingLeave(null);
                    if (pending.isRouter) allowLeaveRef.current = true;
                    pending.run(res.latestDoc);
                  }
                });
              }}>{savingDraft ? "保存中…" : "保存离开"}</Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {conflictDialog !== null && (
        <div className="wb-modal-backdrop">
          <FocusTrapDialog
            label="保存冲突三方对比"
            onClose={() => { if (!resolvingConflict) { setConflictDialog(null); setSaveError(null); } }}
            testId="planning-conflict-dialog"
            className="wave3a-dialog w-[min(94vw,820px)] max-h-[88vh] overflow-y-auto p-4 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-headline-sm font-semibold flex items-center gap-2">
                <AlertTriangle aria-hidden size={16} />文件已被外部修改
              </h3>
              <button
                type="button"
                className="icon-btn icon-btn--sm disabled:opacity-40"
                aria-label="关闭冲突弹窗"
                disabled={resolvingConflict}
                onClick={() => { if (!resolvingConflict) { setConflictDialog(null); setSaveError(null); } }}
              >
                <X aria-hidden size={15} />
              </button>
            </div>
            <p className="text-body-sm text-ink-secondary">
              比对本地磁盘文件与当前修改后选择处理方式。
            </p>
            <div className="wave3a-diff-grid">
              <div className="wave3a-diff-pane">
                <span className="text-label-xs font-medium">打开时版本</span>
                <pre>{conflictDialog.baseContent ?? "无"}</pre>
              </div>
              <div className="wave3a-diff-pane">
                <span className="text-label-xs font-medium">磁盘最新版</span>
                <pre data-testid="planning-conflict-disk">{conflictDialog.diskContent}</pre>
              </div>
              <div className="wave3a-diff-pane">
                <span className="text-label-xs font-medium">当前修改</span>
                <pre data-testid="planning-conflict-incoming">{conflictDialog.incomingContent}</pre>
              </div>
            </div>
            <label className="pl-field-label">
              合并结果
              <textarea
                rows={6}
                className="pl-textarea font-mono"
                data-testid="planning-conflict-merge-input"
                value={conflictDialog.mergedText}
                onChange={(event) => setConflictDialog((prev) => (prev ? { ...prev, mergedText: event.target.value } : null))}
              />
            </label>
            {saveError !== null && (
              <p role="alert" className="text-body-sm text-destructive" data-testid="planning-conflict-error">
                {saveError}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" disabled={resolvingConflict} data-testid="planning-conflict-keep-disk" onClick={() => void handleResolveConflict("keep-disk")}>
                用磁盘版
              </Button>
              <Button variant="outline" size="sm" disabled={resolvingConflict} data-testid="planning-conflict-overwrite" onClick={() => void handleResolveConflict("overwrite")}>
                覆盖保存
              </Button>
              <Button size="sm" disabled={resolvingConflict} data-testid="planning-conflict-merge" onClick={() => void handleResolveConflict("merge")}>
                {resolvingConflict ? "保存中…" : "合并保存"}
              </Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {createDialog !== null && (
        <div className="wb-modal-backdrop">
          <FocusTrapDialog
            label="新建策划材料"
            onClose={() => !createDialog.busy && setCreateDialog(null)}
            testId="planning-create-dialog"
            className="wave3a-dialog w-[min(92vw,460px)] p-4 space-y-3"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-headline-sm font-semibold">新建策划内容</h3>
              <button
                type="button"
                className="icon-btn icon-btn--sm disabled:opacity-40"
                aria-label="关闭新建弹窗"
                disabled={createDialog.busy}
                onClick={() => !createDialog.busy && setCreateDialog(null)}
              >
                <X aria-hidden size={15} />
              </button>
            </div>
            <div className="space-y-2">
              <label className="pl-field-label">
                类型
                <select
                  className="pl-input"
                  data-testid="planning-create-kind"
                  value={createDialog.kind}
                  onChange={(event) => setCreateDialog((prev) => (prev ? { ...prev, kind: event.target.value as PlanningCreateInput["kind"], error: null } : null))}
                >
                  <option value="scene">新场次</option>
                  <option value="script">剧本</option>
                  <option value="outline">故事内核</option>
                  <option value="research">研究报告</option>
                  <option value="other">其他材料</option>
                </select>
              </label>
              <label className="pl-field-label">
                {createDialog.kind === "scene" ? "场次标题" : "文档名称"}
                <input
                  className="pl-input"
                  data-testid="planning-create-title"
                  placeholder={createDialog.kind === "scene" ? "老街茶馆" : "人物小传"}
                  value={createDialog.title}
                  onChange={(event) => setCreateDialog((prev) => (prev ? { ...prev, title: event.target.value } : null))}
                />
              </label>
              {createDialog.kind === "scene" && (
                <div className="grid grid-cols-2 gap-2">
                  <label className="pl-field-label">
                    内外景
                    <input className="pl-input" placeholder="内景 / 外景" value={createDialog.setting} onChange={(e) => setCreateDialog((p) => (p ? { ...p, setting: e.target.value } : null))} />
                  </label>
                  <label className="pl-field-label">
                    时间
                    <input className="pl-input" placeholder="清晨 / 夜晚" value={createDialog.timeOfDay} onChange={(e) => setCreateDialog((p) => (p ? { ...p, timeOfDay: e.target.value } : null))} />
                  </label>
                </div>
              )}
              <label className="pl-field-label">
                {createDialog.kind === "scene" ? "剧情梗概" : "初始内容概要"}
                <textarea className="pl-textarea" rows={3} value={createDialog.summary} onChange={(e) => setCreateDialog((p) => (p ? { ...p, summary: e.target.value } : null))} />
              </label>
              {createDialog.error !== null && <p role="alert" className="text-destructive text-label-xs">{createDialog.error}</p>}
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" disabled={createDialog.busy} onClick={() => setCreateDialog(null)}>取消</Button>
              <Button size="sm" disabled={createDialog.busy} data-testid="planning-create-submit" onClick={() => void handleCreateSubmit()}>
                {createDialog.busy ? "创建中…" : "创建"}
              </Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {impactOpen && impactResult !== null && (
        <div className="wb-modal-backdrop">
          <FocusTrapDialog
            label="下游影响分析"
            onClose={() => setImpactOpen(false)}
            testId="planning-impact-dialog"
            className="wave3a-dialog w-[min(92vw,560px)] max-h-[82vh] overflow-y-auto p-4 space-y-3"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-headline-sm font-semibold">波及影响</h3>
              <button type="button" className="icon-btn icon-btn--sm" aria-label="关闭影响检查弹窗" onClick={() => setImpactOpen(false)}><X aria-hidden size={15} /></button>
            </div>
            <p className="text-body-sm" data-testid="planning-impact-summary">{impactResult.summary}</p>
            <div className="space-y-2">
              <div>
                <p className="text-label-xs font-semibold mb-1">波及场次 {impactResult.affectedScenes.length}</p>
                {impactResult.affectedScenes.length === 0 ? (
                  <p className="text-label-xs text-ink-muted">无</p>
                ) : (
                  <ul className="space-y-1 text-body-sm">
                    {impactResult.affectedScenes.map((s, idx) => (
                      <li key={`${s.sceneNumber}-${idx}`} className="rounded-md bg-[var(--wb-panel-2)] p-2">
                        <strong>第 {s.sceneNumber} 场 · {s.title}</strong>
                        <p className="text-label-xs text-ink-muted">{s.reason}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <p className="text-label-xs font-semibold mb-1">关联设定 {impactResult.affectedSettings.length}</p>
                {impactResult.affectedSettings.length === 0 ? (
                  <p className="text-label-xs text-ink-muted">无</p>
                ) : (
                  <ul className="space-y-1 text-body-sm">
                    {impactResult.affectedSettings.map((item) => (
                      <li key={`${item.categoryLabel}-${item.name}`} className="rounded-md bg-[var(--wb-panel-2)] p-2">
                        <strong>{item.categoryLabel} · {item.name}</strong>
                        <p className="text-label-xs text-ink-muted">{item.reason}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <p className="text-label-xs font-semibold mb-1">波及分镜 {impactResult.affectedShots.length}</p>
                {impactResult.affectedShots.length === 0 ? (
                  <p className="text-label-xs text-ink-muted">无</p>
                ) : (
                  <ul className="space-y-1 text-body-sm">
                    {impactResult.affectedShots.map((shot) => (
                      <li key={shot.summaryRelPath} className="rounded-md bg-[var(--wb-panel-2)] p-2" data-testid="planning-impact-shot">
                        <strong>{shot.sceneName} / {shot.groupName} · {shot.shotName}</strong>
                        <p className="text-label-xs text-ink-muted">{shot.reason}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
            <div className="flex justify-end">
              <Button size="sm" onClick={() => setImpactOpen(false)}>关闭</Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}
    </div>
  );
}

interface FolderNodeView { name: string; path: string; files: WorkspaceDocument[]; children: FolderNodeView[] }

function groupByFolder(documents: readonly WorkspaceDocument[]): FolderNodeView[] {
  const roots: FolderNodeView[] = [];
  for (const document of documents) {
    const parts = document.relPath.split("/").slice(0, -1);
    const leaf: FolderNodeView = { name: "", path: `:${document.id}`, files: [document], children: [] };
    if (parts.length === 0) { roots.push(leaf); continue; }
    let parent = roots;
    let prefix = "";
    for (const part of parts) {
      prefix = prefix.length === 0 ? part : `${prefix}/${part}`;
      let node = parent.find((candidate) => candidate.name.length > 0 && candidate.path === prefix);
      if (node === undefined) {
        node = { name: part, path: prefix, files: [], children: [] };
        parent.push(node);
      }
      parent = node.children;
    }
    parent.push(leaf);
  }
  const prune = (nodes: readonly FolderNodeView[]): FolderNodeView[] => nodes
    .filter((node) => node.name.length === 0 ? node.files.length > 0 : node.files.length > 0 || node.children.length > 0)
    .map((node) => ({ ...node, children: prune(node.children) }));
  return prune(roots);
}

function FolderNode({ node, selectedId, onSelect, depth }: { node: FolderNodeView; selectedId: string | null; onSelect: (id: string) => void; depth: number }) {
  if (node.name.length === 0) return <>{node.files.map((document) => <FileRow key={document.id} document={document} selectedId={selectedId} onSelect={onSelect} />)}</>;
  const icon = node.name === "工作记录" ? <NotebookText aria-hidden size={13} /> : node.name === "创作轮次" || node.name === "决策记录" ? <Folder aria-hidden size={13} /> : <FolderOpen aria-hidden size={13} />;
  return (
    <details className="script-folder" data-depth={depth} open>
      <summary data-testid="script-folder">{icon}{node.name}<ChevronRight aria-hidden size={12} className="script-folder__chevron" /></summary>
      <div className="script-folder__children">
        {node.files.map((document) => <FileRow key={document.id} document={document} selectedId={selectedId} onSelect={onSelect} />)}
        {node.children.map((child) => <FolderNode key={child.path} node={child} selectedId={selectedId} onSelect={onSelect} depth={depth + 1} />)}
      </div>
    </details>
  );
}

function FileRow({ document, label, count, selectedId, onSelect }: { document: WorkspaceDocument | null; label?: string; count?: number; selectedId: string | null; onSelect: (id: string) => void }) {
  if (document === null) return <p className="script-gap">{label ?? "文件"}（缺失）</p>;
  return (
    <button type="button" className="tree-row script-file" data-testid="script-file" data-file={document.id} aria-current={selectedId === document.id ? "page" : undefined}
      title={document.title} onClick={() => onSelect(document.id)}>
      <FileText aria-hidden size={13} /><span className="tree-row__label">{label ?? document.title}</span>{count !== undefined && <span className="ws-subtle tabular-nums">{count}</span>}
    </button>
  );
}

function StoryCoreCards({
  draft, dirty, saving, readOnly = false, onChange, onSave, onReset,
}: {
  draft: StoryCoreFormState;
  dirty: boolean;
  saving: boolean;
  readOnly?: boolean;
  onChange: (next: StoryCoreFormState) => void;
  onSave: () => void;
  onReset: () => void;
}) {
  const update = (key: keyof StoryCoreFormState, value: string): void => {
    if (readOnly) return;
    onChange({ ...draft, [key]: value });
  };

  return (
    <div className="planning-core" data-testid="story-core-cards" aria-label="故事内核结构化卡片">
      <div className="planning-script__head-row" style={{ marginBlockEnd: 18 }}>
        <div>
          <h1 className="planning-script__title">故事内核</h1>
        </div>
        <div className="planning-scene__actions">
          {dirty && (
            <Button variant="outline" size="sm" disabled={readOnly || saving} onClick={onReset}>还原</Button>
          )}
          <Button size="sm" disabled={readOnly || saving || !dirty} data-testid="story-core-save" onClick={onSave}>
            <Save aria-hidden size={13} />{saving ? "保存中…" : "保存"}
          </Button>
        </div>
      </div>

      <details className="group" open>
        <summary className="group__head">项目基础</summary>
        <div className="group__body">
          <div className="grid grid-cols-2 gap-2">
            <label className="field-label">
              项目名称
              <input className="field-input" readOnly={readOnly} data-testid="story-core-projectName" value={draft.projectName} onChange={(e) => update("projectName", e.target.value)} />
            </label>
            <label className="field-label">
              项目类型
              <input className="field-input" readOnly={readOnly} data-testid="story-core-projectType" value={draft.projectType} onChange={(e) => update("projectType", e.target.value)} />
            </label>
            <label className="field-label">
              目标时长
              <input className="field-input" readOnly={readOnly} value={draft.targetDuration} onChange={(e) => update("targetDuration", e.target.value)} />
            </label>
            <label className="field-label">
              输出规格
              <input className="field-input" readOnly={readOnly} value={draft.outputSpec} onChange={(e) => update("outputSpec", e.target.value)} />
            </label>
            <label className="field-label col-span-2">
              一句话梗概
              <textarea className="field-textarea" rows={2} readOnly={readOnly} data-testid="story-core-logline" value={draft.logline} onChange={(e) => update("logline", e.target.value)} />
            </label>
          </div>
        </div>
      </details>

      <details className="group" open>
        <summary className="group__head">叙事基线</summary>
        <div className="group__body">
          <div className="grid grid-cols-2 gap-2">
            <label className="field-label">
              核心主题
              <input className="field-input" readOnly={readOnly} data-testid="story-core-coreTheme" value={draft.coreTheme} onChange={(e) => update("coreTheme", e.target.value)} />
            </label>
            <label className="field-label">
              主角目标
              <input className="field-input" readOnly={readOnly} value={draft.protagonistGoal} onChange={(e) => update("protagonistGoal", e.target.value)} />
            </label>
            <label className="field-label">
              主要阻碍
              <input className="field-input" readOnly={readOnly} value={draft.mainObstacle} onChange={(e) => update("mainObstacle", e.target.value)} />
            </label>
            <label className="field-label">
              结尾意图
              <input className="field-input" readOnly={readOnly} value={draft.endingIntent} onChange={(e) => update("endingIntent", e.target.value)} />
            </label>
            <label className="field-label col-span-2">
              核心冲突
              <textarea className="field-textarea" rows={2} readOnly={readOnly} data-testid="story-core-coreConflict" value={draft.coreConflict} onChange={(e) => update("coreConflict", e.target.value)} />
            </label>
            <label className="field-label col-span-2">
              状态变化曲线
              <textarea className="field-textarea" rows={2} readOnly={readOnly} data-testid="story-core-stateCurve" value={draft.stateCurve} onChange={(e) => update("stateCurve", e.target.value)} />
            </label>
          </div>
        </div>
      </details>

      <details className="group" open>
        <summary className="group__head">视觉工程基线</summary>
        <div className="group__body">
          <div className="grid grid-cols-2 gap-2">
            <label className="field-label">
              美术方向
              <input className="field-input" readOnly={readOnly} value={draft.artDirection} onChange={(e) => update("artDirection", e.target.value)} />
            </label>
            <label className="field-label">
              视觉约束策略
              <input className="field-input" readOnly={readOnly} value={draft.visualConstraints} onChange={(e) => update("visualConstraints", e.target.value)} />
            </label>
            <label className="field-label">
              镜头语言
              <input className="field-input" readOnly={readOnly} value={draft.cameraLanguage} onChange={(e) => update("cameraLanguage", e.target.value)} />
            </label>
            <label className="field-label">
              色彩约束
              <input className="field-input" readOnly={readOnly} value={draft.colorConstraints} onChange={(e) => update("colorConstraints", e.target.value)} />
            </label>
            <label className="field-label col-span-2">
              必须避免的问题
              <input className="field-input" readOnly={readOnly} value={draft.avoidProblems} onChange={(e) => update("avoidProblems", e.target.value)} />
            </label>
          </div>
        </div>
      </details>

      <details className="group" open>
        <summary className="group__head">结构锚点</summary>
        <div className="group__body">
          <div className="grid grid-cols-2 gap-2">
            <label className="field-label">
              开端
              <input className="field-input" readOnly={readOnly} value={draft.anchorBegin} onChange={(e) => update("anchorBegin", e.target.value)} />
            </label>
            <label className="field-label">
              发展
              <input className="field-input" readOnly={readOnly} value={draft.anchorDevelop} onChange={(e) => update("anchorDevelop", e.target.value)} />
            </label>
            <label className="field-label">
              高潮
              <input className="field-input" readOnly={readOnly} value={draft.anchorClimax} onChange={(e) => update("anchorClimax", e.target.value)} />
            </label>
            <label className="field-label">
              结局
              <input className="field-input" readOnly={readOnly} value={draft.anchorEnding} onChange={(e) => update("anchorEnding", e.target.value)} />
            </label>
          </div>
        </div>
      </details>
    </div>
  );
}

function ScriptReviewBody({
  document, parsed, expanded, activeKey, headerEditing, headerDraft, inlineScene, saving, readOnly = false, openOriginalAnchor = null,
  onStartHeaderEdit, onCancelHeaderEdit, onChangeHeader, onSaveHeader,
  onToggle, onOriginal, onStartSceneEdit, onChangeInlineScene, onCancelInlineScene, onSaveInlineScene,
}: {
  document: WorkspaceDocument;
  parsed: ScriptDocument;
  expanded: ReadonlySet<string>;
  activeKey: string | null;
  headerEditing: boolean;
  headerDraft: ScriptHeaderFormState | null;
  inlineScene: InlineSceneDraft | null;
  saving: boolean;
  readOnly?: boolean;
  openOriginalAnchor?: string | null;
  onStartHeaderEdit: () => void;
  onCancelHeaderEdit: () => void;
  onChangeHeader: (next: ScriptHeaderFormState) => void;
  onSaveHeader: () => void;
  onToggle: (anchor: string) => void;
  onOriginal: (event: ReactMouseEvent<HTMLButtonElement>, anchor: string) => void;
  onStartSceneEdit: (scene: ScriptScene) => void;
  onChangeInlineScene: (next: InlineSceneDraft) => void;
  onCancelInlineScene: () => void;
  onSaveInlineScene: () => void;
}) {
  return (
    <div className="planning-script" data-testid="script-review">
      <div className="planning-script__head">
        {headerEditing && headerDraft !== null ? (
          <div className="planning-head-editor" data-testid="script-header-editor">
            <div className="grid grid-cols-2 gap-2">
              <label className="field-label">
                剧本名称
                <input className="field-input" value={headerDraft.title} onChange={(e) => onChangeHeader({ ...headerDraft, title: e.target.value })} />
              </label>
              <label className="field-label">
                作品类型
                <input className="field-input" value={headerDraft.workType} onChange={(e) => onChangeHeader({ ...headerDraft, workType: e.target.value })} />
              </label>
            </div>
            <label className="field-label">
              一句话故事
              <textarea className="field-textarea" rows={2} value={headerDraft.logline} onChange={(e) => onChangeHeader({ ...headerDraft, logline: e.target.value })} />
            </label>
            <div className="planning-scene-editor__foot">
              <Button variant="outline" size="sm" disabled={saving} onClick={onCancelHeaderEdit}>取消</Button>
              <Button size="sm" disabled={readOnly || saving} onClick={onSaveHeader} data-testid="script-header-save">
                {saving ? "保存中…" : "保存"}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="planning-script__head-row">
              <div className="planning-scene__title-wrap">
                <h1 className="planning-script__title" data-document-line="1">{parsed.title}</h1>
                {parsed.type !== null && <span className="planning-script__type" data-read-key="line-type">{parsed.type}</span>}
              </div>
              <div className="planning-scene__actions">
                <button type="button" className="icon-btn icon-btn--sm icon-btn--quiet" disabled={readOnly} onClick={onStartHeaderEdit} data-testid="script-header-edit-btn" title="修改抬头" aria-label="修改抬头">
                  <Pencil aria-hidden size={13} />
                </button>
              </div>
            </div>
            {parsed.logline !== null && (
              <div className="planning-script__logline" data-read-key="line-logline">
                <b>一句话故事</b>
                <UserText as="p">{parsed.logline}</UserText>
              </div>
            )}
          </>
        )}
      </div>

      {parsed.scenes.map((scene) => {
        const isOpen = expanded.has(scene.anchor);
        const isEditingThisScene = inlineScene?.anchor === scene.anchor;
        const blocks: Array<{ key: string; dialogues: ScriptScene["paragraphs"] } | { key: string; paragraph: ScriptScene["paragraphs"][number] }> = [];
        let dialogue: typeof parsed.scenes[number]["paragraphs"] | null = null;
        for (const paragraph of scene.paragraphs) {
          if (paragraph.kind === "dialogue") {
            if (dialogue === null) dialogue = [];
            dialogue.push(paragraph);
            continue;
          }
          if (dialogue !== null && dialogue.length > 0) { blocks.push({ key: dialogue[0]!.key, dialogues: dialogue }); dialogue = null; }
          blocks.push({ key: paragraph.key, paragraph });
        }
        if (dialogue !== null && dialogue.length > 0) blocks.push({ key: dialogue[0]!.key, dialogues: dialogue });
        return (
          <section className={cn("planning-scene", isEditingThisScene && "is-editing", activeKey === scene.anchor && "is-active")} key={scene.anchor} data-scene={scene.anchor} data-testid="script-scene">
            <header className="planning-scene__head">
              <h2 className="planning-scene__title" data-testid="script-scene-heading" data-scene-anchor={scene.anchor} data-read-key={keyForLine(scene.line)} data-scene-number={scene.number} tabIndex={-1}>
                <button type="button" className="planning-scene__toggle" data-testid="script-scene-toggle" aria-expanded={isOpen} aria-controls={`scene-body-${scene.anchor}`}
                  aria-label={`第 ${scene.number} 场 ${scene.place}`} onClick={() => onToggle(scene.anchor)}>
                  <span className="planning-scene__index" aria-hidden="true">{String(scene.number).padStart(2, "0")}</span>
                  <UserText as="span" className="planning-scene__place">{scene.place}</UserText>
                </button>
              </h2>
              <p className="planning-scene__context">
                {[scene.setting, scene.time].filter((value): value is string => value !== null && value.length > 0).map((value) => <UserText as="span" key={value}>{value}</UserText>)}
              </p>
              <div className="planning-scene__actions">
                <button type="button" className="icon-btn icon-btn--sm planning-scene__edit-btn" data-testid="script-scene-inline-edit"
                  aria-label={`编辑第 ${scene.number} 场`} title="编辑"
                  disabled={readOnly && !isEditingThisScene}
                  onClick={() => (isEditingThisScene ? onCancelInlineScene() : onStartSceneEdit(scene))}>
                  <Pencil aria-hidden size={12} />{isEditingThisScene ? "收起" : "编辑"}
                </button>
                <button type="button" className="icon-btn icon-btn--sm icon-btn--quiet planning-scene__original" data-original={scene.anchor} data-testid="script-scene-original"
                  aria-label={`第 ${scene.number} 场原文`} title="原文" aria-controls="script-panel" aria-expanded={openOriginalAnchor === scene.anchor} onClick={(event) => onOriginal(event, scene.anchor)}>
                  <FileText aria-hidden size={13} />
                </button>
              </div>
            </header>
            <div className="planning-scene__body" id={`scene-body-${scene.anchor}`} data-scene-body={scene.anchor} hidden={!isOpen}>
              {isEditingThisScene && inlineScene !== null ? (
                <div className="planning-scene-editor" data-testid="script-scene-inline-form">
                  <div className="planning-scene-editor__meta">
                    {inlineScene.prefix.length > 0 && (
                      <span className="planning-scene__index" data-testid="script-scene-inline-prefix" title="场号前缀">
                        {inlineScene.prefix}
                      </span>
                    )}
                    <label className="field-label field-label--wide">
                      场次标题
                      <input className="field-input" data-testid="script-scene-inline-heading" value={inlineScene.titlePart} onChange={(e) => onChangeInlineScene({ ...inlineScene, titlePart: e.target.value })} />
                    </label>
                  </div>
                  <textarea className="field-textarea planning-scene-editor__area font-mono" data-testid="script-scene-inline-textarea" rows={8}
                    aria-label="本场正文与对白" value={inlineScene.body} onChange={(e) => onChangeInlineScene({ ...inlineScene, body: e.target.value })} />
                  <div className="planning-scene-editor__foot">
                    <Button variant="outline" size="sm" disabled={saving} onClick={onCancelInlineScene}>取消</Button>
                    <Button size="sm" disabled={readOnly || saving} data-testid="script-scene-inline-save" onClick={onSaveInlineScene}>
                      {saving ? "保存中…" : "保存"}
                    </Button>
                  </div>
                </div>
              ) : (
                blocks.map((block) => "dialogues" in block ? (
                  <div className="planning-dialogue-group" key={block.key} data-testid="script-dialogue-group">
                    <span className="planning-dialogue-group__mark" aria-hidden="true">“</span>
                    {block.dialogues.map((paragraph) => (
                      <p key={paragraph.key} className="planning-dialogue" data-read-key={paragraph.key} data-testid="script-dialogue">
                        <UserText as="strong" className="planning-dialogue__speaker">{paragraph.speaker}</UserText><span className="planning-dialogue__colon">：</span><UserText as="span" className="planning-dialogue__speech">{paragraph.speech}</UserText>
                      </p>
                    ))}
                  </div>
                ) : (
                  <UserText as="p" key={block.key} className="planning-scene__text" data-read-key={block.key} data-testid="script-scene-text">{block.paragraph.text}</UserText>
                ))
              )}
            </div>
          </section>
        );
      })}
      <div className="planning-script__foot" data-read-key="line-source">
        <details className="text-[11px] text-ink-muted">
          <summary className="cursor-pointer">文件来源</summary>
          <UserText as="span" className="font-mono">{document.relPath}</UserText>
        </details>
      </div>
    </div>
  );
}
