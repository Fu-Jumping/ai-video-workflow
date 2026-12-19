import { useEffect, useState, useSyncExternalStore } from "react";
import { desktopClient } from "../../lib/api-client.js";
import { navigate, type RouteParams } from "../../lib/router.js";
import { getOpenSummary, subscribeOpenSummary } from "../../lib/session-store.js";
import type { TargetRef } from "../../lib/workbench-contracts.js";
import type { DocumentLoader, DocumentStep, WorkspaceDocument } from "./document-source.js";

const selectedDocuments = new Map<string, string>();
const projectShots = new Map<string, string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function rememberWorkspaceShot(projectRoot: string, shotId: string): void {
  if (projectShots.get(projectRoot) === shotId) return;
  projectShots.set(projectRoot, shotId);
  listeners.forEach((listener) => listener());
}
export function useWorkspaceShot(projectRoot: string): string | undefined {
  return useSyncExternalStore(subscribe, () => projectShots.get(projectRoot));
}
export function resetWorkspaceSelections(): void {
  selectedDocuments.clear(); projectShots.clear(); listeners.forEach((listener) => listener());
}
/**
 * 材料版本：结构写入等副作用成功、正式材料可能已变化时递增。
 * 已挂载的工作区订阅它，在同一步骤里重新 loadDocuments(step)；未打开项目时不动作。
 */
let documentsRevision = 0;
const revisionListeners = new Set<() => void>();
const subscribeRevision = (listener: () => void): (() => void) => { revisionListeners.add(listener); return () => { revisionListeners.delete(listener); }; };
/** 让已挂载的工作区文档失效（下一步渲染重新拉取当前步骤材料）。 */
export function invalidateWorkspaceDocuments(): void {
  documentsRevision += 1;
  revisionListeners.forEach((listener) => listener());
}
export function useWorkspaceDocumentsRevision(): number {
  return useSyncExternalStore(subscribeRevision, () => documentsRevision);
}
const defaultLoader: DocumentLoader = (step) => desktopClient.projectDocuments(step);
export interface WorkspaceSelection {
  projectRoot: string;
  step: DocumentStep;
  documents: readonly WorkspaceDocument[];
  current: WorkspaceDocument | null;
  shotId: string | undefined;
  target: TargetRef;
  error: string | null;
  loading: boolean;
  warnings: readonly string[];
  selectDocument: (id: string) => void;
  selectShot: (shot: string) => void;
}

/** 文档、媒体、生成、草稿与聊天只消费这里解析出的同一对象。 */
export function useWorkspaceSelection({ step, params = {}, documents, loadDocuments = defaultLoader, enabled = true }: {
  step: DocumentStep; params?: RouteParams; documents?: readonly WorkspaceDocument[]; loadDocuments?: DocumentLoader; enabled?: boolean;
}): WorkspaceSelection {
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  const projectRoot = summary?.projectRoot ?? "__no-project__";
  const scope = `${projectRoot}\u0000${step}`;
  const rememberedShot = useWorkspaceShot(projectRoot);
  // 只在结构写入等显式失效后变化；放进加载 effect 依赖即“同一步骤重新取材料”。
  const revision = useWorkspaceDocumentsRevision();
  const [loaded, setLoaded] = useState<{ scope: string; documents: WorkspaceDocument[]; warnings?: string[] } | null>(null);
  const [loadError, setLoadError] = useState<{ scope: string; message: string } | null>(null);
  const [local, setLocal] = useState<{ scope: string; id: string } | null>(null);
  useEffect(() => {
    if (!enabled || documents !== undefined || summary === null) return;
    let cancelled = false;
    setLoadError(null);
    loadDocuments(step).then((result) => { if (!cancelled) setLoaded({ scope, ...result }); })
      .catch((reason: unknown) => { if (!cancelled) setLoadError({ scope, message: `读取失败：${reason instanceof Error ? reason.message : String(reason)}` }); });
    return () => { cancelled = true; };
  }, [documents, enabled, loadDocuments, revision, scope, step, summary]);
  const materials = documents ?? (loaded?.scope === scope ? loaded.documents : []);
  const loading = enabled && documents === undefined && loaded?.scope !== scope && loadError?.scope !== scope && summary !== null;
  const requested = params.document ? materials.find((item) => item.id === params.document) : undefined;
  const remembered = materials.find((item) => item.id === (local?.scope === scope ? local.id : selectedDocuments.get(scope)));
  const shot = params.shot ?? (!params.document && local?.scope !== scope ? rememberedShot : undefined);
  const validShot = shot === undefined || summary?.scenes.some((scene) => scene.groups.some((group) => group.shots.some((item) => item.shotId === shot)));
  let error = loadError?.scope === scope ? loadError.message : null;
  if (!loading && params.document && !requested) error = "找不到指定文档，请重选";
  if (params.shot && !validShot) error = "找不到指定镜头，请重选";
  if (requested && params.shot && requested.shotId !== params.shot) error = "文档与镜头不匹配，请重选";
  const current = error ? null : requested ?? materials.find((item) => shot && item.shotId === shot) ?? (params.shot ? materials.find((item) => !item.shotId) ?? null : remembered ?? materials[0] ?? null);
  const shotId = error || loading ? undefined : current?.shotId ?? (params.shot && validShot ? params.shot : undefined);
  useEffect(() => {
    if (current) selectedDocuments.set(scope, current.id);
    if (shotId) rememberWorkspaceShot(projectRoot, shotId);
  }, [scope, current?.id, projectRoot, shotId]);
  const selectDocument = (id: string): void => {
    const document = materials.find((item) => item.id === id);
    if (!document) return;
    if (navigate(step, { document: id, ...(document.shotId ? { shot: document.shotId } : {}) })) setLocal({ scope, id });
  };
  const selectShot = (id: string): void => {
    const document = materials.find((item) => item.shotId === id);
    navigate(step, { shot: id, ...(document ? { document: document.id } : {}) });
  };
  const target: TargetRef = shotId ? { kind: "shot", shotId } : current ? { kind: step === "settings" ? "setting" : "document", documentId: current.id } : { kind: "project" };
  return { projectRoot, step, documents: materials, current, shotId, target, error, loading, warnings: loaded?.scope === scope ? loaded.warnings ?? [] : [], selectDocument, selectShot };
}
