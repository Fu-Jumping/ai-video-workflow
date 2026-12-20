// 临时 UI 修补 —— 内容树：宽度可拖拽（鼠标 + 键盘 + 双击复位），跨页保留在内存里、不落盘。
// 折叠按钮改为图标按钮，但 aria-label / aria-expanded / data-collapsed 口径保持不变。
import { ChevronsLeft, ChevronsRight } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { SceneTree } from "../scene-tree.js";
import { Button } from "../ui/button.js";
import type { OpenProjectSummary } from "../../lib/types.js";
import type { WorkspaceDocument } from "./document-source.js";

/** 与 app.css 的紧凑断点保持一致，避免 651–780px / 601–620px 出现「壳收紧但树不收起」的错位。 */
const compactViewport = "(max-width: 780px), (max-height: 620px)";
const MIN_WIDTH = 180;
const MAX_WIDTH = 480;
const DEFAULT_WIDTH = 248;
const KEYBOARD_STEP = 24;
/** 纯界面记忆：切步骤重挂载后仍是用户上次拖到的宽度；刷新应用回到默认。 */
let rememberedWidth: number | null = null;
const clamp = (value: number): number => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, value));

/** 折叠只改变容器宽度，不卸载树；用户明确选择优先于窄短窗的默认收起。 */
export function ContentTree({ summary, documents, selectedDocument, onSelectDocument, onSelectShot }: {
  summary: OpenProjectSummary;
  documents: readonly WorkspaceDocument[];
  selectedDocument: string | null;
  onSelectDocument: (id: string) => void;
  onSelectShot: (id: string) => void;
}) {
  const [compact, setCompact] = useState(() => window.matchMedia?.(compactViewport).matches ?? false);
  const [preference, setPreference] = useState<boolean | null>(null);
  const [width, setWidthState] = useState(() => rememberedWidth ?? DEFAULT_WIDTH);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const collapsed = preference ?? compact;
  const contentId = useId();
  const setWidth = (next: number): void => {
    const value = clamp(next);
    rememberedWidth = value;
    setWidthState(value);
  };
  useEffect(() => {
    const query = window.matchMedia?.(compactViewport);
    if (!query) return;
    const update = (): void => setCompact(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  /** 拖拽中切步骤会重挂载内容树：卸载时也要摘掉 window 监听，避免对已卸载组件 setState。 */
  useEffect(() => () => dragCleanupRef.current?.(), []);
  useEffect(() => {
    if (collapsed) dragCleanupRef.current?.();
  }, [collapsed]);

  /** 手柄拖拽：右拖加宽、左拖收窄；全程钳制在 [180, 480]。 */
  const beginDrag = (down: React.MouseEvent): void => {
    if (down.button !== 0) return;
    down.preventDefault();
    dragCleanupRef.current?.();
    dragRef.current = { startX: down.clientX, startWidth: width };
    const onMove = (move: MouseEvent): void => {
      const start = dragRef.current;
      if (start === null) return;
      setWidth(start.startWidth + (move.clientX - start.startX));
    };
    const cleanup = (): void => {
      dragRef.current = null;
      dragCleanupRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      window.removeEventListener("blur", cleanup);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
    dragCleanupRef.current = cleanup;
  };
  /** 键盘：←/→ 每次 ±24px，Home/End 到边界，Enter / 空格或双击复位。 */
  const onDividerKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      setWidth(width + (event.key === "ArrowRight" ? KEYBOARD_STEP : -KEYBOARD_STEP));
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setWidth(event.key === "Home" ? MIN_WIDTH : MAX_WIDTH);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setWidth(DEFAULT_WIDTH);
    }
  };

  return (
    <>
      <aside
        className="workspace-content-tree"
        data-collapsed={collapsed}
        data-testid="workspace-content-tree"
        style={collapsed ? undefined : { flexBasis: `${width}px` }}
      >
        <div className="workspace-content-tree__toolbar">
          <span className="workspace-content-tree__label">分镜与镜头</span>
          <Button variant="ghost" size="icon" onClick={() => setPreference(!collapsed)} aria-expanded={!collapsed} aria-controls={contentId} aria-label={collapsed ? "展开分镜与镜头" : "收起分镜与镜头"} title={collapsed ? "展开分镜与镜头" : "收起分镜与镜头"}>
            {collapsed ? <ChevronsRight aria-hidden size={15} /> : <ChevronsLeft aria-hidden size={15} />}
          </Button>
        </div>
        <div id={contentId} className="workspace-tree-content" hidden={collapsed}>
          <div className="workspace-tree-section">
            <span className="workspace-tree-section__caption">本步文档</span>
            <div className="space-y-1 pb-3">
              {documents.map((document) => (
                <button key={document.id} type="button" aria-current={selectedDocument === document.id ? "true" : undefined} onClick={() => onSelectDocument(document.id)} className="workspace-document-link">
                  {document.title}
                </button>
              ))}
              {documents.length === 0 && <p className="text-body-sm text-ink-secondary px-2">暂无文档</p>}
            </div>
          </div>
          <SceneTree key={summary.projectRoot} scenes={summary.scenes} onOpen={onSelectShot} />
        </div>
      </aside>
      {!collapsed && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整分镜与镜头宽度"
          aria-valuenow={width}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={MAX_WIDTH}
          tabIndex={0}
          data-testid="content-tree-resizer"
          onMouseDown={beginDrag}
          onDoubleClick={() => setWidth(DEFAULT_WIDTH)}
          onKeyDown={onDividerKeyDown}
          className="workspace-content-tree__resizer"
        />
      )}
    </>
  );
}
