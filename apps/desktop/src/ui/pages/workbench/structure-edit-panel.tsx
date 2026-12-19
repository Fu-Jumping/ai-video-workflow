import { useSyncExternalStore } from "react";
import { getOpenSummary, subscribeOpenSummary } from "../../lib/session-store.js";
import { STRUCTURE_COPY } from "../../lib/structure-edit-view.js";
import { StructureComposer } from "./structure-edit/structure-composer.js";
import { StructureDraftRecovery } from "./structure-edit/structure-draft-recovery.js";
import { StructureEntry } from "./structure-edit/structure-entry.js";
import { StructureError, StructureLoadError } from "./structure-edit/structure-error.js";
import { StructurePreview } from "./structure-edit/structure-preview.js";
import { StructureReceiptView } from "./structure-edit/structure-receipt.js";
import { StructureStatus } from "./structure-edit/structure-status.js";
import { useStructureEditor } from "./structure-edit/use-structure-editor.js";

export interface StructureEditPanelProps {
  shotId: string;
  onApplied?: () => void;
  variant?: "workbench" | "workspace";
  contextLabel?: string;
  defaultOpen?: boolean;
}

/** 结构编辑的壳：入口、状态、表单、预览影响、逐项回执与按备份恢复。 */
export function StructureEditPanel({ shotId, onApplied, variant = "workbench", contextLabel, defaultOpen = false }: StructureEditPanelProps) {
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  const controller = useStructureEditor({ shotId, summary, onApplied, defaultOpen });
  const bodyId = "structure-edit-body";
  return (
    <section
      className="structure-edit"
      data-testid="structure-edit-panel"
      data-variant={variant}
      data-open={controller.open ? "true" : "false"}
    >
      <button
        type="button"
        className="structure-edit__toggle"
        data-testid="structure-edit-toggle"
        aria-expanded={controller.open}
        aria-controls={bodyId}
        aria-label={controller.open ? STRUCTURE_COPY.collapseAction : STRUCTURE_COPY.expandAction}
        onClick={controller.toggleOpen}
      >
        <StructureEntry controller={controller} contextLabel={contextLabel} />
      </button>
      {controller.open ? (
        <div id={bodyId} className="structure-edit__body" data-testid="structure-edit-body">
          {controller.readOnly ? (
            <p className="structure-edit__notice" role="status" data-testid="structure-readonly-notice">
              只读模式：仅可查看，不可修改
            </p>
          ) : null}
          {controller.loadError === null ? <StructureStatus controller={controller} /> : null}
          {controller.loadError === null ? null : (
            <StructureLoadError message={controller.loadError} onRetry={controller.retryLoad} />
          )}
          {controller.loadError === null && controller.draftAvailable ? (
            <StructureDraftRecovery controller={controller} />
          ) : null}
          {controller.loadError === null && controller.snapshot !== null ? (
            <StructureComposer controller={controller} />
          ) : null}
          {controller.preview === null ? null : <StructurePreview controller={controller} />}
          {controller.receipt === null ? null : <StructureReceiptView controller={controller} />}
          <StructureError message={controller.error} />
        </div>
      ) : null}
    </section>
  );
}
