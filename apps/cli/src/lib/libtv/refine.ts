import { CliUserError } from "../cli-errors.js";
import { readProjectConfig } from "../project-config.js";
import { listStep2SettingDocuments } from "../setting-models.js";
import type { LibTvBackend } from "./backend.js";
import {
  deriveDeterministicRequestId,
  discoverRemoteTaskId,
  LibTvGenerationError,
  runNodeGeneration
} from "./execution.js";
import { classifyLibTvGenerationError } from "./failures.js";
import { saveUrlOutput } from "./download.js";
import { assertStateMatchesBinding, mutateLibTvState, readBinding, readState } from "./project-binding.js";
import {
  buildLibTvMediaLocations,
  keyframeMediaIdentity,
  recordLibtvOutcome,
  referenceMediaIdentity,
  resolveLibtvMediaTarget
} from "./media-bridge.js";
import type {
  LibTvAnchorState,
  LibTvFailureClass,
  LibTvFetchLike,
  LibTvImageReviewDecision,
  LibTvKeyframeState,
  LibTvNodeDetail,
  LibTvRefineBase,
  LibTvRefineRound,
  LibTvState
} from "./types.js";

const APPROVABLE_KEYFRAME_STATUSES = new Set([
  "pending-approval",
  "approved",
  "final_approved",
  "generated",
  "refined_generated"
]);

export type LibTvImageTarget =
  | { kind: "keyframe"; item: LibTvKeyframeState; id: string }
  | { kind: "anchor"; item: LibTvAnchorState; id: string };

export async function approveImageNode(
  projectRoot: string,
  id: string
): Promise<{ target: LibTvImageTarget; lastValidRefine?: LibTvRefineRound; state: LibTvState }> {
  return mutateLibTvState(projectRoot, async (state) => {
    if (!state) {
      throw new CliUserError("没有本地状态，请先执行 libtv apply --only anchors/keyframes");
    }
    const binding = await readBinding(projectRoot, { strict: true });
    assertStateMatchesBinding(state, binding?.projectUuid);
    const target = findImageTarget(state, id);
    if (!target) {
      throw new CliUserError(`未找到图片节点: ${id}`);
    }
    const rounds = target.item.refineRounds ?? [];
    let lastValidRefine: LibTvRefineRound | undefined;
    for (let i = rounds.length - 1; i >= 0; i -= 1) {
      const candidate = rounds[i];
      if (candidate?.status === "generated" && Boolean(candidate.refineNodeId)) {
        lastValidRefine = candidate;
        break;
      }
    }
    if (!lastValidRefine) {
      if (!target.item.nodeId) {
        throw new CliUserError(`没有可用于批准的有效节点: ${id}`);
      }
      if (target.kind === "keyframe" && !APPROVABLE_KEYFRAME_STATUSES.has(target.item.status)) {
        throw new CliUserError(
          `无法批准状态为 ${target.item.status} 的关键帧节点 ${id}（仅支持已生成或精修成功的节点）。`
        );
      }
    }
    target.item.finalNodeId = lastValidRefine?.refineNodeId ?? target.item.nodeId;
    // 清除此前可能遗留的 "refine" / "regenerate" 审阅决策，确保视频生成不再被永久死锁。
    target.item.reviewDecision = "direct";
    if (target.kind === "keyframe") {
      target.item.status = lastValidRefine ? "final_approved" : "approved";
    }
    return {
      state,
      result: { target, lastValidRefine, state }
    };
  });
}

function normalizeId(value: string): string {
  return value.replace(/^@/, "").trim();
}

