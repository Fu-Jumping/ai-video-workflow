import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, desktopClient } from "../../../lib/api-client.js";
import { useWriteMode } from "../../../lib/shell-status.js";
import type { OpenProjectSummary } from "../../../lib/types.js";
import type {
  PreparedStructurePreview,
  StructureNode,
  StructureOperation,
  StructureReceipt,
  StructureSnapshot,
} from "../../../lib/workbench-contracts.js";
import {
  buildStructureOperation,
  findShotLabel,
  isRestorableReceipt,
  receiptStage,
  stageDetail,
  stageLabel,
  stageTone,
} from "../../../lib/structure-edit-view.js";
import type {
  OperationDraft,
  StructureAction,
  StructureDraft,
  StructureEditStage,
  StructureTone,
} from "../../../lib/structure-edit-view.js";

/** 新建分镜时的默认正文骨架；只作为输入起点，正式校验仍在服务端。 */
const STORYBOARD_CONTENT_TEMPLATE = "【画面】\n\n【台词】\n\n【声音】\n";

export interface StructureEditForm {
  action: StructureAction;
  targetId: string;
  name: string;
  settings: string;
  context: string;
  content: string;
  targetShotId: string;
  position: number | "";
}

const EMPTY_FORM: StructureEditForm = {
  action: "rename",
  targetId: "",
  name: "",
  settings: "",
  context: "",
  content: STORYBOARD_CONTENT_TEMPLATE,
  targetShotId: "",
  position: 1,
};

export interface UseStructureEditorArgs {
  shotId: string;
  summary: OpenProjectSummary | null;
  onApplied?: () => void;
  defaultOpen?: boolean;
}

export interface StructureEditorController {
  shotId: string;
  shotLabel: string;
  open: boolean;
  readOnly: boolean;
  toggleOpen: () => void;
  stage: StructureEditStage;
  tone: StructureTone;
  statusText: string;
  statusDetail: string;
  snapshot: StructureSnapshot | null;
  draft: StructureDraft | null;
  draftAvailable: boolean;
  preview: PreparedStructurePreview | null;
  receipt: StructureReceipt | null;
  form: StructureEditForm;
  updateForm: (patch: Partial<StructureEditForm>) => void;
  setAction: (action: StructureAction) => void;
  setTargetId: (targetId: string) => void;
  shotNode: StructureNode | null;
  targets: StructureNode[];
  boards: StructureNode[];
  moveTargets: StructureNode[];
  nodesById: Map<string, StructureNode>;
  canPreview: boolean;
  canWrite: boolean;
  canRestore: boolean;
  restorable: boolean;
  busy: boolean;
  error: string | null;
  loadError: string | null;
  confirmed: boolean;
  setConfirmed: (value: boolean) => void;
  restoreConfirmed: boolean;
  setRestoreConfirmed: (value: boolean) => void;
  previewOperation: () => Promise<void>;
  applyPreview: () => Promise<void>;
  restoreReceipt: () => Promise<void>;
  recoverDraft: () => Promise<void>;
  retryLoad: () => void;
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "操作失败，请重试";
}

function shotNodeOf(snapshot: StructureSnapshot | null, shotId: string): StructureNode | null {
  if (snapshot === null) return null;
  const suffix = "/" + shotId;
  return snapshot.nodes.find((node) => node.kind === "shot" && (node.id === shotId || node.id.endsWith(suffix))) ?? null;
}

function childrenOf(snapshot: StructureSnapshot | null, parentId: string, kind: StructureNode["kind"]): StructureNode[] {
  if (snapshot === null || parentId === "") return [];
  return snapshot.nodes
    .filter((node) => node.parentId === parentId && node.kind === kind)
    .sort((left, right) => left.position - right.position);
}

function targetsFor(action: StructureAction, shot: StructureNode | null, boards: StructureNode[]): StructureNode[] {
  if (shot === null) return [];
  if (action === "add") return [shot];
  if (action === "delete" || action === "move" || action === "up" || action === "down") return boards;
  return [shot, ...boards];
}

