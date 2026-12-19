import { Button } from "../../../components/ui/button.js";
import { STRUCTURE_COPY } from "../../../lib/structure-edit-view.js";
import type { StructureEditorController } from "./use-structure-editor.js";

/** 未确认结构草稿的恢复入口：恢复只重新走一次预览，不直接写入正式文件。 */
export function StructureDraftRecovery({ controller }: { controller: StructureEditorController }) {
  if (!controller.draftAvailable || controller.draft === null) return null;
  const count = controller.draft.operations.length;
  return (
    <div className="structure-edit__draft" data-testid="structure-draft-recovery" aria-busy={controller.busy}>
      <p className="structure-edit__draft-title">{STRUCTURE_COPY.draftRecoveryTitle}</p>
      <p className="structure-edit__draft-meta">
        {`${count} 项未写入，恢复后需重新预览`}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => { void controller.recoverDraft(); }}
        disabled={controller.busy || controller.readOnly}
      >
        {STRUCTURE_COPY.draftRecoveryAction}
      </Button>
    </div>
  );
}
