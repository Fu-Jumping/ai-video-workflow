// Step 4 关键帧提示词与 Step 5 视频提示词专属工作台 HTTP 路由。
// 仅在 main.ts 挂载 promptMethods 与 handlePromptRoutes，只读模式严禁写入，写入前自动备份并暂停过期队列。
import { notOpenError } from "../project/session.js";
import {
  CascadeEngineError,
  referenceSlotSchema,
  syncShotReferenceOrder,
} from "../project/cascade-engine.js";
import {
  acknowledgeRecheck,
  acknowledgeRecheckInputSchema,
} from "../project/recheck.js";
import {
  addStep4Keyframe,
  deleteStep4Keyframe,
  getModelCatalogPayload,
  previewStep4Prompt,
  previewStep5Prompt,
  promoteCandidateAsset,
  promptConflictResolveInputSchema,
  promptPromoteCandidateInputSchema,
  PromptWorkspaceError,
  readStep4Workspace,
  readStep5Workspace,
  resetShotOverrideInputSchema,
  resetShotPromptOverride,
  resolveStep4Conflict,
  resolveStep5Conflict,
  saveStep4Prompt,
  saveStep5Prompt,
  step4KeyframeAddInputSchema,
  step4KeyframeDeleteInputSchema,
  step4PreviewInputSchema,
  step4SaveInputSchema,
  step4ToggleShotKeyframesInputSchema,
  step5PreviewInputSchema,
  step5SaveInputSchema,
  syncAutoPromptFiles,
  toggleShotKeyframes,
} from "../project/prompt-workspace.js";
import {
  addStep2SettingVariant,
  createStep2SettingEntity,
  deleteStep2SettingVariant,
  readStep2SettingsWorkspace,
  saveStep2SettingEntity,
  settingEntityCreateInputSchema,
  SettingEntityError,
  settingEntitySaveInputSchema,
  settingVariantAddInputSchema,
  settingVariantDeleteInputSchema,
} from "../project/setting-entities-service.js";
import { SettingRenameError } from "../project/setting-rename.js";
import { CorruptReferencesIndexError } from "../references/library.js";
import {
  readParsedJsonBody,
  writeInvalidInput,
  writeJson,
  writeReadonlyBlocked,
  type RouteContext,
} from "./types.js";
import { z } from "zod";

const EXACT_PROMPT_METHODS: Readonly<Record<string, readonly string[]>> = {
  "/api/project/prompts/step4": ["GET", "HEAD"],
  "/api/project/prompts/step5": ["GET", "HEAD"],
  "/api/project/prompts/model-catalog": ["GET", "HEAD"],
  "/api/project/prompts/step4/preview": ["POST"],
  "/api/project/prompts/step5/preview": ["POST"],
  "/api/project/prompts/step4/save": ["POST"],
  "/api/project/prompts/step5/save": ["POST"],
  "/api/project/prompts/step4/sync-auto": ["POST"],
  "/api/project/prompts/step5/sync-auto": ["POST"],
  "/api/project/prompts/sync-reference-order": ["POST"],
  "/api/project/prompts/reset-shot-override": ["POST"],
  "/api/project/recheck/acknowledge": ["POST"],
  "/api/project/prompts/step4/keyframes/add": ["POST"],
  "/api/project/prompts/step4/keyframes/delete": ["POST"],
  "/api/project/prompts/step4/keyframes/toggle-shot": ["POST"],
  "/api/project/prompts/step4/resolve-conflict": ["POST"],
  "/api/project/prompts/step5/resolve-conflict": ["POST"],
  "/api/project/prompts/promote-candidate": ["POST"],
  "/api/project/settings-entities": ["GET", "HEAD"],
  "/api/project/settings-entities/create": ["POST"],
  "/api/project/settings-entities/save": ["POST"],
  "/api/project/settings-entities/variant/add": ["POST"],
  "/api/project/settings-entities/variant/delete": ["POST"],
};