function fieldsFor(
  action: StructureAction,
  target: StructureNode | null,
  shot: StructureNode | null,
  boards: StructureNode[],
): Partial<StructureEditForm> {
  const patch: Partial<StructureEditForm> = { action, targetId: target === null ? "" : target.id };
  if (target === null) return patch;
  if (action === "rename") patch.name = target.name;
  if (action === "set-settings") patch.settings = target.settingRefs.join("、");
  if (action === "set-context") patch.context = target.context ?? "";
  if (action === "add") patch.position = boards.length + 1;
  if (action === "move") {
    patch.targetShotId = shot === null ? "" : shot.id;
    patch.position = boards.filter((board) => board.id !== target.id).length + 1;
  }
  return patch;
}

function formFromOperation(operation: StructureOperation, current: StructureEditForm): StructureEditForm {
  if (operation.type === "rename") return { ...current, action: "rename", targetId: operation.nodeId, name: operation.name };
  if (operation.type === "set-settings") return { ...current, action: "set-settings", targetId: operation.nodeId, settings: operation.refs.join("、") };
  if (operation.type === "set-context") return { ...current, action: "set-context", targetId: operation.nodeId, context: operation.context };
  if (operation.type === "delete") return { ...current, action: "delete", targetId: operation.nodeId };
  if (operation.type === "add") return { ...current, action: "add", targetId: operation.parentId, name: operation.name, content: operation.content ?? current.content, position: operation.position ?? current.position };
  if (operation.type === "move") return { ...current, action: "move", targetId: operation.nodeId, targetShotId: operation.targetParentId, position: operation.position };
  return { ...current, action: "up", targetId: operation.orderedIds[0] ?? current.targetId };
}

