import type { ServerResponse } from "node:http";
import { z } from "zod";
import {
  applyExternalBatchPeekHighlights,
  applyPartialExternalReview,
  dismissExternalReviewItems,
  externalReviewErrorHttpStatus,
  keepExternalReviewItems,
  listExternalReviewQueue,
  listRevisionAnnotations,
  revertExternalReviewItems,
  setRevisionAnnotationStatus,
  writeRevisionAnnotation,
} from "../project/external-review-service.js";
import { peekReviewTarget, rebaseProposal } from "../project/review-peek-rebase.js";
import {
  notOpenError,
  proposalApplyInputSchema,
  proposalCommentInputSchema,
  proposalConfirmInputSchema,
} from "../project/session.js";
import {
  PROPOSAL_APPLY_PATTERN,
  PROPOSAL_COMMENTS_PATTERN,
  PROPOSAL_CONFIRM_PATTERN,
  PROPOSAL_ITEM_PATTERN,
  PROPOSAL_ITERATE_PATTERN,
  PROPOSAL_REBASE_PATTERN,
  PROPOSAL_REJECT_PATTERN,
  PROPOSAL_ROLLBACK_PATTERN,
  readEmptyJsonObjectBody,
  readParsedJsonBody,
  writeInvalidInput,
  writeJson,
  writeReadonlyBlocked,
  type RouteContext,
} from "./types.js";

const externalReviewSelectionSchema = z
  .object({
    batchId: z.string().optional(),
    relPaths: z.array(z.string().min(1)).min(1, "relPaths 至少包含一项"),
  })
  .strict();

const externalReviewPartialSchema = z
  .object({
    batchId: z.string().min(1, "batchId 不能为空"),
    relPath: z.string().min(1, "relPath 不能为空"),
    keepFieldKeys: z.array(z.string().min(1)),
    revertFieldKeys: z.array(z.string().min(1)),
    expectedBaselineSha256: z.string().nullable().optional(),
    expectedDiskSha256: z.string().nullable().optional(),
  })
  .strict();

const externalReviewDismissSchema = z
  .object({
    batchId: z.string().min(1, "batchId 不能为空"),
    relPaths: z.array(z.string().min(1)).min(1, "relPaths 至少包含一项").optional(),
    reason: z.string().max(500, "reason 不能超过 500 字符").optional(),
  })
  .strict();

const externalReviewAnnotateSchema = z
  .object({
    batchId: z.string().min(1).optional(),
    batchTitle: z.string().optional(),
    relPath: z.string().min(1, "relPath 不能为空"),
    fieldKey: z.string().optional(),
    fieldLabel: z.string().optional(),
    originalExcerpt: z.string().optional(),
    instruction: z.string().trim().min(1, "instruction 不能为空"),
  })
  .strict();

const externalReviewAnnotationStatusSchema = z
  .object({
    annotationId: z.string().trim().min(1, "annotationId 不能为空"),
    status: z.enum(["open", "resolved"]),
    note: z.string().max(500, "note 不能超过 500 字符").optional(),
  })
  .strict();

function decodeSafePathParam(res: ServerResponse, matched: string | undefined, label = "提案 id"): string | null {
  try {
    return decodeURIComponent(matched ?? "");
  } catch {
    writeInvalidInput(res, `${label} 的 URL 编码无法解码。`);
    return null;
  }
}

export function reviewMethods(pathname: string): readonly string[] | undefined {
  if (pathname === "/api/review/queue") return ["GET", "HEAD"];
  if (pathname === "/api/review/peek") return ["GET", "HEAD"];
  if (pathname === "/api/review/external/queue") return ["GET", "HEAD"];
  if (pathname === "/api/review/external/keep") return ["POST"];
  if (pathname === "/api/review/external/revert") return ["POST"];
  if (pathname === "/api/review/external/partial") return ["POST"];
  if (pathname === "/api/review/external/dismiss") return ["POST"];
  if (pathname === "/api/review/external/annotate") return ["POST"];
  if (pathname === "/api/review/external/annotations") return ["GET", "HEAD"];
  if (pathname === "/api/review/external/annotations/status") return ["POST"];
  if (pathname === "/api/proposals") return ["GET", "HEAD"];
  if (PROPOSAL_ITEM_PATTERN.test(pathname)) return ["GET", "HEAD"];
  if (
    PROPOSAL_REJECT_PATTERN.test(pathname) ||
    PROPOSAL_CONFIRM_PATTERN.test(pathname) ||
    PROPOSAL_APPLY_PATTERN.test(pathname) ||
    PROPOSAL_ROLLBACK_PATTERN.test(pathname) ||
    PROPOSAL_COMMENTS_PATTERN.test(pathname) ||
    PROPOSAL_ITERATE_PATTERN.test(pathname) ||
    PROPOSAL_REBASE_PATTERN.test(pathname)
  ) {
    return ["POST"];
  }
  return undefined;
}

