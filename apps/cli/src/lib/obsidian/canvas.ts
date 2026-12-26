import { workflowVaultPath } from "./markdown.js";
import {
  agentHandoffPath,
  notesIndexPath,
  productionBoardPath,
  productionStatusBasePath,
  projectHomePath,
  reviewMapCanvasPath,
  reviewOverviewPath,
  shotBasePath,
  shotLookupIndexPath,
  shotReviewCanvasPath,
  singleShotPagePath,
  workflowBasePath,
  workflowCanvasPath,
  shotPipelineCanvasPath
} from "./routes.js";
import type { ObsidianGeneratedFile, ObsidianSourceFile } from "./types.js";
import {
  CONTENT_ROOT_DIRECTORY,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH
} from "../constants.js";
import type { KeyframeMode } from "../types.js";
import type { ShotOverrideEntryForAssemble, ShotOverridesForAssemble } from "../content-assemble.js";
import { shotIdFromDirectory } from "../content-tree.js";
import { formatReferenceAssets } from "../reference-assets.js";
import type { ReferenceAssetToken } from "../reference-assets.js";

export { shotReviewCanvasPath } from "./routes.js";

interface CanvasNode {
  id: string;
  type: "text" | "file" | "link" | "group";
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  text?: string;
  file?: string;
  subpath?: string;
  label?: string;
}

interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide?: "top" | "right" | "bottom" | "left";
  toSide?: "top" | "right" | "bottom" | "left";
  toEnd?: "arrow" | "none";
  label?: string;
  color?: string;
}

