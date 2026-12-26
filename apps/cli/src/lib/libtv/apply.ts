import fs from "fs-extra";
import path from "node:path";
import { createHash } from "node:crypto";
import type { LibTvBackend } from "./backend.js";
import { buildLibTvPlan, shotRequiresApprovedKeyframe } from "./assets.js";
import { CliUserError } from "../cli-errors.js";
import { effectiveKeyframeMode } from "../constants.js";
import { resolveContentMode } from "../content-tree.js";
import { readProjectConfig } from "../project-config.js";
import { listStep2SettingDocuments } from "../setting-models.js";
import {
  deriveDeterministicRequestId,
  discoverRemoteTaskId,
  LibTvGenerationError,
  runNodeGeneration
} from "./execution.js";
import {
  assertStateMatchesBinding,
  findBestAnchorByToken,
  mutateLibTvState,
  readBinding,
  readState,
  requireBinding
} from "./project-binding.js";
import { classifyLibTvGenerationError, describeLibTvFailureClass } from "./failures.js";
import { firstNodeOutputUrl, saveNodeOutput, saveUrlOutput, type LibTvDownloadResult } from "./download.js";
import { findMissingOrderTokens, pickOrderList } from "./order.js";
import { matchSettingEntityDirForAnchor } from "./refine.js";
import {
  buildLibTvMediaLocations,
  keyframeMediaIdentity,
  recordLibtvOutcome,
  referenceMediaIdentity,
  resolveLibtvMediaTarget,
  videoMediaIdentity,
  type LibTvMediaLocations,
  type LibTvRecordOutcome
} from "./media-bridge.js";
import { filterLibTvPlanByTargets, matchesLibTvTarget, parseLibTvTargets } from "./targets.js";
import type {
  LibTvAnchorState,
  LibTvApplyOptions,
  LibTvApplySummary,
  LibTvApplySectionSummary,
  LibTvKeyframeState,
  LibTvFailureClass,
  LibTvFetchLike,
  LibTvNodeDetail,
  LibTvRedownloadItem,
  LibTvRedownloadOptions,
  LibTvRedownloadSummary,
  LibTvPullOptions,
  LibTvPullSummary,
  LibTvRefineRound,
  LibTvState,
  LibTvVideoState
} from "./types.js";

interface MutableGenerationItem {
  nodeId: string;
  status: string;
  taskId?: string;
  progressPercent?: number;
  generationError?: string;
  failureClass?: LibTvFailureClass;
  downloadError?: string;
  pendingRequestId?: string;
  lastRequestId?: string;
  attempts?: number;
}

type RetryPreflightOutcome =
  | { action: "submit" }
  | { action: "resume"; taskId: string }
  | { action: "blocked-unknown" };

function ensureBaseState(latest: LibTvState | null, projectUuid: string): LibTvState {
  if (latest) return latest;
  return {
    version: 1,
    projectUuid,
    anchors: [],
    keyframes: [],
    videos: [],
    updatedAt: new Date().toISOString()
  };
}

function upsertInMemoryAnchor(state: LibTvState, anchor: LibTvAnchorState): void {
  const copy: LibTvAnchorState = { ...anchor };
  let replaced = false;
  const next: LibTvAnchorState[] = [];
  for (const candidate of state.anchors) {
    if (candidate.token === anchor.token) {
      if (!replaced) {
        next.push(copy);
        replaced = true;
      }
    } else {
      next.push(candidate);
    }
  }
  if (!replaced) {
    next.push(copy);
  }
  state.anchors = next;
}

async function upsertAnchorLocked(
  projectRoot: string,
  projectUuid: string,
  anchor: LibTvAnchorState
): Promise<void> {
  await mutateLibTvState(projectRoot, (latest) => {
    const base = ensureBaseState(latest, projectUuid);
    upsertInMemoryAnchor(base, anchor);
    return { state: base, result: undefined };
  });
}

async function upsertKeyframeLocked(
  projectRoot: string,
  projectUuid: string,
  keyframe: LibTvKeyframeState
): Promise<void> {
  await mutateLibTvState(projectRoot, (latest) => {
    const base = ensureBaseState(latest, projectUuid);
    const idx = base.keyframes.findIndex(
      (candidate) =>
        candidate.groupId === keyframe.groupId &&
        candidate.shotId === keyframe.shotId &&
        candidate.keyframeId === keyframe.keyframeId
    );
    const copy: LibTvKeyframeState = { ...keyframe };
    if (idx >= 0) base.keyframes[idx] = copy;
    else base.keyframes.push(copy);
    return { state: base, result: undefined };
  });
}

async function upsertVideoLocked(
  projectRoot: string,
  projectUuid: string,
  video: LibTvVideoState
): Promise<void> {
  await mutateLibTvState(projectRoot, (latest) => {
    const base = ensureBaseState(latest, projectUuid);
    const idx = base.videos.findIndex(
      (candidate) => candidate.groupId === video.groupId && candidate.shotId === video.shotId
    );
    const copy: LibTvVideoState = { ...video };
    if (idx >= 0) base.videos[idx] = copy;
    else base.videos.push(copy);
    return { state: base, result: undefined };
  });
}

async function registerCreatedKeyframeLocked(
  projectRoot: string,
  projectUuid: string,
  candidate: LibTvKeyframeState
): Promise<{ alreadyExisted: boolean; item: LibTvKeyframeState }> {
  return mutateLibTvState<{ alreadyExisted: boolean; item: LibTvKeyframeState }>(projectRoot, (latest) => {
    const base = ensureBaseState(latest, projectUuid);
    const idx = base.keyframes.findIndex(
      (existing) =>
        existing.groupId === candidate.groupId &&
        existing.shotId === candidate.shotId &&
        existing.keyframeId === candidate.keyframeId
    );
    const existing = idx >= 0 ? base.keyframes[idx] : undefined;
    if (existing && existing.nodeId?.trim()) {
      return { result: { alreadyExisted: true, item: { ...existing } } };
    }
    const copy: LibTvKeyframeState = { ...candidate };
    if (idx >= 0) base.keyframes[idx] = copy;
    else base.keyframes.push(copy);
    return { state: base, result: { alreadyExisted: false, item: copy } };
  });
}

async function registerCreatedVideoLocked(
  projectRoot: string,
  projectUuid: string,
  candidate: LibTvVideoState
): Promise<{ alreadyExisted: boolean; item: LibTvVideoState }> {
  return mutateLibTvState<{ alreadyExisted: boolean; item: LibTvVideoState }>(projectRoot, (latest) => {
    const base = ensureBaseState(latest, projectUuid);
    const idx = base.videos.findIndex(
      (existing) => existing.groupId === candidate.groupId && existing.shotId === candidate.shotId
    );
    const existing = idx >= 0 ? base.videos[idx] : undefined;
    if (existing && existing.nodeId?.trim()) {
      return { result: { alreadyExisted: true, item: { ...existing } } };
    }
    const copy: LibTvVideoState = { ...candidate };
    if (idx >= 0) base.videos[idx] = copy;
    else base.videos.push(copy);
    return { state: base, result: { alreadyExisted: false, item: copy } };
  });
}

async function claimKeyframeGenerationLocked(
  projectRoot: string,
  projectUuid: string,
  target: LibTvKeyframeState,
  requestId: string,
  expectedPriorPendingRequestId: string | undefined,
  expectedPriorTaskId: string | undefined,
  options: { clearPriorTaskId?: boolean } = {}
): Promise<{ claimed: boolean; existingTaskId?: string }> {
  return mutateLibTvState<{ claimed: boolean; existingTaskId?: string }>(projectRoot, (latest) => {
    const base = ensureBaseState(latest, projectUuid);
    const idx = base.keyframes.findIndex(
      (candidate) =>
        candidate.groupId === target.groupId &&
        candidate.shotId === target.shotId &&
        candidate.keyframeId === target.keyframeId
    );
    const diskItem = idx >= 0 ? base.keyframes[idx] : undefined;
    if (
      diskItem &&
      (isKeyframeComplete(diskItem) ||
        diskItem.status === "generating" ||
        (Boolean(diskItem.taskId?.trim()) && diskItem.taskId!.trim() !== expectedPriorTaskId) ||
        (Boolean(diskItem.pendingRequestId?.trim()) &&
          diskItem.pendingRequestId!.trim() !== expectedPriorPendingRequestId))
    ) {
      return { result: { claimed: false, existingTaskId: diskItem.taskId } };
    }
    const nextItem: LibTvKeyframeState = {
      ...(diskItem ?? target),
      nodeId: diskItem?.nodeId || target.nodeId,
      status: "generating",
      ...(options.clearPriorTaskId ? { taskId: undefined, progressPercent: undefined } : {}),
      pendingRequestId: requestId,
      lastRequestId: requestId
    };
    if (idx >= 0) base.keyframes[idx] = nextItem;
    else base.keyframes.push(nextItem);
    return { state: base, result: { claimed: true } };
  });
}

async function claimVideoGenerationLocked(
  projectRoot: string,
  projectUuid: string,
  target: LibTvVideoState,
  requestId: string,
  expectedPriorPendingRequestId: string | undefined,
  expectedPriorTaskId: string | undefined
): Promise<{ claimed: boolean; existingTaskId?: string }> {
  return mutateLibTvState<{ claimed: boolean; existingTaskId?: string }>(projectRoot, (latest) => {
    const base = ensureBaseState(latest, projectUuid);
    const idx = base.videos.findIndex(
      (candidate) => candidate.groupId === target.groupId && candidate.shotId === target.shotId
    );
    const diskItem = idx >= 0 ? base.videos[idx] : undefined;
    if (
      diskItem &&
      (isVideoComplete(diskItem) ||
        diskItem.status === "generating" ||
        (Boolean(diskItem.taskId?.trim()) && diskItem.taskId!.trim() !== expectedPriorTaskId) ||
        (Boolean(diskItem.pendingRequestId?.trim()) &&
          diskItem.pendingRequestId!.trim() !== expectedPriorPendingRequestId))
    ) {
      return { result: { claimed: false, existingTaskId: diskItem.taskId } };
    }
    const nextItem: LibTvVideoState = {
      ...(diskItem ?? target),
      nodeId: diskItem?.nodeId || target.nodeId,
      status: "generating",
      pendingRequestId: requestId,
      lastRequestId: requestId
    };
    if (idx >= 0) base.videos[idx] = nextItem;
    else base.videos.push(nextItem);
    return { state: base, result: { claimed: true } };
  });
}

async function patchKeyframeDownloadLocked(
  projectRoot: string,
  groupId: string,
  shotId: string,
  keyframeId: string,
  patch: { localOutput?: string; downloadError?: string; failureClass?: LibTvFailureClass }
): Promise<void> {
  await mutateLibTvState(projectRoot, (latest) => {
    if (!latest) return { result: undefined };
    const target = latest.keyframes.find(
      (candidate) =>
        candidate.groupId === groupId &&
        candidate.shotId === shotId &&
        candidate.keyframeId === keyframeId
    );
    if (!target) return { result: undefined };
    target.localOutput = patch.localOutput;
    target.downloadError = patch.downloadError;
    target.failureClass = patch.failureClass;
    return { state: latest, result: undefined };
  });
}

async function patchVideoDownloadLocked(
  projectRoot: string,
  groupId: string,
  shotId: string,
  patch: { localOutput?: string; downloadError?: string; failureClass?: LibTvFailureClass }
): Promise<void> {
  await mutateLibTvState(projectRoot, (latest) => {
    if (!latest) return { result: undefined };
    const target = latest.videos.find(
      (candidate) => candidate.groupId === groupId && candidate.shotId === shotId
    );
    if (!target) return { result: undefined };
    target.localOutput = patch.localOutput;
    target.downloadError = patch.downloadError;
    target.failureClass = patch.failureClass;
    return { state: latest, result: undefined };
  });
}

async function patchRefineRoundDownloadLocked(
  projectRoot: string,
  owner:
    | { kind: "keyframe"; groupId: string; shotId: string; keyframeId: string }
    | { kind: "anchor"; token: string },
  roundNumber: number,
  patch: { localOutput?: string; downloadError?: string; failureClass?: LibTvFailureClass }
): Promise<void> {
  await mutateLibTvState(projectRoot, (latest) => {
    if (!latest) return { result: undefined };
    const rounds =
      owner.kind === "keyframe"
        ? latest.keyframes.find(
            (candidate) =>
              candidate.groupId === owner.groupId &&
              candidate.shotId === owner.shotId &&
              candidate.keyframeId === owner.keyframeId
          )?.refineRounds
        : latest.anchors.find((candidate) => candidate.token === owner.token)?.refineRounds;
    const round = rounds?.find((candidate) => candidate.round === roundNumber);
    if (!round) return { result: undefined };
    round.localOutput = patch.localOutput;
    round.downloadError = patch.downloadError;
    round.failureClass = patch.failureClass;
    return { state: latest, result: undefined };
  });
}

