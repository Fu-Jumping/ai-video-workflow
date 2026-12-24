// Accessible multilingual popover selector for Start titlebar and Sidebar rail.
// Always displays native language autonyms (with data-i18n-skip="true") so users can always recover their own language.
import { Check, Languages, Monitor } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { desktopClient } from "../lib/api-client.js";
import {
  LOCALE_LIST,
  LOCALE_METADATA,
  setLocaleMode,
  translateText,
  useLocale,
  useLocaleMode,
  type LocaleMode,
} from "../lib/i18n.js";
import { hasOpenModalDialog, isImeComposing } from "../lib/keyboard-guards.js";

let localeSaveSeq = 0;

export interface LocalePickerProps {
  placement: "titlebar" | "sidebar";
  testId: string;
}

export function LocalePicker({ placement, testId }: LocalePickerProps) {
  const effectiveLocale = useLocale();
  const localeMode = useLocaleMode();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pointerDownInsideRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    const wrap = wrapRef.current;
    if (!wrap) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (event.target instanceof Node && wrap.contains(event.target)) {
        pointerDownInsideRef.current = true;
      } else {
        pointerDownInsideRef.current = false;
        setOpen(false);
      }
    };
    const onPointerUp = (): void => {
      pointerDownInsideRef.current = false;
    };
    const onFocusOut = (event: FocusEvent): void => {
      const next = event.relatedTarget;
      if (next instanceof Node && wrap.contains(next)) return;
      if (next === null && pointerDownInsideRef.current) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposing(event) || hasOpenModalDialog()) return;
      if (!(event.target instanceof Node) || !wrap.contains(event.target)) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (event.key === "Tab") {
        setOpen(false);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
        if (!items || items.length === 0) return;
        event.preventDefault();
        const activeIdx = Array.from(items).findIndex((el) => el === document.activeElement);
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIdx = activeIdx < 0 ? (delta > 0 ? 0 : items.length - 1) : (activeIdx + delta + items.length) % items.length;
        items[nextIdx]?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("mouseup", onPointerUp);
    wrap.addEventListener("focusout", onFocusOut);
    wrap.addEventListener("keydown", onKeyDown);
    return () => {
      pointerDownInsideRef.current = false;
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("mouseup", onPointerUp);
      wrap.removeEventListener("focusout", onFocusOut);
      wrap.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const handleSelect = (next: LocaleMode): void => {
    setOpen(false);
    triggerRef.current?.focus();
    setLocaleMode(next);
    const seq = ++localeSaveSeq;
    window.dispatchEvent(new CustomEvent("avw-locale-save-error", { detail: { message: null } }));
    if (typeof window !== "undefined" && window.desktop !== undefined) {
      void desktopClient.saveAppSettings({ localeMode: next }).catch((error: unknown) => {
        if (seq !== localeSaveSeq) return;
        const detail = error instanceof Error ? error.message : String(error);
        window.dispatchEvent(
          new CustomEvent("avw-locale-save-error", {
            detail: { message: `语言设置未保存（下次启动可能恢复）：${detail}` },
          }),
        );
      });
    }
  };

  const currentMeta = LOCALE_METADATA[effectiveLocale];
  const labelText = translateText("切换界面语言", effectiveLocale);
  const systemLabel = translateText("系统默认", effectiveLocale);
  const triggerTitle = `${labelText} (${currentMeta.autonym})`;

  return (
    <div ref={wrapRef} className={`locale-picker locale-picker--${placement}`}>
      <button
        ref={triggerRef}
        type="button"
        className={placement === "titlebar" ? "app-titlebar__action locale-picker__trigger" : "app-sidebar__link locale-picker__trigger"}
        data-testid={testId}
        data-locale={effectiveLocale}
        aria-label={labelText}
        aria-haspopup="menu"
        aria-expanded={open}
        title={triggerTitle}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Languages aria-hidden size={placement === "titlebar" ? 15 : 18} strokeWidth={placement === "titlebar" ? 1.6 : 1.65} />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={labelText}
          className={`locale-picker__menu locale-picker__menu--${placement}`}
          data-testid={`${testId}-menu`}
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={localeMode === "system"}
            className="locale-picker__item"
            data-locale-option="system"
            data-active={localeMode === "system" ? "true" : "false"}
            onClick={() => handleSelect("system")}
          >
            <span className="locale-picker__check" aria-hidden>
              {localeMode === "system" ? <Check size={13} strokeWidth={2.2} /> : <Monitor size={12} strokeWidth={1.6} opacity={0.55} />}
            </span>
            <span className="locale-picker__name">{systemLabel}</span>
            <span className="locale-picker__badge" data-i18n-skip="true">
              {currentMeta.shortBadge}
            </span>
          </button>

          <div className="locale-picker__divider" role="separator" />

          {LOCALE_LIST.map((item) => {
            const selected = localeMode === item.code;
            return (
              <button
                key={item.code}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className="locale-picker__item"
                data-locale-option={item.code}
                data-active={selected ? "true" : "false"}
                onClick={() => handleSelect(item.code)}
              >
                <span className="locale-picker__check" aria-hidden>
                  {selected ? <Check size={13} strokeWidth={2.2} /> : null}
                </span>
                <span className="locale-picker__name" data-i18n-skip="true">
                  {item.autonym}
                </span>
                <span className="locale-picker__badge" data-i18n-skip="true">
                  {item.shortBadge}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