interface CanvasFile {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

const stepColors: Record<number, string> = {
  0: "1",
  1: "1",
  2: "2",
  3: "3",
  4: "4",
  5: "5",
  6: "6"
};

const layout = {
  workflow: {
    columnGap: 680,
    groupWidth: 560,
    groupHeight: 920,
    fileXOffset: 50,
    fileYOffset: 100,
    fileRowGap: 210,
    fileWidth: 480,
    fileHeight: 170
  },
  shotPipeline: {
    rowGap: 660,
    groupWidth: 2040,
    groupHeight: 540,
    fileXOffset: 70,
    fileYOffset: 120,
    fileColumnGap: 660,
    fileWidth: 520,
    fileHeight: 210
  },
  shotReview: {
    mainWidth: 500,
    mainHeight: 200,
    fileWidth: 520,
    fileHeight: 250,
    referenceWidth: 680,
    referenceHeight: 220,
    columnGap: 800,
    sourceY: -260,
    notesY: 300,
    referenceY: 320
  },
  reviewMap: {
    columnGap: 700,
    rowGap: 260,
    fileWidth: 460,
    fileHeight: 170,
    baseWidth: 500,
    baseHeight: 160
  }
};

function canvasJson(canvas: CanvasFile): string {
  return `${JSON.stringify(canvas, null, 2)}\n`;
}

function uniqueShotIds(sourceFiles: ObsidianSourceFile[]): string[] {
  return [...new Set(sourceFiles.map((file) => file.shotId).filter((shotId): shotId is string => Boolean(shotId)))].sort();
}

function shotDisplayName(sourceFiles: ObsidianSourceFile[], shotId: string): string {
  const shotFiles = sourceFiles.filter((file) => file.shotId === shotId);
  const storyboard = shotFiles.find((file) => file.sourceKind === "storyboard");
  const title = storyboard?.headingTitle ?? storyboard?.title ?? shotFiles[0]?.headingTitle ?? shotFiles[0]?.title;
  return title?.trim() || shotId;
}

function shotFileForKind(sourceFiles: ObsidianSourceFile[], shotId: string, sourceKind: ObsidianSourceFile["sourceKind"]): ObsidianSourceFile | undefined {
  return sourceFiles.find((file) => file.shotId === shotId && file.sourceKind === sourceKind);
}

function shotFilesForKind(sourceFiles: ObsidianSourceFile[], shotId: string, sourceKind: ObsidianSourceFile["sourceKind"]): ObsidianSourceFile[] {
  return sourceFiles.filter((file) => file.shotId === shotId && file.sourceKind === sourceKind);
}

function referenceAssetsForFiles(sourceFiles: ObsidianSourceFile[]): ReferenceAssetToken[] {
  const seen = new Set<string>();
  const assets: ReferenceAssetToken[] = [];
  for (const sourceFile of sourceFiles) {
    for (const asset of sourceFile.referenceAssets ?? []) {
      if (seen.has(asset.token)) {
        continue;
      }
      seen.add(asset.token);
      assets.push(asset);
    }
  }
  return assets;
}

function addSourceOrMissingNode({
  nodes,
  edges,
  nodeId,
  previousNodeId,
  sourceFile,
  subpath,
  missingText,
  x,
  y,
  color,
  edgeLabel
}: {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  nodeId: string;
  previousNodeId: string;
  sourceFile: ObsidianSourceFile | undefined;
  subpath?: string;
  missingText: string;
  x: number;
  y: number;
  color: string;
  edgeLabel: string;
}): string {
  if (sourceFile) {
    nodes.push({
      id: nodeId,
      type: "file",
      file: workflowVaultPath(sourceFile),
      ...(subpath ? { subpath } : {}),
      x,
      y,
      width: layout.shotReview.fileWidth,
      height: layout.shotReview.fileHeight,
      color
    });
  } else {
    nodes.push({
      id: nodeId,
      type: "text",
      text: missingText,
      x,
      y,
      width: layout.shotReview.fileWidth,
      height: layout.shotReview.fileHeight,
      color
    });
  }
  edges.push({
    id: `${previousNodeId}-${nodeId}`,
    fromNode: previousNodeId,
    toNode: nodeId,
    fromSide: "right",
    toSide: "left",
    toEnd: "arrow",
    label: edgeLabel
  });
  return nodeId;
}

export function renderWorkflowCanvas(sourceFiles: ObsidianSourceFile[]): ObsidianGeneratedFile {
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const firstNodeByStep = new Map<number, string>();
  const steps = [...new Set(sourceFiles.map((file) => file.step))].sort((left, right) => left - right);
  const stepIndex = new Map(steps.map((step, index) => [step, index]));

  for (const step of steps) {
    const columnIndex = stepIndex.get(step) ?? 0;
    nodes.push({
      id: `step-${step}-group`,
      type: "group",
      label: `步骤 ${step}`,
      x: columnIndex * layout.workflow.columnGap,
      y: 0,
      width: layout.workflow.groupWidth,
      height: layout.workflow.groupHeight,
      color: stepColors[step]
    });
  }

  sourceFiles.forEach((sourceFile, index) => {
    const nodeId = `file-${index}`;
    const sameStepIndex = sourceFiles.filter((file, fileIndex) => file.step === sourceFile.step && fileIndex < index).length;
    const columnIndex = stepIndex.get(sourceFile.step) ?? 0;
    nodes.push({
      id: nodeId,
      type: "file",
      file: workflowVaultPath(sourceFile),
      x: columnIndex * layout.workflow.columnGap + layout.workflow.fileXOffset,
      y: layout.workflow.fileYOffset + sameStepIndex * layout.workflow.fileRowGap,
      width: layout.workflow.fileWidth,
      height: layout.workflow.fileHeight,
      color: stepColors[sourceFile.step]
    });
    if (!firstNodeByStep.has(sourceFile.step)) {
      firstNodeByStep.set(sourceFile.step, nodeId);
    }
  });

  const labels = new Map<number, string>([
    [0, "交接创作简报"],
    [1, "设定上下文"],
    [2, "拆成镜头"],
    [3, "生成图片提示词"],
    [4, "供给视频提示词"],
    [5, "跟踪执行"]
  ]);
  for (let index = 0; index < steps.length - 1; index += 1) {
    const step = steps[index];
    const nextStep = steps[index + 1];
    const fromNode = firstNodeByStep.get(step);
    const toNode = firstNodeByStep.get(nextStep);
    if (fromNode && toNode) {
      edges.push({
        id: `edge-step-${step}-${nextStep}`,
        fromNode,
        toNode,
        fromSide: "right",
        toSide: "left",
        toEnd: "arrow",
        label: labels.get(step) ?? "下一步"
      });
    }
  }

  return { vaultPath: workflowCanvasPath, content: canvasJson({ nodes, edges }) };
}

export function renderShotPipelineCanvas(sourceFiles: ObsidianSourceFile[]): ObsidianGeneratedFile {
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const shotIds = uniqueShotIds(sourceFiles);
  let nodeIndex = 0;

  shotIds.forEach((shotId, shotIndex) => {
    const shotFiles = sourceFiles.filter((file) => file.shotId === shotId).sort((left, right) => left.step - right.step);
    nodes.push({
      id: `shot-${shotIndex}-group`,
      type: "group",
      label: shotDisplayName(sourceFiles, shotId),
      x: 0,
      y: shotIndex * layout.shotPipeline.rowGap,
      width: layout.shotPipeline.groupWidth,
      height: layout.shotPipeline.groupHeight,
      color: "5"
    });
    let previousNodeId: string | undefined;
    shotFiles.forEach((sourceFile, fileIndex) => {
      const nodeId = `shot-${shotIndex}-file-${fileIndex}`;
      nodes.push({
        id: nodeId,
        type: "file",
        file: workflowVaultPath(sourceFile),
        x: layout.shotPipeline.fileXOffset + fileIndex * layout.shotPipeline.fileColumnGap,
        y: shotIndex * layout.shotPipeline.rowGap + layout.shotPipeline.fileYOffset,
        width: layout.shotPipeline.fileWidth,
        height: layout.shotPipeline.fileHeight,
        color: stepColors[sourceFile.step]
      });
      if (previousNodeId) {
        edges.push({
          id: `shot-edge-${nodeIndex}`,
          fromNode: previousNodeId,
          toNode: nodeId,
          fromSide: "right",
          toSide: "left",
          toEnd: "arrow",
          label: "下一步"
        });
        nodeIndex += 1;
      }
      previousNodeId = nodeId;
    });
  });

  return { vaultPath: shotPipelineCanvasPath, content: canvasJson({ nodes, edges }) };
}

function normalizeOverrideKeyframeId(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(?:keyframe[-_ ]?|关键帧[-_ ]?)?0*(\d{1,3})$/iu);
  if (match) {
    return `keyframe-${String(Number.parseInt(match[1]!, 10)).padStart(2, "0")}`;
  }
  return trimmed;
}