export async function handleReviewRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, pathname, session } = ctx;

  if (pathname === "/api/review/queue") {
    writeJson(res, 200, await session.reviewQueue());
    return true;
  }

  if (pathname === "/api/review/peek") {
    const target = url.searchParams.get("target") ?? undefined;
    const proposalId = url.searchParams.get("proposalId") ?? undefined;
    const batchId = url.searchParams.get("batchId") ?? undefined;
    const source = session.dataSource;
    if (
      source !== null &&
      (Boolean(batchId) ||
        (target !== undefined &&
          (target.startsWith("shot:") || target.startsWith("scene:") || target.startsWith("group:"))))
    ) {
      await source.rebuild().catch(() => undefined);
    }
    const peekRes = await peekReviewTarget(session, {
      ...(target !== undefined ? { target } : {}),
      ...(proposalId !== undefined ? { proposalId } : {}),
    });
    if (peekRes.ok && batchId) {
      writeJson(res, 200, { ok: true, data: await applyExternalBatchPeekHighlights(session, batchId, peekRes.data) });
      return true;
    }
    writeJson(res, 200, peekRes);
    return true;
  }

  if (pathname === "/api/review/external/queue") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    await source.rebuild().catch(() => undefined);
    writeJson(res, 200, { ok: true, data: await listExternalReviewQueue(source.snapshot.projectRoot) });
    return true;
  }

  if (pathname === "/api/review/external/keep") {
    if (session.dataSource === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = externalReviewSelectionSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const keepResult = await keepExternalReviewItems(session.dataSource.snapshot.projectRoot, {
      batchId: parsed.data.batchId ?? "",
      relPaths: parsed.data.relPaths,
    });
    if (keepResult.ok) {
      await session.refreshProject().catch(() => undefined);
    }
    writeJson(
      res,
      keepResult.ok ? 200 : externalReviewErrorHttpStatus(keepResult.error.code),
      keepResult,
    );
    return true;
  }

  if (pathname === "/api/review/external/revert") {
    if (session.dataSource === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = externalReviewSelectionSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const revertResult = await revertExternalReviewItems(session, {
      batchId: parsed.data.batchId ?? "",
      relPaths: parsed.data.relPaths,
    });
    writeJson(
      res,
      revertResult.ok ? 200 : externalReviewErrorHttpStatus(revertResult.error.code),
      revertResult,
    );
    return true;
  }

  if (pathname === "/api/review/external/partial") {
    if (session.dataSource === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = externalReviewPartialSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const partialResult = await applyPartialExternalReview(session, {
      batchId: parsed.data.batchId,
      relPath: parsed.data.relPath,
      keepFieldKeys: parsed.data.keepFieldKeys,
      revertFieldKeys: parsed.data.revertFieldKeys,
      ...(parsed.data.expectedBaselineSha256 !== undefined
        ? { expectedBaselineSha256: parsed.data.expectedBaselineSha256 }
        : {}),
      ...(parsed.data.expectedDiskSha256 !== undefined
        ? { expectedDiskSha256: parsed.data.expectedDiskSha256 }
        : {}),
    });
    writeJson(
      res,
      partialResult.ok ? 200 : externalReviewErrorHttpStatus(partialResult.error.code),
      partialResult,
    );
    return true;
  }

  if (pathname === "/api/review/external/dismiss") {
    if (session.dataSource === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = externalReviewDismissSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const dismissResult = await dismissExternalReviewItems(session, {
      batchId: parsed.data.batchId,
      ...(parsed.data.relPaths !== undefined ? { relPaths: parsed.data.relPaths } : {}),
      ...(parsed.data.reason !== undefined ? { reason: parsed.data.reason } : {}),
    });
    writeJson(
      res,
      dismissResult.ok ? 200 : externalReviewErrorHttpStatus(dismissResult.error.code),
      dismissResult,
    );
    return true;
  }

  if (pathname === "/api/review/external/annotate") {
    if (session.dataSource === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = externalReviewAnnotateSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    writeJson(
      res,
      200,
      await writeRevisionAnnotation(session.dataSource.snapshot.projectRoot, {
        ...(parsed.data.batchId !== undefined ? { batchId: parsed.data.batchId } : {}),
        ...(parsed.data.batchTitle !== undefined ? { batchTitle: parsed.data.batchTitle } : {}),
        relPath: parsed.data.relPath,
        ...(parsed.data.fieldKey !== undefined ? { fieldKey: parsed.data.fieldKey } : {}),
        ...(parsed.data.fieldLabel !== undefined ? { fieldLabel: parsed.data.fieldLabel } : {}),
        ...(parsed.data.originalExcerpt !== undefined ? { originalExcerpt: parsed.data.originalExcerpt } : {}),
        instruction: parsed.data.instruction,
      }),
    );
    return true;
  }

  if (pathname === "/api/review/external/annotations") {
    if (session.dataSource === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const rawIncludeResolved = url.searchParams.get("includeResolved");
    const includeResolved = rawIncludeResolved === "1" || rawIncludeResolved === "true";
    writeJson(
      res,
      200,
      await listRevisionAnnotations(session.dataSource.snapshot.projectRoot, { includeResolved }),
    );
    return true;
  }

  if (pathname === "/api/review/external/annotations/status") {
    if (session.dataSource === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = externalReviewAnnotationStatusSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    writeJson(
      res,
      200,
      await setRevisionAnnotationStatus(session.dataSource.snapshot.projectRoot, {
        annotationId: parsed.data.annotationId,
        status: parsed.data.status,
        ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
      }),
    );
    return true;
  }

  if (pathname === "/api/proposals") {
    const store = session.proposalStore;
    if (store === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const statusParam = url.searchParams.get("status") ?? "pending";
    if (statusParam !== "pending" && statusParam !== "handled") {
      writeInvalidInput(res, "status 查询参数只支持 pending 或 handled。");
      return true;
    }
    const records = statusParam === "pending" ? await store.listPending() : await store.listHandled();
    writeJson(res, 200, {
      ok: true,
      data: {
        proposals: records.map((record) => ({
          id: record.id,
          ...(record.title !== undefined ? { title: record.title } : {}),
          ...(record.impactLevel !== undefined ? { impactLevel: record.impactLevel } : {}),
          ...(record.conversationId !== undefined ? { conversationId: record.conversationId } : {}),
          ...(record.staleReason !== undefined ? { staleReason: record.staleReason } : {}),
          status: record.status,
          version: record.version,
          flags: record.flags,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          newGoal: record.requirements.newGoal,
          targetCount: record.targets.length,
          ...(record.shotIds === undefined ? {} : { shotIds: record.shotIds }),
          writeResultStatus: record.writeResult?.status ?? null,
          rolledBack: Boolean(record.writeResult?.rolledBack),
        })),
      },
    });
    return true;
  }

  const proposalItemMatch = pathname.match(PROPOSAL_ITEM_PATTERN);
  if (proposalItemMatch !== null) {
    if (session.proposalStore === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const proposalId = decodeSafePathParam(res, proposalItemMatch[1]);
    if (proposalId === null) return true;
    const fromParam = url.searchParams.get("from");
    let fromVersion: number | undefined;
    if (fromParam !== null) {
      fromVersion = /^v?[1-9]\d*$/u.test(fromParam) ? Number(fromParam.replace(/^v/u, "")) : undefined;
      if (fromVersion === undefined || !Number.isSafeInteger(fromVersion)) {
        writeInvalidInput(res, "from 查询参数必须是正整数版本号（如 from=1）。");
        return true;
      }
    }
    writeJson(res, 200, await session.proposalDetail(proposalId, fromVersion === undefined ? {} : { fromVersion }));
    return true;
  }

  const proposalRejectMatch = pathname.match(PROPOSAL_REJECT_PATTERN);
  if (proposalRejectMatch !== null) {
    if (session.proposalStore === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const rejectId = decodeSafePathParam(res, proposalRejectMatch[1]);
    if (rejectId === null) return true;
    if ((await readEmptyJsonObjectBody(req, res, "/api/proposals/<id>/reject")) === false) return true;
    writeJson(res, 200, await session.rejectProposal(rejectId));
    return true;
  }

  const proposalConfirmMatch = pathname.match(PROPOSAL_CONFIRM_PATTERN);
  if (proposalConfirmMatch !== null) {
    if (session.proposalStore === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const confirmId = decodeSafePathParam(res, proposalConfirmMatch[1]);
    if (confirmId === null) return true;
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = proposalConfirmInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    writeJson(
      res,
      200,
      await session.confirmProposal(
        confirmId,
        "confirmedRelPaths" in parsed.data ? parsed.data.confirmedRelPaths : parsed.data,
      ),
    );
    return true;
  }

  const proposalApplyMatch = pathname.match(PROPOSAL_APPLY_PATTERN);
  if (proposalApplyMatch !== null) {
    if (session.proposalStore === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const applyId = decodeSafePathParam(res, proposalApplyMatch[1]);
    if (applyId === null) return true;
    const read = await readParsedJsonBody(req, res, true);
    if (read.ok === false) return true;
    const parsed = proposalApplyInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    writeJson(res, 200, await session.applyProposal(applyId, parsed.data));
    return true;
  }

  const proposalRollbackMatch = pathname.match(PROPOSAL_ROLLBACK_PATTERN);
  if (proposalRollbackMatch !== null) {
    if (session.proposalStore === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const rollbackId = decodeSafePathParam(res, proposalRollbackMatch[1]);
    if (rollbackId === null) return true;
    if ((await readEmptyJsonObjectBody(req, res, "/api/proposals/<id>/rollback")) === false) return true;
    writeJson(res, 200, await session.rollbackProposal(rollbackId));
    return true;
  }

  const proposalCommentsMatch = pathname.match(PROPOSAL_COMMENTS_PATTERN);
  if (proposalCommentsMatch !== null) {
    if (session.proposalStore === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const commentsId = decodeSafePathParam(res, proposalCommentsMatch[1]);
    if (commentsId === null) return true;
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const parsed = proposalCommentInputSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    writeJson(
      res,
      200,
      await session.addProposalComment(commentsId, {
        text: parsed.data.text,
        ...(parsed.data.targetRelPath === undefined ? {} : { targetRelPath: parsed.data.targetRelPath }),
      }),
    );
    return true;
  }

  const proposalIterateMatch = pathname.match(PROPOSAL_ITERATE_PATTERN);
  if (proposalIterateMatch !== null) {
    if (session.proposalStore === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const iterateId = decodeSafePathParam(res, proposalIterateMatch[1]);
    if (iterateId === null) return true;
    if ((await readEmptyJsonObjectBody(req, res, "/api/proposals/<id>/iterate")) === false) return true;
    const controller = new AbortController();
    const cancel = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once("close", cancel);
    try {
      writeJson(res, 200, await session.iterateProposal(iterateId, undefined, controller.signal));
    } finally {
      res.removeListener("close", cancel);
    }
    return true;
  }

  const proposalRebaseMatch = pathname.match(PROPOSAL_REBASE_PATTERN);
  if (proposalRebaseMatch !== null) {
    if (session.proposalStore === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const rebaseId = decodeSafePathParam(res, proposalRebaseMatch[1]);
    if (rebaseId === null) return true;
    const read = await readParsedJsonBody(req, res, true);
    if (read.ok === false) return true;
    const parsed = z
      .object({ targetRelPath: z.string().min(1).optional() })
      .strict()
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    writeJson(
      res,
      200,
      await rebaseProposal(session, rebaseId, {
        ...(parsed.data.targetRelPath !== undefined ? { targetRelPath: parsed.data.targetRelPath } : {}),
      }),
    );
    return true;
  }

  return false;
}
