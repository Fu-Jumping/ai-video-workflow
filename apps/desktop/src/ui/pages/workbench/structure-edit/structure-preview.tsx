import { Button } from "../../../components/ui/button.js";
import { Checkbox } from "../../../components/ui/checkbox.js";
import {
  STRUCTURE_COPY,
  changeTypeLabel,
  fileDisplayName,
  nodeKindLabel,
  nodeLabel,
  previewHeadline,
  recheckReasonLabel,
} from "../../../lib/structure-edit-view.js";
import type { StructureNode } from "../../../lib/workbench-contracts.js";
import type { StructureEditorController } from "./use-structure-editor.js";

type PreviewChange = NonNullable<StructureEditorController["preview"]>["changes"][number];

function parentLabel(nodesById: ReadonlyMap<string, StructureNode>, parentId: string | null): string {
  if (parentId === null) return "分镜与镜头根";
  return nodeLabel(nodesById, parentId);
}

/** 变化明细：只讲创作侧看得懂的旧新差异，不暴露 id、路径与指纹。 */
function changeDetail(change: PreviewChange, nodesById: ReadonlyMap<string, StructureNode>): string | null {
  const before = change.before;
  const after = change.after;
  if (change.type === "rename" && before !== undefined && after !== undefined && before.name !== after.name) {
    return before.name + " → " + after.name;
  }
  if (change.type === "reorder" && before !== undefined && after !== undefined) {
    return "第 " + String(before.position) + " 位 → 第 " + String(after.position) + " 位";
  }
  if (change.type === "move" && before !== undefined && after !== undefined) {
    return "从「" + parentLabel(nodesById, before.parentId) + "」移到「" + parentLabel(nodesById, after.parentId) + "」，第 " + String(after.position) + " 位";
  }
  if (change.type === "add" && after !== undefined) {
    return "插到「" + parentLabel(nodesById, after.parentId) + "」第 " + String(after.position) + " 位";
  }
  return null;
}

