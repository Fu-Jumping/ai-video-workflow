import { createHash } from "node:crypto";
import fs from "fs-extra";
import path from "node:path";
import { CliUserError } from "../cli-errors.js";
import { buildLibTvPlan } from "./assets.js";
import {
  assertStateMatchesBinding,
  readState,
  requireBinding,
  resolveSafeLibTvFilePath,
  writeLibTvJsonLocked
} from "./project-binding.js";
import type { LibTvBackend } from "./backend.js";
import type { LibTvProjectNodeSummary, LibTvState, LibTvVerifyIssue } from "./types.js";

export function displayNameForVideo(groupId: string, shotId: string): string {
  return `${groupId} ${shotId} 视频`;
}

export function displayNameForKeyframe(groupId: string, shotId: string, keyframeId: string): string {
  return `${groupId} ${shotId} ${keyframeId}`;
}

export function normalizeRef(value: string): string {
  return value
    .replace(/^@/, "")
    .replace(/精修(?:\s*R\d+)?/gi, "")
    .replace(/镜头/g, "shot")
    .replace(/关键帧/g, "keyframe")
    .replace(/[_\-\s]/g, "")
    .toLowerCase();
}

function orderTokenMatches(normalizedExpected: string, normalizedActual: string): boolean {
  if (normalizedActual === normalizedExpected) return true;
  // 关键帧在画布上的命名带 group-XXX 前缀（如 group-001 shot-001 keyframe-01），
  // 而发片上传槽位通常写为 镜头-001 关键帧 01（归一化为 shot001keyframe01）。
  if (/^group\d+shot/u.test(normalizedActual) && normalizedExpected.startsWith("shot")) {
    return normalizedActual.replace(/^group\d+/u, "") === normalizedExpected;
  }
  return false;
}

export function pickOrderList(
  params: Record<string, unknown>
): { order: string[]; source: "mixedListOrder" | "imageListOrder" } | undefined {
  if (Array.isArray(params.mixedListOrder) && params.mixedListOrder.length > 0) {
    return { order: params.mixedListOrder as string[], source: "mixedListOrder" };
  }
  if (Array.isArray(params.imageListOrder) && params.imageListOrder.length > 0) {
    return { order: params.imageListOrder as string[], source: "imageListOrder" };
  }
  return undefined;
}

export function findMissingOrderTokens(expectedTokens: string[], actualNames: string[]): string[] {
  const actual = actualNames.map(normalizeRef);
  const missing: string[] = [];
  let cursor = 0;
  for (const rawToken of expectedTokens) {
    const token = normalizeRef(rawToken);
    if (!token) {
      missing.push(rawToken);
      continue;
    }
    let matchedIndex = -1;
    for (let i = cursor; i < actual.length; i += 1) {
      const value = actual[i]!;
      if (!value) continue;
      if (orderTokenMatches(token, value)) {
        matchedIndex = i;
        break;
      }
    }
    if (matchedIndex === -1) {
      missing.push(token);
    } else {
      cursor = matchedIndex + 1;
    }
  }
  return missing;
}

function orderNamesFromIds(ids: string[], nodes: Array<{ id: string; name: string }>): string[] {
  const byId = new Map(nodes.map((node) => [node.id, node.name]));
  return ids.map((id) => byId.get(id) ?? id);
}

export function promptPlaceholders(prompt: string): Array<{ kind: string; index: number }> {
  const result: Array<{ kind: string; index: number }> = [];
  const pattern = /\{\{\s*(Image|Mixed)\s+(\d+)\s*\}\}/g;
  for (const match of prompt.matchAll(pattern)) {
    result.push({ kind: match[1] ?? "", index: Number(match[2] ?? 0) });
  }
  return result;
}

export function computeOrderHash(nodeKey: string, modeType: string, referenceKind: string, orderSource: string, orderIds: string[]): string {
  return createHash("sha256")
    .update([nodeKey, modeType, referenceKind, orderSource, orderIds.join(",")].join("|"))
    .digest("hex");
}

