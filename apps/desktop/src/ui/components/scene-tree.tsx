// E1 界面 —— 场—镜头组—镜头三级树导航。
// 临时 UI 修补 —— 三级节点改用各自的形状/底色/徽记呈现（场=卡片、组=导轨块、镜头=紧凑行），
// 折叠逻辑、focus 定位、data-testid 与按钮可访问名保持原样，测试与读屏语义不受影响。
import { ChevronRight, Clapperboard, Film, FolderOpen, FoldVertical, Layers, UnfoldVertical } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { UserText } from "./user-text.js";
import { cn } from "../lib/utils.js";
import type { SceneNode } from "../lib/types.js";

/** 场内镜头总数（跨组求和）。 */
function sceneShotCount(scene: SceneNode): number {
  return scene.groups.reduce((total, group) => total + group.shots.length, 0);
}

/** 一次定位请求：目标镜头 id + nonce（同一镜头重复定位时 nonce 递增，保证效果能再次触发）。 */
export interface SceneTreeFocus {
  shotId: string;
  nonce: number;
}

/** 在树里找镜头所在位置：返回场 id 与组复合键（组键沿用 `${sceneId}/${groupId}` 口径）；找不到返回 null。 */
function locateShot(scenes: SceneNode[], shotId: string): { sceneId: string; groupKey: string } | null {
  for (const scene of scenes) {
    for (const group of scene.groups) {
      if (group.shots.some((shot) => shot.shotId === shotId)) {
        return { sceneId: scene.sceneId, groupKey: `${scene.sceneId}/${group.groupId}` };
      }
    }
  }
  return null;
}

/** 可展开节点的标题行按钮（chevron 旋转 + aria-expanded，读屏与测试都可靠）。 */
function DisclosureRow({
  expanded,
  onToggle,
  icon,
  title,
  count,
  level,
  ordinal,
}: {
  expanded: boolean;
  onToggle: () => void;
  icon: React.ReactNode;
  title: string;
  count: number;
  level: "scene" | "group";
  ordinal: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className={cn(
        "tree-disclosure",
        `tree-disclosure--${level}`,
      )}
    >
      <span className="tree-disclosure__ordinal" aria-hidden>{ordinal}</span>
      <ChevronRight aria-hidden className={cn("tree-disclosure__chevron", expanded && "tree-disclosure__chevron--open")} />
      <span aria-hidden className="tree-disclosure__icon">{icon}</span>
      <UserText as="span" className="tree-disclosure__title">{title}</UserText>
      <Badge variant="secondary" className="tree-disclosure__count">
        {level === "scene" ? `${count} 镜` : `${count} 镜`}
      </Badge>
    </button>
  );
}

/** 组内镜头行：展示名（无则回退编号单列）+ 编号 + 待人工处理数徽章；highlighted 为定位高亮态。
 *  轮 B —— 行内整行为按钮：给 onOpen 时点击打开工作台并定位该镜头；不给时保持只读。 */
function ShotRow({
  shotId,
  displayName,
  pendingCount,
  highlighted = false,
  onOpen,
}: {
  shotId: string;
  displayName?: string;
  pendingCount: number;
  highlighted?: boolean;
  onOpen?: (shotId: string) => void;
}) {
  return (
    <li
      data-testid="tree-shot"
      data-shot-id={shotId}
      className={cn("tree-shot", highlighted && "tree-shot--highlighted")}
    >
      <button
        type="button"
        onClick={() => onOpen?.(shotId)}
        disabled={onOpen === undefined}
        title={onOpen === undefined ? undefined : "打开工作台并定位此镜头"}
        className="tree-shot__button"
      >
        <span className="tree-shot__bullet" aria-hidden />
        <Film aria-hidden className="tree-shot__icon" />
        {displayName === undefined ? (
          <UserText as="span" className="tree-shot__id tree-shot__id--only">{shotId}</UserText>
        ) : (
          <>
            <UserText as="span" className="tree-shot__name">{displayName}</UserText>
            <UserText as="span" className="tree-shot__id">{shotId}</UserText>
          </>
        )}
        {pendingCount > 0 && (
          <Badge variant="destructive" data-testid="shot-pending" className="tree-shot__pending">
            {pendingCount} 待办
          </Badge>
        )}
      </button>
    </li>
  );
}