/** 预览影响：确认范围、影响节点、待重看、删除清单、备份范围，先看清楚再确认。 */
export function StructurePreview({ controller }: { controller: StructureEditorController }) {
  const preview = controller.preview;
  if (preview === null) return null;
  const nodesById = controller.nodesById;
  const deletion = preview.deletion;
  const recheck = preview.impact.needsRecheck;
  // 删除类变化已在下方“删除影响”逐项列出，这里不重复。
  const changes = preview.changes.filter((change) => change.type !== "delete");
  return (
    <section className="structure-edit__preview" data-testid="structure-preview" aria-label={STRUCTURE_COPY.previewTitle}>
      <h3 className="structure-edit__section-title">{STRUCTURE_COPY.previewTitle}</h3>
      <p className="structure-edit__headline">{previewHeadline(preview)}</p>
      <div className="structure-edit__block">
        <h4 className="structure-edit__subtitle">涉及文件</h4>
        <ul className="structure-edit__list" data-testid="structure-preview-files">
          {preview.confirmationScope.map((relPath) => (
            <li key={relPath} className="structure-edit__list-item">
              <span className="structure-edit__list-name">{fileDisplayName(relPath)}</span>
              <span className="structure-edit__tag">{STRUCTURE_COPY.backup}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="structure-edit__block">
        <h4 className="structure-edit__subtitle">受影响节点</h4>
        <ul className="structure-edit__list" data-testid="structure-preview-impact">
          {preview.impact.directNodes.length === 0 ? (
            <li className="structure-edit__list-item">无</li>
          ) : (
            preview.impact.directNodes.map((nodeId) => {
              const node = nodesById.get(nodeId);
              return (
                <li key={nodeId} className="structure-edit__list-item">
                  <span className="structure-edit__list-name">{nodeLabel(nodesById, nodeId)}</span>
                  {node === undefined ? null : <span className="structure-edit__tag">{nodeKindLabel(node.kind)}</span>}
                </li>
              );
            })
          )}
        </ul>
        {preview.impact.indirectNodes.length === 0 ? null : (
          <p className="structure-edit__meta">
            另有 {String(preview.impact.indirectNodes.length)} 个下级节点受影响
          </p>
        )}
      </div>
      <div className="structure-edit__block">
        <h4 className="structure-edit__subtitle">变更内容</h4>
        <ul className="structure-edit__list">
          {changes.length === 0 ? (
            <li className="structure-edit__list-item">仅删除（见下方清单）</li>
          ) : (
            changes.map((change, index) => {
              const detail = changeDetail(change, nodesById);
              return (
                <li key={change.nodeId + "-" + String(index)} className="structure-edit__list-item">
                  <span className="structure-edit__list-name">{nodeLabel(nodesById, change.nodeId)}</span>
                  <span className="structure-edit__tag">{changeTypeLabel(change.type)}</span>
                  {detail === null ? null : <span className="structure-edit__meta">{detail}</span>}
                </li>
              );
            })
          )}
        </ul>
      </div>
      <div className="structure-edit__block">
        <h4 className="structure-edit__subtitle">{STRUCTURE_COPY.recheck}</h4>
        {recheck.length === 0 ? (
          <p className="structure-edit__meta">无需重看</p>
        ) : (
          <ul className="structure-edit__list" data-testid="structure-preview-recheck">
            {recheck.map((item) => (
              <li key={item.nodeId + item.reason} className="structure-edit__list-item">
                <span className="structure-edit__list-name">{nodeLabel(nodesById, item.nodeId)}</span>
                <span className="structure-edit__tag">{recheckReasonLabel(item.reason)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {deletion === null ? null : (
        <div className="structure-edit__block structure-edit__block--danger" data-testid="structure-preview-deletion">
          <h4 className="structure-edit__subtitle">删除影响</h4>
          <ul className="structure-edit__list">
            {deletion.nodes.map((nodeId) => (
              <li key={nodeId} className="structure-edit__list-item">
                <span className="structure-edit__list-name">{nodeLabel(nodesById, nodeId)}</span>
              </li>
            ))}
          </ul>
          <p className="structure-edit__hint">{deletion.expectedResult}</p>
        </div>
      )}
      <div className="structure-edit__block" data-testid="structure-preview-backup">
        <h4 className="structure-edit__subtitle">备份范围</h4>
        {preview.backupPaths.length === 0 ? (
          <p className="structure-edit__meta">无需备份</p>
        ) : (
          <ul className="structure-edit__list">
            {preview.backupPaths.map((relPath) => (
              <li key={relPath} className="structure-edit__list-item">
                <span className="structure-edit__list-name">{fileDisplayName(relPath)}</span>
                <span className="structure-edit__tag">{STRUCTURE_COPY.backup}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="structure-edit__meta">写入前自动备份</p>
      </div>
      {controller.receipt === null ? (
        <div className="structure-edit__confirm">
          <p className="structure-edit__notice" id="structure-edit-notice" data-testid="structure-not-written">
            {STRUCTURE_COPY.notWrittenNotice}
          </p>
          {controller.stage === "failed" ? (
            <p className="structure-edit__hint" data-testid="structure-repreview-hint">
              请重新点击预览后再确认写入。
            </p>
          ) : null}
          <label className="structure-edit__check" htmlFor="structure-edit-confirm">
            <Checkbox
              id="structure-edit-confirm"
              checked={controller.confirmed}
              onChange={(event) => controller.setConfirmed(event.target.checked)}
              disabled={controller.busy || controller.readOnly || controller.stage !== "awaiting-confirmation"}
              aria-describedby="structure-edit-notice"
            />
            <span>{STRUCTURE_COPY.confirmCheckbox}</span>
          </label>
          <Button
            type="button"
            onClick={() => { void controller.applyPreview(); }}
            disabled={!controller.canWrite}
          >
            {controller.stage === "writing" ? STRUCTURE_COPY.writingAction : STRUCTURE_COPY.writeAction}
          </Button>
        </div>
      ) : (
        <p className="structure-edit__meta" data-testid="structure-preview-status">
          {controller.receipt.restore !== undefined
            ? (controller.receipt.restore.status === "success"
              ? "已按备份恢复"
              : controller.receipt.restore.status === "partial"
                ? "恢复仅部分完成"
                : "恢复未完成")
            : controller.receipt.files.some((file) => file.status === "written")
              ? "已写入"
              : "写入未完成"}
        </p>
      )}
    </section>
  );
}