// 全步骤共享「交接 AI」快捷按钮：
// - 只读请求 GET /api/project/collab/handoff 并将交接指令写入剪贴板（readonly 模式同样可用）；
// - 按钮始终带轮廓、底色与图标，支持 hover / :focus-visible 反馈，绝不阻塞页面或修改项目文件。
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Loader2, Send } from "lucide-react";

import { collabClient, copyTextToClipboard, type CollabHandoffTarget } from "../../lib/collab-client.js";
import { cn } from "../../lib/utils.js";
import "../../pages/collab-center-pane.css";

export interface ExternalHandoffButtonProps {
  target: CollabHandoffTarget;
  shotId?: string;
  relPath?: string;
  label?: string;
  testId?: string;
  className?: string;
}

export function ExternalHandoffButton({
  target,
  shotId,
  relPath,
  label = "交接 AI",
  testId,
  className,
}: ExternalHandoffButtonProps) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const reqSeqRef = useRef(0);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback(() => {
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    if (errorTimerRef.current !== null) {
      clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      busyRef.current = false;
      clearTimers();
    };
  }, [clearTimers]);

  useEffect(() => {
    reqSeqRef.current += 1;
    busyRef.current = false;
    clearTimers();
    setBusy(false);
    setCopied(false);
    setError(null);
  }, [target, shotId, relPath, clearTimers]);

  const showError = useCallback((message: string) => {
    if (errorTimerRef.current !== null) clearTimeout(errorTimerRef.current);
    setError(message);
    errorTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setError(null);
      errorTimerRef.current = null;
    }, 4000);
  }, []);

  const handleClick = useCallback(async () => {
    if (busyRef.current || busy) return;
    busyRef.current = true;
    const seq = ++reqSeqRef.current;
    setBusy(true);
    setError(null);
    try {
      const result = await collabClient.getHandoff({
        target,
        ...(shotId && shotId.trim().length > 0 ? { shotId: shotId.trim() } : {}),
        ...(relPath && relPath.trim().length > 0 ? { relPath: relPath.trim() } : {}),
      });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const ok = await copyTextToClipboard(result.promptText);
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      if (!ok) {
        showError("复制失败");
        return;
      }
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
      setCopied(true);
      copiedTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopied(false);
        copiedTimerRef.current = null;
      }, 2000);
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      showError(cause instanceof Error && cause.message.trim().length > 0 ? cause.message : "生成指令失败");
    } finally {
      if (seq === reqSeqRef.current) {
        busyRef.current = false;
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    }
  }, [busy, relPath, shotId, showError, target]);

  const resolvedTestId = testId ?? `external-handoff-${target}`;

  return (
    <span className="external-handoff-wrap">
      <button
        type="button"
        className={cn("btn btn-sm btn-soft external-handoff-btn", className)}
        data-testid={resolvedTestId}
        data-copied={copied ? "true" : "false"}
        disabled={busy}
        title="复制当前步骤的外部 AI 交接指令"
        onClick={() => void handleClick()}
      >
        {busy ? (
          <Loader2 aria-hidden size={13} className="animate-spin" />
        ) : copied ? (
          <Check aria-hidden size={13} />
        ) : (
          <Send aria-hidden size={13} />
        )}
        <span>{busy ? "生成中…" : copied ? "已复制" : label}</span>
      </button>
      {error !== null && (
        <span
          className="external-handoff-error"
          role="alert"
          title={error}
          data-testid={`${resolvedTestId}-error`}
        >
          {error}
        </span>
      )}
    </span>
  );
}
