import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
} from "ai-video-workflow/lib/constants";
import { readProjectConfig, setLibtvTargetOverride } from "ai-video-workflow/lib/project-config";
import { validateImageModelSettings } from "ai-video-workflow/lib/libtv/image-model-catalog";
import { parseSettingDocument } from "ai-video-workflow/lib/setting-models";

import { createFileProposalStore } from "../persist/proposal-store.js";
import { createProjectAt, createProjectInputSchema, foldCreateError } from "../project/create-project.js";
import { safeResolveProjectPath } from "../project/diff-engine.js";
import { authorizeExternalRef, listExternalRefs, relinkExternalRef, removeExternalRef, ExternalRefError } from "../project/external-refs.js";
import { syncBaselineAfterDesktopWrite } from "../project/external-review-service.js";
import { openProject, ProjectOpenError } from "../project/open-project.js";
import { buildOverviewDashboard, runAutoHealthCheck } from "../project/overview-aggregator.js";
import {
  isFormalDocumentPath,
  projectStepSchema,
  readExplicitProjectDocument,
  readPlanningWorkspaceDocuments,
  readProjectDocuments,
} from "../project/project-documents.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import {
  projectConfigResetOverridesSchema,
  projectConfigUpdateSchema,
  ProjectConfigServiceError,
  readProjectConfigView,
  resetProjectConfigOverrides,
  updateProjectConfig,
} from "../project/project-config-service.js";
import { notOpenError, openProjectInputSchema, type OpenProjectOptions, type ProjectSession } from "../project/session.js";
import {
  analyzePlanningImpact,
  createPlanningItem,
  PlanningServiceError,
  planningCreateInputSchema,
  planningImpactInputSchema,
  planningResearchToggleInputSchema,
  planningResolveConflictInputSchema,
  planningSaveInputSchema,
  resolvePlanningConflict,
  savePlanningDocument,
  togglePlanningResearch,
} from "../project/planning-service.js";
import { saveStoryboard, storyboardSaveInputSchema, storyboardSettingRefInputSchema, StoryboardEditError, resolveDanglingSettingRef, updateShotSettingRef } from "../project/storyboard-write.js";
import { readStoryboardReview } from "../project/storyboard-review.js";
import { applySettingRename, previewSettingRename, scanStep2SettingsCatalog, SettingRenameError } from "../project/setting-rename.js";
import { structureApplyInputSchema } from "../project/structure-editor.js";
import { structureOperationsSchema } from "../project/structure-impact.js";
import { readStructureSnapshot } from "../project/structure-model.js";
import {
  readParsedJsonBody,
  readEmptyJsonObjectBody,
  STRUCTURE_PREVIEW_PATTERN,
  STRUCTURE_RECEIPT_PATTERN,
  writeInvalidInput,
  writeJson,
  writeReadonlyBlocked,
  type RouteContext,
} from "./types.js";

export const PROJECT_SWITCH_ORDER_HEADER = "x-avw-project-switch-order";

export function projectSwitchEndpoint(requestPath: unknown): string | null {
  if (typeof requestPath !== "string" || !requestPath.startsWith("/api/")) return null;
  const { pathname } = new URL(requestPath, "http://127.0.0.1");
  return pathname === "/api/project/open" || pathname === "/api/project/create" ? pathname : null;
}

interface ProjectSwitchOrder {
  received: number;
  latestAccepted: number;
  latestAcceptedArrival: number;
  latestDesktopSequence: number;
  openingTail: Promise<void>;
}

const projectSwitchOrders = new WeakMap<ProjectSession, ProjectSwitchOrder>();
const supersededProjectSwitch = {
  ok: false,
  error: {
    code: "run-active",
    message: "已有较新的项目操作，本次未切换项目。若项目已创建，可以按路径手动打开。",
  },
} as const;

function openRequestedProject(
  session: ProjectSession,
  order: ProjectSwitchOrder,
  requestId: number,
  projectPath: string,
  options?: OpenProjectOptions,
): ReturnType<ProjectSession["openProject"]> {
  const opening = order.openingTail.then(() =>
    requestId === order.latestAccepted
      ? session.openProject(projectPath, options)
      : supersededProjectSwitch,
  );
  order.openingTail = opening.then(() => undefined, () => undefined);
  return opening;
}

