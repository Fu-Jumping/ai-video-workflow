// 任务记录人读投影（.cranefilm/tasks.md）：严格从机器事实 .cranefilm/tasks.jsonl 重建，只读不写回机器事实。
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { AVW_DIR_NAME, AVW_TASKS_MD_REL_PATH, TASKS_JSONL_FILE_NAME } from "../persist/avw-paths.js";
import { humanText, projectionNotice, safeProjectPath, writeProjection, type ProjectionReceipt } from "../persist/human-projection.js";

export const taskProjectionPath = AVW_TASKS_MD_REL_PATH;

const taskLine = z
  .object({
    id: z.string(),
    at: z.string(),
    type: z.enum(["health-check", "generation", "export"]),
    state: z.enum(["queued", "running", "finished"]),
    flags: z.array(z.string()).optional(),
    recovery: z.string().optional(),
    lifecycleState: z.string().optional(),
    failureClass: z.string().optional(),
    cancelRequested: z.boolean().optional(),
    stages: z.array(z.object({ name: z.string(), status: z.string() })).optional(),
    result: z.object({ ok: z.boolean() }).passthrough().optional(),
  })
  .passthrough();

export async function rebuildTaskProjection(projectRoot: string): Promise<ProjectionReceipt> {
  let raw: string;
  try {
    raw = await readFile(await safeProjectPath(projectRoot, `${AVW_DIR_NAME}/${TASKS_JSONL_FILE_NAME}`), "utf8");
  } catch (error) {
    return {
      ok: false,
      path: taskProjectionPath,
      code: (error as Error).message === "path-unsafe" ? "path-unsafe" : (error as NodeJS.ErrnoException).code === "ENOENT" ? "source-missing" : "source-invalid",
      sourceIssues: 1,
    };
  }
  const tasks = new Map<string, Array<z.infer<typeof taskLine>>>();
  let issues = 0;
  for (const text of raw.split(/\r?\n/u).filter((line) => line.trim())) {
    try {
      const line = taskLine.parse(JSON.parse(text));
      const history = tasks.get(line.id) ?? [];
      history.push(line);
      tasks.set(line.id, history);
    } catch {
      issues++;
    }
  }
  const typeNames = { "health-check": "项目检查", generation: "素材生成", export: "导出交付" };
  if (tasks.size === 0 && issues > 0) return { ok: false, path: taskProjectionPath, code: "source-invalid", sourceIssues: issues };
  const stateNames = { queued: "等待执行", running: "正在执行", finished: "已结束" };
  const lifecycleNames: Record<string, string> = {
    "paused-for-auth": "暂停等待重新登录",
    "paused-stale": "上游已变更，暂停等待刷新",
    "submission-uncertain": "发单失联，等待按原单号核查",
  };
  const stageStatusNames: Record<string, string> = {
    pending: "尚未开始",
    running: "执行中",
    done: "完成",
    failed: "失败",
  };
  const recoveryNames: Record<string, string> = {
    "reauthorization-required": "恢复需重新授权",
    "accepted-interrupted": "已受理但未安全恢复",
    "completed-from-checkpoint": "已从检查点恢复完成",
  };
  const lines = [
    "# 任务记录",
    "",
    projectionNotice,
    "本材料保留失败、取消、放弃跟踪、暂停和恢复事实。任务完成不表示审核通过。",
    "",
    "损坏或不可读记录：" + issues,
  ];
  for (const history of tasks.values()) {
    const latest = history.at(-1)!;
    const stateLabel = latest.lifecycleState && Object.hasOwn(lifecycleNames, latest.lifecycleState)
      ? lifecycleNames[latest.lifecycleState]!
      : (Object.hasOwn(stateNames, latest.state) ? stateNames[latest.state]! : "未验证");
    const failureNote = latest.failureClass === "local-save-failed"
      ? "（远端已出图但本地保存失败，可在应用里免费重新保存）"
      : latest.failureClass === "remote-unknown"
        ? "（远端状态暂未确定，可核查远端结果）"
        : "";
    lines.push(
      "",
      "## " + (Object.hasOwn(typeNames, latest.type) ? typeNames[latest.type]! : "未知任务"),
      "",
      "状态：" + stateLabel,
      "创建：" + history[0]!.at,
      "更新：" + latest.at,
      "结果：" + (latest.result === undefined
        ? "尚无完成回执"
        : latest.result.ok
          ? "执行完成；审核与交付仍以应用当前事实为准"
          : `执行失败，已有事实保留，请在应用中查看技术明细${failureNote}`),
      "",
      "阶段：",
    );
    for (const stage of latest.stages ?? []) {
      lines.push("- " + stage.name + "：" + (Object.hasOwn(stageStatusNames, stage.status) ? stageStatusNames[stage.status]! : "未验证"));
    }
    lines.push("", "### 事实经过", "");
    for (const line of history) {
      const events = [
        line.lifecycleState && Object.hasOwn(lifecycleNames, line.lifecycleState)
          ? lifecycleNames[line.lifecycleState]!
          : (Object.hasOwn(stateNames, line.state) ? stateNames[line.state]! : "未验证"),
      ];
      if (line.flags?.includes("cancelled")) events.push("已取消（提交前撤队）");
      if (line.flags?.includes("abandoned")) events.push("已放弃跟踪；平台可能继续执行");
      if (line.flags?.includes("interrupted")) events.push("应用中断，未自动重新提交");
      if (line.cancelRequested) events.push("已记录取消请求");
      if (line.recovery) {
        events.push(Object.hasOwn(recoveryNames, line.recovery) ? recoveryNames[line.recovery]! : "恢复状态未验证");
      }
      lines.push("- " + line.at + "：" + events.join("；"));
    }
    lines.push(
      "",
      "待审核边界：生成完成不等于可用；请在素材审核中确认。导出是交付终点，未登记平台发布状态。",
      "",
      "### 技术明细",
      "",
      "任务定位：" + latest.id,
      "应用入口：任务中心；导出任务另见交付页。",
      `机器记录：${TASKS_JSONL_FILE_NAME}`,
    );
  }
  return writeProjection(projectRoot, taskProjectionPath, humanText(lines.join("\n") + "\n"), issues);
}