export function getShotOverrideForObsidian(
  shotOverrides: ShotOverridesForAssemble | null | undefined,
  shotId: string
): ShotOverrideEntryForAssemble | undefined {
  const raw = shotOverrides?.shots?.[shotId];
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : undefined;
}

export function isShotKeyframesSkippedByOverride(
  shotOverrides: ShotOverridesForAssemble | null | undefined,
  shotId: string
): boolean {
  return getShotOverrideForObsidian(shotOverrides, shotId)?.skipKeyframes === true;
}

export function resolveEffectiveKeyframeIdsForSourceFile(
  sourceFile: ObsidianSourceFile | undefined,
  shotId: string,
  keyframeMode: KeyframeMode,
  promptedKeyframeIdsBySourcePath?: ReadonlyMap<string, ReadonlySet<string>>,
  shotOverrides?: ShotOverridesForAssemble | null
): string[] {
  if (!sourceFile) {
    return [];
  }
  const shotOverride = getShotOverrideForObsidian(shotOverrides, shotId);
  if (shotOverride?.skipKeyframes === true) {
    return [];
  }
  const deletedSet = new Set(
    Array.isArray(shotOverride?.deletedKeyframeIds)
      ? shotOverride.deletedKeyframeIds
          .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
          .flatMap((id) => [id.trim(), normalizeOverrideKeyframeId(id)])
      : []
  );
  const ids = sourceFile.keyframeIds ?? [];
  return ids.filter((id) => {
    const normalizedId = normalizeOverrideKeyframeId(id);
    if (deletedSet.has(id) || deletedSet.has(normalizedId)) {
      return false;
    }
    if (keyframeMode === "skip") {
      const prompted = promptedKeyframeIdsBySourcePath?.get(sourceFile.sourcePath);
      if (prompted?.has(id) || prompted?.has(normalizedId)) {
        return true;
      }
      const kfOverride = Array.isArray(shotOverride?.keyframes)
        ? shotOverride.keyframes.find(
            (entry) =>
              entry &&
              typeof entry === "object" &&
              typeof entry.id === "string" &&
              (entry.id.trim() === id || normalizeOverrideKeyframeId(entry.id) === normalizedId)
          )
        : undefined;
      return typeof kfOverride?.manualPrompt === "string" && kfOverride.manualPrompt.trim().length > 0;
    }
    return true;
  });
}

