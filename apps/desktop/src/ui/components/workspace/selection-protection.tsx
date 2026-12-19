import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "../ui/button.js";
import { FocusTrapDialog } from "../focus-trap-dialog.js";
import { cancelSelectionLeave, finishSelectionLeave, getSelectionLeave, subscribeSelections } from "./proposal-selection-store.js";

/**
 * 离开保护：细选（逐处勾选）尚未保存时先停下来。
 * 统一用词：确认 / 写入 / 待审核 / 未验证；错误提示先给下一步，原始错误只进「技术明细」。
 */
export function SelectionProtection() {
  const leave = useSyncExternalStore(subscribeSelections, getSelectionLeave);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!leave) {
      setError(null);
    }
  }, [leave]);
  if (!leave) return null;
  const stayHere = (): void => {
    setError(null);
    cancelSelectionLeave();
  };
  const finish = async (save: boolean): Promise<void> => {
    setBusy(true); setError(null);
    try { await finishSelectionLeave(save); } catch (cause: unknown) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <div className="fixed inset-0 z-[85] grid place-items-center bg-black/30 p-4 pt-11">
    <FocusTrapDialog label="选择尚未保存" onClose={() => { if (!busy) stayHere(); }} className="rounded-md border bg-canvas p-5 max-w-lg space-y-3">
      <p>当前选择尚未保存（未改动正式文档）。</p>
      {error !== null && <p role="alert" data-testid="selection-save-error">保存失败，可重试或放弃更改离开（未改动正式文档）。</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => void finish(true)}>保存离开</Button>
        <Button variant="outline" disabled={busy} onClick={() => void finish(false)}>不保存</Button>
        <Button variant="outline" disabled={busy} onClick={stayHere}>留在此页</Button>
      </div>
      {error !== null && <details className="text-body-sm" data-testid="selection-save-error-detail">
        <summary>技术明细</summary>
        <p className="break-all">{error}</p>
      </details>}
    </FocusTrapDialog>
  </div>;
}
