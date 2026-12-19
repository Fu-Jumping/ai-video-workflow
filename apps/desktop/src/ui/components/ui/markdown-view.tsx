// 安全 Markdown 共用渲染（C-24：外链二次确认弹窗、同形异义字告警与 ref: 内跳胶囊）。
// react-markdown + remark-gfm；不启用 rehype-raw、不渲染原始 HTML、不用 dangerouslySetInnerHTML。
import { useMemo, useRef, useState, type ReactElement } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { cn } from "../../lib/utils.js";
import { analyzeExternalUrl, ExternalLinkConfirmDialog } from "./external-link-confirm-dialog.js";

export { analyzeExternalUrl };

export interface MarkdownViewProps {
  /** 完整 Markdown 源文本，不裁剪。 */
  content: string;
  /** true 时给块级元素附 data-document-line（源文档起始行，1 基），供 DocumentReader 行定位。默认 false。 */
  lineNumbers?: boolean;
  className?: string;
  /** 点击 `ref:<id>` 内跳胶囊时的回调。 */
  onRefClick?: (refId: string) => void;
}

/**
 * 自定义 URL 过滤：
 * - 图片 `src` 仅允许 `avw-media://project/...`；
 * - 链接仅允许 `ref:<id>` 与无内嵌凭据的 `http:` / `https:`；
 * - `javascript:` / `data:` / `vbscript:` / `file:` 等危险或非预期协议一律归空，退化为纯文本。
 */
export function markdownUrlTransform(url: string, key: string): string {
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return "";
  }

  if (key === "src") {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "avw-media:" && parsed.hostname === "project" && !parsed.username && !parsed.password) {
        return trimmed;
      }
    } catch {
      // 忽略无效 URL
    }
    return "";
  }

  if (/^ref:/iu.test(trimmed)) {
    const refId = trimmed.slice(4).trim();
    if (!refId || /\s/u.test(refId)) {
      return "";
    }
    return `ref:${refId}`;
  }

  if (/^https?:\/\//iu.test(trimmed)) {
    const analyzed = analyzeExternalUrl(trimmed);
    return analyzed ? trimmed : "";
  }

  return "";
}

// lineNumbers=true 时给块级元素附源文档起始行；块内逐行/空行定位的回退由 DocumentReader 负责。
const lineComponents: Components = {
  p: ({ node, ...props }) => <p {...props} data-document-line={node?.position?.start.line} />,
  h1: ({ node, ...props }) => <h1 {...props} data-document-line={node?.position?.start.line} />,
  h2: ({ node, ...props }) => <h2 {...props} data-document-line={node?.position?.start.line} />,
  h3: ({ node, ...props }) => <h3 {...props} data-document-line={node?.position?.start.line} />,
  h4: ({ node, ...props }) => <h4 {...props} data-document-line={node?.position?.start.line} />,
  h5: ({ node, ...props }) => <h5 {...props} data-document-line={node?.position?.start.line} />,
  h6: ({ node, ...props }) => <h6 {...props} data-document-line={node?.position?.start.line} />,
  ul: ({ node, ...props }) => <ul {...props} data-document-line={node?.position?.start.line} />,
  ol: ({ node, ...props }) => <ol {...props} data-document-line={node?.position?.start.line} />,
  li: ({ node, ...props }) => <li {...props} data-document-line={node?.position?.start.line} />,
  blockquote: ({ node, ...props }) => <blockquote {...props} data-document-line={node?.position?.start.line} />,
  pre: ({ node, ...props }) => <pre {...props} data-document-line={node?.position?.start.line} />,
  table: ({ node, ...props }) => <table {...props} data-document-line={node?.position?.start.line} />,
  tr: ({ node, ...props }) => <tr {...props} data-document-line={node?.position?.start.line} />,
  hr: ({ node, ...props }) => <hr {...props} data-document-line={node?.position?.start.line} />,
};

export function MarkdownView({ content, lineNumbers = false, className, onRefClick }: MarkdownViewProps): ReactElement {
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const interactiveComponents = useMemo<Components>(
    () => ({
      img: ({ src, alt }) => {
        if (!src) {
          return alt ? <span className="text-muted-foreground">{alt}</span> : null;
        }
        return <img src={src} alt={alt ?? ""} />;
      },
      a: ({ href, children }) => {
        if (!href) {
          return <>{children}</>;
        }
        if (href.startsWith("ref:")) {
          const refId = href.slice(4);
          return (
            <button
              type="button"
              className="markdown-ref-capsule inline-flex items-center gap-1 rounded-full border border-border bg-secondary/70 px-2 py-0.5 text-xs font-medium text-secondary-foreground hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
              data-markdown-ref={refId}
              data-markdown-link={href}
              title={href}
              onClick={(event) => {
                onRefClick?.(refId);
                event.currentTarget.dispatchEvent(
                  new CustomEvent("avw:markdown-ref-click", {
                    bubbles: true,
                    detail: { refId, href },
                  }),
                );
              }}
            >
              {children}
            </button>
          );
        }

        return (
          <button
            type="button"
            className="markdown-link inline-flex items-center rounded border border-border/60 bg-accent/20 px-1.5 py-0.5 text-left underline decoration-1 underline-offset-2 hover:border-border hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring !cursor-pointer"
            data-markdown-link={href}
            title={href}
            onClick={(event) => {
              returnFocusRef.current = event.currentTarget;
              setPendingHref(href);
            }}
          >
            {children}
          </button>
        );
      },
    }),
    [onRefClick],
  );

  const components: Components = useMemo(
    () => (lineNumbers ? { ...interactiveComponents, ...lineComponents } : interactiveComponents),
    [interactiveComponents, lineNumbers],
  );

  return (
    <>
      <div className={cn("markdown-view", className)} data-testid="markdown-view">
        <Markdown remarkPlugins={[remarkGfm]} urlTransform={markdownUrlTransform} components={components}>
          {content}
        </Markdown>
      </div>
      <ExternalLinkConfirmDialog
        url={pendingHref}
        onClose={() => setPendingHref(null)}
        returnFocusRef={returnFocusRef}
        dialogTestId="markdown-external-link-dialog"
        testIdPrefix="markdown-external"
      />
    </>
  );
}