export function orderContractPath(projectRoot: string): string {
  return path.join(projectRoot, ".libtv", "order-contracts.json");
}

function buildNodesByNameMap(nodes: readonly LibTvProjectNodeSummary[]): Map<string, LibTvProjectNodeSummary[]> {
  const byName = new Map<string, LibTvProjectNodeSummary[]>();
  for (const node of nodes) {
    const list = byName.get(node.name);
    if (list) list.push(node);
    else byName.set(node.name, [node]);
  }
  return byName;
}

function stateNodeIdForKeyframe(
  state: LibTvState | null,
  groupId: string,
  shotId: string,
  keyframeId: string
): string | undefined {
  const item = state?.keyframes.find(
    (candidate) =>
      candidate.groupId === groupId && candidate.shotId === shotId && candidate.keyframeId === keyframeId
  );
  return item?.finalNodeId?.trim() || item?.nodeId?.trim() || undefined;
}

function stateNodeIdForVideo(
  state: LibTvState | null,
  groupId: string,
  shotId: string
): string | undefined {
  const item = state?.videos.find(
    (candidate) => candidate.groupId === groupId && candidate.shotId === shotId
  );
  return item?.nodeId?.trim() || undefined;
}

type NodeLookupResult =
  | { status: "ok"; node: LibTvProjectNodeSummary }
  | { status: "missing" }
  | { status: "duplicate"; count: number };

function lookupUniqueCanvasNode(
  byName: Map<string, LibTvProjectNodeSummary[]>,
  byId: Map<string, LibTvProjectNodeSummary>,
  name: string,
  preferredNodeId?: string
): NodeLookupResult {
  const matches = byName.get(name) ?? [];
  if (matches.length === 1) {
    return { status: "ok", node: matches[0]! };
  }
  if (matches.length > 1) {
    if (preferredNodeId) {
      const disambiguated = matches.find((candidate) => candidate.id === preferredNodeId);
      if (disambiguated) {
        return { status: "ok", node: disambiguated };
      }
    }
    return { status: "duplicate", count: matches.length };
  }
  if (preferredNodeId) {
    const direct = byId.get(preferredNodeId);
    if (direct) {
      return { status: "ok", node: direct };
    }
  }
  return { status: "missing" };
}

export async function writeOrderContracts(projectRoot: string, backend: LibTvBackend): Promise<string> {
  const binding = await requireBinding(projectRoot);
  const plan = await buildLibTvPlan(projectRoot);
  const state = await readState(projectRoot, { strict: true });
  assertStateMatchesBinding(state, binding.projectUuid);
  const remote = await backend.getProjectDetail(binding.projectUuid);
  const nodes = remote.nodes ?? [];
  const byName = buildNodesByNameMap(nodes);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const contracts: Record<string, unknown> = {};

  const recordContract = (
    name: string,
    expected: string[],
    defaultMode: string,
    preferredNodeId?: string
  ): void => {
    const lookup = lookupUniqueCanvasNode(byName, byId, name, preferredNodeId);
    if (lookup.status === "duplicate") {
      throw new CliUserError(`画布存在 ${lookup.count} 个同名节点，无法安全写入顺序合同: ${name}`);
    }
    if (lookup.status !== "ok") return;
    const node = lookup.node;
    const params = (node.data?.params ?? {}) as Record<string, unknown>;
    const picked = pickOrderList(params);
    if (!picked) return;
    const order = picked.order;
    const modeType = typeof params.modeType === "string" ? params.modeType : defaultMode;
    const referenceKind = modeType.includes("mixed") ? "Mixed" : "Image";
    const orderSource = picked.source;
    const orderNames = order.map((id) => byId.get(id)?.name ?? id);
    contracts[name] = {
      nodeName: name,
      nodeKey: node.id,
      modeType,
      referenceKind,
      orderSource,
      orderIds: order,
      orderNames,
      orderHash: computeOrderHash(node.id, modeType, referenceKind, orderSource, order),
      expected
    };
  };

  for (const keyframe of plan.keyframes) {
    recordContract(
      displayNameForKeyframe(keyframe.groupId, keyframe.shotId, keyframe.keyframeId),
      keyframe.referenceTokens ?? [],
      "image2image",
      stateNodeIdForKeyframe(state, keyframe.groupId, keyframe.shotId, keyframe.keyframeId)
    );
  }

  for (const video of plan.videos) {
    recordContract(
      displayNameForVideo(video.groupId, video.shotId),
      video.orderTokens ?? [],
      "mixed2video",
      stateNodeIdForVideo(state, video.groupId, video.shotId)
    );
  }

  const file = orderContractPath(projectRoot);
  await writeLibTvJsonLocked(projectRoot, file, ".libtv/order-contracts.json", {
    generatedAt: new Date().toISOString(),
    contracts
  });
  return file;
}