const syncAutoInputSchema = z.object({ shotId: z.string().min(1).max(120).optional() }).strict();
const syncReferenceOrderInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    sourceStep: z.enum(["step4", "step5"]),
    referenceOrder: z.array(referenceSlotSchema).max(20),
    keyframeId: z.string().regex(/^keyframe-0[1-4]$/u).optional(),
  })
  .strict();

export function promptMethods(pathname: string): readonly string[] | undefined {
  return EXACT_PROMPT_METHODS[pathname];
}

function handlePromptError(ctx: RouteContext, error: unknown): void {
  if (error instanceof PromptWorkspaceError || error instanceof CascadeEngineError) {
    writeJson(ctx.res, error.httpStatus, {
      ok: false,
      error: { code: error.code, message: error.message },
    });
    return;
  }
  if (error instanceof SettingEntityError) {
    writeJson(ctx.res, error.httpStatus, {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
    return;
  }
  if (error instanceof CorruptReferencesIndexError) {
    writeJson(ctx.res, 409, {
      ok: false,
      error: { code: error.code, message: error.message },
    });
    return;
  }
  if (error instanceof SettingRenameError) {
    writeJson(ctx.res, 400, {
      ok: false,
      error: { code: error.code, message: error.message },
    });
    return;
  }
  writeJson(ctx.res, 200, {
    ok: false,
    error: {
      code: "prompt-workspace-failed",
      message: error instanceof Error ? error.message : String(error),
    },
  });
}

async function notifyStaleTasksAndRefresh(
  ctx: RouteContext,
  reason: string,
  activeSource: NonNullable<RouteContext["session"]["dataSource"]>,
  activeTasks: RouteContext["session"]["tasks"],
): Promise<void> {
  if (ctx.session.dataSource !== activeSource || ctx.session.tasks !== activeTasks) return;
  await ctx.session.refreshProject();
  if (ctx.session.dataSource !== activeSource || ctx.session.tasks !== activeTasks) return;
  await activeTasks?.pauseStaleBatchTasks?.(reason)?.catch(() => 0);
}

export async function handlePromptRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, pathname, session } = ctx;
  const allowedMethods = promptMethods(pathname);
  if (allowedMethods === undefined) return false;
  if (req.method !== undefined && !allowedMethods.includes(req.method)) {
    res.setHeader("Allow", allowedMethods.join(", "));
    writeJson(res, 405, {
      ok: false,
      error: { code: "method-not-allowed", message: `接口 ${pathname} 仅支持 ${allowedMethods.join(", ")}。` },
    });
    return true;
  }

  if (pathname === "/api/project/prompts/model-catalog") {
    writeJson(res, 200, { ok: true, data: getModelCatalogPayload() });
    return true;
  }

  const source = session.dataSource;
  if (source === null) {
    writeJson(res, 200, notOpenError());
    return true;
  }
  const activeTasks = session.tasks;
  const projectRoot = source.snapshot.projectRoot;

  try {
    if (pathname === "/api/project/prompts/step4") {
      const data = await readStep4Workspace(projectRoot);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step5") {
      const data = await readStep5Workspace(projectRoot);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/settings-entities") {
      const data = await readStep2SettingsWorkspace(projectRoot, source.snapshot);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step4/preview") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = step4PreviewInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `Step 4 预览参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await previewStep4Prompt(projectRoot, parsed.data);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step5/preview") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = step5PreviewInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `Step 5 预览参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await previewStep5Prompt(projectRoot, parsed.data);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    // 所有写入类路径必须受只读保护门禁拦截
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }

    if (pathname === "/api/project/prompts/step4/save") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = step4SaveInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `Step 4 保存参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await saveStep4Prompt(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "第 4 步关键帧提示词已更新，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step5/save") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = step5SaveInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `Step 5 保存参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await saveStep5Prompt(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "第 5 步视频提示词已更新，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step4/sync-auto" || pathname === "/api/project/prompts/step5/sync-auto") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = syncAutoInputSchema.safeParse(read.body ?? {});
      if (!parsed.success) {
        writeInvalidInput(res, "自动同步参数不合法。");
        return true;
      }
      const step = pathname.endsWith("step4/sync-auto") ? "step4" : "step5";
      const data = await syncAutoPromptFiles(projectRoot, step, parsed.data.shotId);
      if (data.updatedRelPaths.length > 0) {
        await notifyStaleTasksAndRefresh(ctx, "提示词自动同步已完成，待发单任务已暂停等待重新确认", source, activeTasks);
      }
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step4/keyframes/add") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = step4KeyframeAddInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `新增关键帧参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await addStep4Keyframe(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "单镜关键帧已新增并同步分镜底稿，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step4/keyframes/delete") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = step4KeyframeDeleteInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `删除关键帧参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await deleteStep4Keyframe(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "单镜关键帧已删除并同步分镜底稿，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step4/keyframes/toggle-shot") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = step4ToggleShotKeyframesInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `切换单镜关键帧状态参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await toggleShotKeyframes(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(
        ctx,
        parsed.data.action === "skip"
          ? "已跳过本镜关键帧并同步分镜底稿，待发单任务已暂停等待重新确认"
          : "已启用本镜关键帧并同步分镜底稿，待发单任务已暂停等待重新确认",
        source,
        activeTasks,
      );
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step4/resolve-conflict") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = promptConflictResolveInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `冲突处理参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await resolveStep4Conflict(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "第 4 步关键帧冲突已解决并落盘，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/step5/resolve-conflict") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = promptConflictResolveInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `冲突处理参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await resolveStep5Conflict(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "第 5 步视频提示词冲突已解决并落盘，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/promote-candidate") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = promptPromoteCandidateInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `候选晋升参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await promoteCandidateAsset(projectRoot, parsed.data);
      if (session.dataSource === source) {
        await session.refreshProject();
      }
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/recheck/acknowledge") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = acknowledgeRecheckInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `确认仍用消标参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await acknowledgeRecheck(projectRoot, parsed.data);
      if (session.dataSource === source) {
        await session.refreshProject();
      }
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/sync-reference-order") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = syncReferenceOrderInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `参考图顺序同步参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await syncShotReferenceOrder(
        projectRoot,
        parsed.data.shotId,
        parsed.data.sourceStep,
        parsed.data.referenceOrder,
        parsed.data.keyframeId,
      );
      await notifyStaleTasksAndRefresh(ctx, `镜头 ${parsed.data.shotId} 参考图顺序已跨步同步，待发单任务已暂停等待重新确认`, source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/prompts/reset-shot-override") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = resetShotOverrideInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `恢复全片默认参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await resetShotPromptOverride(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, `镜头 ${parsed.data.shotId} 已恢复全片默认配置，待发单任务已暂停等待重新确认`, source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/settings-entities/create") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = settingEntityCreateInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `新建设定参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await createStep2SettingEntity(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "第 2 步新增设定实体已落盘，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/settings-entities/save") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = settingEntitySaveInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `保存设定参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await saveStep2SettingEntity(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "第 2 步设定字段已更新，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/settings-entities/variant/add") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = settingVariantAddInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `新增状态或角度参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await addStep2SettingVariant(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "第 2 步状态或角度子项已新增，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === "/api/project/settings-entities/variant/delete") {
      const read = await readParsedJsonBody(req, res);
      if (!read.ok) return true;
      const parsed = settingVariantDeleteInputSchema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, `删除状态或角度参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
        return true;
      }
      const data = await deleteStep2SettingVariant(projectRoot, parsed.data);
      await notifyStaleTasksAndRefresh(ctx, "第 2 步状态或角度子项已删除，待发单任务已暂停等待重新确认", source, activeTasks);
      writeJson(res, 200, { ok: true, data });
      return true;
    }
  } catch (error) {
    handlePromptError(ctx, error);
    return true;
  }

  return false;
}
