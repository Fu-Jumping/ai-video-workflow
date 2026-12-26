// 根级与工作区错误边界：捕获未预期的页面渲染异常，展示简体中文恢复卡片并保留技术明细折叠区。
import { AlertTriangle, Home, RotateCcw, X } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";

import { subscribeLocale, translateText } from "../../lib/i18n.js";
import { Button } from "./button.js";

export interface ErrorBoundaryProps {
  children: ReactNode;
  onGoHome?: () => void;
  homeLabel?: string;
  overlay?: boolean;
  resetKey?: string | number;
  onError?: (error: Error, info: ErrorInfo) => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };
  private unsubscribeLocale: (() => void) | null = null;

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidMount(): void {
    this.unsubscribeLocale = subscribeLocale(() => {
      if (this.state.error !== null) {
        this.forceUpdate();
      }
    });
  }

  override componentWillUnmount(): void {
    this.unsubscribeLocale?.();
    this.unsubscribeLocale = null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
  };

  private handleGoHome = (): void => {
    this.setState({ error: null });
    this.props.onGoHome?.();
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) {
      return this.props.children;
    }
    const detail = error.stack ? `${error.message}\n\n${error.stack}` : error.message;
    const t = (zh: string): string => translateText(zh);
    const isOverlay = this.props.overlay === true;
    const actionLabel = this.props.homeLabel ?? (isOverlay ? "关闭" : "返回主页");
    const card = (
      <div
        role="alert"
        data-testid="error-boundary-fallback"
        data-i18n-skip="true"
        className={
          isOverlay
            ? "flex w-full max-w-md items-center justify-center"
            : "flex min-h-[16rem] w-full flex-1 items-center justify-center p-6"
        }
      >
        <div className="w-full max-w-md space-y-4 rounded-lg border border-border bg-card p-6 text-card-foreground shadow-sm">
          <div className="flex items-center gap-2 text-base font-semibold">
            <AlertTriangle aria-hidden className="h-5 w-5 shrink-0 text-[var(--wb-danger)]" />
            <h2>{t("页面显示出现异常")}</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="error-boundary-retry"
              onClick={this.handleRetry}
            >
              <RotateCcw aria-hidden className="h-3.5 w-3.5" />
              <span>{t("重试")}</span>
            </Button>
            {this.props.onGoHome !== undefined && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="error-boundary-home"
                onClick={this.handleGoHome}
              >
                {isOverlay ? <X aria-hidden className="h-3.5 w-3.5" /> : <Home aria-hidden className="h-3.5 w-3.5" />}
                <span>{t(actionLabel)}</span>
              </Button>
            )}
          </div>
          <details className="text-xs text-muted-foreground" data-testid="error-boundary-details">
            <summary className="cursor-pointer select-none">{t("查看详情")}</summary>
            <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-border bg-background/60 p-2 font-mono text-[11px]">
              {detail || t("未知渲染异常")}
            </pre>
          </details>
        </div>
      </div>
    );
    if (isOverlay) {
      return (
        <div
          className="wb-modal-backdrop"
          role="presentation"
          data-testid="error-boundary-overlay"
        >
          {card}
        </div>
      );
    }
    return card;
  }
}
