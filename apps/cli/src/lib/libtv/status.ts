import type { LibTvBackend } from "./backend.js";
import { buildLibTvPlan } from "./assets.js";
import { assertStateMatchesBinding, findBestAnchorByToken, readState, requireBinding } from "./project-binding.js";
import { describeLibTvFailureClass } from "./failures.js";
import type { LibTvGenerationProgress, LibTvRefineRound, LibTvStatusResult } from "./types.js";

function latestActiveRefineTaskId(rounds: LibTvRefineRound[] | undefined): string | undefined {
  if (!rounds || rounds.length === 0) return undefined;
  const last = rounds[rounds.length - 1];
  if (!last) return undefined;
  if ((last.status === "unknown" || last.status === "refining") && last.taskId?.trim()) {
    return last.taskId.trim();
  }
  return undefined;
}

function activeTaskIdForStateItem(item: { status?: string; taskId?: string; refineRounds?: LibTvRefineRound[] } | undefined): string | undefined {
  if (!item) return undefined;
  if ((item.status === "unknown" || item.status === "generating") && item.taskId?.trim()) {
    return item.taskId.trim();
  }
  return latestActiveRefineTaskId(item.refineRounds);
}

export async function buildStatus(projectRoot: string, backend: LibTvBackend): Promise<LibTvStatusResult> {
  const binding = await requireBinding(projectRoot);
  const plan = await buildLibTvPlan(projectRoot);
  const state = await readState(projectRoot, { strict: true });
  assertStateMatchesBinding(state, binding.projectUuid);
  const remote = await backend.getProjectDetail(binding.projectUuid);
  const remoteNodes = new Map(remote.nodes.map((node) => [node.name, node]));
  const remoteIds = new Set(remote.nodes.map((node) => node.id));

  // 严格只读：仅收集进行中或状态未知且带 taskId 的条目，批量查远端进度，0 扣费且不写 state.json。
  const pendingTaskIds = new Set<string>();
  for (const anchor of state?.anchors ?? []) {
    const taskId = latestActiveRefineTaskId(anchor.refineRounds);
    if (taskId) pendingTaskIds.add(taskId);
  }
  for (const keyframe of state?.keyframes ?? []) {
    const taskId = activeTaskIdForStateItem(keyframe);
    if (taskId) pendingTaskIds.add(taskId);
  }
  for (const video of state?.videos ?? []) {
    const taskId = activeTaskIdForStateItem(video);
    if (taskId) pendingTaskIds.add(taskId);
  }

  const remoteProgressByTaskId = new Map<string, LibTvGenerationProgress>();
  let remoteProgressError: string | undefined;
  if (pendingTaskIds.size > 0) {
    try {
      const progresses = await backend.getGenerationProgress([...pendingTaskIds]);
      for (const progress of progresses) {
        const tid = progress.taskId?.trim();
        if (tid) {
          remoteProgressByTaskId.set(tid, progress);
        }
      }
    } catch (error) {
      remoteProgressError = error instanceof Error ? error.message : String(error);
    }
  }

  const remoteProgressFields = (taskId: string | undefined): {
    remoteTaskStatus?: number;
    remoteProgressPercent?: number;
    remoteErrorMessage?: string;
    remoteTaskError?: string;
  } => {
    if (!taskId) return {};
    const progress = remoteProgressByTaskId.get(taskId);
    if (progress) {
      return {
        remoteTaskStatus: progress.status,
        remoteProgressPercent: progress.progressPercent,
        remoteErrorMessage: progress.errorMessage
      };
    }
    if (remoteProgressError) {
      return { remoteTaskError: remoteProgressError };
    }
    return {};
  };

  const anchors = plan.anchors.map((anchor) => {
    const stateAnchor = findBestAnchorByToken(state?.anchors, anchor.token);
    const effectiveNodeId = stateAnchor?.finalNodeId?.trim() || stateAnchor?.nodeId?.trim();
    const remoteNode = stateAnchor
      ? Boolean(effectiveNodeId) && remoteIds.has(effectiveNodeId!)
      : remoteNodes.has(anchor.token.replace(/^@/, ""));
    const activeTaskId = latestActiveRefineTaskId(stateAnchor?.refineRounds);
    return {
      token: anchor.token,
      local: Boolean(anchor.localPath),
      remote: remoteNode,
      nodeId: stateAnchor?.nodeId,
      reviewDecision: stateAnchor?.reviewDecision,
      finalNodeId: stateAnchor?.finalNodeId,
      refineRounds: stateAnchor?.refineRounds?.length ?? 0,
      ...remoteProgressFields(activeTaskId)
    };
  });

  const keyframes = plan.keyframes.map((item) => {
    const key = `${item.groupId}/${item.shotId}/${item.keyframeId}`;
    const stateItem = state?.keyframes.find((candidate) => `${candidate.groupId}/${candidate.shotId}/${candidate.keyframeId}` === key);
    const nodeId = stateItem?.nodeId;
    const effectiveNodeId = stateItem?.finalNodeId?.trim() || nodeId?.trim();
    const remoteNode = effectiveNodeId ? remoteIds.has(effectiveNodeId) : false;
    const activeTaskId = activeTaskIdForStateItem(stateItem);
    return {
      id: key,
      remote: remoteNode,
      nodeId,
      status: stateItem?.status,
      reviewDecision: stateItem?.reviewDecision,
      finalNodeId: stateItem?.finalNodeId,
      refineRounds: stateItem?.refineRounds?.length ?? 0,
      taskId: stateItem?.taskId,
      progressPercent: stateItem?.progressPercent,
      generationError: stateItem?.generationError,
      attempts: stateItem?.attempts,
      failureClass: stateItem?.failureClass,
      downloadError: stateItem?.downloadError,
      localOutput: stateItem?.localOutput,
      pendingRequestId: stateItem?.pendingRequestId,
      ...remoteProgressFields(activeTaskId)
    };
  });

  const videos = plan.videos.map((item) => {
    const key = `${item.groupId}/${item.shotId}`;
    const stateItem = state?.videos.find((candidate) => `${candidate.groupId}/${candidate.shotId}` === key);
    const nodeId = stateItem?.nodeId;
    const remoteNode = nodeId ? remoteIds.has(nodeId) : false;
    const activeTaskId = activeTaskIdForStateItem(stateItem);
    return {
      id: key,
      remote: remoteNode,
      nodeId,
      status: stateItem?.status,
      taskId: stateItem?.taskId,
      progressPercent: stateItem?.progressPercent,
      generationError: stateItem?.generationError,
      attempts: stateItem?.attempts,
      failureClass: stateItem?.failureClass,
      downloadError: stateItem?.downloadError,
      localOutput: stateItem?.localOutput,
      pendingRequestId: stateItem?.pendingRequestId,
      ...remoteProgressFields(activeTaskId)
    };
  });

  return { projectUuid: binding.projectUuid, anchors, keyframes, videos };
}

