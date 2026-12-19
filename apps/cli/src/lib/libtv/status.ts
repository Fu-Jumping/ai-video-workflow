import type { LibTvBackend } from "./backend.js";
import { buildLibTvPlan } from "./assets.js";
import { readState, requireBinding } from "./project-binding.js";
import { describeLibTvFailureClass } from "./failures.js";
import type { LibTvStatusResult } from "./types.js";

export async function buildStatus(projectRoot: string, backend: LibTvBackend): Promise<LibTvStatusResult> {
  const binding = await requireBinding(projectRoot);
  const plan = await buildLibTvPlan(projectRoot);
  const state = await readState(projectRoot, { strict: true });
  const remote = await backend.getProjectDetail(binding.projectUuid);
  const remoteNodes = new Map(remote.nodes.map((node) => [node.name, node]));
  const remoteIds = new Set(remote.nodes.map((node) => node.id));

  const anchors = plan.anchors.map((anchor) => {
    const stateAnchor = state?.anchors.find((item) => item.token === anchor.token);
    const remoteNode = stateAnchor ? remoteIds.has(stateAnchor.nodeId) : remoteNodes.has(anchor.token.replace(/^@/, ""));
    return {
      token: anchor.token,
      local: Boolean(anchor.localPath),
      remote: remoteNode,
      nodeId: stateAnchor?.nodeId,
      reviewDecision: stateAnchor?.reviewDecision,
      finalNodeId: stateAnchor?.finalNodeId,
      refineRounds: stateAnchor?.refineRounds?.length ?? 0
    };
  });

  const keyframes = plan.keyframes.map((item) => {
    const key = `${item.groupId}/${item.shotId}/${item.keyframeId}`;
    const stateItem = state?.keyframes.find((candidate) => `${candidate.groupId}/${candidate.shotId}/${candidate.keyframeId}` === key);
    const nodeId = stateItem?.nodeId;
    const remoteNode = nodeId ? remoteIds.has(nodeId) : false;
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
      localOutput: stateItem?.localOutput
    };
  });

  const videos = plan.videos.map((item) => {
    const key = `${item.groupId}/${item.shotId}`;
    const stateItem = state?.videos.find((candidate) => `${candidate.groupId}/${candidate.shotId}` === key);
    const nodeId = stateItem?.nodeId;
    const remoteNode = nodeId ? remoteIds.has(nodeId) : false;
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
      localOutput: stateItem?.localOutput
    };
  });

  return { projectUuid: binding.projectUuid, anchors, keyframes, videos };
}

function describeStatusSuffix(item: {
  failureClass?: string;
  downloadError?: string;
  localOutput?: string;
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
  return parts.join("");
}

export function renderStatus(status: LibTvStatusResult): string {
  const lines = [
    `项目：${status.projectUuid}`,
    "",
    `锚点 ${status.anchors.length}`,
    ...status.anchors.map((anchor) => `- ${anchor.token} local=${anchor.local ? "✓" : "✗"} remote=${anchor.remote ? "✓" : "✗"}${anchor.nodeId ? ` node=${anchor.nodeId}` : ""}${anchor.reviewDecision ? ` review=${anchor.reviewDecision}` : ""}${anchor.finalNodeId ? ` final=${anchor.finalNodeId}` : ""}${anchor.refineRounds ? ` rounds=${anchor.refineRounds}` : ""}`),
    "",
    `关键帧 ${status.keyframes.length}`,
    ...status.keyframes.map((item) => `- ${item.id} remote=${item.remote ? "✓" : "✗"}${item.nodeId ? ` node=${item.nodeId}` : ""}${item.status ? ` status=${item.status}` : ""}${item.reviewDecision ? ` review=${item.reviewDecision}` : ""}${item.finalNodeId ? ` final=${item.finalNodeId}` : ""}${item.refineRounds ? ` rounds=${item.refineRounds}` : ""}${item.progressPercent !== undefined ? ` progress=${item.progressPercent}` : ""}${item.generationError ? ` error=${item.generationError}` : ""}${item.attempts !== undefined ? ` attempts=${item.attempts}` : ""}${describeStatusSuffix(item)}`),
    "",
    `视频 ${status.videos.length}`,
    ...status.videos.map((item) => `- ${item.id} remote=${item.remote ? "✓" : "✗"}${item.nodeId ? ` node=${item.nodeId}` : ""}${item.status ? ` status=${item.status}` : ""}${item.progressPercent !== undefined ? ` progress=${item.progressPercent}` : ""}${item.generationError ? ` error=${item.generationError}` : ""}${item.attempts !== undefined ? ` attempts=${item.attempts}` : ""}${describeStatusSuffix(item)}`)
  ];
  return lines.join("\n");
}