/**
 * 在对 status === "failed" 的节点执行 --retry 前，强制核验旧 taskId（或画布/requestId 找回的 taskId）
 * 是否已在远端终态失败（status === 3）：
 * - 查询失败或非 0/1/2/3：保留 taskId、转 unknown 并拒绝重提；
 * - 远端 status === 2：直接恢复结果并下载，绝不重提；
 * - 远端 status === 0|1：转为续查进度，绝不重提；
 * - 仅远端明确返回 status === 3：清空 taskId/pendingRequestId 落盘后允许新提交。
 */
async function preflightFailedItemRetry(params: {
  persistItem: () => Promise<void>;
  backend: LibTvBackend;
  node: { nodeKey: string; nodeType: string; name: string; data: Record<string, unknown> };
  item: MutableGenerationItem;
  key: string;
  kindLabel: string;
  summary: LibTvApplySectionSummary;
  actions: string[];
}): Promise<RetryPreflightOutcome> {
  const { persistItem, backend, node, item, key, kindLabel, summary, actions } = params;
  const existingTaskId = item.taskId?.trim();
  const candidateTaskId = existingTaskId || (await discoverRemoteTaskId(backend, node, item.pendingRequestId));
  if (!candidateTaskId) {
    return { action: "submit" };
  }
  if (!existingTaskId) {
    item.taskId = candidateTaskId;
    item.pendingRequestId = undefined;
    await persistItem();
  }

  let remoteStatus: number | undefined;
  try {
    const progresses = await backend.getGenerationProgress([candidateTaskId]);
    remoteStatus = progresses[0]?.status;
  } catch (err) {
    const message = `重试前查询旧任务进度失败（taskId: ${candidateTaskId}）：${errorMessage(err)}。已保留原任务 ID，拒绝重新提交以免重复计费。`;
    item.status = "unknown";
    item.failureClass = "remote-unknown";
    item.generationError = message;
    await persistItem();
    summary.unknown += 1;
    summary.failures.push({
      id: key,
      reason: "retry-preflight-unknown",
      message,
      nodeId: item.nodeId || undefined,
      failureClass: "remote-unknown"
    });
    actions.push(`${kindLabel}状态未知 ${key}：${message}`);
    return { action: "blocked-unknown" };
  }

  if (remoteStatus === 2) {
    actions.push(`${kindLabel} ${key} 旧任务已远端完成（${candidateTaskId}），直接恢复结果（不重新下单）`);
    return { action: "resume", taskId: candidateTaskId };
  }
  if (remoteStatus === 0 || remoteStatus === 1) {
    actions.push(`${kindLabel} ${key} 旧任务仍在远端运行中（${candidateTaskId}），改为续查进度（不重新下单）`);
    return { action: "resume", taskId: candidateTaskId };
  }
  if (remoteStatus === 3) {
    item.taskId = undefined;
    item.pendingRequestId = undefined;
    item.progressPercent = undefined;
    item.generationError = undefined;
    item.failureClass = undefined;
    await persistItem();
    return { action: "submit" };
  }

  const message = `重试前未能确认旧任务已失败（taskId: ${candidateTaskId}, status: ${String(remoteStatus ?? "unknown")}），已保留原任务 ID 并拒绝重新提交以免重复计费。`;
  item.status = "unknown";
  item.failureClass = "remote-unknown";
  item.generationError = message;
  await persistItem();
  summary.unknown += 1;
  summary.failures.push({
    id: key,
    reason: "retry-unconfirmed-remote-status",
    message,
    nodeId: item.nodeId || undefined,
    failureClass: "remote-unknown"
  });
  actions.push(`${kindLabel}状态未知 ${key}：${message}`);
  return { action: "blocked-unknown" };
}

function fileSha256(filePath: string): string {
  const content = fs.readFileSync(filePath);
  return createHash("sha256").update(content).digest("hex");
}

function downloadOutcome(result: LibTvDownloadResult): LibTvRecordOutcome {
  if (result.status === "saved") return "saved";
  if (result.status === "no-url") return "no-url";
  return "local-save-failed";
}

/** 写素材记录是审计副产物，失败不能反过来破坏生成流程。 */
async function recordOutcomeSafely(projectRoot: string, args: Parameters<typeof recordLibtvOutcome>[1]): Promise<void> {
  try {
    await recordLibtvOutcome(projectRoot, args);
  } catch (error) {
    // 记录失败以动作行提示，主流程继续；不抛给调用方。
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`素材记录写入失败：${message}\n`);
  }
}

/**
 * 生成成功后的本地保存。失败只记 local-save-failed，绝不改动平台的生成结果，
 * 也不清掉 taskId/cdnUrl —— 补下载要靠它们。
 */
async function persistNodeOutput(
  projectRoot: string,
  node: { data?: { url?: unknown } },
  outputDir: string,
  fileNameBase: string,
  fetchImpl: LibTvFetchLike | undefined,
  item: { localOutput?: string; downloadError?: string; failureClass?: LibTvFailureClass },
  actions: string[],
  label: string
): Promise<LibTvDownloadResult> {
  const result = await saveNodeOutput(node, { outputDir, fileNameBase, projectRoot, fetchImpl });
  if (result.status === "saved") {
    item.localOutput = result.path;
    item.downloadError = undefined;
    return result;
  }
  if (result.status === "no-url") {
    // 平台还没给出产物地址：不是失败，保持已生成状态，留给补下载。
    actions.push(`警告：${label} 生成后没有媒体地址，暂不下载`);
    return result;
  }
  item.localOutput = undefined;
  item.downloadError = result.error;
  item.failureClass = "local-save-failed";
  actions.push(`${label} 已生成，但本地保存失败：${result.error}`);
  return result;
}

function displayNameForAnchor(token: string): string {
  return token.replace(/^@/, "");
}

function displayNameForKeyframe(groupId: string, shotId: string, keyframeId: string): string {
  return `${groupId} ${shotId} ${keyframeId}`;
}

function stateNameForId(state: LibTvState, id: string): string | undefined {
  const anchor = state.anchors.find((item) => item.nodeId === id || item.finalNodeId === id);
  if (anchor) {
    const round = anchor.refineRounds?.find((item) => item.refineNodeId === id);
    const base = anchor.token.replace(/^@/u, "");
    return round ? `${base} ${round.round > 1 ? `精修 R${round.round}` : "精修"}` : base;
  }
  const keyframe = state.keyframes.find((item) => item.nodeId === id || item.finalNodeId === id);
  if (keyframe) {
    const round = keyframe.refineRounds?.find((item) => item.refineNodeId === id);
    const base = displayNameForKeyframe(keyframe.groupId, keyframe.shotId, keyframe.keyframeId);
    return round ? `${base} ${round.round > 1 ? `精修 R${round.round}` : "精修"}` : base;
  }
  const video = state.videos.find((item) => item.nodeId === id);
  if (video) return displayNameForVideo(video.groupId, video.shotId);
  return id;
}

function finalAnchorNodeId(state: LibTvState, token: string): string | undefined {
  const anchor = findBestAnchorByToken(state.anchors, token);
  return anchor?.finalNodeId?.trim() || anchor?.nodeId?.trim() || undefined;
}

function anchorCdnUrlForNode(state: LibTvState, id: string): string | undefined {
  const trimmed = id.trim();
  if (!trimmed) return undefined;
  const anchor = state.anchors.find((item) => item.nodeId === trimmed || item.finalNodeId === trimmed);
  if (!anchor) return undefined;
  if (anchor.nodeId === trimmed) return anchor.cdnUrl;
  return anchor.refineRounds?.find((round) => round.refineNodeId === trimmed)?.cdnUrl;
}

function keyframeCdnUrlForNode(state: LibTvState, id: string): string | undefined {
  const keyframe = state.keyframes.find((item) => item.nodeId === id || item.finalNodeId === id);
  if (!keyframe) return undefined;
  if (keyframe.nodeId === id) return keyframe.cdnUrl;
  return keyframe.refineRounds?.find((round) => round.refineNodeId === id)?.cdnUrl;
}

function displayNameForVideo(groupId: string, shotId: string): string {
  return `${groupId} ${shotId} 视频`;
}

function keyframeKey(groupId: string, shotId: string, keyframeId: string): string {
  return `${groupId}/${shotId}/${keyframeId}`;
}

function videoKey(groupId: string, shotId: string): string {
  return `${groupId}/${shotId}`;
}

function isKeyframeComplete(item: LibTvKeyframeState): boolean {
  if (item.reviewDecision === "regenerate") {
    return false;
  }
  return ["pending-approval", "approved", "final_approved", "generated", "refined_generated"].includes(item.status) && Boolean(item.nodeId);
}

function isVideoComplete(item: LibTvVideoState): boolean {
  return item.status === "generated" && Boolean(item.nodeId);
}

export function isKeyframeApproved(item: LibTvKeyframeState): boolean {
  if (item.reviewDecision === "refine" || item.reviewDecision === "regenerate") {
    return false;
  }
  return (item.status === "approved" || item.status === "final_approved") && Boolean(item.finalNodeId?.trim() || item.nodeId?.trim());
}

export function findUnapprovedPlannedKeyframeIds(
  plannedKeyframeIds: Iterable<string>,
  stateKeyframes: readonly LibTvKeyframeState[],
  groupId: string,
  shotId: string
): string[] {
  const unapproved: string[] = [];
  for (const keyframeId of plannedKeyframeIds) {
    const matched = stateKeyframes.find(
      (item) =>
        item.groupId === groupId &&
        item.shotId === shotId &&
        item.keyframeId === keyframeId &&
        isKeyframeApproved(item)
    );
    if (!matched) {
      unapproved.push(keyframeId);
    }
  }
  return unapproved;
}

function emptySection(total: number): LibTvApplySectionSummary {
  return { total, skipped: 0, generated: 0, failed: 0, unknown: 0, downloadFailed: 0, failures: [] };
}

async function syncExistingNodeBeforeGeneration(params: {
  backend: LibTvBackend;
  projectUuid: string;
  node: LibTvNodeDetail;
  desiredLeft: string[];
  desiredLeftUrls: Record<string, string>;
  desiredPrompt: string;
  desiredParams: Record<string, unknown>;
  kindLabel: string;
  key: string;
  actions: string[];
}): Promise<LibTvNodeDetail> {
  const {
    backend,
    projectUuid,
    node,
    desiredLeft,
    desiredLeftUrls,
    desiredPrompt,
    desiredParams,
    kindLabel,
    key,
    actions
  } = params;
  if (typeof backend.updateNode !== "function") {
    return node;
  }
  const currentParams = (node.data?.params ?? {}) as Record<string, unknown>;
  const currentPrompt = typeof currentParams.prompt === "string" ? currentParams.prompt : "";
  const detail = await backend.getProjectDetail(projectUuid);
  const groupIds = new Set(
    (detail.nodes ?? []).filter((candidate) => candidate.type === "group").map((candidate) => candidate.id)
  );
  const currentEdgeLeft = (detail.edges ?? [])
    .filter((edge) => edge.target === node.nodeKey && !groupIds.has(edge.source))
    .map((edge) => edge.source);
  const currentOrder = pickOrderList(currentParams)?.order;
  const sameList = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((entry, idx) => entry === b[idx]);
  const edgesChanged = !sameList(currentEdgeLeft, desiredLeft);
  const orderChanged = currentOrder !== undefined && !sameList(currentOrder, desiredLeft);
  const promptChanged = currentPrompt !== desiredPrompt;
  const paramsChanged = Object.entries(desiredParams).some(
    ([paramKey, value]) => JSON.stringify(currentParams[paramKey]) !== JSON.stringify(value)
  );
  if (!edgesChanged && !orderChanged && !promptChanged && !paramsChanged) {
    return node;
  }
  const updated = await backend.updateNode({
    projectUuid,
    nodeKey: node.nodeKey,
    prompt: desiredPrompt,
    params: desiredParams,
    left: desiredLeft,
    leftUrls: desiredLeftUrls,
    run: false
  });
  actions.push(`同步${kindLabel}引用与提示词 ${key} -> ${updated.nodeKey}`);
  return updated;
}

