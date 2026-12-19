import { Loader2 } from "lucide-react";

import type { StructureEditorController } from "./use-structure-editor.js";

/** 结构读取中、读取完成后的状态条；读取失败返回 null，由 StructureLoadError 统一展示。 */
export function StructureStatus({ controller }: { controller: StructureEditorController }) {
  if (controller.loadError !== null) return null;
  if (controller.snapshot === null) {
    return (
      <p className="structure-edit__loading" data-testid="structure-edit-loading" role="status">
        <span className="mr-1.5 inline-flex align-middle">
          <Loader2 aria-hidden className="size-3.5 animate-spin" />
        </span>
        加载中…
      </p>
    );
  }
  return (
    <div
      className="structure-edit__status"
      data-testid="structure-edit-status"
      data-tone={controller.tone}
      role="status"
    >
      <span className="structure-edit__status-label">{controller.statusText}</span>
      <span className="structure-edit__status-detail">{controller.statusDetail}</span>
    </div>
  );
}
