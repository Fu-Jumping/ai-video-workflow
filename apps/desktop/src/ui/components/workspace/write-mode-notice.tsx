import { ChevronDown, Lock, RefreshCw, ShieldCheck, Zap } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { desktopClient } from "../../lib/api-client.js";
import { hasOpenModalDialog, isImeComposing } from "../../lib/keyboard-guards.js";
import type { WriteMode, WriteModeInfo } from "../../lib/types.js";
import { cn } from "../../lib/utils.js";

const MODE_LABELS: Record<WriteMode, string> = {
  readonly: "只读档",
  approval: "审批档",
  direct: "直写档",
};

const MODE_DESCRIPTIONS: Record<WriteMode, string> = {
  readonly: "仅查看，不可修改正式文稿",
  approval: "修改需人工确认后再写入",
  direct: "日常修改直接保存，高风险改动仍需确认",
};

const WRITE_MODES: readonly WriteMode[] = ["readonly", "approval", "direct"];

/** 写入模式快速切换徽章（只读 / 审批档 / 直写档）。 */
export function WriteModeBadge() {
  const [info, setInfo] = useState<WriteModeInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const seq = ++requestSeqRef.current;
    desktopClient.writeMode().then((modeResult) => {
      if (cancelled || seq !== requestSeqRef.current) return;
      setFailed(false);
      setInfo(modeResult);
    }).catch(() => {
      if (!cancelled && seq === requestSeqRef.current) setFailed(true);
    });

    const onSettingsUpdated = (event: Event): void => {
      const detail = (event as CustomEvent<{ writeMode?: WriteMode | { value?: WriteMode; source?: WriteModeInfo["source"] } }>).detail;
      const nextMode = typeof detail?.writeMode === "string" ? detail.writeMode : detail?.writeMode?.value;
      const nextSource = typeof detail?.writeMode === "object" && detail?.writeMode?.source
        ? detail.writeMode.source
        : undefined;
      if (nextMode) {
        requestSeqRef.current += 1;
        setFailed(false);
        setInfo((prev) => ({
          mode: nextMode,
          source: nextSource ?? "settings",
          envVar: prev?.envVar ?? "AVW_DESKTOP_WRITE_MODE",
          ...(prev?.envValue !== undefined ? { envValue: prev.envValue } : {}),
        }));
      }
    };
    window.addEventListener("avw-settings-updated", onSettingsUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener("avw-settings-updated", onSettingsUpdated);
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Element) || !containerRef.current?.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event) || hasOpenModalDialog()) return;
      event.preventDefault();
      setMenuOpen(false);
      triggerBtnRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (saveError === null) return;
    const timer = setTimeout(() => setSaveError(null), 4000);
    return () => clearTimeout(timer);
  }, [saveError]);

  const retryLoadMode = async (): Promise<void> => {
    if (inFlightRef.current > 0) return;
    const seq = ++requestSeqRef.current;
    inFlightRef.current += 1;
    setBusy(true);
    setSaveError(null);
    try {
      const modeResult = await desktopClient.writeMode();
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setFailed(false);
      setInfo(modeResult);
    } catch {
      if (mountedRef.current && seq === requestSeqRef.current) setFailed(true);
    } finally {
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      if (mountedRef.current) setBusy(inFlightRef.current > 0);
    }
  };

  const switchMode = async (next: WriteMode): Promise<void> => {
    setMenuOpen(false);
    setSaveError(null);
    if (inFlightRef.current > 0 || info?.mode === next) return;
    const seq = ++requestSeqRef.current;
    inFlightRef.current += 1;
    setBusy(true);
    try {
      const saved = await desktopClient.saveAppSettings({ writeMode: next });
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setFailed(false);
      setInfo((prev) => ({
        mode: saved.writeMode?.value ?? next,
        source: saved.writeMode?.source ?? prev?.source ?? "settings",
        envVar: prev?.envVar ?? "AVW_DESKTOP_WRITE_MODE",
        ...(prev?.envValue !== undefined ? { envValue: prev.envValue } : {}),
      }));
      window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: saved }));
    } catch (cause: unknown) {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setSaveError(cause instanceof Error ? cause.message : "切换写入模式失败");
      }
    } finally {
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      if (mountedRef.current) setBusy(inFlightRef.current > 0);
    }
  };

  if (info === null && !failed) return null;

  const mode = info?.mode ?? null;
  const sourceText = info === null
    ? ""
    : info.source === "settings"
      ? "来自设置"
      : info.source === "env"
        ? `来自环境变量 ${info.envVar}${info.envValue === undefined ? "" : `=${info.envValue}`}`
        : "默认档位";

  const ModeIcon = mode === "readonly" ? Lock : mode === "direct" ? Zap : ShieldCheck;

  return (
    <div ref={containerRef} className="relative inline-flex items-center gap-1.5">
      {mode === null ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void retryLoadMode()}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--wb-border)] bg-[var(--wb-surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--wb-text-2)] transition-colors cursor-pointer hover:border-[var(--wb-border-strong)] hover:text-[var(--wb-text)]"
          title="无法读取写入模式，点击重试"
          data-testid="write-mode-notice"
          data-mode="unknown"
        >
          <RefreshCw aria-hidden size={11} />
          <span>未知</span>
        </button>
      ) : (
        <button
          ref={triggerBtnRef}
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={busy}
          data-testid="write-mode-notice"
          data-mode={mode}
          title={`${MODE_DESCRIPTIONS[mode]}｜${sourceText}`}
          onClick={() => {
            setSaveError(null);
            setMenuOpen((open) => !open);
          }}
          className={cn(
            "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
            mode === "readonly"
              ? "border-[var(--wb-warn)]/40 bg-[var(--wb-warn)]/12 text-[var(--wb-warn)] hover:bg-[var(--wb-warn)]/20"
              : mode === "direct"
                ? "border-[var(--wb-accent)]/40 bg-[var(--wb-accent-soft)] text-[var(--wb-accent)] hover:bg-[var(--wb-accent)]/20"
                : "border-[var(--wb-border)] bg-[var(--wb-surface-2)] text-[var(--wb-text-2)] hover:text-[var(--wb-text)] hover:border-[var(--wb-border-strong)]",
          )}
        >
          <ModeIcon aria-hidden size={11} />
          <span>{MODE_LABELS[mode]}</span>
          <ChevronDown aria-hidden size={11} />
        </button>
      )}
      {menuOpen && mode !== null && (
        <div
          role="menu"
          aria-label="切换写入模式"
          data-testid="write-mode-menu"
          className="absolute right-0 top-full z-40 mt-1 w-56 rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] p-1 shadow-lg"
        >
          {WRITE_MODES.map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="menuitemradio"
              aria-checked={mode === candidate}
              data-testid={`write-mode-option-${candidate}`}
              onClick={() => void switchMode(candidate)}
              className={cn(
                "flex w-full flex-col items-start gap-0.5 rounded-md px-2.5 py-1.5 text-left transition-colors cursor-pointer",
                mode === candidate
                  ? "bg-[var(--wb-accent-soft)] text-[var(--wb-text)]"
                  : "text-[var(--wb-text-2)] hover:bg-[var(--wb-surface-2)] hover:text-[var(--wb-text)]",
              )}
            >
              <span className="text-xs font-medium">{MODE_LABELS[candidate]}</span>
              <span className="text-[11px] text-[var(--wb-text-3)]">{MODE_DESCRIPTIONS[candidate]}</span>
            </button>
          ))}
        </div>
      )}
      {saveError !== null && (
        <span
          role="alert"
          data-testid="write-mode-error"
          className="text-[11px] text-[var(--wb-danger)]"
        >
          {saveError}
        </span>
      )}
    </div>
  );
}
