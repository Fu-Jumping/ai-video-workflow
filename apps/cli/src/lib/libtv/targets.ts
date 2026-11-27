import type { LibTvPlan } from "./types.js";

/**
 * --target 小批量筛选：接受镜头组、镜头、关键帧的稳定编号（人读写法与内部写法都认），
 * 也接受 `组/镜/关键帧` 的组合写法。一次传 1 个或 2~3 个即可做小步快跑。
 */
export interface LibTvTargetSelector {
  group?: string;
  shot?: string;
  keyframe?: string;
  raw: string;
}

function canonicalPart(value: string): Partial<Pick<LibTvTargetSelector, "group" | "shot" | "keyframe">> {
  const text = value.trim().replace(/^@/u, "");
  const group = /^(?:镜头组|group)[-_ ]?(\d{1,4})$/iu.exec(text);
  if (group) return { group: "group-" + group[1]!.padStart(3, "0") };
  const shot = /^(?:镜头|shot)[-_ ]?(\d{1,4})$/iu.exec(text);
  if (shot) return { shot: "shot-" + shot[1]!.padStart(3, "0") };
  const keyframe = /^(?:关键帧|keyframe)[-_ ]?(\d{1,3})$/iu.exec(text);
  if (keyframe) return { keyframe: "keyframe-" + keyframe[1]!.padStart(2, "0") };
  return {};
}

export function parseLibTvTargets(values: readonly string[] | undefined): LibTvTargetSelector[] {
  if (!values || values.length === 0) return [];
  return values
    .flatMap((value) => value.split(/[,，]/u))
    .map((raw) => {
      const selector: LibTvTargetSelector = { raw: raw.trim() };
      for (const part of raw.split(/\//u)) {
        Object.assign(selector, canonicalPart(part));
      }
      return selector;
    })
    .filter((selector) => selector.group || selector.shot || selector.keyframe);
}

export function matchesLibTvTarget(
  selectors: readonly LibTvTargetSelector[],
  item: { groupId: string; shotId: string; keyframeId?: string }
): boolean {
  if (selectors.length === 0) return true;
  return selectors.some((selector) => matches(selector, item));
}

function matches(selector: LibTvTargetSelector, item: { groupId: string; shotId: string; keyframeId?: string }): boolean {
  if (selector.group && selector.group !== item.groupId) return false;
  if (selector.shot && selector.shot !== item.shotId) return false;
  if (selector.keyframe && selector.keyframe !== item.keyframeId) return false;
  return true;
}

export function filterLibTvPlanByTargets(plan: LibTvPlan, targets: readonly string[] | undefined): LibTvPlan {
  const selectors = parseLibTvTargets(targets);
  if (selectors.length === 0) return plan;
  const keyframes = plan.keyframes.filter((item) => selectors.some((selector) => matches(selector, item)));
  const videos = plan.videos.filter((item) => selectors.some((selector) => matches(selector, item)));
  const groups = [...new Set([...keyframes, ...videos].map((item) => item.groupId))].sort();
  // 只要指定了 --target，锚点就不参与批量执行，避免小批量操作顺手上传整组参考资产。
  return { ...plan, anchors: [], keyframes, videos, groups };
}

export function describeLibTvTargets(targets: readonly string[] | undefined): string {
  const selectors = parseLibTvTargets(targets);
  if (selectors.length === 0) return "全部";
  return selectors.map((selector) => selector.raw).join("、");
}
