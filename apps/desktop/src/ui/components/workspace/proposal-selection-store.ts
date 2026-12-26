import { desktopClient } from "../../lib/api-client.js";
import { registerNavigationGuard } from "../../lib/router.js";
import { getOpenSummary } from "../../lib/session-store.js";
import type { ProposalDetail } from "../../lib/workbench-contracts.js";

interface SelectionState {
  ids: ReadonlySet<string>;
  saved: readonly string[];
  revision: number;
  savedRevision: number;
  saving: boolean;
  error: string | null;
  detail: ProposalDetail;
}
const selections = new Map<string, SelectionState>();
const saves = new Map<string, Promise<void>>();
const snapshotFallbackCache = new WeakMap<ProposalDetail, { generation: number; key: string; state: SelectionState }>();
let selectionGeneration = 0;
const listeners = new Set<() => void>();
export const subscribeSelections = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const emit = (): void => { listeners.forEach((listener) => listener()); };
export const selectionKey = (detail: ProposalDetail): string => `${getOpenSummary()?.projectRoot ?? "__no-project__"}\u0000${detail.record.id}\u0000${detail.record.version}`;
let removeGuard: (() => void) | null = null;
let leave: (() => void) | null = null;
let finishingLeaveCount = 0;
export const getSelectionLeave = (): (() => void) | null => leave;
const dirty = (): Array<[string, SelectionState]> => [...selections].filter(([, state]) => state.revision !== state.savedRevision);
function syncGuard(): void {
  if (dirty().length && !removeGuard) {
    removeGuard = registerNavigationGuard((proceed) => {
      // 重入导航时若确认弹窗已打开，保留首次离开回调，避免静默覆盖。
      if (leave !== null) return;
      leave = proceed;
      emit();
    });
  }
  if (!dirty().length) {
    if (removeGuard) { removeGuard(); removeGuard = null; }
    if (finishingLeaveCount === 0) leave = null;
  }
}
function update(key: string, state: SelectionState): void { selections.set(key, state); syncGuard(); emit(); }
export function resetProposalSelections(): void {
  selectionGeneration += 1;
  selections.clear(); saves.clear(); removeGuard?.(); removeGuard = null; leave = null; emit();
}
function buildInitialSelection(detail: ProposalDetail): SelectionState {
  const ids = detail.selection.version === detail.record.version ? detail.selection.changeIds : [];
  return { ids: new Set(ids), saved: [...ids], revision: 0, savedRevision: 0, saving: false, error: null, detail };
}
/** 供 useSyncExternalStore 使用的纯只读快照读取，不在渲染期修改全局 Map。 */
export function getSelectionSnapshot(detail: ProposalDetail): SelectionState {
  const key = selectionKey(detail);
  const existing = selections.get(key);
  if (existing) return existing;
  const cached = snapshotFallbackCache.get(detail);
  if (cached && cached.generation === selectionGeneration && cached.key === key) {
    return cached.state;
  }
  const state = buildInitialSelection(detail);
  snapshotFallbackCache.set(detail, { generation: selectionGeneration, key, state });
  return state;
}
export function readSelection(detail: ProposalDetail): SelectionState {
  const key = selectionKey(detail);
  let state = selections.get(key);
  if (!state) {
    // 新版本隔离；旧版本尚未保存的细选不能挡住新版本复核，也不能继续写旧版本。
    const prefix = key.slice(0, key.lastIndexOf("\u0000") + 1);
    let deletedAny = false;
    for (const oldKey of [...selections.keys()]) {
      if (oldKey.startsWith(prefix) && oldKey !== key) {
        selections.delete(oldKey);
        deletedAny = true;
      }
    }
    state = buildInitialSelection(detail);
    selections.set(key, state);
    if (deletedAny) syncGuard();
  }
  return state;
}
export function currentProposalSelection(detail: ProposalDetail): string[] { return [...readSelection(detail).ids]; }
export function replaceProposalSelection(detail: ProposalDetail, ids: readonly string[]): void {
  if (detail.record.status !== "pending") return;
  const key = selectionKey(detail), current = readSelection(detail);
  const known = new Set(detail.changes.map((change) => change.changeId));
  update(key, { ...current, detail, ids: new Set(ids.filter((id) => known.has(id))), revision: current.revision + 1, error: null });
  void saveProposalSelection(detail).catch(() => { /* 错误保留在共享状态和离开保护中。 */ });
}
export async function saveProposalSelection(detail: ProposalDetail): Promise<void> {
  const key = selectionKey(detail);
  const generation = selectionGeneration;
  const existing = saves.get(key);
  if (existing) return existing;
  const operation = (async () => {
    // 下一微任务再读取，快速多次勾选合并成最新一次；请求仍严格串行。
    await Promise.resolve();
    if (generation !== selectionGeneration) return;
    for (;;) {
      if (generation !== selectionGeneration) return;
      const state = selections.get(key);
      if (!state || state.savedRevision === state.revision) return;
      const revision = state.revision, ids = [...state.ids];
      update(key, { ...state, saving: true, error: null });
      try {
        await desktopClient.confirmProposal(detail.record.id, { version: detail.record.version, changeIds: ids });
        if (generation !== selectionGeneration) return;
        const current = selections.get(key);
        if (!current) return;
        update(key, { ...current, saved: ids, savedRevision: revision, saving: false, error: null });
      } catch (error: unknown) {
        if (generation !== selectionGeneration) return;
        const current = selections.get(key);
        if (current) update(key, { ...current, saving: false, error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    }
  })();
  saves.set(key, operation);
  try { await operation; } finally { if (saves.get(key) === operation) saves.delete(key); }
}
export async function finishSelectionLeave(save: boolean): Promise<void> {
  const targetLeave = leave;
  finishingLeaveCount += 1;
  try {
    if (save) {
      for (const [, state] of dirty()) await saveProposalSelection(state.detail);
    } else {
      // 在途请求不能被撤销；先收敛到真实保存回执，再丢弃仍未保存的意图。
      await Promise.allSettled([...saves.values()]);
      for (const [key, state] of dirty()) update(key, { ...state, ids: new Set(state.saved), revision: state.savedRevision, error: null });
    }
  } finally {
    finishingLeaveCount -= 1;
  }
  if (targetLeave !== null && leave === targetLeave) {
    leave = null;
    emit();
    targetLeave();
  }
}
export function cancelSelectionLeave(): void { leave = null; emit(); }
