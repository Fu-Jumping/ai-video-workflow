// 共用外部链接二次确认弹窗（F-P1-43 / U1-06）：
// - 展示解析域名与完整 URL；
// - 与 Electron 主进程安全策略对齐：对非 https: 与 punycode（xn--）/非 ASCII IDN 域名直接告警并禁用「继续打开」；
// - 确认打开时 await openExternalUrl 并检查布尔返回值，拦截时原地提示不静默关闭。
import { useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import { FocusTrapDialog } from "../focus-trap-dialog.js";
import { Button } from "./button.js";

export interface ParsedExternalLink {
  rawHref: string;
  protocol: "http:" | "https:";
  rawHost: string;
  punycodeHost: string;
  isHomographRisk: boolean;
  isInsecureProtocol: boolean;
  blockedReason: string | null;
}

function stripAuthorityPort(rawAuthority: string): string {
  const withoutUserInfo = rawAuthority.includes("@")
    ? rawAuthority.slice(rawAuthority.lastIndexOf("@") + 1)
    : rawAuthority;
  if (withoutUserInfo.startsWith("[")) {
    const closingBracket = withoutUserInfo.indexOf("]");
    return closingBracket >= 0 ? withoutUserInfo.slice(0, closingBracket + 1) : withoutUserInfo;
  }
  return withoutUserInfo.replace(/:\d+$/u, "");
}

export function analyzeExternalUrl(rawHref: string): ParsedExternalLink | null {
  try {
    const trimmed = rawHref.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
      return null;
    }
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    const authorityMatch = trimmed.match(/^https?:\/\/([^/?#\\]+)/iu);
    const rawHost = stripAuthorityPort(authorityMatch?.[1] ?? parsed.hostname);
    const punycodeHost = parsed.hostname;
    const hasPunycode = punycodeHost
      .toLowerCase()
      .split(".")
      .some((label) => label.startsWith("xn--"));
    const hasNonAscii = /[^\u0000-\u007f]/u.test(rawHost);
    const isHomographRisk = hasPunycode || hasNonAscii;
    const isInsecureProtocol = parsed.protocol !== "https:";
    let blockedReason: string | null = null;
    if (isInsecureProtocol) {
      blockedReason = "仅允许打开 HTTPS 安全链接，桌面安全策略已阻止明文 HTTP 地址。";
    } else if (isHomographRisk) {
      blockedReason = "桌面安全策略已阻止包含非 ASCII 或 Punycode（xn--）的国际化域名，无法直接打开。";
    }
    return {
      rawHref: trimmed,
      protocol: parsed.protocol,
      rawHost,
      punycodeHost,
      isHomographRisk,
      isInsecureProtocol,
      blockedReason,
    };
  } catch {
    return null;
  }
}

export interface ExternalLinkConfirmDialogProps {
  url: string | null;
  onClose: () => void;
  onConfirm?: (safeUrl: string) => void | Promise<void>;
  returnFocusRef?: RefObject<HTMLElement | null>;
  dialogTestId?: string;
  testIdPrefix?: string;
  title?: string;
  description?: string;
  overlayClassName?: string;
}

export function ExternalLinkConfirmDialog({
  url,
  onClose,
  onConfirm,
  returnFocusRef,
  dialogTestId,
  testIdPrefix = "external-link",
  title = "打开外部网页",
  description,
  overlayClassName = "fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4 pt-11",
}: ExternalLinkConfirmDialogProps): ReactElement | null {
  const info = useMemo(() => (url ? analyzeExternalUrl(url) : null), [url]);
  const [opening, setOpening] = useState(false);
  const [blockedError, setBlockedError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const openingRef = useRef(false);
  const confirmSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openingRef.current = false;
      confirmSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    confirmSeqRef.current += 1;
    openingRef.current = false;
    setOpening(false);
    setBlockedError(null);
  }, [url]);

  if (!info) return null;

  const isPreBlocked = info.blockedReason !== null;
  const requestClose = (): void => {
    if (!opening) onClose();
  };

  async function handleConfirm(): Promise<void> {
    if (!info || info.blockedReason !== null || opening || openingRef.current) {
      return;
    }
    const targetUrl = info.rawHref;
    const seq = ++confirmSeqRef.current;
    if (onConfirm) {
      openingRef.current = true;
      setOpening(true);
      setBlockedError(null);
      try {
        await onConfirm(targetUrl);
        if (!mountedRef.current || seq !== confirmSeqRef.current) return;
        onClose();
      } catch (error: unknown) {
        if (!mountedRef.current || seq !== confirmSeqRef.current) return;
        setBlockedError(error instanceof Error ? error.message : "安全策略已拦截该链接，未能打开。");
      } finally {
        if (seq === confirmSeqRef.current) {
          openingRef.current = false;
          if (mountedRef.current) setOpening(false);
        }
      }
      return;
    }
    const openExternal = window.desktop?.openExternalUrl;
    if (typeof openExternal !== "function") {
      setBlockedError("当前环境不支持直接打开外部网页，请复制链接访问。");
      return;
    }
    openingRef.current = true;
    setOpening(true);
    setBlockedError(null);
    try {
      const opened = await openExternal(targetUrl);
      if (!mountedRef.current || seq !== confirmSeqRef.current) return;
      if (opened === false) {
        setBlockedError("系统或安全策略已拦截该链接，未能打开外部网页。");
        return;
      }
      onClose();
    } catch (error: unknown) {
      if (!mountedRef.current || seq !== confirmSeqRef.current) return;
      setBlockedError(error instanceof Error ? error.message : "未能打开外部网页，请稍后重试。");
    } finally {
      if (seq === confirmSeqRef.current) {
        openingRef.current = false;
        if (mountedRef.current) setOpening(false);
      }
    }
  }

  return (
    <FocusTrapDialog
      label={title}
      onClose={requestClose}
      returnFocusRef={returnFocusRef}
      testId={dialogTestId ?? `${testIdPrefix}-dialog`}
      className={overlayClassName}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !opening) onClose();
      }}
    >
      <div className="w-full max-w-md space-y-3 rounded-lg border border-border bg-card p-5 text-card-foreground shadow-lg">
        <h2 className="text-base font-semibold">{title}</h2>
        {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
        <div className="space-y-1.5 text-sm">
          <div>
            <span className="text-muted-foreground">域名：</span>
            <span className="font-mono font-medium break-all" data-testid={`${testIdPrefix}-domain`}>
              {info.rawHost !== info.punycodeHost
                ? `${info.rawHost} (${info.punycodeHost})`
                : info.punycodeHost}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground">地址：</span>
            <span className="font-mono text-xs break-all" data-testid={`${testIdPrefix}-url`}>
              {info.rawHref}
            </span>
          </div>
        </div>
        {info.isInsecureProtocol && (
          <div
            role="alert"
            data-testid={`${testIdPrefix}-insecure-warning`}
            className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs text-destructive"
          >
            <p className="font-semibold">已拦截非 HTTPS 链接</p>
            <p className="mt-1 break-all">
              安全策略仅允许通过 HTTPS 打开外部网页，当前明文 HTTP 链接已禁止继续打开。
            </p>
          </div>
        )}
        {info.isHomographRisk && (
          <div
            role="alert"
            data-testid={`${testIdPrefix}-homograph-warning`}
            className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs text-destructive"
          >
            <p className="font-semibold">同形异义字钓鱼风险（已拦截）</p>
            <p className="mt-1 break-all">
              含非 ASCII 或 Punycode（xn--），实际解析为{" "}
              <span className="font-mono font-semibold">{info.punycodeHost}</span>，安全策略已禁止直接打开。
            </p>
          </div>
        )}
        {blockedError !== null && (
          <div
            role="alert"
            data-testid={`${testIdPrefix}-blocked-error`}
            className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs text-destructive"
          >
            {blockedError}
          </div>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={opening}
            data-testid={`${testIdPrefix}-cancel`}
            onClick={requestClose}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={isPreBlocked || opening}
            data-testid={`${testIdPrefix}-confirm`}
            onClick={() => void handleConfirm()}
          >
            {opening ? "打开中…" : "继续打开"}
          </Button>
        </div>
      </div>
    </FocusTrapDialog>
  );
}
