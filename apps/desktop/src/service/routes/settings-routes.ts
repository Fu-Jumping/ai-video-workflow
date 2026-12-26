import { z } from "zod";
import { validateFfmpegExecutablePathSyntax } from "../export/ffmpeg-runner.js";
import { exportDiagnosticPack, previewDiagnosticPack } from "../log/diagnostic-pack.js";
import { checkForAppUpdates, getAboutInfo, probeConfiguredFfmpeg } from "../settings/about-and-update.js";
import type { AppSettingsSaveInput } from "../settings/types.js";
import {
  createResponseAbortController,
  readEmptyJsonObjectBody,
  readParsedJsonBody,
  writeInvalidInput,
  writeJson,
  type RouteContext,
} from "./types.js";

const settingsFfmpegProbeSchema = z
  .object({
    path: z
      .union([
        z.null(),
        z
          .string()
          .trim()
          .max(500, "外部 FFmpeg 路径不能超过 500 个字符")
          .superRefine((value, ctx) => {
            if (value.length === 0) return;
            const checked = validateFfmpegExecutablePathSyntax(value);
            if (!checked.ok) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: checked.message ?? "外部 FFmpeg 路径不合法",
              });
            }
          }),
      ])
      .optional(),
  })
  .strict();

export async function handleSettingsRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, pathname, session, logsDirectory, servicePort } = ctx;

  if (pathname === "/api/settings") {
    if (req.method === "GET" || req.method === "HEAD") {
      writeJson(res, 200, { ok: true, data: await session.settings.load() });
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (read.ok === false) return true;
    const outcome = await session.settings.save(read.body as AppSettingsSaveInput);
    if (outcome.ok === false) {
      writeJson(res, outcome.code === "settings-invalid" ? 400 : 200, {
        ok: false,
        error: { code: outcome.code, message: outcome.message },
      });
      return true;
    }
    writeJson(res, 200, { ok: true, data: outcome.view });
    return true;
  }

  if (pathname === "/api/settings/write-mode") {
    writeJson(res, 200, { ok: true, data: session.writeModeInfo });
    return true;
  }

  if (pathname === "/api/settings/about") {
    const info = await getAboutInfo({
      externalFfmpegPath: session.settings.externalFfmpegPath(),
    });
    writeJson(res, 200, { ok: true, data: info });
    return true;
  }

  if (pathname === "/api/settings/ffmpeg-probe") {
    const read = await readParsedJsonBody(req, res, true);
    if (read.ok === false) return true;
    const parsed = settingsFfmpegProbeSchema.safeParse(read.body);
    if (parsed.success === false) {
      writeInvalidInput(res, `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const abortController = new AbortController();
    const onResponseClose = (): void => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once("close", onResponseClose);
    try {
      const result = await probeConfiguredFfmpeg({
        path: parsed.data.path,
        configuredPath: session.settings.externalFfmpegPath(),
        signal: abortController.signal,
      });
      writeJson(res, 200, { ok: true, data: result });
    } finally {
      res.off("close", onResponseClose);
    }
    return true;
  }

  if (pathname === "/api/settings/check-update") {
    if ((await readEmptyJsonObjectBody(req, res, "/api/settings/check-update")) === false) return true;
    const responseAbort = createResponseAbortController(res);
    try {
      const result = await checkForAppUpdates({ signal: responseAbort.signal });
      writeJson(res, 200, { ok: true, data: result });
    } finally {
      responseAbort.dispose();
    }
    return true;
  }

  if (pathname === "/api/diagnostics/preview") {
    const settingsView = await session.settings.load();
    const preview = await previewDiagnosticPack({
      logsDirectory,
      settingsDirectory: session.settings.directory,
      projectRoot: session.dataSource?.snapshot.projectRoot ?? null,
      settings: settingsView,
      tasks: session.tasks?.listTasks() ?? [],
      serviceHealth: { status: "ok", port: servicePort },
    });
    writeJson(
      res,
      200,
      preview.ok
        ? { ok: true, data: preview }
        : {
            ok: false,
            error: preview.error ?? { code: "diagnostic-redline-failed", message: "隐私保护自检未通过，已阻断预览。" },
            data: preview,
          },
    );
    return true;
  }

  if (pathname === "/api/diagnostics/export") {
    if ((await readEmptyJsonObjectBody(req, res, "/api/diagnostics/export")) === false) return true;
    const settingsView = await session.settings.load();
    const exported = await exportDiagnosticPack({
      logsDirectory,
      settingsDirectory: session.settings.directory,
      projectRoot: session.dataSource?.snapshot.projectRoot ?? null,
      settings: settingsView,
      tasks: session.tasks?.listTasks() ?? [],
      serviceHealth: { status: "ok", port: servicePort },
    });
    writeJson(
      res,
      200,
      exported.ok
        ? { ok: true, data: exported }
        : {
            ok: false,
            error: exported.error ?? { code: "diagnostic-export-failed", message: "诊断日志包导出失败。" },
            data: exported,
          },
    );
    return true;
  }

  return false;
}
