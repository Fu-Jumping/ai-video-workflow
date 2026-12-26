import { createHash } from "node:crypto";
import fs from "fs-extra";
import path from "node:path";
import { buildLibTvPlan } from "./assets.js";
import { requireBinding, resolveSafeLibTvFilePath, writeLibTvJsonLocked } from "./project-binding.js";
import type { LibTvBackend } from "./backend.js";
import type { LibTvVerifyIssue } from "./types.js";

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
      if (value.includes(token) || token.includes(value)) {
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

export async function writeOrderContracts(projectRoot: string, backend: LibTvBackend): Promise<string> {
  const binding = await requireBinding(projectRoot);
  const plan = await buildLibTvPlan(projectRoot);
  const remote = await backend.getProjectDetail(binding.projectUuid);
  const nodes = remote.nodes ?? [];
  const byName = new Map(nodes.map((node) => [node.name, node]));
  const contracts: Record<string, unknown> = {};

  const recordContract = (
    name: string,
    expected: string[],
    defaultMode: string
  ): void => {
    const node = byName.get(name);
    if (!node) return;
    const params = (node.data?.params ?? {}) as Record<string, unknown>;
    const picked = pickOrderList(params);
    if (!picked) return;
    const order = picked.order;
    const modeType = typeof params.modeType === "string" ? params.modeType : defaultMode;
    const referenceKind = modeType.includes("mixed") ? "Mixed" : "Image";
    const orderSource = picked.source;
    const orderNames = order.map((id) => nodes.find((n) => n.id === id)?.name ?? id);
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
      "image2image"
    );
  }

  for (const video of plan.videos) {
    recordContract(
      displayNameForVideo(video.groupId, video.shotId),
      video.orderTokens ?? [],
      "mixed2video"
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
  const remote = await backend.getProjectDetail(binding.projectUuid);
  const issues: LibTvVerifyIssue[] = [];
  const nodes = remote.nodes ?? [];
  const byName = new Map(nodes.map((node) => [node.name, node]));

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
    expectedTokens: string[]
  ): void => {
    const label = nodeKind === "video" ? "视频节点" : "关键帧节点";
    const missingCode = nodeKind === "video" ? "missing-order-video-node" : "missing-order-keyframe-node";
    const node = byName.get(name);
    if (!node) {
      issues.push({ code: missingCode, message: `找不到${label}: ${name}`, path: sourcePath });
      return;
    }
    const data = node.data ?? {};
    const params = (data.params ?? {}) as Record<string, unknown>;
    const picked = pickOrderList(params);
    if (!picked) {
      issues.push({
        code: "missing-explicit-order",
        message: `${label}缺少 imageListOrder/mixedListOrder: ${name}`,
        path: sourcePath
      });
      return;
    }
    const order = picked.order;
    const orderNames = orderNamesFromIds(order, nodes);
    const expectedHash = readOrderContractHash(contractData, name);
    if (expectedHash) {
      const modeType = typeof params.modeType === "string" ? params.modeType : defaultMode;
      const referenceKind = modeType.includes("mixed") ? "Mixed" : "Image";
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
    const placeholders = promptPlaceholders(typeof params.prompt === "string" ? params.prompt : "");
    const distinctPlaceholderCount = new Set(placeholders.map((p) => `${p.kind}:${p.index}`)).size;
    if (distinctPlaceholderCount > 0 && distinctPlaceholderCount !== order.length) {
      issues.push({
        code: "order-placeholder-count-mismatch",
        message: `${label}占位符数量(${distinctPlaceholderCount})与引用顺序数量(${order.length})不一致: ${name}`,
        path: sourcePath
      });
    }
    for (const placeholder of placeholders) {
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
      video.orderTokens ?? []
    );
  }

  for (const keyframe of plan.keyframes) {
    verifyNodeOrder(
      "keyframe",
      displayNameForKeyframe(keyframe.groupId, keyframe.shotId, keyframe.keyframeId),
      keyframe.sourcePath,
      "image2image",
      keyframe.referenceTokens ?? []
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