function describeRemoteTaskSuffix(item: {
  status?: string;
  taskId?: string;
  pendingRequestId?: string;
  remoteTaskStatus?: number;
  remoteProgressPercent?: number;
  remoteErrorMessage?: string;
  remoteTaskError?: string;
}): string {
  const parts: string[] = [];
  if (item.remoteTaskStatus === 2) {
    parts.push(" remoteTask=completed(2)（远端已完成，可运行 libtv apply 恢复结果，勿重新下单）");
  } else if (item.remoteTaskStatus === 3) {
    const errPart = item.remoteErrorMessage ? `:${item.remoteErrorMessage}` : "";
    parts.push(` remoteTask=failed(3${errPart})（远端已确认失败，可运行 libtv apply --retry 重试）`);
  } else if (item.remoteTaskStatus === 0 || item.remoteTaskStatus === 1) {
    const pct = item.remoteProgressPercent !== undefined ? `, ${item.remoteProgressPercent}%` : "";
    parts.push(` remoteTask=running(${item.remoteTaskStatus}${pct})（远端仍在执行，可运行 libtv apply 续查）`);
  } else if (item.remoteTaskStatus !== undefined) {
    parts.push(` remoteTask=status(${item.remoteTaskStatus})`);
  } else if (item.remoteTaskError) {
    parts.push(` remoteTaskError=${item.remoteTaskError}`);
  } else if (item.status === "unknown" && !item.taskId) {
    const reqPart = item.pendingRequestId ? ` requestId=${item.pendingRequestId}` : "";
    parts.push(` remoteTask=missing-task-id${reqPart}（请在 LibTV 画布核实远端任务是否已受理）`);
  }
  return parts.join("");
}

