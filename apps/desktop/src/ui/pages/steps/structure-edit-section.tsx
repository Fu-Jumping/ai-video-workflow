// V2′ 结构编辑 —— 步骤工作区入口（settings / storyboard）。
// 与当前镜头绑定：shotId 由 useWorkspaceSelection 收敛（路由镜头 → 本地选中 → 记忆镜头），
// 刷新、返回与切换步骤后仍指向当前镜头；写入成功后刷新项目摘要并让工作区文档失效重取。
import { useSyncExternalStore } from "react";
import { invalidateWorkspaceDocuments } from "../../components/workspace/workspace-selection.js";
import { desktopClient } from "../../lib/api-client.js";
import { getOpenSummary, setOpenSummary, subscribeOpenSummary } from "../../lib/session-store.js";
import { STRUCTURE_COPY } from "../../lib/structure-edit-view.js";
import { StructureEditPanel } from "../workbench/structure-edit-panel.js";

export interface StructureEditSectionProps {
  shotId: string;
  onApplied?: () => void;
  contextLabel?: string;
  defaultOpen?: boolean;
}

/** 文档区顶部的结构编辑入口；限高滚动，展开后也不挤占正文阅读区。 */
export function StructureEditSection({ shotId, onApplied, contextLabel, defaultOpen = false }: StructureEditSectionProps) {
  const projectRoot = useSyncExternalStore(subscribeOpenSummary, getOpenSummary)?.projectRoot ?? "";
  const applied = (): void => {
    const startedRoot = getOpenSummary()?.projectRoot ?? null;
    onApplied?.();
    // 摘要刷新与文档失效放在同一个微任务里：React 合并成一次渲染，材料只重取一次。
    void desktopClient
      .refreshProject()
      .then((summary) => {
        if ((getOpenSummary()?.projectRoot ?? null) !== startedRoot) return;
        setOpenSummary(summary);
        invalidateWorkspaceDocuments();
      })
      .catch(() => {
        if ((getOpenSummary()?.projectRoot ?? null) === startedRoot) {
          invalidateWorkspaceDocuments();
        }
      });
  };

  return (
    <section className="shrink-0 border-b border-[var(--wb-hairline)] px-4 py-2" data-testid="structure-edit-section" aria-label="结构编辑">
      <p className="text-ink-muted text-label-xs mb-1.5">{STRUCTURE_COPY.entryHint}</p>
      <div className="max-h-[min(46vh,26rem)] overflow-y-auto">
        <StructureEditPanel
          // 换项目或换镜头即重建编辑器：表单目标、预览与回执都只属于当前项目与镜头。
          key={`${projectRoot}::${shotId}`}
          variant="workspace"
          shotId={shotId}
          defaultOpen={defaultOpen}
          onApplied={applied}
          {...(contextLabel !== undefined ? { contextLabel } : {})}
        />
      </div>
    </section>
  );
}
