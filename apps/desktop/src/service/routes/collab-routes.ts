// 桌面端「外部 AI 协作」HTTP 路由：
// - GET  /api/project/collab/status     （只读，允许 readonly 模式）
// - POST /api/project/collab/sync-ides  （受写锁保护，strict schema，readonly 拦截返回 HTTP 200 write-mode-readonly）
// - GET  /api/project/collab/handoff    （只读，允许 readonly 模式，严格枚举 target 与安全边界校验）
import { z } from "zod";
import { SUPPORTED_IDES } from "ai-video-workflow/lib/constants";
import type { Ide } from "ai-video-workflow/lib/types";

import {
  COLLAB_HANDOFF_TARGETS,
  buildStepHandoffPrompt,
  getCollabStatus,
  syncCollabIdes,
  type CollabHandoffTarget,
} from "../project/collab-service.js";
import {
  readParsedJsonBody,
  writeInvalidInput,
  writeJson,
  writeReadonlyBlocked,
  type RouteContext,
} from "./types.js";

const ALLOWED_HANDOFF_QUERY_KEYS = new Set(["target", "shotId", "relPath"]);

const collabHandoffTargetSchema = z.enum(COLLAB_HANDOFF_TARGETS);

const collabSyncIdesInputSchema = z
  .object({
    ides: z.array(z.enum(SUPPORTED_IDES as [Ide, ...Ide[]])).min(1, "ides 至少需要选择 1 个宿主 IDE"),
    primaryIde: z.enum(SUPPORTED_IDES as [Ide, ...Ide[]]).optional(),
  })
  .strict();

export function collabMethods(pathname: string): readonly string[] | undefined {
  if (pathname === "/api/project/collab/status") return ["GET", "HEAD"];
  if (pathname === "/api/project/collab/sync-ides") return ["POST"];
  if (pathname === "/api/project/collab/handoff") return ["GET", "HEAD"];
  return undefined;
}

export async function handleCollabRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, pathname, session } = ctx;

  if (pathname === "/api/project/collab/status") {
    const result = await getCollabStatus(session);
    writeJson(res, 200, result);
    return true;
  }

  if (pathname === "/api/project/collab/sync-ides") {
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const body = await readParsedJsonBody(req, res);
    if (!body.ok) return true;
    const parsed = collabSyncIdesInputSchema.safeParse(body.body);
    if (!parsed.success) {
      writeInvalidInput(
        res,
        `同步 IDE 参数不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`,
      );
      return true;
    }
    const result = await syncCollabIdes(session, {
      ides: parsed.data.ides,
      ...(parsed.data.primaryIde !== undefined ? { primaryIde: parsed.data.primaryIde } : {}),
    });
    const status = !result.ok && result.error.code === "invalid-input" ? 400 : 200;
    writeJson(res, status, result);
    return true;
  }

  if (pathname === "/api/project/collab/handoff") {
    for (const key of url.searchParams.keys()) {
      if (!ALLOWED_HANDOFF_QUERY_KEYS.has(key)) {
        writeInvalidInput(res, `不支持的查询参数：${key}`);
        return true;
      }
    }
    const rawTarget = url.searchParams.get("target");
    if (rawTarget === null || rawTarget.trim().length === 0) {
      writeInvalidInput(res, `缺少必填查询参数 target（可选值：${COLLAB_HANDOFF_TARGETS.join(", ")}）。`);
      return true;
    }
    const parsedTarget = collabHandoffTargetSchema.safeParse(rawTarget.trim());
    if (!parsedTarget.success) {
      writeInvalidInput(
        res,
        `非法的 target 值「${rawTarget}」（可选值：${COLLAB_HANDOFF_TARGETS.join(", ")}）。`,
      );
      return true;
    }

    const rawShotId = url.searchParams.get("shotId");
    const rawRelPath = url.searchParams.get("relPath");
    if (rawShotId !== null && rawShotId.trim().length === 0) {
      writeInvalidInput(res, "shotId 不能为空白字符串。");
      return true;
    }
    if (rawRelPath !== null && rawRelPath.trim().length === 0) {
      writeInvalidInput(res, "relPath 不能为空白字符串。");
      return true;
    }

    const result = await buildStepHandoffPrompt(session, {
      target: parsedTarget.data as CollabHandoffTarget,
      ...(rawShotId !== null ? { shotId: rawShotId.trim() } : {}),
      ...(rawRelPath !== null ? { relPath: rawRelPath.trim() } : {}),
    });
    const status = !result.ok && result.error.code === "invalid-input" ? 400 : 200;
    writeJson(res, status, result);
    return true;
  }

  return false;
}