function describeStatusSuffix(item: {
  status?: string;
  taskId?: string;
  pendingRequestId?: string;
  failureClass?: string;
  downloadError?: string;
  localOutput?: string;
  remoteTaskStatus?: number;
  remoteProgressPercent?: number;
  remoteErrorMessage?: string;
  remoteTaskError?: string;
}): string {
  const parts: string[] = [];
  if (item.failureClass) {
    parts.push(" failure=" + describeLibTvFailureClass(item.failureClass as never));
  }
  if (item.localOutput) {
    parts.push(" local=" + item.localOutput);
  }
  if (item.downloadError) {
    parts.push(" downloadError=" + item.downloadError);
  }
  const remoteSuffix = describeRemoteTaskSuffix(item);
  if (remoteSuffix) {
    parts.push(remoteSuffix);
  }
  return parts.join("");
}

export function renderStatus(status: LibTvStatusResult): string {
  const lines = [
    `项目：${status.projectUuid}`,
    "",
    `锚点 ${status.anchors.length}`,
    ...status.anchors.map((anchor) => `- ${anchor.token} local=${anchor.local ? "✓" : "✗"} remote=${anchor.remote ? "✓" : "✗"}${anchor.nodeId ? ` node=${anchor.nodeId}` : ""}${anchor.reviewDecision ? ` review=${anchor.reviewDecision}` : ""}${anchor.finalNodeId ? ` final=${anchor.finalNodeId}` : ""}${anchor.refineRounds ? ` rounds=${anchor.refineRounds}` : ""}${describeRemoteTaskSuffix(anchor)}`),
    "",
    `关键帧 ${status.keyframes.length}`,
    ...status.keyframes.map((item) => `- ${item.id} remote=${item.remote ? "✓" : "✗"}${item.nodeId ? ` node=${item.nodeId}` : ""}${item.status ? ` status=${item.status}` : ""}${item.reviewDecision ? ` review=${item.reviewDecision}` : ""}${item.finalNodeId ? ` final=${item.finalNodeId}` : ""}${item.refineRounds ? ` rounds=${item.refineRounds}` : ""}${item.progressPercent !== undefined ? ` progress=${item.progressPercent}` : ""}${item.generationError ? ` error=${item.generationError}` : ""}${item.attempts !== undefined ? ` attempts=${item.attempts}` : ""}${describeStatusSuffix(item)}`),
    "",
    `视频 ${status.videos.length}`,
    ...status.videos.map((item) => `- ${item.id} remote=${item.remote ? "✓" : "✗"}${item.nodeId ? ` node=${item.nodeId}` : ""}${item.status ? ` status=${item.status}` : ""}${item.progressPercent !== undefined ? ` progress=${item.progressPercent}` : ""}${item.generationError ? ` error=${item.generationError}` : ""}${item.attempts !== undefined ? ` attempts=${item.attempts}` : ""}${describeStatusSuffix(item)}`)
  ];
  return lines.join("\n");
}