function buildSummary(dryRun: boolean, allowGeneration: boolean, keyframes: LibTvApplySectionSummary, videos: LibTvApplySectionSummary): LibTvApplySummary {
  return { dryRun, allowGeneration, keyframes, videos };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function ensureGroups(backend: LibTvBackend, projectUuid: string, groups: string[], actions: string[]): Promise<Map<string, string>> {
  const groupIds = new Map<string, string>();
  const nodes = await backend.listNodes(projectUuid);
  for (const groupId of groups) {
    const existing = nodes.find((node) => node.name === groupId || node.id === groupId);
    if (existing) {
      groupIds.set(groupId, existing.id);
      continue;
    }
    const created = await backend.createGroup({ projectUuid, name: groupId });
    groupIds.set(groupId, created.id);
    nodes.push(created);
    actions.push(`创建分组 ${groupId}`);
  }
  return groupIds;
}

async function loadNodeOrThrow(backend: LibTvBackend, projectUuid: string, nodeId: string, label: string) {
  const node = await backend.getNode(projectUuid, nodeId);
  if (!node) {
    throw new Error(`画布节点不存在: ${label} (${nodeId})`);
  }
  return node;
}

/**
 * 读取已有画布节点：若条目本身已存在未确认的远端状态（unknown / generating / pendingRequestId），
 * 将任何瞬时 getNode 失败包装为 remote-unknown，防止 catch 块将其误降级为 failed 或清空 pendingRequestId。
 */
async function loadNodeForGeneration(
  backend: LibTvBackend,
  projectUuid: string,
  item: MutableGenerationItem,
  key: string
): Promise<LibTvNodeDetail> {
  const hasProtectedRemoteState =
    item.status === "unknown" ||
    item.status === "generating" ||
    Boolean(item.pendingRequestId?.trim());
  try {
    return await loadNodeOrThrow(backend, projectUuid, item.nodeId, key);
  } catch (error) {
    if (hasProtectedRemoteState) {
      throw new LibTvGenerationError(
        "remote-unknown",
        `恢复前查询画布节点失败，已保留原任务信息以免重复计费：${errorMessage(error)}`,
        item.taskId
      );
    }
    throw error;
  }
}

const APPLY_ONLY_VALUES = ["anchors", "keyframes", "videos"] as const;
const OUTPUT_ONLY_VALUES = ["keyframes", "videos"] as const;

function assertAllowedOnlyValues<T extends string>(
  values: readonly T[] | undefined,
  allowed: readonly T[],
  commandName: string
): T[] {
  if (!values || values.length === 0) return [...allowed];
  const allowedSet = new Set<string>(allowed);
  const invalid = values.filter((item) => !allowedSet.has(item));
  if (invalid.length > 0) {
    throw new CliUserError(
      `无效的 --only 参数 (${commandName}): ${invalid.join(", ")}。可选值：${allowed.join(" | ")}`
    );
  }
  return [...values];
}

export async function applyPlan(projectRoot: string, backend: LibTvBackend | undefined, options: LibTvApplyOptions = {}): Promise<{ actions: string[]; state: LibTvState; summary: LibTvApplySummary }> {
  // --dry-run 与 plan 同口径：未绑定画布也能出预演计划（I3）；真实执行路径仍要求绑定。
  const isDryRun = options.dryRun === true;
  const only = assertAllowedOnlyValues(options.only, APPLY_ONLY_VALUES, "libtv apply");
  const bound = isDryRun ? null : await requireBinding(projectRoot);
  const requestedBinding = isDryRun ? await readBinding(projectRoot, { strict: true }) : bound;
  const { config } = await readProjectConfig(projectRoot);
  const keyframeMode = effectiveKeyframeMode(config);
  const contentTreeMode = (await resolveContentMode(projectRoot)).mode === "content-tree";
  const plan = filterLibTvPlanByTargets(await buildLibTvPlan(projectRoot), options.targets);
  const locations: LibTvMediaLocations = await buildLibTvMediaLocations(projectRoot);
  const previous = await readState(projectRoot, { strict: true });
  const state: LibTvState = previous ?? {
    version: 1,
    projectUuid: requestedBinding?.projectUuid ?? "",
    anchors: [],
    keyframes: [],
    videos: [],
    updatedAt: new Date().toISOString()
  };
  const actions: string[] = [];
  const allowGeneration = options.allowGeneration === true && !isDryRun;
  const retrySet = new Set(options.retryIds ?? []);
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? 1200000;

  const keyframeSummary = emptySection(plan.keyframes.length);
  const videoSummary = emptySection(plan.videos.length);

  if (isDryRun) {
    actions.push(
      requestedBinding?.projectUuid
        ? `[dry-run] 项目 ${requestedBinding.projectUuid}`
        : `[dry-run] 未绑定画布：以下为预演计划，与 plan 同口径；真实执行前请先 libtv project use <画布UUID>`
    );
    actions.push(`[dry-run] 锚点 ${plan.anchors.length} 个，关键帧 ${plan.keyframes.length} 个，视频 ${plan.videos.length} 个`);
    if (only.includes("keyframes") && !allowGeneration) {
      actions.push(`[dry-run] 关键帧生成需要 --allow-generation`);
    }
    if (only.includes("videos") && !allowGeneration) {
      actions.push(`[dry-run] 视频生成需要 --allow-generation`);
    }
    return { actions, state, summary: buildSummary(true, allowGeneration, keyframeSummary, videoSummary) };
  }

  // 真实执行路径：上面未走 dry-run 分支时，bound 来自 requireBinding，必有绑定。
  const binding = bound!;
  assertStateMatchesBinding(previous, binding.projectUuid);
  if (!backend) {
    throw new CliUserError("非 dry-run 执行需要可用的 LibTV backend。");
  }

  // Ensure shot groups.
  let groupIdMap = new Map<string, string>();
  if (only.includes("keyframes") || only.includes("videos")) {
    groupIdMap = await ensureGroups(backend, binding.projectUuid, plan.groups, actions);
  }

  // Anchor assets (not generation).
  if (only.includes("anchors")) {
    const existingAnchorGroup = (await backend.listNodes(binding.projectUuid)).find((node) => node.name === "锚点素材" || node.id === "锚点素材");
    let anchorGroupNodeKey = existingAnchorGroup?.id;
    if (!existingAnchorGroup) {
      const createdAnchorGroup = await backend.createGroup({ projectUuid: binding.projectUuid, name: "锚点素材" });
      anchorGroupNodeKey = createdAnchorGroup.id;
      actions.push("创建分组 锚点素材");
    }
    for (const anchor of plan.anchors) {
      const existingAnchor = findBestAnchorByToken(state.anchors, anchor.token);
      const hasUploadedNode = Boolean(existingAnchor?.nodeId?.trim());
      if (hasUploadedNode) {
        if (!anchor.localPath) {
          actions.push(`锚点已存在 ${anchor.token}`);
          continue;
        }
        const currentHash = fileSha256(anchor.localPath);
        if (!existingAnchor!.fileSha256 || currentHash === existingAnchor!.fileSha256) {
          actions.push(`锚点已存在 ${anchor.token}`);
          continue;
        }
        const node = await backend.uploadAsset({
          projectUuid: binding.projectUuid,
          nodeName: displayNameForAnchor(anchor.token),
          filePath: anchor.localPath,
          kind: anchor.kind === "character-triview" ? "image" : "image",
          groupNodeKey: anchorGroupNodeKey ?? "锚点素材"
        });
        const uploadedNodeKey = (node.node?.nodeKey ?? node.nodeKey ?? "").trim();
        if (!uploadedNodeKey) {
          throw new CliUserError(`锚点上传失败：平台未返回有效节点 ID (${anchor.token})`);
        }
        const cdnUrl = node.cdnUrl ?? (Array.isArray(node.node?.data?.url) ? (node.node?.data?.url as string[])[0] : undefined);
        const refreshedAnchor: LibTvAnchorState = {
          ...existingAnchor!,
          ...anchor,
          nodeId: uploadedNodeKey,
          fileSha256: currentHash,
          uploadedAt: new Date().toISOString(),
          localPath: anchor.localPath,
          cdnUrl,
          finalNodeId: undefined,
          reviewDecision: undefined
        };
        upsertInMemoryAnchor(state, refreshedAnchor);
        await upsertAnchorLocked(projectRoot, binding.projectUuid, refreshedAnchor);
        actions.push(`锚点本地文件已变更，重新上传 ${anchor.token} -> ${uploadedNodeKey}`);
        const affectedCount =
          state.keyframes.filter((kf) => Boolean(kf.nodeId?.trim()) && kf.referenceTokens.includes(anchor.token)).length +
          state.videos.filter((vid) => Boolean(vid.nodeId?.trim()) && vid.referenceTokens.includes(anchor.token)).length;
        if (affectedCount > 0) {
          actions.push(
            `提示：锚点 ${anchor.token} 已更新，下游已有 ${affectedCount} 个关键帧/视频基于旧锚点生成，如需同步请标记重生成`
          );
        }
        continue;
      }
      if (!anchor.localPath) {
        actions.push(`缺少锚点本地文件 ${anchor.token}`);
        continue;
      }
      const node = await backend.uploadAsset({
        projectUuid: binding.projectUuid,
        nodeName: displayNameForAnchor(anchor.token),
        filePath: anchor.localPath,
        kind: anchor.kind === "character-triview" ? "image" : "image",
        groupNodeKey: anchorGroupNodeKey ?? "锚点素材"
      });
      const hash = fileSha256(anchor.localPath);
      const uploadedNodeKey = (node.node?.nodeKey ?? node.nodeKey ?? "").trim();
      if (!uploadedNodeKey) {
        throw new CliUserError(`锚点上传失败：平台未返回有效节点 ID (${anchor.token})`);
      }
      const cdnUrl = node.cdnUrl ?? (Array.isArray(node.node?.data?.url) ? (node.node?.data?.url as string[])[0] : undefined);
      const uploadedAnchor: LibTvAnchorState = {
        ...anchor,
        nodeId: uploadedNodeKey,
        fileSha256: hash,
        uploadedAt: new Date().toISOString(),
        localPath: anchor.localPath,
        cdnUrl
      };
      upsertInMemoryAnchor(state, uploadedAnchor);
      await upsertAnchorLocked(projectRoot, binding.projectUuid, uploadedAnchor);
      actions.push(`上传锚点 ${anchor.token} -> ${uploadedNodeKey}`);
    }
  }

  // Keyframe image nodes.
  if (only.includes("keyframes")) {
    for (const keyframe of plan.keyframes) {
      const key = keyframeKey(keyframe.groupId, keyframe.shotId, keyframe.keyframeId);
      const existing = state.keyframes.find((item) => item.groupId === keyframe.groupId && item.shotId === keyframe.shotId && item.keyframeId === keyframe.keyframeId);

      if (existing && isKeyframeComplete(existing)) {
        keyframeSummary.skipped += 1;
        actions.push(`关键帧已存在 ${key}`);
        continue;
      }

      if (existing?.status === "unknown" && retrySet.has(key)) {
        const taskHint = existing.taskId
          ? `taskId: ${existing.taskId}`
          : existing.pendingRequestId
            ? `requestId: ${existing.pendingRequestId}`
            : "无 taskId";
        const message = `关键帧状态未知（${taskHint}），已保留原任务信息并拒绝 --retry 重新提交以免重复计费；请先运行 libtv status 核实，或直接运行不带 --retry 的 libtv apply 续查进度`;
        keyframeSummary.unknown += 1;
        keyframeSummary.failures.push({
          id: key,
          reason: "retry-blocked-unknown",
          message,
          nodeId: existing.nodeId || undefined,
          failureClass: "remote-unknown"
        });
        actions.push(`${key}：${message}`);
        continue;
      }

      if (existing?.status === "failed" && !retrySet.has(key)) {
        keyframeSummary.skipped += 1;
        actions.push(`关键帧失败但未指定重试 ${key}`);
        continue;
      }

      if (!allowGeneration) {
        actions.push(`[dry-run] 关键帧 ${key}：缺少 --allow-generation`);
        continue;
      }

      if (!keyframe.prompt.trim()) {
        keyframeSummary.failed += 1;
        keyframeSummary.failures.push({
          id: key,
          reason: "prompt-missing",
          message: "关键帧提示词为空或仍为未填写占位文本，已阻止提交生成"
        });
        actions.push(`跳过关键帧 ${key}：提示词为空或仍为未填写占位文本`);
        continue;
      }

      if (keyframe.modelKey) {
        const schema = await backend.getModelSchema(keyframe.modelKey);
        if (!schema) {
          keyframeSummary.failed += 1;
          keyframeSummary.failures.push({ id: key, reason: "model-unavailable", message: `模型不可用 ${keyframe.modelKey}` });
          actions.push(`跳过关键帧 ${key}：模型不可用 ${keyframe.modelKey}`);
          continue;
        }
      } else {
        keyframeSummary.failed += 1;
        keyframeSummary.failures.push({ id: key, reason: "model-missing", message: "关键帧未配置模型" });
        actions.push(`跳过关键帧 ${key}：未配置模型`);
        continue;
      }

      const desiredLeft = [
        ...new Set(
          keyframe.referenceTokens
            .map((token) => finalAnchorNodeId(state, token))
            .filter((id): id is string => Boolean(id))
        )
      ];
      const desiredLeftUrls: Record<string, string> = {};
      for (const id of desiredLeft) {
        const url = anchorCdnUrlForNode(state, id);
        if (url) desiredLeftUrls[id] = url;
      }

      let item = existing;
      let generated = false;
      const isRegenerating = Boolean(
        item?.reviewDecision === "regenerate" &&
          ["pending-approval", "generated", "refined_generated"].includes(item.status)
      );
      const reusedExistingNode = Boolean(item?.nodeId);
      try {
        let resumeTaskId: string | undefined;
        let loadedNode: LibTvNodeDetail | undefined;

        if (item?.status === "unknown") {
          if (!item.nodeId) {
            keyframeSummary.skipped += 1;
            actions.push(`关键帧状态未知且缺少画布节点 ID（taskId: ${item.taskId ?? "未知"}），已跳过以免重复计费，请先运行 libtv status 或在 LibTV 画布核实 ${key}`);
            continue;
          }
          loadedNode = await loadNodeForGeneration(backend, binding.projectUuid, item, key);
          const existingTaskId = item.taskId?.trim();
          const recoveredTaskId = existingTaskId || (await discoverRemoteTaskId(backend, loadedNode, item.pendingRequestId));
          if (!recoveredTaskId) {
            keyframeSummary.skipped += 1;
            actions.push(`关键帧状态未知且未找到远端 taskId（requestId: ${item.pendingRequestId ?? "未知"}），无法自动续查，已跳过以免重复计费；请先在 LibTV 画布核实 ${key}`);
            continue;
          }
          if (!existingTaskId) {
            item.taskId = recoveredTaskId;
            item.pendingRequestId = undefined;
            await upsertKeyframeLocked(projectRoot, binding.projectUuid, item);
            actions.push(`关键帧 ${key} 找回远端任务 ${recoveredTaskId}，自动续查进度（不重新下单）`);
          }
          resumeTaskId = recoveredTaskId;
        }

        if (!item || !item.nodeId) {
          const node = await backend.createNode({
            projectUuid: binding.projectUuid,
            name: displayNameForKeyframe(keyframe.groupId, keyframe.shotId, keyframe.keyframeId),
            type: "image",
            prompt: keyframe.prompt,
            params: {
              ...(keyframe.params ?? {}),
              ...(keyframe.modelKey ? { model: keyframe.modelKey } : {})
            },
            groupNodeKey: groupIdMap.get(keyframe.groupId) ?? keyframe.groupId,
            left: desiredLeft,
            leftUrls: desiredLeftUrls,
            data: {
              avwKind: "keyframe",
              avwSourcePath: keyframe.sourcePath,
              avwGroup: keyframe.groupId,
              avwShot: keyframe.shotId,
              avwKeyframe: keyframe.keyframeId
            },
            run: false
          });
          const candidateItem: LibTvKeyframeState = item
            ? { ...item, nodeId: node.nodeKey, status: "queued", attempts: 0 }
            : { ...keyframe, nodeId: node.nodeKey, status: "queued", attempts: 0 };
          const registered = await registerCreatedKeyframeLocked(
            projectRoot,
            binding.projectUuid,
            candidateItem
          );
          item = registered.item;
          const idxInState = state.keyframes.findIndex(
            (candidate) =>
              candidate.groupId === item!.groupId &&
              candidate.shotId === item!.shotId &&
              candidate.keyframeId === item!.keyframeId
          );
          if (idxInState >= 0) state.keyframes[idxInState] = item;
          else state.keyframes.push(item);
          if (registered.alreadyExisted) {
            if (
              isKeyframeComplete(item) ||
              item.status === "generating" ||
              Boolean(item.taskId?.trim()) ||
              Boolean(item.pendingRequestId?.trim())
            ) {
              keyframeSummary.skipped += 1;
              actions.push(`跳过关键帧 ${key}：另一并发进程已创建或正在生成该节点`);
              continue;
            }
          } else {
            actions.push(`创建关键帧 ${key} -> ${node.nodeKey}`);
          }
        }

        let node = loadedNode ?? (await loadNodeForGeneration(backend, binding.projectUuid, item, key));
        let shouldSyncBeforeSubmit = isRegenerating;

        if (item.status === "failed" && retrySet.has(key)) {
          const preflight = await preflightFailedItemRetry({
            persistItem: () => upsertKeyframeLocked(projectRoot, binding.projectUuid, item!),
            backend,
            node,
            item,
            key,
            kindLabel: "关键帧",
            summary: keyframeSummary,
            actions
          });
          if (preflight.action === "blocked-unknown") {
            continue;
          }
          if (preflight.action === "resume") {
            resumeTaskId = preflight.taskId;
          } else {
            shouldSyncBeforeSubmit = true;
          }
        } else if (item.status === "generating") {
          const existingTaskId = item.taskId?.trim();
          const recoveredTaskId = existingTaskId || (await discoverRemoteTaskId(backend, node, item.pendingRequestId));
          if (recoveredTaskId && !existingTaskId) {
            item.taskId = recoveredTaskId;
            item.pendingRequestId = undefined;
            await upsertKeyframeLocked(projectRoot, binding.projectUuid, item);
          }
          resumeTaskId = recoveredTaskId;
        } else if (item.status === "queued" && item.pendingRequestId) {
          const recoveredTaskId = await discoverRemoteTaskId(backend, node, item.pendingRequestId);
          if (recoveredTaskId) {
            item.taskId = recoveredTaskId;
            item.pendingRequestId = undefined;
            await upsertKeyframeLocked(projectRoot, binding.projectUuid, item);
            resumeTaskId = recoveredTaskId;
          }
        }

        if (reusedExistingNode && !resumeTaskId && shouldSyncBeforeSubmit) {
          node = await syncExistingNodeBeforeGeneration({
            backend,
            projectUuid: binding.projectUuid,
            node,
            desiredLeft,
            desiredLeftUrls,
            desiredPrompt: keyframe.prompt,
            desiredParams: {
              ...(keyframe.params ?? {}),
              ...(keyframe.modelKey ? { model: keyframe.modelKey } : {})
            },
            kindLabel: "关键帧",
            key,
            actions
          });
        }

        const expectedPriorPendingRequestId = item.pendingRequestId?.trim() || undefined;
        const expectedPriorTaskId = item.taskId?.trim() || undefined;
        const deterministicRequestId =
          (!isRegenerating && expectedPriorPendingRequestId) ||
          deriveDeterministicRequestId(`${binding.projectUuid}:${item.nodeId}:a${item.attempts ?? 0}`);
        const result = await runNodeGeneration(backend, {
          projectUuid: binding.projectUuid,
          node,
          modelKey: keyframe.modelKey!,
          prompt: keyframe.prompt,
          taskType: "image",
          params: keyframe.params ?? {},
          existingTaskId: resumeTaskId,
          requestId: deterministicRequestId,
          pollIntervalMs,
          timeoutMs,
          onBeforeSubmit: async (requestId) => {
            const claimed = await claimKeyframeGenerationLocked(
              projectRoot,
              binding.projectUuid,
              item!,
              requestId,
              expectedPriorPendingRequestId,
              expectedPriorTaskId,
              { clearPriorTaskId: isRegenerating }
            );
            if (!claimed.claimed) {
              throw new LibTvGenerationError(
                "concurrent-in-flight",
                `关键帧 ${key} 正由另一并发进程提交或已完成，已阻止重复下单以免重复计费`,
                claimed.existingTaskId
              );
            }
            item!.status = "generating";
            if (isRegenerating) {
              item!.taskId = undefined;
              item!.progressPercent = undefined;
            }
            item!.pendingRequestId = requestId;
            item!.lastRequestId = requestId;
          },
          onTaskCreated: async (taskId) => {
            item!.status = "generating";
            item!.taskId = taskId;
            item!.pendingRequestId = undefined;
            await upsertKeyframeLocked(projectRoot, binding.projectUuid, item!);
          },
          onProgress: async (progress) => {
            item!.status = "generating";
            item!.taskId = progress.taskId ?? item!.taskId;
            item!.progressPercent = progress.progressPercent;
            await upsertKeyframeLocked(projectRoot, binding.projectUuid, item!);
          }
        });

        // 平台生成成功：先把生成结果写实，再单独尝试下载。
        item.status = "pending-approval";
        item.reviewDecision = undefined;
        item.finalNodeId = undefined;
        item.prompt = keyframe.prompt;
        item.referenceTokens = [...keyframe.referenceTokens];
        item.modelKey = keyframe.modelKey;
        item.params = keyframe.params;
        item.taskId = result.taskId;
        item.pendingRequestId = undefined;
        item.progressPercent = 100;
        item.generationError = undefined;
        item.failureClass = undefined;
        item.downloadError = undefined;
        item.cdnUrl = firstNodeOutputUrl(result.node);
        item.attempts = (item.attempts ?? 0) + 1;
        keyframeSummary.generated += 1;
        generated = true;
        try {
          await upsertKeyframeLocked(projectRoot, binding.projectUuid, item);
        } catch (writeErr) {
          actions.push(`警告：关键帧 ${key} 生成成功但状态落盘失败：${errorMessage(writeErr)}`);
        }

        // 下载与生成分开捕错：这里失败只记 local-save-failed，不改平台状态、不丢 taskId/cdnUrl。
        try {
          const keyframeIdentity = keyframeMediaIdentity(keyframe.shotId, keyframe.keyframeId, locations);
          const keyframeTarget = await resolveLibtvMediaTarget(projectRoot, keyframeIdentity, item.taskId);
          const download = await persistNodeOutput(
            projectRoot,
            result.node,
            keyframeTarget.outputDir,
            keyframeTarget.fileNameBase,
            options.fetchImpl,
            item,
            actions,
            `关键帧 ${key}`
          );
          if (download.status === "failed") {
            keyframeSummary.downloadFailed += 1;
            keyframeSummary.failures.push({
              id: key,
              reason: "local-save-failed",
              message: download.error,
              nodeId: item.nodeId || undefined,
              failureClass: "local-save-failed"
            });
          }
          await recordOutcomeSafely(projectRoot, {
            identity: keyframeIdentity,
            displayName: displayNameForKeyframe(keyframe.groupId, keyframe.shotId, keyframe.keyframeId),
            prompt: keyframe.prompt,
            outcome: downloadOutcome(download),
            filePath: download.status === "saved" ? download.path : undefined,
            taskId: item.taskId,
            model: keyframe.modelKey,
            sourcePath: keyframe.sourcePath,
            note: download.status === "no-url" ? "平台未给出产物地址，等待补下载" : undefined,
            failureClass: item.failureClass
          });
          actions.push(
            `生成关键帧 ${key} -> ${item.nodeId}${download.status === "saved" ? ` (${download.path})` : ""}`
          );
          await upsertKeyframeLocked(projectRoot, binding.projectUuid, item);
        } catch (postErr) {
          const message = errorMessage(postErr);
          item.failureClass = "local-save-failed";
          item.downloadError = message;
          keyframeSummary.downloadFailed += 1;
          keyframeSummary.failures.push({
            id: key,
            reason: "local-save-failed",
            message,
            nodeId: item.nodeId || undefined,
            failureClass: "local-save-failed"
          });
          actions.push(`关键帧 ${key} 已生成，但本地保存失败：${message}`);
          await upsertKeyframeLocked(projectRoot, binding.projectUuid, item).catch(() => undefined);
        }
      } catch (error) {
        if (error instanceof LibTvGenerationError && error.reason === "concurrent-in-flight") {
          keyframeSummary.skipped += 1;
          actions.push(`跳过关键帧 ${key}：${errorMessage(error)}`);
          continue;
        }
        if (generated && item) {
          const message = errorMessage(error);
          item.failureClass = "local-save-failed";
          item.downloadError = message;
          keyframeSummary.downloadFailed += 1;
          keyframeSummary.failures.push({
            id: key,
            reason: "local-save-failed",
            message,
            nodeId: item.nodeId || undefined,
            failureClass: "local-save-failed"
          });
          actions.push(`关键帧 ${key} 已生成，但本地保存失败：${message}`);
          await upsertKeyframeLocked(projectRoot, binding.projectUuid, item).catch(() => undefined);
          continue;
        }
        item = item ?? {
          ...keyframe,
          nodeId: "",
          status: "failed",
          attempts: 0,
          generationError: errorMessage(error)
        };
        if (!state.keyframes.includes(item)) {
          state.keyframes.push(item);
        }
        if (error instanceof LibTvGenerationError && error.taskId) {
          item.taskId = error.taskId;
        }
        const classified = classifyLibTvGenerationError(error);
        item.status = classified.status;
        item.failureClass = classified.failureClass;
        item.generationError = errorMessage(error);
        item.downloadError = undefined;
        if (classified.status === "failed") {
          item.pendingRequestId = undefined;
        }
        item.attempts = (item.attempts ?? 0) + 1;
        const reason = error instanceof LibTvGenerationError ? error.reason : "execution-error";
        await recordOutcomeSafely(projectRoot, {
          identity: keyframeMediaIdentity(keyframe.shotId, keyframe.keyframeId, locations),
          displayName: displayNameForKeyframe(keyframe.groupId, keyframe.shotId, keyframe.keyframeId),
          prompt: keyframe.prompt,
          outcome: classified.status === "unknown" ? "remote-unknown" : "remote-failed",
          taskId: item.taskId,
          model: keyframe.modelKey,
          sourcePath: keyframe.sourcePath,
          note: errorMessage(error),
          failureClass: classified.failureClass
        });
        if (classified.status === "unknown") {
          // 状态未知不等于失败：不消耗 --retry 语义，重跑前应先查。
          keyframeSummary.unknown += 1;
          keyframeSummary.failures.push({
            id: key,
            reason,
            message: errorMessage(error),
            nodeId: item.nodeId || undefined,
            failureClass: classified.failureClass
          });
          actions.push(`关键帧状态未知 ${key}：${errorMessage(error)}（先查再重跑）`);
        } else {
          keyframeSummary.failed += 1;
          keyframeSummary.failures.push({
            id: key,
            reason,
            message: errorMessage(error),
            nodeId: item.nodeId || undefined,
            failureClass: classified.failureClass
          });
          actions.push(`关键帧失败 ${key}: ${errorMessage(error)}`);
        }
        await upsertKeyframeLocked(projectRoot, binding.projectUuid, item);
      }
    }
  }

  // Video nodes (require keyframes approved).
  if (only.includes("videos")) {
    for (const video of plan.videos) {
      const key = videoKey(video.groupId, video.shotId);
      const existing = state.videos.find((item) => item.groupId === video.groupId && item.shotId === video.shotId);

      if (existing && isVideoComplete(existing)) {
        videoSummary.skipped += 1;
        actions.push(`视频已存在 ${key}`);
        continue;
      }

      if (existing?.status === "unknown" && retrySet.has(key)) {
        const taskHint = existing.taskId
          ? `taskId: ${existing.taskId}`
          : existing.pendingRequestId
            ? `requestId: ${existing.pendingRequestId}`
            : "无 taskId";
        const message = `视频状态未知（${taskHint}），已保留原任务信息并拒绝 --retry 重新提交以免重复计费；请先运行 libtv status 核实，或直接运行不带 --retry 的 libtv apply 续查进度`;
        videoSummary.unknown += 1;
        videoSummary.failures.push({
          id: key,
          reason: "retry-blocked-unknown",
          message,
          nodeId: existing.nodeId || undefined,
          failureClass: "remote-unknown"
        });
        actions.push(`${key}：${message}`);
        continue;
      }

      if (existing?.status === "failed" && !retrySet.has(key)) {
        videoSummary.skipped += 1;
        actions.push(`视频失败但未指定重试 ${key}`);
        continue;
      }

      const plannedKeyframeIdsForShot = new Set(
        plan.keyframes
          .filter((item) => item.groupId === video.groupId && item.shotId === video.shotId)
          .map((item) => item.keyframeId)
      );
      const shotHasPlannedKeyframes = plannedKeyframeIdsForShot.size > 0;
      const matchingKeyframes = state.keyframes.filter(
        (item) => item.groupId === video.groupId && item.shotId === video.shotId
      );
      const approvedPlannedKeyframes = matchingKeyframes.filter(
        (item) => plannedKeyframeIdsForShot.has(item.keyframeId) && isKeyframeApproved(item)
      );
      const requireApprovedKeyframe = shotRequiresApprovedKeyframe(
        shotHasPlannedKeyframes,
        keyframeMode,
        contentTreeMode
      );
      const unapprovedKeyframeIds = shotHasPlannedKeyframes
        ? findUnapprovedPlannedKeyframeIds(plannedKeyframeIdsForShot, state.keyframes, video.groupId, video.shotId)
        : [];
      const keyframeApproved = shotHasPlannedKeyframes
        ? unapprovedKeyframeIds.length === 0
        : matchingKeyframes.some(isKeyframeApproved);
      if (requireApprovedKeyframe && !keyframeApproved) {
        videoSummary.skipped += 1;
        const detailSuffix =
          unapprovedKeyframeIds.length > 0 ? `（待通过：${unapprovedKeyframeIds.join(", ")}）` : "";
        actions.push(`跳过视频 ${key}：关键帧未通过人工审核${detailSuffix}`);
        continue;
      }

      if (!allowGeneration) {
        actions.push(`[dry-run] 视频 ${key}：缺少 --allow-generation`);
        continue;
      }

      if (!video.prompt.trim()) {
        videoSummary.failed += 1;
        videoSummary.failures.push({
          id: key,
          reason: "prompt-missing",
          message: "视频提示词为空或仍为未填写占位文本，已阻止提交生成"
        });
        actions.push(`跳过视频 ${key}：提示词为空或仍为未填写占位文本`);
        continue;
      }

      if (video.modelKey) {
        const schema = await backend.getModelSchema(video.modelKey);
        if (!schema) {
          videoSummary.failed += 1;
          videoSummary.failures.push({ id: key, reason: "model-unavailable", message: `模型不可用 ${video.modelKey}` });
          actions.push(`跳过视频 ${key}：模型不可用 ${video.modelKey}`);
          continue;
        }
      } else {
        videoSummary.failed += 1;
        videoSummary.failures.push({ id: key, reason: "model-missing", message: "视频未配置模型" });
        actions.push(`跳过视频 ${key}：未配置模型`);
        continue;
      }

      const left = [
        ...new Set(
          [
            ...video.referenceTokens.map((token) => finalAnchorNodeId(state, token)),
            ...approvedPlannedKeyframes.map((item) => item.finalNodeId ?? item.nodeId)
          ].filter((id): id is string => Boolean(id))
        )
      ];
      const leftUrls: Record<string, string> = {};
      for (const id of left) {
        const url = anchorCdnUrlForNode(state, id) ?? keyframeCdnUrlForNode(state, id);
        if (url) leftUrls[id] = url;
      }

      if (video.orderTokens && video.orderTokens.length > 0) {
        const actualNames = left.map((id) => stateNameForId(state, id) ?? id);
        const missing = findMissingOrderTokens(video.orderTokens, actualNames);
        if (missing.length > 0) {
          videoSummary.skipped += 1;
          actions.push(`跳过视频 ${key}：引用顺序校验未通过，缺少 ${missing.join(", ")}（实际: ${actualNames.join(" -> ")}）`);
          continue;
        }
      }

      let item = existing;
      let videoGenerated = false;
      const reusedExistingVideoNode = Boolean(item?.nodeId);
      try {
        let resumeTaskId: string | undefined;
        let loadedNode: LibTvNodeDetail | undefined;

        if (item?.status === "unknown") {
          if (!item.nodeId) {
            videoSummary.skipped += 1;
            actions.push(`视频状态未知且缺少画布节点 ID（taskId: ${item.taskId ?? "未知"}），已跳过以免重复计费，请先运行 libtv status 或在 LibTV 画布核实 ${key}`);
            continue;
          }
          loadedNode = await loadNodeForGeneration(backend, binding.projectUuid, item, key);
          const existingTaskId = item.taskId?.trim();
          const recoveredTaskId = existingTaskId || (await discoverRemoteTaskId(backend, loadedNode, item.pendingRequestId));
          if (!recoveredTaskId) {
            videoSummary.skipped += 1;
            actions.push(`视频状态未知且未找到远端 taskId（requestId: ${item.pendingRequestId ?? "未知"}），无法自动续查，已跳过以免重复计费；请先在 LibTV 画布核实 ${key}`);
            continue;
          }
          if (!existingTaskId) {
            item.taskId = recoveredTaskId;
            item.pendingRequestId = undefined;
            await upsertVideoLocked(projectRoot, binding.projectUuid, item);
            actions.push(`视频 ${key} 找回远端任务 ${recoveredTaskId}，自动续查进度（不重新下单）`);
          }
          resumeTaskId = recoveredTaskId;
        }

        if (!item || !item.nodeId) {
          const node = await backend.createNode({
            projectUuid: binding.projectUuid,
            name: displayNameForVideo(video.groupId, video.shotId),
            type: "video",
            prompt: video.prompt,
            params: {
              ...(video.params ?? {}),
              ...(video.modelKey ? { model: video.modelKey } : {})
            },
            groupNodeKey: groupIdMap.get(video.groupId) ?? video.groupId,
            left,
            leftUrls,
            data: {
              avwKind: "video",
              avwSourcePath: video.sourcePath,
              avwGroup: video.groupId,
              avwShot: video.shotId
            },
            run: false
          });
          const candidateItem: LibTvVideoState = item
            ? { ...item, nodeId: node.nodeKey, status: "queued", attempts: 0 }
            : { ...video, nodeId: node.nodeKey, status: "queued", attempts: 0 };
          const registered = await registerCreatedVideoLocked(
            projectRoot,
            binding.projectUuid,
            candidateItem
          );
          item = registered.item;
          const idxInState = state.videos.findIndex(
            (candidate) => candidate.groupId === item!.groupId && candidate.shotId === item!.shotId
          );
          if (idxInState >= 0) state.videos[idxInState] = item;
          else state.videos.push(item);
          if (registered.alreadyExisted) {
            if (
              isVideoComplete(item) ||
              item.status === "generating" ||
              Boolean(item.taskId?.trim()) ||
              Boolean(item.pendingRequestId?.trim())
            ) {
              videoSummary.skipped += 1;
              actions.push(`跳过视频 ${key}：另一并发进程已创建或正在生成该节点`);
              continue;
            }
          } else {
            actions.push(`创建视频 ${key} -> ${node.nodeKey}`);
          }
        }

        let node = loadedNode ?? (await loadNodeForGeneration(backend, binding.projectUuid, item, key));
        let shouldSyncVideoBeforeSubmit = false;

        if (item.status === "failed" && retrySet.has(key)) {
          const preflight = await preflightFailedItemRetry({
            persistItem: () => upsertVideoLocked(projectRoot, binding.projectUuid, item!),
            backend,
            node,
            item,
            key,
            kindLabel: "视频",
            summary: videoSummary,
            actions
          });
          if (preflight.action === "blocked-unknown") {
            continue;
          }
          if (preflight.action === "resume") {
            resumeTaskId = preflight.taskId;
          } else {
            shouldSyncVideoBeforeSubmit = true;
          }
        } else if (item.status === "generating") {
          const existingTaskId = item.taskId?.trim();
          const recoveredTaskId = existingTaskId || (await discoverRemoteTaskId(backend, node, item.pendingRequestId));
          if (recoveredTaskId && !existingTaskId) {
            item.taskId = recoveredTaskId;
            item.pendingRequestId = undefined;
            await upsertVideoLocked(projectRoot, binding.projectUuid, item);
          }
          resumeTaskId = recoveredTaskId;
        } else if (item.status === "queued" && item.pendingRequestId) {
          const recoveredTaskId = await discoverRemoteTaskId(backend, node, item.pendingRequestId);
          if (recoveredTaskId) {
            item.taskId = recoveredTaskId;
            item.pendingRequestId = undefined;
            await upsertVideoLocked(projectRoot, binding.projectUuid, item);
            resumeTaskId = recoveredTaskId;
          }
        }

        if (reusedExistingVideoNode && !resumeTaskId && shouldSyncVideoBeforeSubmit) {
          node = await syncExistingNodeBeforeGeneration({
            backend,
            projectUuid: binding.projectUuid,
            node,
            desiredLeft: left,
            desiredLeftUrls: leftUrls,
            desiredPrompt: video.prompt,
            desiredParams: {
              ...(video.params ?? {}),
              ...(video.modelKey ? { model: video.modelKey } : {})
            },
            kindLabel: "视频",
            key,
            actions
          });
        }

        const expectedPriorPendingRequestId = item.pendingRequestId?.trim() || undefined;
        const expectedPriorTaskId = item.taskId?.trim() || undefined;
        const deterministicRequestId =
          expectedPriorPendingRequestId ||
          deriveDeterministicRequestId(`${binding.projectUuid}:${item.nodeId}:a${item.attempts ?? 0}`);
        const result = await runNodeGeneration(backend, {
          projectUuid: binding.projectUuid,
          node,
          modelKey: video.modelKey!,
          prompt: video.prompt,
          taskType: "video",
          params: video.params ?? {},
          existingTaskId: resumeTaskId,
          requestId: deterministicRequestId,
          pollIntervalMs,
          timeoutMs,
          onBeforeSubmit: async (requestId) => {
            const claimed = await claimVideoGenerationLocked(
              projectRoot,
              binding.projectUuid,
              item!,
              requestId,
              expectedPriorPendingRequestId,
              expectedPriorTaskId
            );
            if (!claimed.claimed) {
              throw new LibTvGenerationError(
                "concurrent-in-flight",
                `视频 ${key} 正由另一并发进程提交或已完成，已阻止重复下单以免重复计费`,
                claimed.existingTaskId
              );
            }
            item!.status = "generating";
            item!.pendingRequestId = requestId;
            item!.lastRequestId = requestId;
          },
          onTaskCreated: async (taskId) => {
            item!.status = "generating";
            item!.taskId = taskId;
            item!.pendingRequestId = undefined;
            await upsertVideoLocked(projectRoot, binding.projectUuid, item!);
          },
          onProgress: async (progress) => {
            item!.status = "generating";
            item!.taskId = progress.taskId ?? item!.taskId;
            item!.progressPercent = progress.progressPercent;
            await upsertVideoLocked(projectRoot, binding.projectUuid, item!);
          }
        });

        // 平台生成成功：先把生成结果写实，再单独尝试下载。
        item.status = "generated";
        item.prompt = video.prompt;
        item.referenceTokens = [...video.referenceTokens];
        item.orderTokens = video.orderTokens ? [...video.orderTokens] : undefined;
        item.modelKey = video.modelKey;
        item.params = video.params;
        item.taskId = result.taskId;
        item.pendingRequestId = undefined;
        item.progressPercent = 100;
        item.generationError = undefined;
        item.failureClass = undefined;
        item.downloadError = undefined;
        item.cdnUrl = firstNodeOutputUrl(result.node);
        item.attempts = (item.attempts ?? 0) + 1;
        videoSummary.generated += 1;
        videoGenerated = true;
        const dataParams = (result.node.data?.params ?? {}) as Record<string, unknown>;
        const orderAfterRun = pickOrderList(dataParams)?.order;
        if (!orderAfterRun || orderAfterRun.length === 0) {
          actions.push(`警告：视频 ${key} 生成后缺少 imageListOrder/mixedListOrder`);
        }
        try {
          await upsertVideoLocked(projectRoot, binding.projectUuid, item);
        } catch (writeErr) {
          actions.push(`警告：视频 ${key} 生成成功但状态落盘失败：${errorMessage(writeErr)}`);
        }

        // 下载与生成分开捕错：这里失败只记 local-save-failed，不改平台状态、不丢 taskId/cdnUrl。
        try {
          const videoIdentity = videoMediaIdentity(video.shotId, locations);
          const videoTarget = await resolveLibtvMediaTarget(projectRoot, videoIdentity, item.taskId);
          const download = await persistNodeOutput(
            projectRoot,
            result.node,
            videoTarget.outputDir,
            videoTarget.fileNameBase,
            options.fetchImpl,
            item,
            actions,
            `视频 ${key}`
          );
          if (download.status === "failed") {
            videoSummary.downloadFailed += 1;
            videoSummary.failures.push({
              id: key,
              reason: "local-save-failed",
              message: download.error,
              nodeId: item.nodeId || undefined,
              failureClass: "local-save-failed"
            });
          }
          await recordOutcomeSafely(projectRoot, {
            identity: videoIdentity,
            displayName: displayNameForVideo(video.groupId, video.shotId),
            prompt: video.prompt,
            outcome: downloadOutcome(download),
            filePath: download.status === "saved" ? download.path : undefined,
            taskId: item.taskId,
            model: video.modelKey,
            sourcePath: video.sourcePath,
            note: download.status === "no-url" ? "平台未给出产物地址，等待补下载" : undefined,
            failureClass: item.failureClass
          });
          actions.push(`生成视频 ${key} -> ${item.nodeId}${download.status === "saved" ? ` (${download.path})` : ""}`);
          await upsertVideoLocked(projectRoot, binding.projectUuid, item);
        } catch (postErr) {
          const message = errorMessage(postErr);
          item.failureClass = "local-save-failed";
          item.downloadError = message;
          videoSummary.downloadFailed += 1;
          videoSummary.failures.push({
            id: key,
            reason: "local-save-failed",
            message,
            nodeId: item.nodeId || undefined,
            failureClass: "local-save-failed"
          });
          actions.push(`视频 ${key} 已生成，但本地保存失败：${message}`);
          await upsertVideoLocked(projectRoot, binding.projectUuid, item).catch(() => undefined);
        }
      } catch (error) {
        if (error instanceof LibTvGenerationError && error.reason === "concurrent-in-flight") {
          videoSummary.skipped += 1;
          actions.push(`跳过视频 ${key}：${errorMessage(error)}`);
          continue;
        }
        if (videoGenerated && item) {
          const message = errorMessage(error);
          item.failureClass = "local-save-failed";
          item.downloadError = message;
          videoSummary.downloadFailed += 1;
          videoSummary.failures.push({
            id: key,
            reason: "local-save-failed",
            message,
            nodeId: item.nodeId || undefined,
            failureClass: "local-save-failed"
          });
          actions.push(`视频 ${key} 已生成，但本地保存失败：${message}`);
          await upsertVideoLocked(projectRoot, binding.projectUuid, item).catch(() => undefined);
          continue;
        }
        item = item ?? {
          ...video,
          nodeId: "",
          status: "failed",
          attempts: 0,
          generationError: errorMessage(error)
        };
        if (!state.videos.includes(item)) {
          state.videos.push(item);
        }
        if (error instanceof LibTvGenerationError && error.taskId) {
          item.taskId = error.taskId;
        }
        const classified = classifyLibTvGenerationError(error);
        item.status = classified.status;
        item.failureClass = classified.failureClass;
        item.generationError = errorMessage(error);
        item.downloadError = undefined;
        if (classified.status === "failed") {
          item.pendingRequestId = undefined;
        }
        item.attempts = (item.attempts ?? 0) + 1;
        const reason = error instanceof LibTvGenerationError ? error.reason : "execution-error";
        await recordOutcomeSafely(projectRoot, {
          identity: videoMediaIdentity(video.shotId, locations),
          displayName: displayNameForVideo(video.groupId, video.shotId),
          prompt: video.prompt,
          outcome: classified.status === "unknown" ? "remote-unknown" : "remote-failed",
          taskId: item.taskId,
          model: video.modelKey,
          sourcePath: video.sourcePath,
          note: errorMessage(error),
          failureClass: classified.failureClass
        });
        if (classified.status === "unknown") {
          // 状态未知不等于失败：不消耗 --retry 语义，重跑前应先查。
          videoSummary.unknown += 1;
          videoSummary.failures.push({
            id: key,
            reason,
            message: errorMessage(error),
            nodeId: item.nodeId || undefined,
            failureClass: classified.failureClass
          });
          actions.push(`视频状态未知 ${key}：${errorMessage(error)}（先查再重跑）`);
        } else {
          videoSummary.failed += 1;
          videoSummary.failures.push({
            id: key,
            reason,
            message: errorMessage(error),
            nodeId: item.nodeId || undefined,
            failureClass: classified.failureClass
          });
          actions.push(`视频失败 ${key}: ${errorMessage(error)}`);
        }
        await upsertVideoLocked(projectRoot, binding.projectUuid, item);
      }
    }
  }

  // 若此前尚无 state.json（例如只跑了 anchors 且无新增项），确保落盘空状态但绝不覆盖并发写入。
  const finalState = await mutateLibTvState(projectRoot, (latest) => {
    if (latest) {
      return { result: latest };
    }
    const base = ensureBaseState(null, binding.projectUuid);
    return { state: base, result: base };
  });

  return {
    actions,
    state: finalState,
    summary: buildSummary(false, allowGeneration, keyframeSummary, videoSummary)
  };
}

export function renderApplySummary(result: { actions: string[]; state: LibTvState; summary?: LibTvApplySummary }): string {
  const lines: string[] = [
    ...result.actions,
    "",
    `状态：锚点 ${result.state.anchors.length}，关键帧 ${result.state.keyframes.length}，视频 ${result.state.videos.length}`
  ];
  if (result.summary) {
    lines.push("");
    lines.push(
      `关键帧：总 ${result.summary.keyframes.total}，跳过 ${result.summary.keyframes.skipped}，成功 ${result.summary.keyframes.generated}，失败 ${result.summary.keyframes.failed}，状态未知 ${result.summary.keyframes.unknown}，下载失败 ${result.summary.keyframes.downloadFailed}`
    );
    lines.push(
      `视频：总 ${result.summary.videos.total}，跳过 ${result.summary.videos.skipped}，成功 ${result.summary.videos.generated}，失败 ${result.summary.videos.failed}，状态未知 ${result.summary.videos.unknown}，下载失败 ${result.summary.videos.downloadFailed}`
    );
    for (const failure of [...result.summary.keyframes.failures, ...result.summary.videos.failures]) {
      const label = describeLibTvFailureClass(failure.failureClass);
      lines.push(`- ${label ? label : "失败"} ${failure.id} [${failure.reason}] ${failure.message}${failure.nodeId ? ` (${failure.nodeId})` : ""}`);
    }
    if (result.summary.keyframes.downloadFailed > 0 || result.summary.videos.downloadFailed > 0) {
      lines.push("提示：以上下载失败条目远端已生成成功，可运行 cranefilm libtv redownload 免费补下载（不重新计费）");
    }
  }
  return lines.join("\n");
}

/**
 * 只补下载：把「生成成功但本地没存下来」的产物重新落盘，绝不重新提交生成。
 *
 * 判据：节点已有 cdnUrl 但 localOutput 缺失（或文件已不在）。
 * 不碰 status、不改 taskId、不调用任何生成接口；generationCalls 恒为 0，便于审计。
 */
export async function redownloadLibTvOutputs(
  projectRoot: string,
  options: LibTvRedownloadOptions = {}
): Promise<LibTvRedownloadSummary> {
  const only = assertAllowedOnlyValues(options.only, OUTPUT_ONLY_VALUES, "libtv redownload");
  const state = await readState(projectRoot, { strict: true });
  if (!state) {
    return { generationCalls: 0, saved: 0, skipped: 0, failed: 0, items: [] };
  }
  const binding = await readBinding(projectRoot, { strict: true });
  assertStateMatchesBinding(state, binding?.projectUuid);
  const idSet = options.ids && options.ids.length > 0 ? new Set(options.ids) : undefined;
  const targetSelectors = parseLibTvTargets(options.targets);
  const items: LibTvRedownloadItem[] = [];

  const needsDownload = (item: { localOutput?: string }): boolean => {
    if (!item.localOutput) return true;
    return !fs.existsSync(item.localOutput);
  };

  const resolveAnchorRefineIdentity = async (anchor: LibTvAnchorState) => {
    const baseName = anchor.name || anchor.token.replace(/^@/u, "");
    const tokenStem = anchor.token.replace(/^@/u, "");
    if (anchor.kind === "transition-frame") {
      return referenceMediaIdentity(baseName, anchor.kind);
    }
    const docs = await listStep2SettingDocuments(projectRoot).catch((err: unknown) => {
      process.stderr.write(`读取 Step 2 设定目录失败，回退默认落盘路径：${errorMessage(err)}\n`);
      return [];
    });
    const matchedEntityDir = matchSettingEntityDirForAnchor(docs, anchor.kind, baseName, tokenStem);
    return referenceMediaIdentity(baseName, anchor.kind, matchedEntityDir);
  };

  const recoverRefineRound = async (
    owner:
      | { kind: "keyframe"; groupId: string; shotId: string; keyframeId: string }
      | { kind: "anchor"; token: string },
    round: LibTvRefineRound,
    roundId: string,
    displayName: string,
    prompt: string,
    sourcePath: string | undefined,
    resolveIdentity: () => Promise<ReturnType<typeof keyframeMediaIdentity>>
  ): Promise<void> => {
    const mutableRound = round;
    if (!mutableRound.cdnUrl && mutableRound.status !== "generated") {
      return;
    }
    if (!needsDownload(mutableRound)) {
      items.push({ id: roundId, kind: "keyframes", outcome: "skipped", localOutput: mutableRound.localOutput, taskId: mutableRound.taskId, message: "本地已存在" });
      return;
    }
    if (!mutableRound.cdnUrl) {
      items.push({ id: roundId, kind: "keyframes", outcome: "no-url", taskId: mutableRound.taskId, message: "没有媒体地址，无法补下载" });
      return;
    }
    try {
      const identity = await resolveIdentity();
      const target = await resolveLibtvMediaTarget(projectRoot, identity, mutableRound.taskId);
      const result = await saveUrlOutput(mutableRound.cdnUrl, {
        outputDir: target.outputDir,
        fileNameBase: target.fileNameBase,
        projectRoot,
        fetchImpl: options.fetchImpl
      });
      await recordOutcomeSafely(projectRoot, {
        identity,
        displayName,
        prompt,
        outcome: downloadOutcome(result),
        filePath: result.status === "saved" ? result.path : undefined,
        taskId: mutableRound.taskId,
        sourcePath,
        note: result.status === "no-url" ? "没有媒体地址，无法补下载" : mutableRound.instruction
      });
      if (result.status === "saved") {
        mutableRound.localOutput = result.path;
        mutableRound.downloadError = undefined;
        mutableRound.failureClass = undefined;
        items.push({ id: roundId, kind: "keyframes", outcome: "saved", localOutput: result.path, taskId: mutableRound.taskId });
      } else {
        const message = result.status === "failed" ? result.error : "没有媒体地址，无法补下载";
        mutableRound.localOutput = undefined;
        mutableRound.downloadError = message;
        mutableRound.failureClass = "local-save-failed";
        items.push({ id: roundId, kind: "keyframes", outcome: result.status === "failed" ? "failed" : "no-url", taskId: mutableRound.taskId, message, failureClass: "local-save-failed" });
      }
      await patchRefineRoundDownloadLocked(projectRoot, owner, mutableRound.round, {
        localOutput: mutableRound.localOutput,
        downloadError: mutableRound.downloadError,
        failureClass: mutableRound.failureClass
      });
    } catch (error) {
      const message = errorMessage(error);
      mutableRound.localOutput = undefined;
      mutableRound.downloadError = message;
      mutableRound.failureClass = "local-save-failed";
      await patchRefineRoundDownloadLocked(projectRoot, owner, mutableRound.round, {
        localOutput: undefined,
        downloadError: message,
        failureClass: "local-save-failed"
      });
      items.push({ id: roundId, kind: "keyframes", outcome: "failed", taskId: mutableRound.taskId, message, failureClass: "local-save-failed" });
    }
  };

  if (only.includes("keyframes")) {
    for (const item of state.keyframes) {
      const id = keyframeKey(item.groupId, item.shotId, item.keyframeId);
      const baseMatchesId = !idSet || idSet.has(id);
      if (matchesLibTvTarget(targetSelectors, item)) {
        if (baseMatchesId) {
          if (!needsDownload(item)) {
            items.push({ id, kind: "keyframes", outcome: "skipped", localOutput: item.localOutput, taskId: item.taskId, message: "本地已存在" });
          } else if (!item.cdnUrl) {
            items.push({ id, kind: "keyframes", outcome: "no-url", taskId: item.taskId, message: "没有媒体地址，无法补下载" });
          } else {
            try {
              const locations = await buildLibTvMediaLocations(projectRoot);
              const identity = keyframeMediaIdentity(item.shotId, item.keyframeId, locations);
              const target = await resolveLibtvMediaTarget(projectRoot, identity, item.taskId);
              const result = await saveUrlOutput(item.cdnUrl, {
                outputDir: target.outputDir,
                fileNameBase: target.fileNameBase,
                projectRoot,
                fetchImpl: options.fetchImpl
              });
              await recordOutcomeSafely(projectRoot, {
                identity,
                displayName: displayNameForKeyframe(item.groupId, item.shotId, item.keyframeId),
                prompt: item.prompt,
                outcome: downloadOutcome(result),
                filePath: result.status === "saved" ? result.path : undefined,
                taskId: item.taskId,
                sourcePath: item.sourcePath,
                note: result.status === "no-url" ? "没有媒体地址，无法补下载" : undefined
              });
              if (result.status === "saved") {
                item.localOutput = result.path;
                item.downloadError = undefined;
                item.failureClass = undefined;
                items.push({ id, kind: "keyframes", outcome: "saved", localOutput: result.path, taskId: item.taskId });
              } else {
                const message = result.status === "failed" ? result.error : "没有媒体地址，无法补下载";
                item.localOutput = undefined;
                item.downloadError = message;
                item.failureClass = "local-save-failed";
                items.push({ id, kind: "keyframes", outcome: result.status === "failed" ? "failed" : "no-url", taskId: item.taskId, message, failureClass: "local-save-failed" });
              }
              await patchKeyframeDownloadLocked(projectRoot, item.groupId, item.shotId, item.keyframeId, {
                localOutput: item.localOutput,
                downloadError: item.downloadError,
                failureClass: item.failureClass
              });
            } catch (error) {
              const message = errorMessage(error);
              item.localOutput = undefined;
              item.downloadError = message;
              item.failureClass = "local-save-failed";
              await patchKeyframeDownloadLocked(projectRoot, item.groupId, item.shotId, item.keyframeId, {
                localOutput: undefined,
                downloadError: message,
                failureClass: "local-save-failed"
              });
              items.push({ id, kind: "keyframes", outcome: "failed", taskId: item.taskId, message, failureClass: "local-save-failed" });
            }
          }
        }
        for (const round of item.refineRounds ?? []) {
          const roundId = `${id}#r${round.round}`;
          if (idSet && !idSet.has(id) && !idSet.has(roundId)) continue;
          const baseName = displayNameForKeyframe(item.groupId, item.shotId, item.keyframeId);
          const roundDisplay = `${baseName} ${round.round > 1 ? `精修 R${round.round}` : "精修"}`;
          await recoverRefineRound(
            { kind: "keyframe", groupId: item.groupId, shotId: item.shotId, keyframeId: item.keyframeId },
            round,
            roundId,
            roundDisplay,
            round.instruction,
            item.sourcePath,
            async () => {
              const locations = await buildLibTvMediaLocations(projectRoot);
              return keyframeMediaIdentity(item.shotId, item.keyframeId, locations);
            }
          );
        }
      }
    }
  }

  if ((!options.only || options.only.length === 0) && targetSelectors.length === 0) {
    for (const anchor of state.anchors) {
      const bareToken = anchor.token.replace(/^@/u, "");
      for (const round of anchor.refineRounds ?? []) {
        const roundId = `${anchor.token}#r${round.round}`;
        const bareRoundId = `${bareToken}#r${round.round}`;
        if (idSet && !idSet.has(anchor.token) && !idSet.has(bareToken) && !idSet.has(roundId) && !idSet.has(bareRoundId)) {
          continue;
        }
        const roundDisplay = `${bareToken} ${round.round > 1 ? `精修 R${round.round}` : "精修"}`;
        await recoverRefineRound(
          { kind: "anchor", token: anchor.token },
          round,
          roundId,
          roundDisplay,
          round.instruction,
          anchor.localPath,
          () => resolveAnchorRefineIdentity(anchor)
        );
      }
    }
  }

  if (only.includes("videos")) {
    for (const item of state.videos) {
      const id = videoKey(item.groupId, item.shotId);
      if (idSet && !idSet.has(id)) continue;
      if (!matchesLibTvTarget(targetSelectors, item)) continue;
      if (!needsDownload(item)) {
        items.push({ id, kind: "videos", outcome: "skipped", localOutput: item.localOutput, taskId: item.taskId, message: "本地已存在" });
        continue;
      }
      if (!item.cdnUrl) {
        items.push({ id, kind: "videos", outcome: "no-url", taskId: item.taskId, message: "没有媒体地址，无法补下载" });
        continue;
      }
      try {
        const locations = await buildLibTvMediaLocations(projectRoot);
        const identity = videoMediaIdentity(item.shotId, locations);
        const target = await resolveLibtvMediaTarget(projectRoot, identity, item.taskId);
        const result = await saveUrlOutput(item.cdnUrl, {
          outputDir: target.outputDir,
          fileNameBase: target.fileNameBase,
          projectRoot,
          fetchImpl: options.fetchImpl
        });
        await recordOutcomeSafely(projectRoot, {
          identity,
          displayName: displayNameForVideo(item.groupId, item.shotId),
          prompt: item.prompt,
          outcome: downloadOutcome(result),
          filePath: result.status === "saved" ? result.path : undefined,
          taskId: item.taskId,
          sourcePath: item.sourcePath,
          note: result.status === "no-url" ? "没有媒体地址，无法补下载" : undefined
        });
        if (result.status === "saved") {
          item.localOutput = result.path;
          item.downloadError = undefined;
          item.failureClass = undefined;
          items.push({ id, kind: "videos", outcome: "saved", localOutput: result.path, taskId: item.taskId });
        } else {
          const message = result.status === "failed" ? result.error : "没有媒体地址，无法补下载";
          item.localOutput = undefined;
          item.downloadError = message;
          item.failureClass = "local-save-failed";
          items.push({ id, kind: "videos", outcome: result.status === "failed" ? "failed" : "no-url", taskId: item.taskId, message, failureClass: "local-save-failed" });
        }
        await patchVideoDownloadLocked(projectRoot, item.groupId, item.shotId, {
          localOutput: item.localOutput,
          downloadError: item.downloadError,
          failureClass: item.failureClass
        });
      } catch (error) {
        const message = errorMessage(error);
        item.localOutput = undefined;
        item.downloadError = message;
        item.failureClass = "local-save-failed";
        await patchVideoDownloadLocked(projectRoot, item.groupId, item.shotId, {
          localOutput: undefined,
          downloadError: message,
          failureClass: "local-save-failed"
        });
        items.push({ id, kind: "videos", outcome: "failed", taskId: item.taskId, message, failureClass: "local-save-failed" });
      }
    }
  }

  return {
    generationCalls: 0,
    saved: items.filter((item) => item.outcome === "saved").length,
    failed: items.filter((item) => item.outcome === "failed").length,
    skipped: items.filter((item) => item.outcome === "skipped" || item.outcome === "no-url").length,
    items
  };
}

/**
 * 单点／小批量拉取：只把远端已有结果落盘，不创建节点、不触发生成、不消耗额度。
 * 目标用 --target 指定一个或多个镜头／关键帧／镜头组；不传则拉取全部已有结果。
 */
export async function pullLibTvTargets(
  projectRoot: string,
  options: LibTvPullOptions = {}
): Promise<LibTvPullSummary> {
  const only = assertAllowedOnlyValues(options.only, OUTPUT_ONLY_VALUES, "libtv pull");
  const plan = filterLibTvPlanByTargets(await buildLibTvPlan(projectRoot), options.targets);
  const state = await readState(projectRoot, { strict: true });
  if (!state) {
    return { generationCalls: 0, saved: 0, skipped: 0, failed: 0, items: [] };
  }
  const binding = await readBinding(projectRoot, { strict: true });
  assertStateMatchesBinding(state, binding?.projectUuid);
  const locations = await buildLibTvMediaLocations(projectRoot);
  const items: LibTvRedownloadItem[] = [];

  const needsDownload = (localOutput?: string): boolean => {
    if (!localOutput) return true;
    return !fs.existsSync(localOutput);
  };

  const pullRefineRound = async (
    owner:
      | { kind: "keyframe"; groupId: string; shotId: string; keyframeId: string }
      | { kind: "anchor"; token: string },
    round: LibTvRefineRound,
    roundId: string,
    displayName: string,
    prompt: string,
    sourcePath: string | undefined,
    resolveIdentity: () => Promise<ReturnType<typeof keyframeMediaIdentity>>
  ): Promise<void> => {
    const mutableRound = round;
    if (!mutableRound.cdnUrl && mutableRound.status !== "generated") {
      return;
    }
    if (!needsDownload(mutableRound.localOutput)) {
      items.push({ id: roundId, kind: "keyframes", outcome: "skipped", localOutput: mutableRound.localOutput, taskId: mutableRound.taskId, message: "本地已存在" });
      return;
    }
    if (!mutableRound.cdnUrl) {
      items.push({ id: roundId, kind: "keyframes", outcome: "no-url", taskId: mutableRound.taskId, message: "远端没有可拉取的结果地址" });
      return;
    }
    try {
      const identity = await resolveIdentity();
      const target = await resolveLibtvMediaTarget(projectRoot, identity, mutableRound.taskId);
      const result = await saveUrlOutput(mutableRound.cdnUrl, {
        outputDir: target.outputDir,
        fileNameBase: target.fileNameBase,
        projectRoot,
        fetchImpl: options.fetchImpl
      });
      await recordOutcomeSafely(projectRoot, {
        identity,
        displayName,
        prompt,
        outcome: downloadOutcome(result),
        filePath: result.status === "saved" ? result.path : undefined,
        taskId: mutableRound.taskId,
        sourcePath,
        note: result.status === "no-url" ? "远端没有可拉取的结果地址" : mutableRound.instruction
      });
      if (result.status === "saved") {
        mutableRound.localOutput = result.path;
        mutableRound.downloadError = undefined;
        mutableRound.failureClass = undefined;
        items.push({ id: roundId, kind: "keyframes", outcome: "saved", localOutput: result.path, taskId: mutableRound.taskId });
      } else {
        const message = result.status === "failed" ? result.error : "远端没有可拉取的结果地址";
        mutableRound.localOutput = undefined;
        mutableRound.downloadError = message;
        mutableRound.failureClass = "local-save-failed";
        items.push({
          id: roundId,
          kind: "keyframes",
          outcome: result.status === "failed" ? "failed" : "no-url",
          message,
          taskId: mutableRound.taskId,
          failureClass: "local-save-failed"
        });
      }
      await patchRefineRoundDownloadLocked(projectRoot, owner, mutableRound.round, {
        localOutput: mutableRound.localOutput,
        downloadError: mutableRound.downloadError,
        failureClass: mutableRound.failureClass
      });
    } catch (error) {
      const message = errorMessage(error);
      mutableRound.localOutput = undefined;
      mutableRound.downloadError = message;
      mutableRound.failureClass = "local-save-failed";
      await patchRefineRoundDownloadLocked(projectRoot, owner, mutableRound.round, {
        localOutput: undefined,
        downloadError: message,
        failureClass: "local-save-failed"
      });
      items.push({
        id: roundId,
        kind: "keyframes",
        outcome: "failed",
        message,
        taskId: mutableRound.taskId,
        failureClass: "local-save-failed"
      });
    }
  };

  if (only.includes("keyframes")) {
    for (const ref of plan.keyframes) {
      const id = keyframeKey(ref.groupId, ref.shotId, ref.keyframeId);
      const item = state.keyframes.find(
        (candidate) =>
          candidate.groupId === ref.groupId && candidate.shotId === ref.shotId && candidate.keyframeId === ref.keyframeId
      );
      if (!item) {
        items.push({ id, kind: "keyframes", outcome: "skipped", message: "本地状态没有该节点" });
        continue;
      }
      if (!needsDownload(item.localOutput)) {
        items.push({ id, kind: "keyframes", outcome: "skipped", localOutput: item.localOutput, message: "本地已存在" });
      } else if (!item.cdnUrl) {
        items.push({ id, kind: "keyframes", outcome: "no-url", message: "远端没有可拉取的结果地址" });
      } else {
        try {
          const identity = keyframeMediaIdentity(ref.shotId, ref.keyframeId, locations);
          const target = await resolveLibtvMediaTarget(projectRoot, identity, item.taskId);
          const result = await saveUrlOutput(item.cdnUrl, {
            outputDir: target.outputDir,
            fileNameBase: target.fileNameBase,
            projectRoot,
            fetchImpl: options.fetchImpl
          });
          await recordOutcomeSafely(projectRoot, {
            identity,
            displayName: displayNameForKeyframe(ref.groupId, ref.shotId, ref.keyframeId),
            prompt: ref.prompt,
            outcome: downloadOutcome(result),
            filePath: result.status === "saved" ? result.path : undefined,
            taskId: item.taskId,
            sourcePath: ref.sourcePath,
            note: result.status === "no-url" ? "远端没有可拉取的结果地址" : undefined
          });
          if (result.status === "saved") {
            item.localOutput = result.path;
            item.downloadError = undefined;
            item.failureClass = undefined;
            items.push({ id, kind: "keyframes", outcome: "saved", localOutput: result.path, taskId: item.taskId });
          } else {
            const message = result.status === "failed" ? result.error : "远端没有可拉取的结果地址";
            item.localOutput = undefined;
            item.downloadError = message;
            item.failureClass = "local-save-failed";
            items.push({
              id,
              kind: "keyframes",
              outcome: result.status === "failed" ? "failed" : "no-url",
              message,
              taskId: item.taskId,
              failureClass: "local-save-failed"
            });
          }
          await patchKeyframeDownloadLocked(projectRoot, item.groupId, item.shotId, item.keyframeId, {
            localOutput: item.localOutput,
            downloadError: item.downloadError,
            failureClass: item.failureClass
          });
        } catch (error) {
          const message = errorMessage(error);
          item.localOutput = undefined;
          item.downloadError = message;
          item.failureClass = "local-save-failed";
          await patchKeyframeDownloadLocked(projectRoot, item.groupId, item.shotId, item.keyframeId, {
            localOutput: undefined,
            downloadError: message,
            failureClass: "local-save-failed"
          });
          items.push({
            id,
            kind: "keyframes",
            outcome: "failed",
            message,
            taskId: item.taskId,
            failureClass: "local-save-failed"
          });
        }
      }
      for (const round of item.refineRounds ?? []) {
        const roundId = `${id}#r${round.round}`;
        const baseName = displayNameForKeyframe(ref.groupId, ref.shotId, ref.keyframeId);
        const roundDisplay = `${baseName} ${round.round > 1 ? `精修 R${round.round}` : "精修"}`;
        await pullRefineRound(
          { kind: "keyframe", groupId: item.groupId, shotId: item.shotId, keyframeId: item.keyframeId },
          round,
          roundId,
          roundDisplay,
          round.instruction,
          ref.sourcePath,
          async () => keyframeMediaIdentity(ref.shotId, ref.keyframeId, locations)
        );
      }
    }
  }

  if ((!options.only || options.only.length === 0) && (!options.targets || options.targets.length === 0)) {
    for (const anchor of state.anchors) {
      const bareToken = anchor.token.replace(/^@/u, "");
      for (const round of anchor.refineRounds ?? []) {
        const roundId = `${anchor.token}#r${round.round}`;
        const roundDisplay = `${bareToken} ${round.round > 1 ? `精修 R${round.round}` : "精修"}`;
        await pullRefineRound(
          { kind: "anchor", token: anchor.token },
          round,
          roundId,
          roundDisplay,
          round.instruction,
          anchor.localPath,
          async () => {
            const baseName = anchor.name || bareToken;
            if (anchor.kind === "transition-frame") {
              return referenceMediaIdentity(baseName, anchor.kind);
            }
            const docs = await listStep2SettingDocuments(projectRoot).catch((err: unknown) => {
              process.stderr.write(`读取 Step 2 设定目录失败，回退默认落盘路径：${errorMessage(err)}\n`);
              return [];
            });
            const matchedEntityDir = matchSettingEntityDirForAnchor(docs, anchor.kind, baseName, bareToken);
            return referenceMediaIdentity(baseName, anchor.kind, matchedEntityDir);
          }
        );
      }
    }
  }

  if (only.includes("videos")) {
    for (const ref of plan.videos) {
      const id = videoKey(ref.groupId, ref.shotId);
      const item = state.videos.find(
        (candidate) => candidate.groupId === ref.groupId && candidate.shotId === ref.shotId
      );
      if (!item) {
        items.push({ id, kind: "videos", outcome: "skipped", message: "本地状态没有该节点" });
        continue;
      }
      if (!needsDownload(item.localOutput)) {
        items.push({ id, kind: "videos", outcome: "skipped", localOutput: item.localOutput, message: "本地已存在" });
        continue;
      }
      if (!item.cdnUrl) {
        items.push({ id, kind: "videos", outcome: "no-url", message: "远端没有可拉取的结果地址" });
        continue;
      }
      try {
        const identity = videoMediaIdentity(ref.shotId, locations);
        const target = await resolveLibtvMediaTarget(projectRoot, identity, item.taskId);
        const result = await saveUrlOutput(item.cdnUrl, {
          outputDir: target.outputDir,
          fileNameBase: target.fileNameBase,
          projectRoot,
          fetchImpl: options.fetchImpl
        });
        await recordOutcomeSafely(projectRoot, {
          identity,
          displayName: displayNameForVideo(ref.groupId, ref.shotId),
          prompt: ref.prompt,
          outcome: downloadOutcome(result),
          filePath: result.status === "saved" ? result.path : undefined,
          taskId: item.taskId,
          sourcePath: ref.sourcePath,
          note: result.status === "no-url" ? "远端没有可拉取的结果地址" : undefined
        });
        if (result.status === "saved") {
          item.localOutput = result.path;
          item.downloadError = undefined;
          item.failureClass = undefined;
          items.push({ id, kind: "videos", outcome: "saved", localOutput: result.path, taskId: item.taskId });
        } else {
          const message = result.status === "failed" ? result.error : "远端没有可拉取的结果地址";
          item.localOutput = undefined;
          item.downloadError = message;
          item.failureClass = "local-save-failed";
          items.push({
            id,
            kind: "videos",
            outcome: result.status === "failed" ? "failed" : "no-url",
            message,
            taskId: item.taskId,
            failureClass: "local-save-failed"
          });
        }
        await patchVideoDownloadLocked(projectRoot, item.groupId, item.shotId, {
          localOutput: item.localOutput,
          downloadError: item.downloadError,
          failureClass: item.failureClass
        });
      } catch (error) {
        const message = errorMessage(error);
        item.localOutput = undefined;
        item.downloadError = message;
        item.failureClass = "local-save-failed";
        await patchVideoDownloadLocked(projectRoot, item.groupId, item.shotId, {
          localOutput: undefined,
          downloadError: message,
          failureClass: "local-save-failed"
        });
        items.push({
          id,
          kind: "videos",
          outcome: "failed",
          message,
          taskId: item.taskId,
          failureClass: "local-save-failed"
        });
      }
    }
  }

  return {
    generationCalls: 0,
    saved: items.filter((item) => item.outcome === "saved").length,
    failed: items.filter((item) => item.outcome === "failed").length,
    skipped: items.filter((item) => item.outcome === "skipped" || item.outcome === "no-url").length,
    items
  };
}

export function renderPullSummary(result: LibTvPullSummary): string {
  return renderRedownloadSummary(result);
}

export function renderRedownloadSummary(result: LibTvRedownloadSummary): string {
  const lines: string[] = [
    `补下载结果：成功 ${result.saved}，失败 ${result.failed}，跳过 ${result.skipped}（本次生成调用 ${result.generationCalls} 次）`
  ];
  for (const item of result.items) {
    if (item.outcome === "saved") {
      lines.push(`- 已保存 ${item.id} -> ${item.localOutput}`);
      continue;
    }
    if (item.outcome === "skipped") {
      lines.push(`- 跳过 ${item.id}：${item.message ?? "本地已存在"}`);
      continue;
    }
    lines.push(`- 未完成 ${item.id} [${item.outcome}] ${item.message ?? ""}`);
  }
  return lines.join("\n");
}