/** 三级树：场 → 镜头组 → 镜头；focus 用于外部定位镜头；onOpen 给定时镜头行可点击（轮 B：打开工作台定位）。 */
export function SceneTree({
  scenes,
  focus = null,
  onOpen,
}: {
  scenes: SceneNode[];
  focus?: SceneTreeFocus | null;
  onOpen?: (shotId: string) => void;
}) {
  // 场默认全开；镜头组默认全收。
  const [openScenes, setOpenScenes] = useState<ReadonlySet<string>>(() => new Set(scenes.map((scene) => scene.sceneId)));
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set<string>());
  // 定位高亮：当前高亮的镜头 id（2 秒后自动清除）。
  const [highlightedShot, setHighlightedShot] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 定位：focus.nonce 变化时展开镜头所在场/组，再滚动到该行并高亮 2 秒；找不到则不动（页面层负责提示）。
  const focusNonce = focus?.nonce;
  const focusShotId = focus?.shotId;
  useEffect(() => {
    if (focusShotId === undefined || focusNonce === undefined) return;
    const target = locateShot(scenes, focusShotId);
    if (target === null) return;
    setOpenScenes((prev) => new Set(prev).add(target.sceneId));
    setOpenGroups((prev) => new Set(prev).add(target.groupKey));
    // 等展开的渲染提交后再查 DOM 滚动定位（rAF 回调时本轮更新已上屏）。
    requestAnimationFrame(() => {
      const nodes = containerRef.current?.querySelectorAll<HTMLElement>("[data-shot-id]");
      if (!nodes) return;
      for (const el of nodes) {
        if (el.getAttribute("data-shot-id") === focusShotId) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          break;
        }
      }
    });
    setHighlightedShot(focusShotId);
    // 重复定位先清旧定时器，2 秒后统一熄灭高亮。
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedShot(null);
    }, 2000);
    // 只随 nonce 响应：scenes 与 shotId 的其他变化不重触发（定位时机由页面层驱动）。
  }, [focusNonce]);

  const toggle = (set: ReadonlySet<string>, setSet: (next: Set<string>) => void, id: string): void => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSet(next);
  };

  const allSceneIds = scenes.map((scene) => scene.sceneId);
  const allGroupIds = scenes.flatMap((scene) => scene.groups.map((group) => `${scene.sceneId}/${group.groupId}`));

  // 卸载：清掉高亮定时器，避免对已卸载组件写状态。
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  return (
    <div ref={containerRef} className="scene-tree">
      <div className="scene-tree__header">
        <h2 className="scene-tree__title"><Layers aria-hidden size={13} />项目结构</h2>
        <div className="scene-tree__actions">
          <Button
            variant="ghost"
            size="icon"
            aria-label="全部展开"
            title="全部展开"
            onClick={() => {
              setOpenScenes(new Set(allSceneIds));
              setOpenGroups(new Set(allGroupIds));
            }}
          >
            <UnfoldVertical aria-hidden size={14} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="全部收起"
            title="全部收起"
            onClick={() => {
              setOpenScenes(new Set());
              setOpenGroups(new Set());
            }}
          >
            <FoldVertical aria-hidden size={14} />
          </Button>
        </div>
      </div>
      <div className="scene-tree__nodes">
        {scenes.map((scene, sceneIndex) => {
          const sceneOpen = openScenes.has(scene.sceneId);
          return (
            <section key={scene.sceneId} className="tree-scene" data-level="scene">
              <DisclosureRow
                expanded={sceneOpen}
                onToggle={() => toggle(openScenes, setOpenScenes, scene.sceneId)}
                icon={<FolderOpen className="tree-node-icon" />}
                title={scene.overviewName ?? scene.sceneId}
                count={sceneShotCount(scene)}
                level="scene"
                ordinal={`场 ${String(sceneIndex + 1).padStart(2, "0")}`}
              />
              {sceneOpen && (
                <div className="tree-scene__children">
                  {scene.groups.map((group, groupIndex) => {
                    const groupKey = `${scene.sceneId}/${group.groupId}`;
                    const groupOpen = openGroups.has(groupKey);
                    return (
                      <div key={groupKey} className="tree-group" data-level="group">
                        <DisclosureRow
                          expanded={groupOpen}
                          onToggle={() => toggle(openGroups, setOpenGroups, groupKey)}
                          icon={<Clapperboard className="tree-node-icon" />}
                          title={group.overviewName ?? group.groupId}
                          count={group.shots.length}
                          level="group"
                          ordinal={`组 ${String(groupIndex + 1).padStart(2, "0")}`}
                        />
                        {groupOpen && (
                          <ul className="tree-group__shots">
                            {group.shots.map((shot) => (
                              <ShotRow
                                key={shot.shotId}
                                shotId={shot.shotId}
                                displayName={shot.displayName}
                                pendingCount={shot.pendingCount}
                                highlighted={highlightedShot === shot.shotId}
                                onOpen={onOpen}
                              />
                            ))}
                            {group.shots.length === 0 && (
                              <li className="tree-empty">暂无镜头</li>
                            )}
                          </ul>
                        )}
                      </div>
                    );
                  })}
                  {scene.groups.length === 0 && (
                    <p className="tree-empty">暂无镜头组</p>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
