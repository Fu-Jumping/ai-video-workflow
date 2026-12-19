// 切换低参考上限模型时的显式阻断弹窗：绝不静默丢弃用户的参考图，只允许勾减多余槽位或放弃切换。
import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { FocusTrapDialog } from "../focus-trap-dialog.js";
import type { ModelSwitchCheckResult } from "../../lib/references-client.js";
import type { AttachedReferenceSlot } from "./ReferenceSlotBar.js";

export function ModelSwitchBlockerDialog({
  check,
  slots,
  onCancel,
  onConfirmTrim,
}: {
  check: ModelSwitchCheckResult;
  slots: AttachedReferenceSlot[];
  onCancel: () => void;
  onConfirmTrim: (keptIndexes: number[], nextModel: string) => void;
}) {
  const [selectedToRemove, setSelectedToRemove] = useState<Set<number>>(() => new Set(check.overflowIndexes));

  useEffect(() => {
    setSelectedToRemove(new Set(check.overflowIndexes));
  }, [check]);

  const toggle = (idx: number): void => {
    setSelectedToRemove((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const keptIndexes = slots.map((_, idx) => idx).filter((idx) => !selectedToRemove.has(idx));
  const ready = keptIndexes.length <= check.maxRefs;

  return (
    <FocusTrapDialog
      label="参考图超限"
      testId="model-switch-blocker-dialog"
      onClose={onCancel}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4 pt-11"
    >
      <div className="wb-dialog w-full max-w-md border-[var(--wb-warn)]/40 p-4 text-[var(--wb-ink)]">
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-[var(--wb-warn)]">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
          <span>参考图超出上限</span>
        </div>
        <p className="mb-3 text-xs leading-relaxed text-[var(--wb-ink-2)]">
          {check.message}
        </p>

        <div className="mb-3 flex max-h-48 flex-col gap-1.5 overflow-y-auto">
          {slots.map((slot, idx) => (
            <label
              key={`${slot.id}-${idx}`}
              className="flex cursor-pointer items-center gap-2 rounded bg-[var(--wb-panel-2)] px-2.5 py-1.5 text-xs"
            >
              <input
                type="checkbox"
                checked={selectedToRemove.has(idx)}
                onChange={() => toggle(idx)}
              />
              <span className="font-mono text-[11px] text-[var(--wb-ink-3)]">{`#${idx + 1}`}</span>
              <span className="min-w-0 flex-1 truncate">{slot.title}</span>
            </label>
          ))}
        </div>

        <p className="mb-3 text-[11px] text-[var(--wb-ink-2)]">
          {ready
            ? `保留 ${keptIndexes.length} / ${check.maxRefs} 张`
            : `还需移除 ${keptIndexes.length - check.maxRefs} 张`}
        </p>

        <div className="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="btn btn-sm btn-soft"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!ready}
            onClick={() => onConfirmTrim(keptIndexes, check.toModel)}
            title="移除多余参考图"
            style={{ background: "var(--wb-accent, var(--wb-primary))", color: "var(--wb-on-primary)" }}
            className="rounded border border-transparent px-3 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-[var(--wb-focus-blue)]"
          >
            移除
          </button>
        </div>
      </div>
    </FocusTrapDialog>
  );
}