export function findImageTarget(state: LibTvState, id: string): LibTvImageTarget | null {
  const keyframe = state.keyframes.find((candidate) =>
    `${candidate.groupId}/${candidate.shotId}/${candidate.keyframeId}` === id ||
    `${candidate.groupId}/${candidate.shotId}/${candidate.keyframeId}`.replace(/^group-/u, "group-").replace(/^shot-/u, "shot-") === normalizeId(id)
  );
  if (keyframe) {
    return { kind: "keyframe", item: keyframe, id };
  }
  const anchor = state.anchors.find((candidate) =>
    candidate.token === id || candidate.token.replace(/^@/u, "") === normalizeId(id)
  );
  if (anchor) {
    return { kind: "anchor", item: anchor, id };
  }
  // Last-resort: match normalized unresolved id against either side.
  const keyframeByName = state.keyframes.find((candidate) =>
    `${candidate.groupId}/${candidate.shotId}/${candidate.keyframeId}`.replace(/\//gu, "-").toLowerCase() === normalizeId(id).toLowerCase()
  );
  if (keyframeByName) {
    return { kind: "keyframe", item: keyframeByName, id };
  }
  return null;
}

export function matchSettingEntityDirForAnchor(
  docs: ReadonlyArray<{ category: string; entityDir: string }>,
  kind: "character-triview" | "scene-image" | "prop-image" | "style-image",
  baseName: string,
  tokenStem: string,
  caseInsensitive: boolean = process.platform === "win32"
): string | undefined {
  const expectedCategory =
    kind === "character-triview"
      ? "character"
      : kind === "scene-image"
        ? "scene"
        : kind === "prop-image"
          ? "prop"
          : "style";
  const kindSuffix =
    kind === "character-triview"
      ? "三视图"
      : kind === "scene-image"
        ? "场景图"
        : kind === "prop-image"
          ? "道具图"
          : "风格图";
  const scopedDocs = docs.filter((doc) => doc.category === expectedCategory);
  const norm = (value: string): string => (caseInsensitive ? value.toLowerCase() : value);
  const normBase = norm(baseName);
  const normToken = norm(tokenStem);
  const sortedByLen = [...scopedDocs].sort(
    (a, b) =>
      b.entityDir.length - a.entityDir.length ||
      (a.entityDir === b.entityDir ? 0 : a.entityDir < b.entityDir ? -1 : 1)
  );
  const matchedDoc =
    sortedByLen.find((doc) => norm(doc.entityDir) === normBase) ??
    sortedByLen.find((doc) => normBase.startsWith(norm(doc.entityDir + "_"))) ??
    sortedByLen.find((doc) => {
      const dirNorm = norm(doc.entityDir);
      return (
        normToken === dirNorm ||
        normToken.startsWith(dirNorm + "_") ||
        normToken === norm(doc.entityDir + kindSuffix)
      );
    });
  return matchedDoc?.entityDir;
}

function displayNameForTarget(target: LibTvImageTarget, round = 1): string {
  const suffix = round > 1 ? `精修 R${round}` : "精修";
  if (target.kind === "keyframe") {
    const item = target.item;
    return `${item.groupId} ${item.shotId} ${item.keyframeId} ${suffix}`;
  }
  return `${target.item.token.replace(/^@/u, "")} ${suffix}`;
}

export function resolveRefineBase(target: LibTvImageTarget, base: LibTvRefineBase): string | undefined {
  if (base === "first") {
    return target.item.nodeId;
  }
  const rounds = target.item.refineRounds ?? [];
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const candidate = rounds[i];
    if (candidate?.status === "generated" && candidate.refineNodeId) {
      return candidate.refineNodeId;
    }
  }
  return target.item.nodeId;
}

export function buildRefinePrompt(instruction: string, negativeConstraints: string[] = []): string {
  const base = [
    "参考已有首版/当前版本图片。",
    "",
    "修改范围：只修改以下问题点：",
    instruction,
    "",
    "保持不变：除上述修改点外，其它画面区域一律不得改动；整体构图、主体身份、服装、发型、场景空间、光线方向保持不变。",
    "",
    "负面约束："
  ];
  const constraints = negativeConstraints.length > 0
    ? negativeConstraints.map((item) => `- ${item}`)
    : [
        "- 不得改动除用户指定修改点之外的任何画面区域。",
        "- 不得改变角色身份、服装、发型和场景空间关系。",
        "- 不得引入新的现代物件。",
        "- 不得把局部修改扩大成整张重画。"
      ];
  return [...base, ...constraints, "", "输出：一张与参考图相同比例和清晰度的最终图片。"].join("\n");
}