export function renderShotReviewCanvases(
  sourceFiles: ObsidianSourceFile[],
  keyframeMode: KeyframeMode = "all",
  promptedKeyframeIdsBySourcePath?: ReadonlyMap<string, ReadonlySet<string>>,
  shotOverrides?: ShotOverridesForAssemble | null
): ObsidianGeneratedFile[] {
  return uniqueShotIds(sourceFiles).map((shotId) => {
    const shotFiles = sourceFiles.filter((file) => file.shotId === shotId);
    const referenceAssets = formatReferenceAssets(referenceAssetsForFiles(shotFiles));
    const nodes: CanvasNode[] = [
      {
        id: "shot-review",
        type: "file",
        file: singleShotPagePath(shotId),
        x: 0,
        y: 0,
        width: layout.shotReview.mainWidth,
        height: layout.shotReview.mainHeight,
        color: "1"
      }
    ];
    const edges: CanvasEdge[] = [];
    const storyboard = shotFileForKind(sourceFiles, shotId, "storyboard");
    const imagePrompts = shotFilesForKind(sourceFiles, shotId, "image-prompt");
    const videoPrompt = shotFileForKind(sourceFiles, shotId, "video-prompt");
    const step4Sheet = sourceFiles.find((file) => file.sourcePath === STEP4_PROMPT_SHEET_REL_PATH);
    const step5Sheet = sourceFiles.find((file) => file.sourcePath === STEP5_PROMPT_SHEET_REL_PATH);
    const contentPrefix = `${CONTENT_ROOT_DIRECTORY}/`;
    const contentPathsForShot = new Set(
      sourceFiles
        .filter((file) => {
          if (!file.sourcePath.startsWith(contentPrefix)) return false;
          const segments = file.sourcePath.split("/");
          const resolvedShotId = file.shotId ?? (segments[3] ? shotIdFromDirectory(segments[3].replace(/\.md$/iu, "")) : null);
          return resolvedShotId === shotId;
        })
        .map((file) => file.sourcePath)
    );
    const isContentTreeShot = contentPathsForShot.size > 0;
    const shotSkippedByOverride = isShotKeyframesSkippedByOverride(shotOverrides, shotId);
    const declaredKeyframeIds = [
      ...new Set(
        sourceFiles
          .filter((file) => file.shotId === shotId || contentPathsForShot.has(file.sourcePath))
          .flatMap((file) =>
            resolveEffectiveKeyframeIdsForSourceFile(
              file,
              shotId,
              keyframeMode,
              promptedKeyframeIdsBySourcePath,
              shotOverrides
            )
          )
      )
    ].sort();
    const shotHasDeclaredKeyframes = declaredKeyframeIds.length > 0;

    let previousNodeId = addSourceOrMissingNode({
      nodes,
      edges,
      nodeId: "storyboard",
      previousNodeId: "shot-review",
      sourceFile: storyboard,
      missingText: `${shotId} 缺少分镜脚本`,
      x: layout.shotReview.columnGap,
      y: layout.shotReview.sourceY,
      color: "3",
      edgeLabel: "审阅起点 / 画面"
    });
    let imageSlotCount = imagePrompts.length;
    if (imagePrompts.length === 0) {
      const noKeyframeExpected =
        shotSkippedByOverride ||
        (!shotHasDeclaredKeyframes && (keyframeMode === "skip" || isContentTreeShot || keyframeMode === "on_demand"));
      if (!noKeyframeExpected && isContentTreeShot && step4Sheet) {
        if (declaredKeyframeIds.length > 0) {
          imageSlotCount = declaredKeyframeIds.length;
          declaredKeyframeIds.forEach((kfId, index) => {
            previousNodeId = addSourceOrMissingNode({
              nodes,
              edges,
              nodeId: index === 0 ? "image-prompt-sheet" : `image-prompt-sheet-${index + 1}`,
              previousNodeId,
              sourceFile: step4Sheet,
              subpath: `#${shotId}-${kfId}`,
              missingText: "",
              x: layout.shotReview.columnGap * (2 + index),
              y: layout.shotReview.sourceY,
              color: "4",
              edgeLabel: `关键帧 ${kfId.replace(/^keyframe-/u, "")}`
            });
          });
        } else {
          previousNodeId = addSourceOrMissingNode({
            nodes,
            edges,
            nodeId: "image-prompt-sheet",
            previousNodeId,
            sourceFile: step4Sheet,
            missingText: "",
            x: layout.shotReview.columnGap * 2,
            y: layout.shotReview.sourceY,
            color: "4",
            edgeLabel: "图片发片提示词总单"
          });
        }
      } else {
        const missingText =
          shotSkippedByOverride || (keyframeMode === "skip" && !shotHasDeclaredKeyframes)
            ? `${shotId} 已跳过图片提示词`
            : noKeyframeExpected
              ? `${shotId} 无独立关键帧`
              : isContentTreeShot
                ? `${shotId} 图片发片提示词总单未生成（运行 content assemble）`
                : `${shotId} 缺少图片提示词`;
        previousNodeId = addSourceOrMissingNode({
          nodes,
          edges,
          nodeId: noKeyframeExpected ? "image-prompt-none" : "image-prompt-missing",
          previousNodeId,
          sourceFile: undefined,
          missingText,
          x: layout.shotReview.columnGap * 2,
          y: layout.shotReview.sourceY,
          color: "4",
          edgeLabel: "图片提示词"
        });
      }
    } else {
      imagePrompts.forEach((imagePrompt, index) => {
        previousNodeId = addSourceOrMissingNode({
          nodes,
          edges,
          nodeId: index === 0 ? "image-prompt" : `image-prompt-${index + 1}`,
          previousNodeId,
          sourceFile: imagePrompt,
          missingText: `${shotId} 缺少关键帧 ${index + 1}`,
          x: layout.shotReview.columnGap * (2 + index),
          y: layout.shotReview.sourceY,
          color: "4",
          edgeLabel: `关键帧 ${index + 1}`
        });
      });
    }
    const videoColumn = 2 + Math.max(imageSlotCount, 1);
    const resolvedVideoNode = videoPrompt ?? (isContentTreeShot ? step5Sheet : undefined);
    previousNodeId = addSourceOrMissingNode({
      nodes,
      edges,
      nodeId: "video-prompt",
      previousNodeId,
      sourceFile: resolvedVideoNode,
      subpath: resolvedVideoNode && !videoPrompt ? `#${shotId}` : undefined,
      missingText: isContentTreeShot
        ? `${shotId} 视频发片提示词总单未生成（运行 content assemble）`
        : `${shotId} 缺少视频提示词`,
      x: layout.shotReview.columnGap * (videoColumn + 1),
      y: layout.shotReview.sourceY,
      color: "5",
      edgeLabel: resolvedVideoNode && !videoPrompt ? "视频发片提示词总单" : "视频提示词"
    });

    nodes.push(
      {
        id: "production-board",
        type: "file",
        file: productionBoardPath,
        x: layout.shotReview.columnGap * (videoColumn + 2),
        y: layout.shotReview.sourceY,
        width: layout.shotReview.fileWidth,
        height: layout.shotReview.fileHeight,
        color: "6"
      },
      {
        id: "notes",
        type: "file",
        file: notesIndexPath,
        x: layout.shotReview.columnGap,
        y: layout.shotReview.notesY,
        width: layout.shotReview.fileWidth,
        height: layout.shotReview.fileHeight,
        color: "5"
      },
      {
        id: "reference-assets",
        type: "text",
        text: `参考资产\n${referenceAssets}`,
        x: layout.shotReview.columnGap * 2,
        y: layout.shotReview.referenceY,
        width: layout.shotReview.referenceWidth,
        height: layout.shotReview.referenceHeight,
        color: "4"
      }
    );
    edges.push(
      {
        id: "video-production",
        fromNode: previousNodeId,
        toNode: "production-board",
        fromSide: "right",
        toSide: "left",
        toEnd: "arrow",
        label: "执行"
      },
      {
        id: "shot-notes",
        fromNode: "shot-review",
        toNode: "notes",
        fromSide: "bottom",
        toSide: "left",
        toEnd: "arrow",
        label: "笔记"
      },
      {
        id: "shot-reference-assets",
        fromNode: "shot-review",
        toNode: "reference-assets",
        fromSide: "bottom",
        toSide: "left",
        toEnd: "arrow",
        label: "参考资产"
      }
    );

    return { vaultPath: shotReviewCanvasPath(shotId), content: canvasJson({ nodes, edges }) };
  });
}

