// V1 审核屏块一 —— 跨镜头大提案的目标文件分组（纯函数，可单测）。
// 拍板九条：一次改多个镜头多个文件的提案，按场/镜头分组导航，标出每组改动数，支持整组勾/取消。
// 归组规则：relPath 里能找到镜头编号（内部 shot-001 或人读 镜头-001 写法）→ 归到该镜头，
// 并带上场/组展示名；找不到镜头的文件（概念/设定等项目级文件）归入「其他文件」组。
// 组顺序保持提案目标的出现顺序（先见先排），界面按序渲染。

import { shotKeyOf } from "./shot-label.js";
import type { OpenProjectSummary, GroupShotNode, GroupNode, SceneNode } from "./types.js";
import type { ProposalTargetDiff } from "./workbench-contracts.js";

/** 一个分组：镜头（或项目级文件堆）+ 该组的目标 diff。 */
export interface ProposalTargetGroup {
  key: string;
  /** 展示名：镜头展示名 / 场展示名 /「其他文件」。 */
  label: string;
  /** 场级说明（镜头组的小字标注；其他组为 null）。 */
  sceneLabel: string | null;
  /** 该组内的目标 diff（保持提案内出现顺序）。 */
  diffs: ProposalTargetDiff[];
  /** 该组改动合计（+新增 / -删除 行数；非 ok 的 diff 不计）。 */
  added: number;
  removed: number;
}

interface ShotLookupEntry {
  shotId: string;
  displayName?: string;
  sceneLabel?: string;
}

/** 由打开摘要建「路径片段 → 镜头」查询表：镜头 id 的两种写法都登记（内容树文件名用人读写法）。 */
function shotLookupOf(summary: OpenProjectSummary | null): Array<{ token: string; entry: ShotLookupEntry }> {
  const lookup: Array<{ token: string; entry: ShotLookupEntry }> = [];
  const sceneLabelOf = (scene: SceneNode): string => scene.overviewName ?? scene.sceneId;
  const visit = (scene: SceneNode, group: GroupNode, shot: GroupShotNode): void => {
    const sceneLabel = sceneLabelOf(scene);
    const tokens = new Set([shot.shotId, shotKeyOf(shot.shotId)]);
    const suffixMatch = shot.shotId.trim().match(/^shot-(\d+)([A-Za-z]+)$/u);
    if (suffixMatch !== null) {
      tokens.add(`镜头-${suffixMatch[1]!.padStart(3, "0")}${suffixMatch[2]!}`);
    }
    for (const token of tokens) {
      if (token.length < 4) continue; // 防过短 id 误命中路径片段
      lookup.push({ token, entry: { shotId: shot.shotId, ...(shot.displayName === undefined ? {} : { displayName: shot.displayName }), sceneLabel } });
    }
  };
  for (const scene of summary?.scenes ?? []) {
    for (const group of scene.groups) {
      for (const shot of group.shots) visit(scene, group, shot);
    }
  }
  lookup.sort((a, b) => b.token.length - a.token.length);
  return lookup;
}

function matchesPathToken(relPath: string, token: string): boolean {
  let start = 0;
  for (;;) {
    const idx = relPath.indexOf(token, start);
    if (idx === -1) return false;
    const prev = idx > 0 ? relPath[idx - 1]! : "";
    const next = idx + token.length < relPath.length ? relPath[idx + token.length]! : "";
    const prevBoundary = prev === "" || !/[A-Za-z0-9]/u.test(prev);
    const nextBoundary = next === "" || !/[A-Za-z0-9]/u.test(next);
    if (prevBoundary && nextBoundary) return true;
    start = idx + 1;
  }
}

/** 把提案目标 diff 按镜头归组（未命中镜头的进「其他文件」组，组键 "__other__"）。 */
export function groupTargetsByShot(
  diffs: readonly ProposalTargetDiff[],
  summary: OpenProjectSummary | null,
): ProposalTargetGroup[] {
  const lookup = shotLookupOf(summary);
  const groups = new Map<string, ProposalTargetGroup>();
  const ensure = (key: string, label: string, sceneLabel: string | null): ProposalTargetGroup => {
    const existing = groups.get(key);
    if (existing !== undefined) return existing;
    const created: ProposalTargetGroup = { key, label, sceneLabel, diffs: [], added: 0, removed: 0 };
    groups.set(key, created);
    return created;
  };
  for (const diff of diffs) {
    const hit = lookup.find(({ token }) => matchesPathToken(diff.relPath, token));
    const group =
      hit === undefined
        ? ensure("__other__", "其他文件", null)
        : ensure(hit.entry.shotId, hit.entry.displayName ?? hit.entry.shotId, hit.entry.sceneLabel ?? null);
    group.diffs.push(diff);
    group.added += diff.added ?? 0;
    group.removed += diff.removed ?? 0;
  }
  return [...groups.values()];
}
