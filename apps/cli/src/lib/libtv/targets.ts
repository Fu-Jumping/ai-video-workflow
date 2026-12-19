import { CliUserError } from "../cli-errors.js";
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
  const group = text.match(/^(?:镜头组|group)[-_ ]?(\d{1,4})$/iu);
  if (group) return { group: "group-" + group[1]!.padStart(3, "0") };
  const shot = text.match(/^(?:镜头|shot)[-_ ]?(\d{1,4})([a-z])?$/iu);
  if (shot) return { shot: "shot-" + shot[1]!.padStart(3, "0") + (shot[2] ?? "").toLowerCase() };
  const keyframe = text.match(/^(?:关键帧|keyframe)[-_ ]?(\d{1,3})$/iu);
  if (keyframe) return { keyframe: "keyframe-" + keyframe[1]!.padStart(2, "0") };
  return {};
}

export function parseLibTvTargets(values: readonly string[] | undefined): LibTvTargetSelector[] {
  if (!values || values.length === 0) return [];
  const rawTokens = values
    .flatMap((value) => value.split(/[,，]/u))
    .map((raw) => raw.trim())
    .filter((raw) => raw.length > 0);
  if (rawTokens.length === 0) return [];
  const selectors: LibTvTargetSelector[] = [];
  for (const raw of rawTokens) {
    const parts = raw.split(/\//u).map((part) => part.trim());
    if (parts.some((part) => part.length === 0)) {
      throw new CliUserError(
        `无法识别 --target 参数「${raw}」；支持镜头组（group-001 / 镜头组-001）、镜头（shot-001 / shot-007a / 镜头-001 / 镜头-007a）、关键帧（keyframe-01 / 关键帧-01）或其斜杠组合。`
      );
    }
    const selector: LibTvTargetSelector = { raw };
    for (const part of parts) {
      const parsed = canonicalPart(part);
      if (!parsed.group && !parsed.shot && !parsed.keyframe) {
        throw new CliUserError(
          `无法识别 --target 参数「${raw}」中的片段「${part}」；支持镜头组（group-001 / 镜头组-001）、镜头（shot-001 / shot-007a / 镜头-001 / 镜头-007a）、关键帧（keyframe-01 / 关键帧-01）或其斜杠组合。`
        );
      }
      Object.assign(selector, parsed);
    }
    selectors.push(selector);
  }
  return selectors;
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
