// 灯箱大图对比组件：支持单图放大与原图/裁切对照浏览，所有按钮 <= 4 字且右对齐。
import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { FocusTrapDialog } from "../focus-trap-dialog.js";

export interface LightboxImageItem {
  label: string;
  src: string;
  mediaKind?: "image" | "video";
}

export function LightboxCompare({
  title,
  items,
  initialIndex = 0,
  onClose,
}: {
  title: string;
  items: LightboxImageItem[];
  initialIndex?: number;
  onClose: () => void;
}) {
  const activeFigureRef = useRef<HTMLElement | null>(null);
  const clampedIndex = items.length > 0 ? Math.max(0, Math.min(items.length - 1, initialIndex)) : 0;

  useEffect(() => {
    if (items.length === 0) return;
    activeFigureRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [clampedIndex, items.length]);

  if (items.length === 0) return null;

  return (
    <FocusTrapDialog
      label={title}
      testId="reference-lightbox-compare"
      onClose={onClose}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/75 p-4 pt-11"
    >
      <div className="wb-dialog flex max-h-[85dvh] w-full max-w-4xl flex-col p-4 text-[var(--wb-ink)]">
        <header className="mb-3 flex items-center justify-between gap-2 border-b border-[var(--wb-hairline)] pb-2">
          <h2 className="truncate text-sm font-semibold">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="btn btn-sm btn-soft"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
            <span>关闭</span>
          </button>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto md:grid-cols-2">
          {items.map((item, idx) => {
            const isActive = idx === clampedIndex;
            return (
              <figure
                key={`${item.label}-${idx}`}
                ref={isActive ? activeFigureRef : undefined}
                data-active={isActive ? "true" : undefined}
                className={
                  isActive
                    ? "flex flex-col gap-1.5 rounded border-2 border-[var(--wb-accent)] bg-[var(--wb-panel-2)] p-2"
                    : "flex flex-col gap-1.5 rounded border border-[var(--wb-hairline)] bg-[var(--wb-panel-2)] p-2"
                }
              >
                <figcaption className="text-xs text-[var(--wb-ink-2)]">{item.label}</figcaption>
                {item.mediaKind === "video" ? (
                  <video
                    src={item.src}
                    controls
                    playsInline
                    aria-label={item.label}
                    className="max-h-[60vh] w-full object-contain"
                  />
                ) : (
                  <img src={item.src} alt={item.label} className="max-h-[60vh] w-full object-contain" />
                )}
              </figure>
            );
          })}
        </div>
      </div>
    </FocusTrapDialog>
  );
}
