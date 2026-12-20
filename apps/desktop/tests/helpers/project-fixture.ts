// E2 体检测试夹具：系统临时目录里经 CLI init（createProject）生成真实项目骨架，
// 再手工种一个完整镜头并跑一次 CLI 内容树整理（assembleContentTree），使新项目 verify 通过。
// 夹具只进 os.tmpdir()，不写 examples/ 与仓库路径（与 E1 端点夹具同一纪律）。
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

export interface HealthCheckFixture {
  tempRoot: string;
  projectRoot: string;
  cleanup(): void;
}

/**
 * 种一个内容树模式的完整镜头：场-001/镜头组-001/镜头-001，含镜头汇总与 1 个分镜
 * （分镜带关键帧小节；执行文件由 assembleContentTree 生成）。
 */
export function seedShot(projectRoot: string): void {
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001：体检夹具镜头",
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "",
      "- 目标时长：10秒",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景，手持跟拍。",
      "- 画面与动作：主角推开工作室的门，阳光从百叶窗缝隙切进来。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：主角的手握上门把，门缝的光变宽。",
      "",
      "```text",
      "Close-up shot: a hand pushes open the studio door, warm sunlight slicing through blinds, cinematic, photorealistic.",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：近景，主角推门而入，阳光在画面中形成光束，镜头缓慢推进，无配乐，无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

/** 经 CLI init 生成项目骨架 → 种镜头 → 内容树整理（幂等，空项目整理出合法骨架）。 */
export async function createHealthCheckFixture(name: string): Promise<HealthCheckFixture> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `e2-health-${name}-`));
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  seedShot(projectRoot);
  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  return {
    tempRoot,
    projectRoot,
    cleanup(): void {
      // 清理是尽力而为：会话日志/任务记录是异步追加，可能在断言结束之后才落盘，
      // 同步删除会在 Windows 上撞到 ENOTEMPTY/EPERM（同步重试不推进事件循环，帮不上忙）。
      // 因此同步删一次，失败就交给后台异步重试——只影响测试临时目录，不涉及产品行为。
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        void rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
      }
    },
  };
}

/** 列出目录内容（调试夹具用）。 */
export function listDirectory(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listDirectory(path.join(root, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}
