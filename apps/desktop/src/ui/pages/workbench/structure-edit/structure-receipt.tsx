import { Button } from "../../../components/ui/button.js";
import { Checkbox } from "../../../components/ui/checkbox.js";
import {
  STRUCTURE_COPY,
  fileDisplayName,
  fileStatusLabel,
  nodeLabel,
  receiptCounts,
  receiptErrorMessage,
  receiptFileMessage,
  receiptHeadline,
  receiptTone,
  recheckReasonLabel,
  restoreCounts,
  restoreErrorMessage,
  restoreFileMessage,
  restoreFileStatusLabel,
  restoreStatusLabel,
} from "../../../lib/structure-edit-view.js";
import type { StructureReceipt } from "../../../lib/workbench-contracts.js";
import type { StructureEditorController } from "./use-structure-editor.js";

/** 逐项文件动作提示：只有新建与删除需要额外说明，覆盖写入由状态标签自身说清。 */
const ACTION_NOTES: Record<StructureReceipt["files"][number]["action"], string | null> = {
  create: "本次新建",
  update: null,
  delete: "本次删除",
};

/** 逐项回执与按备份恢复；部分完成、冲突、失败都按服务返回的真实状态展示，不美化。 */
export function StructureReceiptView({ controller }: { controller: StructureEditorController }) {
  const receipt = controller.receipt;
  if (receipt === null) return null;
  const restore = receipt.restore;
  const counts = receiptCounts(receipt);
  const missing = counts.total - counts.written;
  // 主视图只显示中文状态说明；原始错误（可含路径/JSON/内部编号）只进下方技术明细。
  const receiptProblem = receiptErrorMessage(receipt);
  const restoreProblem = restore === undefined ? null : restoreErrorMessage(restore);
  // 只有出现真实失败或跳过时才单独说明；写入中/备份失败等“尚未写入”由状态标签与错误本身说清，不重复。
  const failedOrSkipped = counts.failed + counts.skipped;
  const problemFacts: string[] = [];
  if (counts.failed > 0) problemFacts.push("写入失败 " + String(counts.failed) + " 项");
  if (counts.skipped > 0) problemFacts.push("已跳过 " + String(counts.skipped) + " 项");
  if (counts.pending > 0 && failedOrSkipped > 0) problemFacts.push("尚未写入 " + String(counts.pending) + " 项");
  const restoreFacts = restore === undefined ? null : restoreCounts(restore);
  const restoreSummary: string[] = [];
  if (restoreFacts !== null) {
    restoreSummary.push("共 " + String(restoreFacts.total) + " 项");
    restoreSummary.push("已恢复 " + String(restoreFacts.restored) + " 项");
    restoreSummary.push("无需恢复 " + String(restoreFacts.unchanged) + " 项");
    if (restoreFacts.failed > 0) restoreSummary.push("恢复失败 " + String(restoreFacts.failed) + " 项");
    if (restoreFacts.skipped > 0) restoreSummary.push("已跳过 " + String(restoreFacts.skipped) + " 项");
  }
  return (
    <section className="structure-edit__receipt" data-testid="structure-receipt" data-tone={receiptTone(receipt.status)} aria-label={STRUCTURE_COPY.receiptTitle}>
      <h3 className="structure-edit__section-title">{STRUCTURE_COPY.receiptTitle}</h3>
      <p className="structure-edit__headline">{receiptHeadline(receipt)}</p>
      <div className="structure-edit__block" data-testid="structure-receipt-impact">
        <h4 className="structure-edit__subtitle">影响与重看</h4>
        <p className="structure-edit__meta">
          {"涉及 " + String(receipt.impact.affectedNodes.length) + " 个节点"}
        </p>
        <p className="structure-edit__meta">{STRUCTURE_COPY.recheck}</p>
        {receipt.impact.needsRecheck.length === 0 ? (
          <p className="structure-edit__meta">无需重看</p>
        ) : (
          <ul className="structure-edit__list" data-testid="structure-receipt-recheck">
            {receipt.impact.needsRecheck.map((item) => (
              <li key={item.nodeId + item.reason} className="structure-edit__list-item">
                <span className="structure-edit__list-name">{nodeLabel(controller.nodesById, item.nodeId)}</span>
                <span className="structure-edit__tag">{recheckReasonLabel(item.reason)}</span>
              </li>
            ))}
          </ul>
        )}
        {receipt.impact.invalidatedDraftIds === undefined || receipt.impact.invalidatedDraftIds.length === 0 ? null : (
          <p className="structure-edit__meta">
            {String(receipt.impact.invalidatedDraftIds.length) + " 份关联草稿已失效"}
          </p>
        )}
      </div>
      {problemFacts.length === 0 ? null : (
        <p className="structure-edit__meta">共 {String(counts.total)} 项，已写入 {String(counts.written)} 项，未完成 {String(missing)} 项：{problemFacts.join(" · ")}</p>
      )}
      <ul className="structure-edit__list">
        {receipt.files.map((file) => {
          const problem = receiptFileMessage(file);
          return (
            <li key={file.relPath} className="structure-edit__list-item" data-testid="structure-receipt-file">
              <span className="structure-edit__list-name">{fileDisplayName(file.relPath)}</span>
              <span className="structure-edit__tag">{fileStatusLabel(file.status)}</span>
              {ACTION_NOTES[file.action] === null ? null : <span className="structure-edit__meta">{ACTION_NOTES[file.action]}</span>}
              {problem === null ? null : (
                <span className="structure-edit__meta" data-testid="structure-receipt-file-problem">{problem}</span>
              )}
            </li>
          );
        })}
      </ul>
      {receiptProblem === null ? null : (
        <p className="structure-edit__error" role="alert" data-testid="structure-receipt-error">{receiptProblem}</p>
      )}
      {controller.restorable ? (
        <div className="structure-edit__restore" data-testid="structure-restore">
          <p className="structure-edit__hint">
            {STRUCTURE_COPY.restorable}，将覆盖本次涉及的 {String(counts.total)} 个文件
          </p>
          <p className="structure-edit__meta">
            {"范围：" + receipt.files.map((file) => fileDisplayName(file.relPath)).join("、")}
          </p>
          <label className="structure-edit__check" htmlFor="structure-edit-restore-confirm">
            <Checkbox
              id="structure-edit-restore-confirm"
              checked={controller.restoreConfirmed}
              onChange={(event) => controller.setRestoreConfirmed(event.target.checked)}
              disabled={controller.busy || controller.readOnly}
            />
            <span>{STRUCTURE_COPY.restoreConfirm}</span>
          </label>
          <Button
            type="button"
            variant="outline"
            onClick={() => { void controller.restoreReceipt(); }}
            disabled={!controller.canRestore}
          >
            {STRUCTURE_COPY.restoreAction}
          </Button>
        </div>
      ) : null}
      {restore === undefined ? null : (
        <div className="structure-edit__restore-receipt" data-testid="structure-restore-receipt" data-tone={restore.status === "success" ? "success" : "danger"}>
          <h4 className="structure-edit__subtitle">{restoreStatusLabel(restore.status)}</h4>
          <p className="structure-edit__meta">{restoreSummary.join(" · ")}</p>
          <ul className="structure-edit__list">
            {restore.files.map((file) => {
              const problem = restoreFileMessage(file);
              return (
                <li key={file.relPath} className="structure-edit__list-item" data-testid="structure-restore-file">
                  <span className="structure-edit__list-name">{fileDisplayName(file.relPath)}</span>
                  <span className="structure-edit__tag">{restoreFileStatusLabel(file.status)}</span>
                  {problem === null ? null : (
                    <span className="structure-edit__meta" data-testid="structure-restore-file-problem">{problem}</span>
                  )}
                </li>
              );
            })}
          </ul>
          {restoreProblem === null ? null : (
            <p className="structure-edit__error" role="alert" data-testid="structure-restore-error">{restoreProblem}</p>
          )}
        </div>
      )}
      <details className="structure-edit__technical">
        <summary>技术明细</summary>
        <ul className="structure-edit__technical-list">
          {receipt.files.map((file) => (
            <li key={"receipt-" + file.relPath}>
              {file.relPath} · {file.action} · {file.status}
              {file.reason === undefined ? null : " · 原因 " + file.reason}
            </li>
          ))}
          {receipt.error === undefined ? null : <li key="receipt-error">回执错误 {receipt.error}</li>}
          {restore === undefined ? null : restore.files.map((file) => (
            <li key={"restore-" + file.relPath}>
              {file.relPath} · <span>恢复</span> · {file.status}
              {file.reason === undefined ? null : " · 原因 " + file.reason}
            </li>
          ))}
          {restore?.error === undefined ? null : <li key="restore-error">恢复错误 {restore.error}</li>}
        </ul>
        <p className="structure-edit__meta">
          回执编号 {receipt.id} · 原始状态 {receipt.status} · 已写入 {String(counts.written)} / {String(counts.total)} 项。
        </p>
        {receipt.backupDirectory === null ? null : (
          <p className="structure-edit__meta">备份目录 {receipt.backupDirectory}</p>
        )}
        {restore === undefined ? null : (
          <p className="structure-edit__meta">恢复时间 {restore.at} · 恢复原始状态 {restore.status}</p>
        )}
      </details>
    </section>
  );
}
