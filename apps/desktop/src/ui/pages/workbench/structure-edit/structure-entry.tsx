import { Badge } from "../../../components/ui/badge.js";
import { STRUCTURE_COPY } from "../../../lib/structure-edit-view.js";
import type { StructureTone } from "../../../lib/structure-edit-view.js";
import type { StructureEditorController } from "./use-structure-editor.js";

export interface StructureEntryProps {
  controller: StructureEditorController;
  contextLabel?: string;
}

/**
 * 阶段色调 → Badge 变体：working 用带脉动圆点的 running，
 * 让“读取中 / 预览中 / 写入中”与静止的 neutral 一眼可分。
 */
function badgeVariant(tone: StructureTone): "default" | "secondary" | "destructive" | "outline" | "running" {
  if (tone === "success") return "default";
  if (tone === "danger") return "destructive";
  if (tone === "warning") return "outline";
  if (tone === "working") return "running";
  return "secondary";
}

/** 收起状态的入口内容：当前对象 + 当前阶段，一次点击即可展开；不暴露内部 nodeId、路径与英文状态码。 */
export function StructureEntry({ controller, contextLabel }: StructureEntryProps) {
  const supplied = (contextLabel ?? "").trim();
  const context = supplied === "" ? controller.shotLabel : supplied;
  return (
    <span className="structure-edit__entry" data-testid="structure-edit-entry">
      <span className="structure-edit__entry-main">
        <span className="structure-edit__entry-title">{STRUCTURE_COPY.entryTitle}</span>
        <span className="structure-edit__entry-context">{context}</span>
      </span>
      <Badge variant={badgeVariant(controller.tone)} className="structure-edit__entry-badge">
        {controller.statusText}
      </Badge>
    </span>
  );
}