export interface RecordReviewOptions {
  decision: LibTvImageReviewDecision;
  feedback?: string;
}

export async function recordReview(projectRoot: string, id: string, options: RecordReviewOptions): Promise<{ target: LibTvImageTarget; state: LibTvState }> {
  return mutateLibTvState(projectRoot, async (state) => {
    if (!state) {
      throw new CliUserError("没有本地状态，请先执行 libtv apply --only anchors/keyframes");
    }
    const binding = await readBinding(projectRoot, { strict: true });
    assertStateMatchesBinding(state, binding?.projectUuid);
    const target = findImageTarget(state, id);
    if (!target) {
      throw new CliUserError(`未找到图片节点: ${id}`);
    }
    if (options.decision === "direct" && !target.item.nodeId) {
      throw new CliUserError(`没有可用于批准的有效节点: ${id}`);
    }
    target.item.reviewDecision = options.decision;
    target.item.feedback = options.feedback;
    if (options.decision === "direct") {
      target.item.finalNodeId = target.item.nodeId;
      if (target.kind === "keyframe") {
        target.item.status = "approved";
      }
    }
    if (options.decision === "refine" || options.decision === "regenerate") {
      target.item.finalNodeId = undefined;
      if (
        target.kind === "keyframe" &&
        (target.item.status === "approved" || target.item.status === "final_approved")
      ) {
        target.item.status = "pending-approval";
      }
    }
    return { state, result: { target, state } };
  });
}