async function knownSettingTarget(root: string, targetId: string): Promise<boolean> {
  const catalog = await scanStep2SettingsCatalog(root).catch(() => null);
  if (catalog === null) return false;

  const foundation = targetId.match(/^(?:base|ref|foundation):([^:]+)$/u);
  if (foundation !== null) {
    const entity = catalog.byId.get(foundation[1]!);
    return entity?.category === "character";
  }
  const sceneFoundation = targetId.match(/^scene-foundation:([^:]+)$/u);
  if (sceneFoundation !== null) {
    const entity = catalog.byId.get(sceneFoundation[1]!);
    return entity?.category === "scene";
  }
  const prop = targetId.match(/^prop:([^:]+)$/u);
  if (prop !== null) {
    const entity = catalog.byId.get(prop[1]!);
    return entity?.category === "prop";
  }
  const style = targetId.match(/^style:([^:]+)$/u);
  if (style !== null) {
    const entity = catalog.byId.get(style[1]!);
    return entity?.category === "style";
  }
  const state = targetId.match(/^state:([^:]+):([^:]+)$/u);
  if (state !== null) {
    const child = catalog.byId.get(state[2]!);
    return child?.category === "state" && child.parentId === state[1];
  }
  const angle = targetId.match(/^angle:([^:]+):([^:]+)$/u);
  if (angle !== null) {
    const child = catalog.byId.get(angle[2]!);
    return child?.category === "angle" && child.parentId === angle[1];
  }
  return false;
}

async function resolveSafeFormalDocumentPath(projectRoot: string, relPath: string): Promise<string> {
  if (!isFormalDocumentPath(relPath)) {
    throw new Error(`只能访问项目内正式文档路径：${relPath}`);
  }
  const lexical = safeResolveProjectPath(projectRoot, relPath);
  if (!lexical.ok) {
    throw new Error(lexical.reason);
  }
  const realRoot = await realpath(projectRoot);
  const segments = relPath.split("/").filter((part) => part.length > 0);
  let cursor = realRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const segmentStat = await lstat(cursor);
    if (segmentStat.isSymbolicLink()) {
      throw new Error(`拒绝访问包含符号链接的正式文档路径：${relPath}`);
    }
  }
  const realTarget = await realpath(cursor);
  const relFromRoot = path.relative(realRoot, realTarget);
  if (
    relFromRoot.length === 0 ||
    relFromRoot === ".." ||
    relFromRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromRoot)
  ) {
    throw new Error(`正式文档路径解析后越出项目根目录：${relPath}`);
  }
  const resolvedPosix = relFromRoot.split(path.sep).join("/");
  if (!isFormalDocumentPath(resolvedPosix)) {
    throw new Error(`正式文档解析目标不在允许范围内：${relPath}`);
  }
  const targetStat = await stat(realTarget);
  if (!targetStat.isFile()) {
    throw new Error(`正式文档目标不是常规文件：${relPath}`);
  }
  return realTarget;
}

async function readSafeFormalDocumentContent(projectRoot: string, relPath: string): Promise<string> {
  const realTarget = await resolveSafeFormalDocumentPath(projectRoot, relPath);
  const content = await readFile(realTarget, "utf8");
  if (content.includes("\0")) {
    throw new Error(`正式文档包含二进制空字节，已拒绝读取：${relPath}`);
  }
  return content;
}

const READONLY_GENERATED_SHEETS: ReadonlyMap<string, string> = new Map([
  [SETTING_OVERVIEW_REL_PATH.toLowerCase(), "请修改对应对象文件夹内的 00_<对象名>.md，设定总表会自动重新生成。"],
  [STEP4_PROMPT_SHEET_REL_PATH.toLowerCase(), "请修改对应镜头或分镜文档（或使用提示词工作台修改），图片发片提示词总单会自动重新生成。"],
  [STEP5_PROMPT_SHEET_REL_PATH.toLowerCase(), "请修改对应镜头或分镜文档（或使用提示词工作台修改），视频发片提示词总单会自动重新生成。"],
]);

const checkRecentInputSchema = z
  .object({
    paths: z.array(z.string().min(1)).max(6),
  })
  .strict();

