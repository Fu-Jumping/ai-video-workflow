import { X } from "lucide-react";
import { useSyncExternalStore } from "react";
import {
  clearCompletions,
  dismissCompletion,
  getCompletions,
  subscribeCompletions,
  type CompletionReceipt,
} from "../lib/completion-store.js";
import { routeHref } from "../lib/router.js";
import { getOpenSummary, subscribeOpenSummary } from "../lib/session-store.js";
import type { OpenProjectSummary } from "../lib/types.js";

function findShotTitle(summary: OpenProjectSummary | null, shotId: string): string | null {
  if (!summary) return null;
  for (const scene of summary.scenes) {
    for (const group of scene.groups) {
      for (const shot of group.shots) {
        if (shot.shotId === shotId && shot.displayName && shot.displayName.trim().length > 0) {
          return shot.displayName.trim();
        }
      }
    }
  }
  return null;
}

function receiptTargetLabel(item: CompletionReceipt, summary: OpenProjectSummary | null): string {
  const prefix = item.kind === "proposal" ? "去提案" : "去镜头";
  const explicitTitle = item.title?.trim();
  if (explicitTitle) return `${prefix} ${explicitTitle}`;
  if (item.kind === "shot") {
    const shotTitle = findShotTitle(summary, item.id);
    if (shotTitle) return `${prefix} ${shotTitle}`;
  }
  return `${prefix} ${item.id}`;
}

export function CompletionReceipts() {
  const receipts = useSyncExternalStore(subscribeCompletions, getCompletions);
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  if (!receipts.length) return null;

  const okCount = receipts.filter((item) => item.ok).length;
  const failCount = receipts.length - okCount;
  const summaryText =
    failCount === 0
      ? `已完成 ${okCount} 项`
      : okCount === 0
        ? `处理失败 ${failCount} 项`
        : `已完成 ${okCount} 项，失败 ${failCount} 项`;

  return (
    <section className="completion-receipts" aria-label="处理回执" data-testid="completion-receipts">
      <details open>
        <summary className="flex items-center justify-between gap-2">
          <span>{summaryText}</span>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-[var(--wb-ink-2)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] cursor-pointer"
            aria-label="关闭处理回执"
            title="清除并关闭"
            data-testid="completion-receipts-clear"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              clearCompletions();
            }}
          >
            <X aria-hidden size={12} />
            <span>关闭</span>
          </button>
        </summary>
        <ul>
          {receipts.map((item) => (
            <li key={item.key} data-testid="completion-receipt" data-ok={item.ok} className="flex items-center justify-between gap-2">
              <span>
                <span className={item.ok ? "" : "text-destructive"}>{item.text}</span>{" "}
                <a
                  href={routeHref("review", item.kind === "proposal" ? { proposal: item.id } : { shot: item.id })}
                  title={item.id}
                >
                  {receiptTargetLabel(item, summary)}
                </a>
              </span>
              <button
                type="button"
                className="inline-grid place-items-center rounded p-0.5 text-[var(--wb-ink-3)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] cursor-pointer"
                aria-label="关闭此条回执"
                title="关闭此条回执"
                data-testid={`completion-receipt-dismiss-${item.key}`}
                onClick={() => dismissCompletion(item.key)}
              >
                <X aria-hidden size={12} />
              </button>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