function readOrderContractHash(
  contractData: { contracts?: Record<string, { orderHash?: string }> } | null,
  name: string
): string | undefined {
  return contractData?.contracts?.[name]?.orderHash;
}

export async function verifyLibtvOrder(projectRoot: string, backend: LibTvBackend): Promise<LibTvVerifyIssue[]> {
  const binding = await requireBinding(projectRoot);
  const plan = await buildLibTvPlan(projectRoot);
  const state = await readState(projectRoot, { strict: true });
  const remote = await backend.getProjectDetail(binding.projectUuid);
  const issues: LibTvVerifyIssue[] = [];
  if (state?.projectUuid?.trim() && binding.projectUuid.trim() && state.projectUuid.trim() !== binding.projectUuid.trim()) {
    issues.push({
      code: "state-binding-mismatch",
      message: `本地状态文件 (.libtv/state.json) 绑定的画布 (${state.projectUuid}) 与 .libtv/project.json (${binding.projectUuid}) 不一致`,
      path: ".libtv/state.json"
    });
  }
  const nodes = remote.nodes ?? [];
  const byName = buildNodesByNameMap(nodes);
  const byId = new Map(nodes.map((node) => [node.id, node]));

  let contractData: { contracts?: Record<string, { orderHash?: string }> } | null = null;
  const contractFile = await resolveSafeLibTvFilePath(
    projectRoot,
    [".libtv", "order-contracts.json"],
    ".libtv/order-contracts.json"
  );
  if (contractFile && fs.existsSync(contractFile)) {
    try {
      const parsed = JSON.parse(await fs.readFile(contractFile, "utf8")) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("order-contracts.json 顶层必须是 JSON 对象");
      }
      contractData = parsed as { contracts?: Record<string, { orderHash?: string }> };
    } catch (error) {
      contractData = null;
      issues.push({
        code: "order-contract-corrupt",
        message: `顺序合同文件损坏，无法解析: ${error instanceof Error ? error.message : String(error)}`,
        path: ".libtv/order-contracts.json"
      });
    }
  }

  const verifyNodeOrder = (
    nodeKind: "video" | "keyframe",
    name: string,
    sourcePath: string,
    defaultMode: string,
    expectedTokens: string[],
    preferredNodeId?: string
  ): void => {
    const label = nodeKind === "video" ? "视频节点" : "关键帧节点";
    const missingCode = nodeKind === "video" ? "missing-order-video-node" : "missing-order-keyframe-node";
    const lookup = lookupUniqueCanvasNode(byName, byId, name, preferredNodeId);
    if (lookup.status === "missing") {
      issues.push({ code: missingCode, message: `找不到${label}: ${name}`, path: sourcePath });
      return;
    }
    if (lookup.status === "duplicate") {
      issues.push({
        code: "duplicate-canvas-node-name",
        message: `画布存在 ${lookup.count} 个同名${label}，无法唯一确定校验目标: ${name}`,
        path: sourcePath
      });
      return;
    }
    const node = lookup.node;
    const data = node.data ?? {};
    const params = (data.params ?? {}) as Record<string, unknown>;
    const placeholders = promptPlaceholders(typeof params.prompt === "string" ? params.prompt : "");
    const picked = pickOrderList(params);
    if (!picked) {
      if (expectedTokens.length === 0 && placeholders.length === 0) {
        return;
      }
      issues.push({
        code: "missing-explicit-order",
        message: `${label}缺少 imageListOrder/mixedListOrder: ${name}`,
        path: sourcePath
      });
      return;
    }
    const order = picked.order;
    const orderNames = orderNamesFromIds(order, nodes);
    const modeType = typeof params.modeType === "string" ? params.modeType : defaultMode;
    const referenceKind = modeType.includes("mixed") ? "Mixed" : "Image";
    const expectedHash = readOrderContractHash(contractData, name);
    if (expectedHash) {
      const orderSource = picked.source;
      const currentHash = computeOrderHash(node.id, modeType, referenceKind, orderSource, order);
      if (currentHash !== expectedHash) {
        issues.push({
          code: "order-contract-hash-mismatch",
          message: `${label}顺序合同 hash 不匹配: ${name}`,
          path: sourcePath
        });
      }
    }
    const distinctPlaceholderCount = new Set(placeholders.map((p) => `${p.kind}:${p.index}`)).size;
    if (distinctPlaceholderCount > 0 && distinctPlaceholderCount !== order.length) {
      issues.push({
        code: "order-placeholder-count-mismatch",
        message: `${label}占位符数量(${distinctPlaceholderCount})与引用顺序数量(${order.length})不一致: ${name}`,
        path: sourcePath
      });
    }
    for (const placeholder of placeholders) {
      if (placeholder.kind !== referenceKind) {
        issues.push({
          code: "order-placeholder-kind-mismatch",
          message: `${label}占位符类型 {{${placeholder.kind} ${placeholder.index}}} 与节点引用类型 ${referenceKind}（modeType=${modeType}）不一致: ${name}`,
          path: sourcePath
        });
      }
      if (placeholder.index < 1 || placeholder.index > order.length) {
        issues.push({
          code: "order-placeholder-out-of-range",
          message: `${label}占位符 ${placeholder.kind} ${placeholder.index} 超出引用顺序范围: ${name}`,
          path: sourcePath
        });
      }
    }
    if (expectedTokens.length > 0) {
      const missing = findMissingOrderTokens(expectedTokens, orderNames);
      for (const token of missing) {
        issues.push({
          code: "order-token-missing",
          message: `${label}引用顺序缺少预期素材或顺序不匹配: ${token} (实际: ${orderNames.join(" -> ")})`,
          path: sourcePath
        });
      }
    }
  };

  for (const video of plan.videos) {
    verifyNodeOrder(
      "video",
      displayNameForVideo(video.groupId, video.shotId),
      video.sourcePath,
      "mixed2video",
      video.orderTokens ?? [],
      stateNodeIdForVideo(state, video.groupId, video.shotId)
    );
  }

  for (const keyframe of plan.keyframes) {
    verifyNodeOrder(
      "keyframe",
      displayNameForKeyframe(keyframe.groupId, keyframe.shotId, keyframe.keyframeId),
      keyframe.sourcePath,
      "image2image",
      keyframe.referenceTokens ?? [],
      stateNodeIdForKeyframe(state, keyframe.groupId, keyframe.shotId, keyframe.keyframeId)
    );
  }

  return issues;
}

export function renderOrderVerifyIssues(issues: LibTvVerifyIssue[]): string {
  if (issues.length === 0) {
    return "LibTV 引用顺序校验通过";
  }
  return issues.map((issue) => `- ${issue.code}: ${issue.message}${issue.path ? ` (${issue.path})` : ""}`).join("\n");
}