export function renderReviewMapCanvas(): ObsidianGeneratedFile {
  const nodes: CanvasNode[] = [
    {
      id: "home",
      type: "file",
      file: projectHomePath,
      x: 0,
      y: 0,
      width: layout.reviewMap.fileWidth,
      height: layout.reviewMap.fileHeight,
      color: "1"
    },
    {
      id: "review-dashboard",
      type: "file",
      file: reviewOverviewPath,
      x: layout.reviewMap.columnGap,
      y: -layout.reviewMap.rowGap,
      width: layout.reviewMap.fileWidth,
      height: layout.reviewMap.fileHeight,
      color: "2"
    },
    {
      id: "shot-index",
      type: "file",
      file: shotLookupIndexPath,
      x: layout.reviewMap.columnGap,
      y: 0,
      width: layout.reviewMap.fileWidth,
      height: layout.reviewMap.fileHeight,
      color: "3"
    },
    {
      id: "production-board",
      type: "file",
      file: productionBoardPath,
      x: layout.reviewMap.columnGap,
      y: layout.reviewMap.rowGap,
      width: layout.reviewMap.fileWidth,
      height: layout.reviewMap.fileHeight,
      color: "4"
    },
    {
      id: "agent-handoff",
      type: "file",
      file: agentHandoffPath,
      x: layout.reviewMap.columnGap,
      y: layout.reviewMap.rowGap * 2,
      width: layout.reviewMap.fileWidth,
      height: layout.reviewMap.fileHeight,
      color: "6"
    },
    {
      id: "notes",
      type: "file",
      file: notesIndexPath,
      x: 0,
      y: layout.reviewMap.rowGap + 120,
      width: layout.reviewMap.fileWidth,
      height: layout.reviewMap.fileHeight,
      color: "5"
    },
    {
      id: "workflow-base",
      type: "file",
      file: workflowBasePath,
      x: layout.reviewMap.columnGap * 2,
      y: -layout.reviewMap.rowGap - 80,
      width: layout.reviewMap.baseWidth,
      height: layout.reviewMap.baseHeight,
      color: "2"
    },
    {
      id: "shots-base",
      type: "file",
      file: shotBasePath,
      x: layout.reviewMap.columnGap * 2,
      y: 0,
      width: layout.reviewMap.baseWidth,
      height: layout.reviewMap.baseHeight,
      color: "3"
    },
    {
      id: "production-base",
      type: "file",
      file: productionStatusBasePath,
      x: layout.reviewMap.columnGap * 2,
      y: layout.reviewMap.rowGap + 80,
      width: layout.reviewMap.baseWidth,
      height: layout.reviewMap.baseHeight,
      color: "4"
    },
    {
      id: "workflow-map",
      type: "file",
      file: workflowCanvasPath,
      x: layout.reviewMap.columnGap * 3,
      y: -layout.reviewMap.rowGap / 2,
      width: layout.reviewMap.baseWidth,
      height: layout.reviewMap.baseHeight,
      color: "6"
    },
    {
      id: "shot-pipeline",
      type: "file",
      file: shotPipelineCanvasPath,
      x: layout.reviewMap.columnGap * 3,
      y: layout.reviewMap.rowGap / 2,
      width: layout.reviewMap.baseWidth,
      height: layout.reviewMap.baseHeight,
      color: "6"
    }
  ];
  const edges: CanvasEdge[] = [
    {
      id: "home-review",
      fromNode: "home",
      toNode: "review-dashboard",
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      label: "审阅队列"
    },
    {
      id: "home-shots",
      fromNode: "home",
      toNode: "shot-index",
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      label: "镜头进度"
    },
    {
      id: "home-production",
      fromNode: "home",
      toNode: "production-board",
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      label: "执行就绪"
    },
    {
      id: "home-notes",
      fromNode: "home",
      toNode: "notes",
      fromSide: "bottom",
      toSide: "top",
      toEnd: "arrow",
      label: "手写笔记"
    },
    {
      id: "home-agent-handoff",
      fromNode: "home",
      toNode: "agent-handoff",
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      label: "智能体交接"
    },
    {
      id: "shots-agent-handoff",
      fromNode: "shot-index",
      toNode: "agent-handoff",
      fromSide: "bottom",
      toSide: "top",
      toEnd: "arrow",
      label: "复制上下文"
    },
    {
      id: "review-base",
      fromNode: "review-dashboard",
      toNode: "workflow-base",
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      label: "查询"
    },
    {
      id: "shots-base",
      fromNode: "shot-index",
      toNode: "shots-base",
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      label: "查询"
    },
    {
      id: "production-base",
      fromNode: "production-board",
      toNode: "production-base",
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      label: "查询"
    },
    {
      id: "workflow-map",
      fromNode: "workflow-base",
      toNode: "workflow-map",
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      label: "步骤图"
    },
    {
      id: "shot-pipeline",
      fromNode: "shots-base",
      toNode: "shot-pipeline",
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      label: "镜头图"
    }
  ];

  return { vaultPath: reviewMapCanvasPath, content: canvasJson({ nodes, edges }) };
}