export interface RunRefineOptions {
  allowGeneration: boolean;
  base: LibTvRefineBase;
  instruction: string;
  negativeConstraints?: string[];
  x?: number;
  y?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  retry?: boolean;
  /** 精修回传下载用的 fetch；默认全局 fetch，测试可注入。 */
  fetchImpl?: LibTvFetchLike;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function cdnUrlForBase(target: LibTvImageTarget, baseNodeId: string): string | undefined {
  const item = target.item;
  if (item.nodeId === baseNodeId) return item.cdnUrl;
  const round = item.refineRounds?.find((candidate) => candidate.refineNodeId === baseNodeId);
  return round?.cdnUrl;
}

async function resolveGroupNodeKey(
  backend: LibTvBackend,
  projectUuid: string,
  groupRef: string
): Promise<string | undefined> {
  const groups = await backend.listGroups(projectUuid);
  const group = groups.find((candidate) => candidate.id === groupRef || candidate.name === groupRef);
  // Return the real group node key when it exists; otherwise keep the original
  // name/id so existing callers retain compatibility.
  return group?.id ?? groupRef;
}

async function resolveRefinePosition(
  backend: LibTvBackend,
  projectUuid: string,
  baseNodeId: string,
  x?: number,
  y?: number
): Promise<{ x?: number; y?: number }> {
  if (x !== undefined || y !== undefined) {
    return { x, y };
  }
  const detail = await backend.getProjectDetail(projectUuid);
  const base = detail.nodes.find((candidate) => candidate.id === baseNodeId || candidate.name === baseNodeId);
  if (base?.position) {
    return { x: (base.position.x ?? 0) + 240, y: base.position.y ?? 0 };
  }
  return {};
}

export async function runRefine(
  projectRoot: string,
  backend: LibTvBackend,
  id: string,
  options: RunRefineOptions
): Promise<{ target: LibTvImageTarget; refineNodeId: string; round: number; state: LibTvState }> {
  if (!options.allowGeneration) {
    throw new CliUserError("精修会触发真实生成，必须显式传入 --allow-generation");
  }
  const state = await readState(projectRoot, { strict: true });
  if (!state) {
    throw new CliUserError("没有本地状态，请先执行 libtv apply --only anchors/keyframes");
  }
  const binding = await readBinding(projectRoot, { strict: true });
  assertStateMatchesBinding(state, binding?.projectUuid);
  const target = findImageTarget(state, id);
  if (!target) {
    throw new CliUserError(`未找到图片节点: ${id}`);
  }
  const baseNodeId = resolveRefineBase(target, options.base);
  if (!baseNodeId) {
    throw new CliUserError(`无法确定精修基准节点: ${id}`);
  }
  const schema = await backend.getModelSchema("lib-image-2");
  if (!schema) {
    throw new CliUserError("未找到 LibTV 精修模型 lib-image-2");
  }

  const { config } = await readProjectConfig(projectRoot);
  const imageSettings = config?.libtv?.image_settings;

  const groupRef = target.kind === "keyframe" ? target.item.groupId : "锚点素材";
  const groupNodeKey = await resolveGroupNodeKey(backend, state.projectUuid, groupRef);
  const position = await resolveRefinePosition(backend, state.projectUuid, baseNodeId, options.x, options.y);
  const baseUrl = cdnUrlForBase(target, baseNodeId);
  const leftUrls = baseUrl ? { [baseNodeId]: baseUrl } : {};

  const rounds = target.item.refineRounds ?? [];
  const lastRound = rounds[rounds.length - 1];
  const lastRoundStatus = lastRound?.status;
  const sameRefineIntent = Boolean(
    lastRound &&
    lastRound.refineNodeId &&
    lastRound.base === options.base &&
    lastRound.instruction === options.instruction
  );
  const resumeExisting = Boolean(
    sameRefineIntent &&
    (lastRoundStatus === "refining" || lastRoundStatus === "unknown")
  );

  if (options.retry && lastRound && lastRoundStatus === "unknown") {
    throw new CliUserError(
      `精修轮 ${lastRound.round} 状态未知（taskId: ${lastRound.taskId ?? "未知"}${lastRound.pendingRequestId ? `, requestId: ${lastRound.pendingRequestId}` : ""}），已保留原任务信息并拒绝重新提交，以免重复计费。请先查询该任务进度。`
    );
  }
  if (options.retry && !(lastRound?.status === "failed" && lastRound.refineNodeId)) {
    throw new CliUserError("没有可重试的失败精修轮");
  }

  const persistRefineRoundLocked = async (
    roundSnapshot: LibTvRefineRound,
    extra: { keyframeStatus?: string } = {}
  ): Promise<LibTvState> => {
    const savedState = await mutateLibTvState(projectRoot, (latest) => {
      const baseState = latest ?? state;
      const diskTarget = findImageTarget(baseState, id);
      if (diskTarget) {
        const existingRounds = [...(diskTarget.item.refineRounds ?? [])];
        const idx = existingRounds.findIndex((candidate) => candidate.round === roundSnapshot.round);
        const copy: LibTvRefineRound = { ...roundSnapshot };
        if (idx >= 0) existingRounds[idx] = copy;
        else existingRounds.push(copy);
        diskTarget.item.refineRounds = existingRounds;
        if (extra.keyframeStatus && diskTarget.kind === "keyframe") {
          diskTarget.item.status = extra.keyframeStatus;
        }
      }
      return { state: baseState, result: baseState };
    });
    return savedState;
  };

  let round: LibTvRefineRound;
  let node: LibTvNodeDetail;
  let resumeTaskId: string | undefined;

  if (!options.retry && resumeExisting && lastRound) {
    round = lastRound;
    const loadedNode = await backend.getNode(state.projectUuid, lastRound.refineNodeId!);
    if (!loadedNode) {
      throw new CliUserError(`找不到待恢复的精修节点: ${lastRound.refineNodeId}`);
    }
    node = loadedNode;
    const existingTaskId = lastRound.taskId?.trim();
    const recoveredTaskId = existingTaskId || (await discoverRemoteTaskId(backend, loadedNode, lastRound.pendingRequestId));
    if (lastRoundStatus === "unknown" && !recoveredTaskId) {
      throw new CliUserError(
        `精修轮 ${lastRound.round} 状态未知且未找到远端 taskId（requestId: ${lastRound.pendingRequestId ?? "未知"}），已拒绝重新提交以免重复计费；请先在 LibTV 画布核实远端任务。`
      );
    }
    if (recoveredTaskId && !existingTaskId) {
      round.taskId = recoveredTaskId;
      round.pendingRequestId = undefined;
      await persistRefineRoundLocked(round);
    }
    resumeTaskId = recoveredTaskId;
  } else if (options.retry && lastRound?.status === "failed" && lastRound.refineNodeId) {
    const loadedNode = await backend.getNode(state.projectUuid, lastRound.refineNodeId);
    if (!loadedNode) {
      throw new CliUserError(`找不到待重试的精修节点: ${lastRound.refineNodeId}`);
    }
    const existingTaskId = lastRound.taskId?.trim();
    const candidateTaskId = existingTaskId || (await discoverRemoteTaskId(backend, loadedNode, lastRound.pendingRequestId));
    if (candidateTaskId) {
      if (!existingTaskId) {
        lastRound.taskId = candidateTaskId;
        lastRound.pendingRequestId = undefined;
        await persistRefineRoundLocked(lastRound);
      }
      let currentStatus: number | undefined;
      try {
        const progresses = await backend.getGenerationProgress([candidateTaskId]);
        currentStatus = progresses[0]?.status;
      } catch (err) {
        throw new CliUserError(
          `重试前查询旧任务进度失败（taskId: ${candidateTaskId}）：${errorMessage(err)}。已保留原任务 ID，拒绝重新提交以免重复计费。`
        );
      }
      if (currentStatus !== 3) {
        throw new CliUserError(
          `精修轮 ${lastRound.round} 的旧任务尚未确认失败（taskId: ${candidateTaskId}, status: ${String(currentStatus ?? "unknown")}），已保留原任务 ID 并拒绝重新提交。`
        );
      }
    }
    round = lastRound;
    round.status = "refining";
    round.generationError = undefined;
    round.downloadError = undefined;
    round.failureClass = undefined;
    round.taskId = undefined;
    round.pendingRequestId = undefined;
    round.progressPercent = undefined;
    node = loadedNode;
    await persistRefineRoundLocked(round);
  } else {
    const nextRound = (rounds.length ?? 0) + 1;
    const refineName = displayNameForTarget(target, nextRound);
    const created = await backend.createNode({
      projectUuid: state.projectUuid,
      name: refineName,
      type: "image",
      prompt: buildRefinePrompt(options.instruction, options.negativeConstraints),
      params: {
        model: "lib-image-2",
        ...(imageSettings ?? {})
      },
      groupNodeKey,
      left: [baseNodeId],
      leftUrls,
      data: {
        avwKind: target.kind,
        avwRefine: true,
        avwRound: nextRound,
        avwBase: options.base,
        avwSourceId: target.id
      },
      x: position.x,
      y: position.y,
      run: false
    });
    round = {
      round: nextRound,
      base: options.base,
      baseNodeId,
      instruction: options.instruction,
      refineNodeId: created.nodeKey,
      status: "refining",
      attempts: 0
    };
    target.item.refineRounds = [...rounds, round];
    await persistRefineRoundLocked(round);
    node = created;
  }

  const resolveTargetMediaIdentity = async () => {
    const locations = await buildLibTvMediaLocations(projectRoot);
    if (target.kind === "keyframe") {
      return keyframeMediaIdentity(target.item.shotId, target.item.keyframeId, locations);
    }
    const baseName = target.item.name || target.item.token.replace(/^@/u, "");
    const tokenStem = target.item.token.replace(/^@/u, "");
    if (target.item.kind === "transition-frame") {
      return referenceMediaIdentity(baseName, target.item.kind);
    }
    const docs = await listStep2SettingDocuments(projectRoot).catch((err: unknown) => {
      process.stderr.write(`读取 Step 2 设定目录失败，回退默认落盘路径：${errorMessage(err)}\n`);
      return [];
    });
    const matchedEntityDir = matchSettingEntityDirForAnchor(docs, target.item.kind, baseName, tokenStem);
    return referenceMediaIdentity(baseName, target.item.kind, matchedEntityDir);
  };

  let generated = false;
  const expectedPriorPendingRequestId = round.pendingRequestId?.trim() || undefined;
  try {
    const deterministicRequestId =
      round.pendingRequestId?.trim() ||
      deriveDeterministicRequestId(`${state.projectUuid}:${node.nodeKey}:r${round.round}:a${round.attempts ?? 0}`);
    const result = await runNodeGeneration(backend, {
      projectUuid: state.projectUuid,
      node,
      modelKey: "lib-image-2",
      prompt: buildRefinePrompt(options.instruction, options.negativeConstraints),
      taskType: "image",
      params: imageSettings ?? {},
      existingTaskId: !options.retry && resumeExisting ? resumeTaskId : undefined,
      requestId: deterministicRequestId,
      pollIntervalMs: options.pollIntervalMs ?? 2000,
      timeoutMs: options.timeoutMs ?? 1200000,
      onBeforeSubmit: async (requestId) => {
        const claimed = await mutateLibTvState(projectRoot, (latest) => {
          const baseState = latest ?? state;
          const diskTarget = findImageTarget(baseState, id);
          if (diskTarget) {
            const existingRounds = [...(diskTarget.item.refineRounds ?? [])];
            const idx = existingRounds.findIndex((candidate) => candidate.round === round.round);
            const diskRound = idx >= 0 ? existingRounds[idx] : undefined;
            if (
              diskRound &&
              (diskRound.status === "generated" ||
                Boolean(diskRound.taskId?.trim()) ||
                (Boolean(diskRound.pendingRequestId?.trim()) &&
                  diskRound.pendingRequestId!.trim() !== expectedPriorPendingRequestId))
            ) {
              return { result: { ok: false, taskId: diskRound.taskId } };
            }
            const nextRoundObj: LibTvRefineRound = {
              ...(diskRound ?? round),
              status: "refining",
              pendingRequestId: requestId,
              lastRequestId: requestId
            };
            if (idx >= 0) existingRounds[idx] = nextRoundObj;
            else existingRounds.push(nextRoundObj);
            diskTarget.item.refineRounds = existingRounds;
          }
          return { state: baseState, result: { ok: true, taskId: undefined as string | undefined } };
        });
        if (!claimed.ok) {
          throw new LibTvGenerationError(
            "concurrent-in-flight",
            `精修轮 ${round.round} 正由另一并发进程提交或已完成，已阻止重复下单以免重复计费`,
            claimed.taskId
          );
        }
        round.pendingRequestId = requestId;
        round.lastRequestId = requestId;
      },
      onTaskCreated: async (taskId) => {
        round.status = "refining";
        round.taskId = taskId;
        round.pendingRequestId = undefined;
        await persistRefineRoundLocked(round);
      },
      onProgress: async (progress) => {
        round.status = "refining";
        round.taskId = progress.taskId ?? round.taskId;
        round.progressPercent = progress.progressPercent;
        await persistRefineRoundLocked(round);
      }
    });

    const rawUrls = result.node.data?.url ?? [];
    const nodeUrls = Array.isArray(rawUrls) ? rawUrls as Array<unknown> : [];
    const refineCdnUrl = typeof nodeUrls[0] === "string" ? nodeUrls[0] : undefined;

    const mutableRound = round;
    mutableRound.status = "generated";
    mutableRound.refineNodeId = result.node.nodeKey;
    mutableRound.cdnUrl = refineCdnUrl;
    mutableRound.taskId = result.taskId;
    mutableRound.pendingRequestId = undefined;
    mutableRound.progressPercent = 100;
    mutableRound.generationError = undefined;
    mutableRound.downloadError = undefined;
    mutableRound.failureClass = undefined;
    mutableRound.attempts = (mutableRound.attempts ?? 0) + 1;
    generated = true;

    if (!target.item.refineRounds?.some((candidate) => candidate === round)) {
      target.item.refineRounds = [...(target.item.refineRounds ?? []), round];
    }
    if (target.kind === "keyframe") {
      target.item.status = "refined_generated";
    }
    // 平台生成成功后立即加锁落盘，避免后续下载/本地 IO 错误把已计费轮次改回 failed。
    let latestState = await persistRefineRoundLocked(mutableRound, {
      keyframeStatus: target.kind === "keyframe" ? "refined_generated" : undefined
    });

    // 精修回传与首版生成走同一套就近落盘口径，并同步写素材记录；失败不影响已生成状态。
    if (refineCdnUrl) {
      try {
        const identity = await resolveTargetMediaIdentity();
        const mediaTarget = await resolveLibtvMediaTarget(projectRoot, identity, round.taskId);
        const saved = await saveUrlOutput(refineCdnUrl, {
          outputDir: mediaTarget.outputDir,
          fileNameBase: mediaTarget.fileNameBase,
          fetchImpl: options.fetchImpl
        });
        if (saved.status === "saved") {
          mutableRound.localOutput = saved.path;
          mutableRound.downloadError = undefined;
          mutableRound.failureClass = undefined;
        } else if (saved.status === "no-url") {
          mutableRound.status = "generated";
          mutableRound.generationError = undefined;
          mutableRound.downloadError = "没有媒体地址，无法下载";
          mutableRound.failureClass = "local-save-failed";
        } else {
          mutableRound.status = "generated";
          mutableRound.generationError = undefined;
          mutableRound.downloadError = saved.error;
          mutableRound.failureClass = "local-save-failed";
        }
        try {
          await recordLibtvOutcome(projectRoot, {
            identity,
            displayName: displayNameForTarget(target, round.round),
            prompt: buildRefinePrompt(options.instruction, options.negativeConstraints),
            outcome: saved.status === "saved" ? "saved" : saved.status === "no-url" ? "no-url" : "local-save-failed",
            filePath: saved.status === "saved" ? saved.path : undefined,
            taskId: round.taskId,
            note: options.instruction,
            failureClass: mutableRound.failureClass
          });
        } catch (recordError) {
          // 记录失败不影响精修节点状态，后续可通过补下载再登记。
          process.stderr.write(`精修素材记录写入失败（保留 generated 状态）：${errorMessage(recordError)}\n`);
        }
        latestState = await persistRefineRoundLocked(mutableRound);
      } catch (postGenError) {
        mutableRound.downloadError = errorMessage(postGenError);
        mutableRound.failureClass = "local-save-failed";
        latestState = await persistRefineRoundLocked(mutableRound).catch(() => latestState);
        process.stderr.write(`精修结果本地保存失败（平台生成已成功，保留 generated 状态）：${errorMessage(postGenError)}\n`);
      }
    }

    const refreshedTarget = findImageTarget(latestState, id) ?? target;
    return { target: refreshedTarget, refineNodeId: round.refineNodeId!, round: round.round, state: latestState };
  } catch (error) {
    if (error instanceof LibTvGenerationError && error.reason === "concurrent-in-flight") {
      throw error;
    }
    if (!generated) {
      const mutableRound = round;
      if (error instanceof LibTvGenerationError && error.taskId) {
        mutableRound.taskId = error.taskId;
      }
      const classified = classifyLibTvGenerationError(error);
      mutableRound.status = classified.status;
      mutableRound.failureClass = classified.failureClass;
      mutableRound.generationError = errorMessage(error);
      mutableRound.downloadError = undefined;
      if (classified.status === "failed") {
        mutableRound.pendingRequestId = undefined;
      }
      mutableRound.attempts = (mutableRound.attempts ?? 0) + 1;
      if (!target.item.refineRounds?.some((candidate) => candidate === round)) {
        target.item.refineRounds = [...(target.item.refineRounds ?? []), round];
      }
      await persistRefineRoundLocked(mutableRound);
      try {
        const identity = await resolveTargetMediaIdentity();
        await recordLibtvOutcome(projectRoot, {
          identity,
          displayName: displayNameForTarget(target, round.round),
          prompt: buildRefinePrompt(options.instruction, options.negativeConstraints),
          outcome: classified.status === "unknown" ? "remote-unknown" : "remote-failed",
          taskId: mutableRound.taskId,
          note: errorMessage(error),
          failureClass: classified.failureClass
        });
      } catch (recordError) {
        process.stderr.write(`精修失败素材记录写入失败：${errorMessage(recordError)}\n`);
      }
    }
    throw error;
  }
}
