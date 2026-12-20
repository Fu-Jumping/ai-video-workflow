// E2 体检编排测试 —— 体检四阶段与 CLI verify 的一致性（验收口径：体检汇总数据与手动 CLI 校验结果一致）。
// 1. 干净夹具（CLI init + 种镜头 + 内容树整理）：体检通过，汇总三桶全空，与手动 verifyProject（CLI verify
//    命令行内部调用的同一函数，ide/pack 取自项目配置）逐项一致；
// 2. 注入缺陷后：手动 verify 的每条 issue 恰好落进汇总的一个桶且 code/message/path 一致，影响面落到 shot-001；
// 3. 失败路径：项目目录不存在 → 结构化 project-not-found。
// 夹具在系统临时目录经 CLI init 生成，不写 examples 与仓库路径。
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readProjectConfig } from "ai-video-workflow/lib/project-config";
import { verifyProject } from "ai-video-workflow/lib/verify";
import type { VerificationIssue } from "ai-video-workflow/lib/types";

import { runHealthCheck } from "../src/service/tasks/health-check.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

/** 与 CLI verify 命令行同参数的手动校验（ide/pack 取自项目配置，与 CLI 命令行默认一致）。 */
async function manualVerify(projectRoot: string): Promise<{ ok: boolean; issues: VerificationIssue[] }> {
  const { config } = await readProjectConfig(projectRoot);
  const result = await verifyProject({
    projectRoot,
    ide: config?.ide ?? "codex",
    pack: config?.pack ?? "official-ai-video",
    strict: false,
  });
  return { ok: result.ok, issues: result.issues };
}

/** 把手动 verify 的 issue 列表按体检的桶规则折叠，作为「应该长什么样」的期望值。 */
function expectedBucketsOf(issues: readonly VerificationIssue[]): {
  mismatches: VerificationIssue[];
  needsRecheck: VerificationIssue[];
  todos: VerificationIssue[];
} {
  const buckets = { mismatches: [], needsRecheck: [], todos: [] } as {
    mismatches: VerificationIssue[];
    needsRecheck: VerificationIssue[];
    todos: VerificationIssue[];
  };
  for (const issue of issues) {
    if (["content-summary-stale", "content-summary-manual-drift", "content-execution-stale", "content-summary-execution-mismatch"].includes(issue.code)) {
      buckets.needsRecheck.push(issue);
    } else if (/^missing-/u.test(issue.code)) {
      buckets.todos.push(issue);
    } else {
      buckets.mismatches.push(issue);
    }
  }
  return buckets;
}

let fixture: HealthCheckFixture;
let projectRoot = "";

beforeAll(async () => {
  fixture = await createHealthCheckFixture("health-check");
  projectRoot = fixture.projectRoot;
}, 60000);

afterAll(() => {
  fixture?.cleanup();
});

function runCheck() {
  const controller = new AbortController();
  return runHealthCheck({ projectRoot, signal: controller.signal, onStageUpdate: () => undefined });
}

describe("干净夹具上的体检（与手动 CLI 校验一致）", () => {
  it("体检通过：ok、四阶段全部 done、三桶全空、stats 与手动 verify 零问题一致", async () => {
    const result = await runCheck();
    if (!result.ok) throw new Error(`体检意外失败：${JSON.stringify(result.error)}`);
    const summary = result.data;

    expect(summary.projectName).toBe("health-check-fixture");
    expect(summary.mode).toBe("content-tree");
    expect(summary.headline).toContain("没有发现需要处理的问题");
    expect(summary.buckets.mismatches).toEqual([]);
    expect(summary.buckets.needsRecheck).toEqual([]);
    expect(summary.buckets.todos).toEqual([]);
    expect(summary.affectedShots).toEqual([]);
    expect(summary.stats.issueCount).toBe(0);
    expect(summary.stats.shotCount).toBe(1);

    const manual = await manualVerify(projectRoot);
    expect(manual.ok).toBe(true);
    expect(manual.issues).toHaveLength(0);
    expect(summary.stats.issueCount).toBe(manual.issues.length);
  });
});

/** 在分镜正文里追加一句画面描述（模拟「改完没重新整理」→ 自动区块过期）。 */
function injectStaleStoryboardDefect(root: string): void {
  const storyboardPath = path.join(root, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
  const injected = "（此处是新改的一句话：黄昏的逆光把影子拉长。）";
  const content = readFileSync(storyboardPath, "utf8");
  writeFileSync(storyboardPath, content.replace("- 画面与动作：", `- 画面与动作：${injected}`), "utf8");
}

describe("注入缺陷后的体检（逐项比对）", () => {
  beforeAll(() => {
    // 缺陷一（待办族）：删掉 Step 6 必需文件 → missing-step6-file
    unlinkSync(path.join(projectRoot, "06_执行计划", "00_执行计划.md"));
    // 缺陷二（改完没重看族）：改正分镜正文但不重新整理 → 自动区块过期 content-summary-stale
    injectStaleStoryboardDefect(projectRoot);
  });

  it("体检汇总与手动 CLI 校验逐项一致：每条 issue 恰好落一桶且 code/message/path 相同", async () => {
    const manual = await manualVerify(projectRoot);
    expect(manual.ok).toBe(false);
    expect(manual.issues.length).toBeGreaterThanOrEqual(2);

    const result = await runCheck();
    if (!result.ok) throw new Error(`体检意外失败：${JSON.stringify(result.error)}`);
    const summary = result.data;

    // 数量一致：体检 issueCount === 手动 verify issue 数。
    expect(summary.stats.issueCount).toBe(manual.issues.length);

    // 逐项一致：手动 verify 的每条 issue 恰好出现在一个桶里，code/message/path 全等；桶间无重复。
    const expected = expectedBucketsOf(manual.issues);
    const flatten = (items: Array<{ code: string; message: string; path?: string }>) =>
      items.map((item) => ({ code: item.code, message: item.message, path: item.path }));
    expect(flatten(summary.buckets.mismatches)).toEqual(flatten(expected.mismatches));
    expect(flatten(summary.buckets.needsRecheck)).toEqual(flatten(expected.needsRecheck));
    expect(flatten(summary.buckets.todos)).toEqual(flatten(expected.todos));

    // 桶归属抽查：缺陷一在待办桶、缺陷二在「改完没重看」桶。
    expect(summary.buckets.todos.map((item) => item.code)).toContain("missing-step6-file");
    expect(summary.buckets.needsRecheck.map((item) => item.code)).toContain("content-summary-stale");

    // 影响面重算：分镜过期与缺失文件里，分镜问题落到 shot-001；affectedShots 含 shot-001。
    const stale = summary.buckets.needsRecheck.find((item) => item.code === "content-summary-stale");
    expect(stale?.shotIds).toContain("shot-001");
    expect(summary.affectedShots).toContain("shot-001");
  });
});

describe("失败路径（结构化错误）", () => {
  it("项目目录不存在 → ok:false + project-not-found", async () => {
    const controller = new AbortController();
    const result = await runHealthCheck({
      projectRoot: path.join(fixture.tempRoot, "no-such-project"),
      signal: controller.signal,
      onStageUpdate: () => undefined,
    });
    expect(result).toMatchObject({ ok: false, error: { code: "project-not-found" } });
    expect(result.ok === false && result.error.message.length > 0).toBe(true);
  });
});
