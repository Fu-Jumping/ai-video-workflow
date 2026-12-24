// V6-R3A F-P1-03 桌面建项自动建基线与外部 AI 首轮推审闭环端到端测试（零额度，系统临时目录隔离）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import {
  diffAgainstReviewBaseline,
  listExternalReviewBatches,
  pushReviewBatch,
} from "cranefilm/lib/review-queue";
import { verifyProject } from "cranefilm/lib/verify";

import { createProjectAt } from "../src/service/project/create-project.js";
import { openProject } from "../src/service/project/open-project.js";

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop() as string, { recursive: true, force: true });
  }
});

describe("V6-R3A F-P1-03 桌面端新建项目自动初始化审阅基线闭环", () => {
  it("空项目 createProjectAt 后自动建基线 -> 外部 AI 首改 -> review push -> verify 0 错误", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "avw-r3a-e2e-"));
    tempRoots.push(root);
    const target = path.join(root, "桌面新建端到端");
    mkdirSync(target);

    const created = await createProjectAt(target);
    expect(created.projectRoot).toBe(path.resolve(target));
    expect(existsSync(path.join(target, ".cranefilm", "review-baseline", "manifest.json"))).toBe(true);
    expect(await diffAgainstReviewBaseline(target)).toEqual([]);

    // 外部 AI 首次直接修改正式步骤文件
    const kernelAbs = path.join(target, "01_概念策划", "故事内核.md");
    const origKernel = readFileSync(kernelAbs, "utf8");
    writeFileSync(kernelAbs, `${origKernel}\n## 外部首轮增补\n\n主角在车站重逢。\n`, "utf8");

    // 外部 AI 推审
    const pushed = await pushReviewBatch({
      projectRoot: target,
      title: "首轮增补故事内核",
      summary: "外部 AI 首轮直接编辑故事内核并推送集中审核",
    });
    expect(pushed.baselineInitialized).toBe(false);
    expect(pushed.warning).toBeUndefined();
    expect(pushed.batch.status).toBe("pending");
    expect(pushed.batch.files.some((f) => f.relPath === "01_概念策划/故事内核.md")).toBe(true);

    // 队列可读且 verify 0 错误
    const batches = await listExternalReviewBatches(target);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.batchId).toBe(pushed.batch.batchId);

    const verifyRes = await verifyProject({
      projectRoot: target,
      ide: "codex",
      pack: "official-ai-video",
    });
    expect(verifyRes.issues).toEqual([]);
    expect(verifyRes.ok).toBe(true);
  });

  it("createProjectAt(starterMode='script', initialScript) 在写入 initialScript 后刷新基线，不误报为外部改动", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "avw-r3a-script-"));
    tempRoots.push(root);
    const target = path.join(root, "剧本直入项目");
    mkdirSync(target);

    const initialScript = "## 第 1 场：清晨码头\n\n阿远提着灯笼走上木栈道。";
    await createProjectAt({
      path: target,
      starterMode: "script",
      initialScript,
    });

    expect(existsSync(path.join(target, ".cranefilm", "review-baseline", "manifest.json"))).toBe(true);
    const scriptSnapshot = readFileSync(
      path.join(target, ".cranefilm", "review-baseline", "files", "01_概念策划", "剧本.md"),
      "utf8",
    );
    expect(scriptSnapshot).toContain("清晨码头");
    expect(await diffAgainstReviewBaseline(target)).toEqual([]);

    const opened = await openProject(target);
    expect(opened.projectRoot).toBe(path.resolve(target));
  });
});