/** 结构编辑的单一状态源：读取、预览、写入、恢复、草稿恢复全部经由这里。 */
export function useStructureEditor({ shotId, summary, onApplied, defaultOpen = false }: UseStructureEditorArgs): StructureEditorController {
  const isReadOnly = useWriteMode() === "readonly";
  const [open, setOpen] = useState(defaultOpen);
  const [stage, setStage] = useState<StructureEditStage>("idle");
  const [snapshot, setSnapshot] = useState<StructureSnapshot | null>(null);
  const [draft, setDraft] = useState<StructureDraft | null>(null);
  const [preview, setPreview] = useState<PreparedStructurePreview | null>(null);
  const [receipt, setReceipt] = useState<StructureReceipt | null>(null);
  const [form, setForm] = useState<StructureEditForm>(EMPTY_FORM);
  const [confirmed, setConfirmedState] = useState(false);
  const [restoreConfirmed, setRestoreConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const projectRoot = summary?.projectRoot ?? null;
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const lastProjectRootRef = useRef(projectRoot);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const receiptRef = useRef(receipt);
  receiptRef.current = receipt;
  const stageRef = useRef(stage);
  stageRef.current = stage;

  const setConfirmed = useCallback((value: boolean) => {
    if (value && stageRef.current !== "awaiting-confirmation") return;
    setConfirmedState(value);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (lastProjectRootRef.current === projectRoot) return;
    lastProjectRootRef.current = projectRoot;
    loadSeqRef.current += 1;
    actionSeqRef.current += 1;
    busyRef.current = false;
    setSnapshot(null);
    setDraft(null);
    setPreview(null);
    setReceipt(null);
    setForm(EMPTY_FORM);
    setConfirmedState(false);
    setRestoreConfirmed(false);
    setBusy(false);
    setError(null);
    setLoadError(null);
    setStage("idle");
  }, [projectRoot]);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const startedRoot = projectRootRef.current;
    setLoadError(null);
    setError(null);
    setStage("loading");
    try {
      const [nextSnapshot, nextDraft] = await Promise.all([desktopClient.structureSnapshot(), desktopClient.structureDraft()]);
      if (!mountedRef.current || seq !== loadSeqRef.current || projectRootRef.current !== startedRoot) return;
      setSnapshot(nextSnapshot);
      setDraft(nextDraft);
      setStage(receiptRef.current === null ? "ready" : receiptStage(receiptRef.current.status));
    } catch (loadFailure) {
      if (!mountedRef.current || seq !== loadSeqRef.current || projectRootRef.current !== startedRoot) return;
      setLoadError(messageOf(loadFailure));
      setStage("failed");
    }
  }, []);

  // 展开时的读取交给下面的 effect（避免在 setState 更新函数里做副作用，StrictMode 下不重复请求）。
  const toggleOpen = useCallback(() => {
    setOpen((prev) => !prev);
  }, []);

  useEffect(() => {
    if (!open || snapshot !== null) return;
    void load();
  }, [load, open, projectRoot, snapshot]);

  const shotNode = useMemo(() => shotNodeOf(snapshot, shotId), [snapshot, shotId]);
  const boards = useMemo(
    () => childrenOf(snapshot, shotNode === null ? "" : shotNode.id, "storyboard"),
    [shotNode, snapshot],
  );
  const moveTargets = useMemo(
    () => (snapshot === null ? [] : snapshot.nodes.filter((node) => node.kind === "shot")),
    [snapshot],
  );
  const target = useMemo(
    () => (snapshot === null ? null : snapshot.nodes.find((node) => node.id === form.targetId) ?? null),
    [form.targetId, snapshot],
  );
  const targets = useMemo(() => targetsFor(form.action, shotNode, boards), [boards, form.action, shotNode]);
  const nodesById = useMemo(() => {
    const map = new Map<string, StructureNode>();
    for (const node of snapshot?.nodes ?? []) map.set(node.id, node);
    for (const node of preview?.oldSnapshot.nodes ?? []) map.set(node.id, node);
    for (const node of preview?.newSnapshot.nodes ?? []) map.set(node.id, node);
    return map;
  }, [preview, snapshot]);

  // 切换镜头时即使上一对象仍存在于快照，也要清理上一镜的预览/回执并把表单目标切到新镜头。
  const lastShotId = useRef(shotId);
  useEffect(() => {
    const shotChanged = lastShotId.current !== shotId;
    if (shotChanged) {
      lastShotId.current = shotId;
      actionSeqRef.current += 1;
      busyRef.current = false;
      setPreview(null);
      setReceipt(null);
      setError(null);
      setConfirmedState(false);
      setRestoreConfirmed(false);
      setBusy(false);
      if (snapshot !== null) {
        setStage("ready");
      }
    }
    if (!open || snapshot === null) return;
    setForm((current) => {
      if (!shotChanged && current.targetId !== "" && snapshot.nodes.some((node) => node.id === current.targetId)) return current;
      const shot = shotNodeOf(snapshot, shotId);
      const childBoards = childrenOf(snapshot, shot === null ? "" : shot.id, "storyboard");
      const candidates = targetsFor(current.action, shot, childBoards);
      return { ...current, ...fieldsFor(current.action, candidates[0] ?? null, shot, childBoards) };
    });
  }, [open, shotId, snapshot]);

  const invalidateUnappliedPreview = useCallback(() => {
    if (busyRef.current) return;
    if (preview !== null && receipt === null) {
      setPreview(null);
      setConfirmedState(false);
      setError(null);
      setStage((current) => (current === "awaiting-confirmation" || current === "failed" ? "ready" : current));
    }
  }, [preview, receipt]);

  const updateForm = useCallback((patch: Partial<StructureEditForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    invalidateUnappliedPreview();
  }, [invalidateUnappliedPreview]);

  const setAction = useCallback((action: StructureAction) => {
    setForm((current) => {
      const shot = shotNodeOf(snapshot, shotId);
      const childBoards = childrenOf(snapshot, shot === null ? "" : shot.id, "storyboard");
      const candidates = targetsFor(action, shot, childBoards);
      const next = candidates.find((node) => node.id === current.targetId) ?? candidates[0] ?? null;
      return { ...current, ...fieldsFor(action, next, shot, childBoards) };
    });
    setConfirmedState(false);
    setError(null);
    invalidateUnappliedPreview();
  }, [invalidateUnappliedPreview, shotId, snapshot]);

  const setTargetId = useCallback((targetId: string) => {
    setForm((current) => {
      const shot = shotNodeOf(snapshot, shotId);
      const childBoards = childrenOf(snapshot, shot === null ? "" : shot.id, "storyboard");
      const next = snapshot === null ? null : snapshot.nodes.find((node) => node.id === targetId) ?? null;
      return { ...current, ...fieldsFor(current.action, next, shot, childBoards) };
    });
    setConfirmedState(false);
    setError(null);
    invalidateUnappliedPreview();
  }, [invalidateUnappliedPreview, shotId, snapshot]);

  const buildOperation = useCallback((): StructureOperation => {
    if (snapshot === null) throw new Error("结构加载中");
    const picked = snapshot.nodes.find((node) => node.id === form.targetId) ?? null;
    if (picked === null) throw new Error("请选择对象");
    const parentId = form.action === "add" ? picked.id : picked.kind === "storyboard" ? picked.parentId ?? "" : picked.id;
    const draftBoards = childrenOf(snapshot, parentId, "storyboard");
    const input: OperationDraft = {
      action: form.action,
      target: picked,
      boards: draftBoards,
      name: form.name,
      settings: form.settings,
      context: form.context,
      content: form.content,
      targetShotId: form.targetShotId,
      position: typeof form.position === "number" ? form.position : 0,
    };
    return buildStructureOperation(input);
  }, [form, snapshot]);

  const canPreview = useMemo(() => {
    if (isReadOnly || snapshot === null || busy || target === null) return false;
    const hasValidPosition = typeof form.position === "number" && Number.isInteger(form.position) && form.position >= 1;
    if (form.action === "rename") {
      const nextName = form.name.trim();
      return nextName !== "" && nextName !== target.name.trim();
    }
    if (form.action === "add") return form.name.trim() !== "" && form.content.trim() !== "" && hasValidPosition;
    if (form.action === "set-settings") return true;
    if (form.action === "move") return form.targetShotId !== "" && form.targetShotId !== (target.parentId ?? "") && hasValidPosition;
    if (form.action === "up") {
      const idx = boards.findIndex((board) => board.id === target.id);
      return idx > 0;
    }
    if (form.action === "down") {
      const idx = boards.findIndex((board) => board.id === target.id);
      return idx >= 0 && idx < boards.length - 1;
    }
    return true;
  }, [boards, busy, form, isReadOnly, snapshot, target]);

  const reloadSnapshot = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const startedRoot = projectRootRef.current;
    try {
      const fresh = await desktopClient.structureSnapshot();
      if (!mountedRef.current || seq !== loadSeqRef.current || projectRootRef.current !== startedRoot) return;
      setSnapshot(fresh);
      setDraft(null);
    } catch {
      // 刷新失败不影响已经拿到的回执；下一次展开会重新读取。
    }
  }, []);

  const previewOperation = useCallback(async () => {
    if (isReadOnly) {
      setError("只读模式，不可修改");
      return;
    }
    if (busyRef.current || busy || snapshot === null) return;
    let operation: StructureOperation;
    try {
      operation = buildOperation();
    } catch (buildFailure) {
      setError(messageOf(buildFailure));
      return;
    }
    const seq = ++actionSeqRef.current;
    const startedRoot = projectRootRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setConfirmedState(false);
    setRestoreConfirmed(false);
    setPreview(null);
    // 新一轮预览开始即结束上一轮写入的回执展示：回执只属于最近一次写入。
    setReceipt(null);
    setStage("previewing");
    try {
      const nextPreview = await desktopClient.previewStructure([operation]);
      if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
      setPreview(nextPreview);
      setDraft(null);
      setStage("awaiting-confirmation");
    } catch (previewFailure) {
      if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
      setError(messageOf(previewFailure));
      setStage("failed");
    } finally {
      if (seq === actionSeqRef.current && projectRootRef.current === startedRoot) {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    }
  }, [buildOperation, busy, isReadOnly, snapshot]);

  const applyPreview = useCallback(async () => {
    if (isReadOnly) {
      setError("只读模式，不可修改");
      return;
    }
    if (preview === null || !confirmed || busyRef.current || busy) return;
    const seq = ++actionSeqRef.current;
    const startedRoot = projectRootRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setConfirmedState(false);
    setRestoreConfirmed(false);
    setStage("writing");
    try {
      const nextReceipt = await desktopClient.applyStructure(preview);
      if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
      setReceipt(nextReceipt);
      setStage(receiptStage(nextReceipt.status));
      if (nextReceipt.files.some((file) => file.status === "written")) {
        await reloadSnapshot();
        if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
        onApplied?.();
      }
    } catch (applyFailure) {
      if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
      setError(messageOf(applyFailure));
      setStage("failed");
    } finally {
      if (seq === actionSeqRef.current && projectRootRef.current === startedRoot) {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    }
  }, [busy, confirmed, isReadOnly, onApplied, preview, reloadSnapshot]);

  const restoreReceipt = useCallback(async () => {
    if (isReadOnly) {
      setError("只读模式，不可恢复");
      return;
    }
    if (receipt === null || !restoreConfirmed || busyRef.current || busy) return;
    const seq = ++actionSeqRef.current;
    const startedRoot = projectRootRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setRestoreConfirmed(false);
    setStage("writing");
    try {
      const nextReceipt = await desktopClient.restoreStructure(receipt);
      if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
      setReceipt(nextReceipt);
      const restore = nextReceipt.restore;
      setStage(restore === undefined ? receiptStage(nextReceipt.status) : restore.status === "success" ? "success" : restore.status === "partial" ? "partial" : "failed");
      if (restore !== undefined && (restore.status === "success" || restore.files.some((file) => file.status === "restored"))) {
        await reloadSnapshot();
        if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
        onApplied?.();
      }
    } catch (restoreFailure) {
      if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
      setError(messageOf(restoreFailure));
      setStage("failed");
    } finally {
      if (seq === actionSeqRef.current && projectRootRef.current === startedRoot) {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    }
  }, [busy, isReadOnly, onApplied, receipt, reloadSnapshot, restoreConfirmed]);

  const recoverDraft = useCallback(async () => {
    if (isReadOnly) {
      setError("只读模式，不可恢复");
      return;
    }
    if (draft === null || draft.operations.length === 0 || busyRef.current || busy) return;
    const seq = ++actionSeqRef.current;
    const startedRoot = projectRootRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setConfirmedState(false);
    setRestoreConfirmed(false);
    setReceipt(null);
    setStage("previewing");
    try {
      const nextPreview = await desktopClient.previewStructure(draft.operations);
      if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
      setPreview(nextPreview);
      setDraft(null);
      setStage("awaiting-confirmation");
      const first = draft.operations[0];
      if (first !== undefined) setForm((current) => formFromOperation(first, current));
    } catch (recoverFailure) {
      if (!mountedRef.current || seq !== actionSeqRef.current || projectRootRef.current !== startedRoot) return;
      setError(messageOf(recoverFailure));
      setStage("failed");
    } finally {
      if (seq === actionSeqRef.current && projectRootRef.current === startedRoot) {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    }
  }, [busy, draft, isReadOnly]);

  const retryLoad = useCallback(() => { void load(); }, [load]);

  const restorable = receipt !== null && isRestorableReceipt(receipt);

  return {
    shotId,
    shotLabel: findShotLabel(summary, shotId) ?? (shotNode === null || shotNode.name.trim() === "" ? "当前镜头" : shotNode.name),
    open,
    readOnly: isReadOnly,
    toggleOpen,
    stage,
    tone: stageTone(stage),
    statusText: stageLabel(stage),
    statusDetail: stageDetail(stage),
    snapshot,
    draft,
    draftAvailable: draft !== null && draft.operations.length > 0,
    preview,
    receipt,
    form,
    updateForm,
    setAction,
    setTargetId,
    shotNode,
    targets,
    boards,
    moveTargets,
    nodesById,
    canPreview,
    canWrite: !isReadOnly && preview !== null && confirmed && !busy && stage === "awaiting-confirmation",
    canRestore: !isReadOnly && restorable && restoreConfirmed && !busy,
    restorable,
    busy,
    error,
    loadError,
    confirmed,
    setConfirmed,
    restoreConfirmed,
    setRestoreConfirmed,
    previewOperation,
    applyPreview,
    restoreReceipt,
    recoverDraft,
    retryLoad,
  };
}