export async function handleProjectRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, pathname, session } = ctx;

  if (pathname === "/api/project/open" || pathname === "/api/project/create") {
    let order = projectSwitchOrders.get(session);
    if (!order) {
      order = { received: 0, latestAccepted: 0, latestAcceptedArrival: 0, latestDesktopSequence: 0, openingTail: Promise.resolve() };
      projectSwitchOrders.set(session, order);
    }
    const requestId = ++order.received;
    const creating = pathname === "/api/project/create";
    const bodyResult = await readParsedJsonBody(req, res);
    if (!bodyResult.ok) return true;
    const parsed = (creating ? createProjectInputSchema : openProjectInputSchema).safeParse(bodyResult.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const desktopHeader = req.headers[PROJECT_SWITCH_ORDER_HEADER];
    const desktopSequence = desktopHeader === undefined ? null : Number(desktopHeader);
    if (
      desktopSequence !== null &&
      (typeof desktopHeader !== "string" || !/^[1-9]\d*$/u.test(desktopHeader) || !Number.isSafeInteger(desktopSequence))
    ) {
      writeInvalidInput(res, "项目操作顺序无效。");
      return true;
    }
    const superseded =
      desktopSequence === null
        ? requestId < order.latestAcceptedArrival
        : desktopSequence <= order.latestDesktopSequence;
    if (superseded) {
      writeJson(res, 200, supersededProjectSwitch);
      return true;
    }
    if (desktopSequence !== null) order.latestDesktopSequence = desktopSequence;
    order.latestAccepted = requestId;
    order.latestAcceptedArrival = Math.max(order.latestAcceptedArrival, requestId);

    let projectPath = parsed.data.path;
    if (creating) {
      try {
        const createData = parsed.data as z.infer<typeof createProjectInputSchema>;
        projectPath = (await createProjectAt(createData)).projectRoot;
      } catch (error: unknown) {
        const folded = foldCreateError(error);
        writeJson(res, 200, {
          ok: false,
          error: {
            code: folded.code,
            message: folded.message,
            ...(folded.hint === undefined ? {} : { hint: folded.hint }),
          },
        });
        return true;
      }
    }
    const takeoverStaleLock =
      !creating && "takeoverStaleLock" in parsed.data && parsed.data.takeoverStaleLock === true;
    const result = await openRequestedProject(
      session,
      order,
      requestId,
      projectPath,
      takeoverStaleLock ? { takeoverStaleLock: true } : undefined,
    );
    const status =
      result.ok === false &&
      (result.error.code === "project-locked-active" || result.error.code === "project-locked-stale")
        ? 409
        : 200;
    writeJson(res, status, result);
    return true;
  }

  if (pathname === "/api/project/check-recent") {
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = checkRecentInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "检查最近项目清单参数不合法，最多一次检查 6 个路径。");
      return true;
    }
    const items = await Promise.all(
      parsed.data.paths.map(async (targetPath) => {
        try {
          const opened = await openProject(targetPath);
          return {
            path: targetPath,
            status: "ok" as const,
            projectName: opened.projectName,
            formatVersion: opened.formatVersion,
            mode: opened.mode,
          };
        } catch (error: unknown) {
          if (error instanceof ProjectOpenError) {
            return {
              path: targetPath,
              status: error.code,
              projectName: path.basename(path.resolve(targetPath)) || null,
              message: error.message,
              ...(error.hint === undefined ? {} : { hint: error.hint }),
            };
          }
          return {
            path: targetPath,
            status: "project-read-failed" as const,
            projectName: path.basename(path.resolve(targetPath)) || null,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    writeJson(res, 200, { ok: true, data: { items } });
    return true;
  }

  if (pathname === "/api/project/overview") {
    writeJson(res, 200, await session.overview());
    return true;
  }

  if (pathname === "/api/project/overview-dashboard") {
    const method = (req.method ?? ctx.method).toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      writeJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: "仅支持 GET 与 HEAD 方法。" } });
      return true;
    }
    writeJson(res, 200, await buildOverviewDashboard(session));
    return true;
  }

  if (pathname === "/api/project/auto-health-check") {
    const method = (req.method ?? ctx.method).toUpperCase();
    if (method !== "POST") {
      writeJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: "仅支持 POST 方法。" } });
      return true;
    }
    writeJson(res, 200, await runAutoHealthCheck(session));
    return true;
  }

  if (pathname.startsWith("/api/project/shots/")) {
    const encoded = pathname.slice("/api/project/shots/".length);
    let shotId: string;
    try {
      shotId = decodeURIComponent(encoded);
    } catch {
      writeInvalidInput(res, "shotId 的 URL 编码无法解码。");
      return true;
    }
    if (shotId.length === 0) {
      writeInvalidInput(res, "shotId 不能为空。");
      return true;
    }
    writeJson(res, 200, await session.shotContext(shotId));
    return true;
  }

  if (pathname === "/api/project/media-status") {
    const shotId = url.searchParams.get("shotId") ?? undefined;
    if (shotId !== undefined && shotId.length === 0) {
      writeInvalidInput(res, "shotId 不能为空。");
      return true;
    }
    writeJson(res, 200, await session.mediaStatus(shotId === undefined ? {} : { shotId }));
    return true;
  }

  if (pathname === "/api/project/recheck") {
    writeJson(res, 200, await session.recheckList());
    return true;
  }

  if (
    pathname === "/api/project/structure" ||
    pathname === "/api/project/structure/draft" ||
    pathname === "/api/project/structure/preview" ||
    STRUCTURE_PREVIEW_PATTERN.test(pathname) ||
    STRUCTURE_RECEIPT_PATTERN.test(pathname)
  ) {
    const source = session.dataSource;
    const editor = session.structureEditor;
    if (source === null || editor === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    try {
      if (pathname === "/api/project/structure") {
        writeJson(res, 200, { ok: true, data: await readStructureSnapshot(source.snapshot.projectRoot) });
        return true;
      }
      if (pathname === "/api/project/structure/draft") {
        writeJson(res, 200, { ok: true, data: await editor.draft() });
        return true;
      }
      if (pathname === "/api/project/structure/preview") {
        const read = await readParsedJsonBody(req, res);
        if (!read.ok) return true;
        const parsed = structureOperationsSchema.safeParse((read.body as { operations?: unknown } | null)?.operations);
        if (
          !parsed.success ||
          typeof read.body !== "object" ||
          read.body === null ||
          Object.keys(read.body).some((key) => key !== "operations")
        ) {
          writeInvalidInput(res, "结构编辑预览需要合法的 operations，且不能包含额外字段。");
          return true;
        }
        writeJson(res, 200, { ok: true, data: await editor.prepare(parsed.data) });
        return true;
      }
      const previewMatch = pathname.match(STRUCTURE_PREVIEW_PATTERN);
      if (previewMatch !== null) {
        const preview = editor.preview(previewMatch[1]!);
        if (preview === null) {
          writeJson(res, 200, { ok: false, error: { code: "preview-expired", message: "预览已失效，请重新预览并确认。" } });
          return true;
        }
        if (previewMatch[2] === "apply") {
          if (session.writeMode === "readonly") {
            writeReadonlyBlocked(res);
            return true;
          }
          const read = await readParsedJsonBody(req, res);
          if (!read.ok) return true;
          const parsed = structureApplyInputSchema.omit({ previewId: true }).safeParse(read.body);
          if (!parsed.success) {
            writeInvalidInput(res, "确认指纹或确认范围不合法。");
            return true;
          }
          const receipt = await editor.apply({ previewId: preview.id, ...parsed.data });
          if (receipt.files.some((file) => file.status === "written")) {
            await session.refreshProject();
            await session.tasks?.pauseStaleBatchTasks?.("项目结构已应用变更，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
          }
          writeJson(res, 200, { ok: true, data: receipt });
          return true;
        }
        const detail =
          previewMatch[2] === "impact"
            ? preview.impact
            : previewMatch[2] === "deletion"
              ? preview.deletion
              : preview;
        writeJson(res, 200, { ok: true, data: detail });
        return true;
      }
      const receiptMatch = pathname.match(STRUCTURE_RECEIPT_PATTERN);
      if (receiptMatch !== null) {
        if (receiptMatch[2] === "restore") {
          if (session.writeMode === "readonly") {
            writeReadonlyBlocked(res);
            return true;
          }
          const read = await readParsedJsonBody(req, res);
          if (!read.ok) return true;
          const parsed = structureApplyInputSchema.omit({ previewId: true }).safeParse(read.body);
          if (!parsed.success) {
            writeInvalidInput(res, "恢复指纹或确认范围不合法。");
            return true;
          }
          const receipt = await editor.restore({ receiptId: receiptMatch[1]!, ...parsed.data });
          if (receipt.restore?.files.some((file) => file.status === "restored")) {
            await session.refreshProject();
            await session.tasks?.pauseStaleBatchTasks?.("项目结构已恢复，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
          }
          writeJson(res, 200, { ok: true, data: receipt });
          return true;
        }
        writeJson(res, 200, { ok: true, data: await editor.receipt(receiptMatch[1]!) });
        return true;
      }
    } catch (error) {
      writeJson(res, 200, {
        ok: false,
        error: { code: "structure-edit-failed", message: error instanceof Error ? error.message : String(error) },
      });
      return true;
    }
  }

  if (pathname === "/api/project/refresh") {
    if ((await readEmptyJsonObjectBody(req, res, "/api/project/refresh")) === false) return true;
    writeJson(res, 200, await session.refreshProject());
    return true;
  }

  if (pathname === "/api/project/documents") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const parsed = projectStepSchema.safeParse(url.searchParams.get("step"));
    if (!parsed.success) {
      writeInvalidInput(res, "step 必须是已知项目步骤。");
      return true;
    }
    writeJson(res, 200, {
      ok: true,
      data:
        parsed.data === "planning"
          ? await readPlanningWorkspaceDocuments(source.snapshot)
          : await readProjectDocuments(source.snapshot, parsed.data),
    });
    return true;
  }

  if (pathname === "/api/project/document-content") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const relPath = url.searchParams.get("relPath") ?? "";
    if (!isFormalDocumentPath(relPath)) {
      writeInvalidInput(res, "只能读取项目内正式文档。");
      return true;
    }
    try {
      await resolveSafeFormalDocumentPath(source.snapshot.projectRoot, relPath);
      const doc = await readExplicitProjectDocument(source.snapshot, relPath);
      if (doc === null) {
        throw new Error("正式文档不存在或无法通过安全校验。");
      }
      writeJson(res, 200, { ok: true, data: { relPath, content: doc.content } });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: { code: "document-read-failed", message: error instanceof Error ? error.message : String(error) },
      });
    }
    return true;
  }

  if (pathname === "/api/project/settings/propose") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const body = await readParsedJsonBody(req, res);
    if (!body.ok) return true;
    const schema = z
      .object({
        userMessage: z.string().default(""),
        targets: z
          .array(
            z.object({
              relPath: z.string().min(1),
              oldText: z.string().min(1),
              newText: z.string(),
              reason: z.string().default("Step 2 设定字段修改"),
              occurrence: z.number().int().nonnegative().optional(),
            }),
          )
          .min(1),
      })
      .strict();
    const parsed = schema.safeParse(body.body);
    if (!parsed.success) {
      writeInvalidInput(res, "设定写回提案参数不合法。");
      return true;
    }
    for (const candidate of parsed.data.targets) {
      const normalizedRel = path.posix
        .normalize(candidate.relPath.replace(/\\/gu, "/").trim())
        .replace(/^\.\/+/u, "")
        .replace(/\/+$/u, "");
      const redirectHint = READONLY_GENERATED_SHEETS.get(normalizedRel.toLowerCase());
      if (redirectHint !== undefined) {
        writeJson(res, 400, {
          ok: false,
          error: {
            code: "readonly-generated-sheet",
            message: `${normalizedRel} 为系统自动生成的只读总表，不允许直接提出修改提案。${redirectHint}`,
          },
        });
        return true;
      }
    }
    try {
      const root = source.snapshot.projectRoot;
      const store = session.proposalStore ?? createFileProposalStore(root);
      const targets = [];
      for (const candidate of parsed.data.targets) {
        const content = await readSafeFormalDocumentContent(root, candidate.relPath);
        let anchorText = candidate.oldText;
        let replacement = candidate.newText;
        if (candidate.occurrence !== undefined) {
          let position = -1;
          for (let index = 0; index <= candidate.occurrence; index += 1) {
            position = content.indexOf(candidate.oldText, position + 1);
            if (position < 0) throw new Error(`${candidate.relPath} 中找不到第 ${candidate.occurrence + 1} 处引用 ${candidate.oldText}`);
          }
          const lineStart = position === 0 ? 0 : content.lastIndexOf("\n", position - 1) + 1;
          const lineEnd = content.indexOf("\n", position + candidate.oldText.length);
          anchorText = content.slice(lineStart, lineEnd < 0 ? content.length : lineEnd);
          const relPos = position - lineStart;
          replacement = anchorText.slice(0, relPos) + candidate.newText + anchorText.slice(relPos + candidate.oldText.length);
        }
        const first = content.indexOf(anchorText);
        if (first < 0 || content.indexOf(anchorText, first + 1) >= 0) {
          throw new Error(`锚点未在 ${candidate.relPath} 中唯一命中：${anchorText.slice(0, 80)}`);
        }
        targets.push({
          relPath: candidate.relPath,
          anchor: { oldText: anchorText },
          newText: replacement,
          reason: candidate.reason,
          baselineSha256: createHash("sha256").update(content).digest("hex"),
        });
      }
      const record = await store.save({
        origin: { userMessage: parsed.data.userMessage, agentRestatement: "Step 2 设定逐处修改" },
        targets,
        requirements: { original: [], newGoal: "更新设定正式文档", candidateKeeps: [], conflicts: [] },
      });
      writeJson(res, 200, { ok: true, data: record });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: { code: "setting-propose-failed", message: error instanceof Error ? error.message : String(error) },
      });
    }
    return true;
  }

  if (pathname === "/api/project/config") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const root = source.snapshot.projectRoot;
    if (req.method === "GET" || req.method === "HEAD") {
      try {
        writeJson(res, 200, { ok: true, data: await readProjectConfigView(root) });
      } catch (error: unknown) {
        writeJson(res, 200, {
          ok: false,
          error: {
            code: error instanceof ProjectConfigServiceError ? error.code : "project-config-read-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return true;
    }
    if (req.method !== "PUT") {
      writeJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: "仅支持 GET、HEAD 与 PUT 方法。" } });
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const body = await readParsedJsonBody(req, res);
    if (!body.ok) return true;
    const parsed = projectConfigUpdateSchema.safeParse(body.body);
    if (!parsed.success) {
      writeInvalidInput(
        res,
        `项目配置参数不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`,
      );
      return true;
    }
    try {
      const updated = await updateProjectConfig(root, parsed.data);
      await withProjectWriteLock(root, () => session.refreshProject());
      await session.tasks?.pauseStaleBatchTasks?.("全片项目配置已更新，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
      writeJson(res, 200, { ok: true, data: updated });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: error instanceof ProjectConfigServiceError ? error.code : "project-config-write-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/config/reset-overrides") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const body = await readParsedJsonBody(req, res);
    if (!body.ok) return true;
    const parsed = projectConfigResetOverridesSchema.safeParse(body.body);
    if (!parsed.success) {
      writeInvalidInput(res, "重置范围不合法，应为 image-avoid、video-style、models 或 all。");
      return true;
    }
    try {
      const updated = await resetProjectConfigOverrides(source.snapshot.projectRoot, parsed.data.scope);
      await withProjectWriteLock(source.snapshot.projectRoot, () => session.refreshProject());
      await session.tasks?.pauseStaleBatchTasks?.("已重置单镜局部覆盖并恢复全片默认，待发单任务已暂停等待重新确认")?.catch(() => 0);
      writeJson(res, 200, { ok: true, data: updated });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: error instanceof ProjectConfigServiceError ? error.code : "project-config-reset-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/generation-config") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const root = source.snapshot.projectRoot;
    if (req.method === "GET" || req.method === "HEAD") {
      try {
        const result = await readProjectConfig(root);
        if (result.issues.length > 0 && result.config === null) {
          writeJson(res, 200, {
            ok: false,
            error: { code: "project-config-invalid", message: result.issues.map((issue) => issue.message).join("；") },
          });
          return true;
        }
        writeJson(res, 200, {
          ok: true,
          data: {
            model: result.config?.libtv?.image_model ?? null,
            settings: result.config?.libtv?.image_settings ?? {},
            targets: result.config?.libtv?.targets ?? {},
          },
        });
      } catch (error: unknown) {
        writeJson(res, 200, {
          ok: false,
          error: { code: "project-config-read-failed", message: error instanceof Error ? error.message : String(error) },
        });
      }
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const inputSchema = z
      .object({
        targetId: z.string().min(1),
        model: z.string().min(1).nullable(),
        settings: z.record(z.string(), z.unknown()).optional(),
      })
      .strict();
    const body = await readParsedJsonBody(req, res);
    if (!body.ok) return true;
    const parsed = inputSchema.safeParse(body.body);
    if (!parsed.success) {
      writeInvalidInput(res, "生成目标覆盖参数不合法。");
      return true;
    }
    if (!(await knownSettingTarget(root, parsed.data.targetId))) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: "setting-target-not-found",
          message: `找不到设定目标 ${parsed.data.targetId}；目标必须来自正式设定文档的稳定 ID。`,
        },
      });
      return true;
    }
    if (parsed.data.model !== null && parsed.data.settings !== undefined) {
      const checked = validateImageModelSettings(parsed.data.model, parsed.data.settings);
      if (!checked.valid) {
        writeJson(res, 200, {
          ok: false,
          error: { code: "image-model-settings-invalid", message: checked.reason ?? "模型参数不合法" },
        });
        return true;
      }
    }
    try {
      const result = await withProjectWriteLock(root, async () => {
        const updated = await setLibtvTargetOverride(
          root,
          parsed.data.targetId,
          parsed.data.model === null
            ? null
            : {
                model: parsed.data.model,
                ...(parsed.data.settings !== undefined ? { settings: parsed.data.settings } : {}),
              },
        );
        if (updated.issues.length === 0) {
          await syncBaselineAfterDesktopWrite(root, ["project.config.yaml"]);
        }
        return updated;
      });
      if (result.issues.length > 0) {
        writeJson(res, 200, {
          ok: false,
          error: { code: "project-config-invalid", message: result.issues.map((issue) => issue.message).join("；") },
        });
        return true;
      }
      await session.refreshProject().catch(() => undefined);
      writeJson(res, 200, {
        ok: true,
        data: {
          model: result.config?.libtv?.image_model ?? null,
          settings: result.config?.libtv?.image_settings ?? {},
          targets: result.config?.libtv?.targets ?? {},
        },
      });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: { code: "project-config-write-failed", message: error instanceof Error ? error.message : String(error) },
      });
    }
    return true;
  }

  if (pathname === "/api/project/storyboard") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    try {
      writeJson(res, 200, { ok: true, data: await readStoryboardReview(source.snapshot.projectRoot, source.snapshot) });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: { code: "storyboard-read-failed", message: error instanceof Error ? error.message : String(error) },
      });
    }
    return true;
  }

  if (pathname === "/api/project/storyboard/save") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = storyboardSaveInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    try {
      const result = await saveStoryboard(source.snapshot.projectRoot, source.snapshot, parsed.data);
      if (result.receipt.files.some((file) => file.status === "written")) {
        await session.refreshProject();
        await session.tasks?.pauseStaleBatchTasks?.("分镜表已保存变更，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
      }
      writeJson(res, 200, { ok: true, data: result });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: error instanceof StoryboardEditError ? error.code : "storyboard-save-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/settings/rename-preview") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    try {
      const preview = await previewSettingRename(source.snapshot.projectRoot, read.body);
      writeJson(res, 200, { ok: true, data: preview });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: error instanceof SettingRenameError ? error.code : "rename-preview-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/settings/rename-apply") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    try {
      const receipt = await applySettingRename(source.snapshot.projectRoot, read.body);
      if (receipt.updatedFiles.length > 0) {
        await session.refreshProject();
        await session.tasks?.pauseStaleBatchTasks?.("设定名称已全项目更新，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
      }
      writeJson(res, 200, { ok: true, data: receipt });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: error instanceof SettingRenameError ? error.code : "rename-apply-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/storyboard/resolve-dangling") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    try {
      const result = await resolveDanglingSettingRef(source.snapshot.projectRoot, source.snapshot, read.body);
      await session.refreshProject();
      await session.tasks?.pauseStaleBatchTasks?.("分镜悬空引用已修复，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
      writeJson(res, 200, { ok: true, data: result });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: error instanceof StoryboardEditError ? error.code : "resolve-dangling-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/storyboard/setting-ref") {
    const method = (req.method ?? ctx.method).toUpperCase();
    if (method !== "POST") {
      writeJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: "仅支持 POST 方法。" } });
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = storyboardSettingRefInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `分镜设定引用参数不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    try {
      const result = await updateShotSettingRef(source.snapshot.projectRoot, source.snapshot, parsed.data);
      if (result.updatedFiles.length > 0) {
        await session.refreshProject();
        await session.tasks?.pauseStaleBatchTasks?.("分镜世界设定引用已调整，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
      }
      writeJson(res, 200, { ok: true, data: result });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: error instanceof StoryboardEditError ? error.code : "setting-ref-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/planning/save") {
    const method = (req.method ?? ctx.method).toUpperCase();
    if (method !== "POST") {
      writeJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: "仅支持 POST 方法。" } });
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = planningSaveInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `策划保存参数不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    try {
      const result = await savePlanningDocument(source.snapshot.projectRoot, parsed.data);
      if (result.status === "saved") {
        await session.refreshProject();
        await session.tasks?.pauseStaleBatchTasks?.("策划文档已更新，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
      }
      writeJson(res, 200, { ok: true, data: result });
    } catch (error: unknown) {
      if (error instanceof PlanningServiceError && error.code === "planning-invalid-input") {
        writeInvalidInput(res, error.message);
      } else {
        writeJson(res, 200, {
          ok: false,
          error: {
            code: error instanceof PlanningServiceError ? error.code : "planning-save-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
    return true;
  }

  if (pathname === "/api/project/planning/resolve-conflict") {
    const method = (req.method ?? ctx.method).toUpperCase();
    if (method !== "POST") {
      writeJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: "仅支持 POST 方法。" } });
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = planningResolveConflictInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `冲突处理参数不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    try {
      const result = await resolvePlanningConflict(source.snapshot.projectRoot, parsed.data);
      if (result.strategy !== "keep-disk") {
        await session.refreshProject();
        await session.tasks?.pauseStaleBatchTasks?.("策划文档冲突已合并保存，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
      }
      writeJson(res, 200, { ok: true, data: result });
    } catch (error: unknown) {
      if (error instanceof PlanningServiceError && error.code === "planning-invalid-input") {
        writeInvalidInput(res, error.message);
      } else {
        writeJson(res, 200, {
          ok: false,
          error: {
            code: error instanceof PlanningServiceError ? error.code : "planning-resolve-conflict-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
    return true;
  }

  if (pathname === "/api/project/planning/create") {
    const method = (req.method ?? ctx.method).toUpperCase();
    if (method !== "POST") {
      writeJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: "仅支持 POST 方法。" } });
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = planningCreateInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `新建策划材料参数不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    try {
      const result = await createPlanningItem(source.snapshot.projectRoot, parsed.data);
      await session.refreshProject();
      await session.tasks?.pauseStaleBatchTasks?.("策划材料已新建落盘，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
      writeJson(res, 200, { ok: true, data: result });
    } catch (error: unknown) {
      if (error instanceof PlanningServiceError && error.code === "planning-invalid-input") {
        writeInvalidInput(res, error.message);
      } else {
        writeJson(res, 200, {
          ok: false,
          error: {
            code: error instanceof PlanningServiceError ? error.code : "planning-create-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
    return true;
  }

  if (pathname === "/api/project/planning/research-toggle") {
    const method = (req.method ?? ctx.method).toUpperCase();
    if (method !== "PUT") {
      writeJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: "仅支持 PUT 方法。" } });
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = planningResearchToggleInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "研究阶段开关参数无效。");
      return true;
    }
    try {
      const result = await togglePlanningResearch(source.snapshot.projectRoot, parsed.data);
      await session.refreshProject();
      writeJson(res, 200, { ok: true, data: result });
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: error instanceof PlanningServiceError ? error.code : "planning-research-toggle-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/planning/impact") {
    const method = (req.method ?? ctx.method).toUpperCase();
    if (method !== "POST") {
      writeJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: "仅支持 POST 方法。" } });
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = planningImpactInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `影响分析参数无效：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    try {
      const result = await analyzePlanningImpact(source.snapshot.projectRoot, source.snapshot, parsed.data);
      writeJson(res, 200, { ok: true, data: result });
    } catch (error: unknown) {
      if (error instanceof PlanningServiceError && error.code === "planning-invalid-input") {
        writeInvalidInput(res, error.message);
      } else {
        writeJson(res, 200, {
          ok: false,
          error: {
            code: error instanceof PlanningServiceError ? error.code : "planning-impact-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
    return true;
  }

  if (pathname === "/api/project/external-refs") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const convId = url.searchParams.get("conversationId") ?? undefined;
      const refs = await listExternalRefs(source.snapshot.projectRoot, convId);
      writeJson(res, 200, { ok: true, data: { refs } });
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const schema = z
      .object({
        path: z.string().min(1),
        grant: z.enum(["once", "persistent"]).optional(),
        source: z.enum(["settings", "drag", "selectFiles", "chat-confirm"]).optional(),
        conversationId: z.string().min(1).optional(),
      })
      .strict();
    const parsed = schema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "外部参考入参不合法。");
      return true;
    }
    try {
      const ref = await authorizeExternalRef({
        projectRoot: source.snapshot.projectRoot,
        targetPath: parsed.data.path,
        grant: parsed.data.grant ?? "persistent",
        source: parsed.data.source ?? "settings",
        ...(parsed.data.conversationId ? { conversationId: parsed.data.conversationId } : {}),
      });
      writeJson(res, 200, { ok: true, data: { ref } });
    } catch (err) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: err instanceof ExternalRefError ? err.code : "external-ref-failed",
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/external-refs/relink") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = z.object({ id: z.string().min(1), newPath: z.string().min(1) }).strict().safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "重连外部路径需要 id 与 newPath。");
      return true;
    }
    try {
      const ref = await relinkExternalRef(source.snapshot.projectRoot, parsed.data.id, parsed.data.newPath);
      writeJson(res, 200, { ok: true, data: { ref } });
    } catch (err) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: err instanceof ExternalRefError ? err.code : "external-ref-failed",
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  if (pathname === "/api/project/external-refs/remove") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = z.object({ id: z.string().min(1), conversationId: z.string().min(1).optional() }).strict().safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "移除外部参考需要有效的 id。");
      return true;
    }
    const removed = await removeExternalRef(source.snapshot.projectRoot, parsed.data.id, parsed.data.conversationId);
    writeJson(res, 200, { ok: true, data: { id: parsed.data.id, removed } });
    return true;
  }

  return false;
}
