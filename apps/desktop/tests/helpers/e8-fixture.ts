// E8 顺序表与导出测试夹具：内容树项目（两个镜头）+ 最小合法 mp4 + 素材记录写入原语 + 假剪映生成器。
// 夹具只进 os.tmpdir()，不写 examples/ 与仓库路径（与既有夹具同一纪律）；
// 素材写入走 CLI media-records 原语（writeMediaRecord），保持素材记录合同真实。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import {
  describeMediaFile,
  mediaOutputDirectory,
  readMediaRecord,
  writeMediaRecord,
  type MediaIdentity,
  type MediaRecord,
  type MediaReviewStatus,
} from "ai-video-workflow/lib/media-records";
import { createProject } from "ai-video-workflow/lib/init";

import { seedShot } from "./project-fixture.js";
import type { ExportDraftGenerator, ExportDraftOutcome, ExportDraftRequest } from "../../src/service/tasks/export.js";

export interface E8Fixture {
  tempRoot: string;
  projectRoot: string;
  cleanup(): void;
}

/** 种第二个镜头（镜头-002，与镜头-001 同组），给顺序表一个可排序的第二席。 */
export function seedSecondShot(projectRoot: string): void {
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002");
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, "00_镜头-002.md"),
    ["# 镜头 002：第二镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：8秒", "",].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：中景，固定机位。",
      "- 画面与动作：主角在窗边坐下，城市在背景里流动。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：主角落座，窗外光斑掠过桌面。",
      "",
      "```text",
      "Medium shot: protagonist sits by the window, city lights flowing in the background, cinematic.",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头2：中景，主角落座，窗外光斑流动，镜头固定，无配乐，无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

/** 经 CLI init 生成项目骨架 → 种两个镜头 → 内容树整理。 */
export async function createE8Fixture(name: string): Promise<E8Fixture> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `e8-${name}-`));
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  seedShot(projectRoot);
  seedSecondShot(projectRoot);
  await assembleContentTree(projectRoot, { skipBackup: true });
  return {
    tempRoot,
    projectRoot,
    cleanup(): void {
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

/** 最小合法 mp4（ftyp + moov/mvhd，timescale 1000）：只够时长探测，不含画面数据。 */
export function minimalMp4Buffer(seconds: number): Buffer {
  const box = (type: string, body: Buffer): Buffer => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(body.length + 8);
    header.write(type, 4, "latin1");
    return Buffer.concat([header, body]);
  };
  const mvhdBody = Buffer.concat([
    Buffer.from([0x00, 0, 0, 0]),
    Buffer.alloc(8),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(1000);
      return b;
    })(),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(Math.round(seconds * 1000));
      return b;
    })(),
  ]);
  const ftyp = box("ftyp", Buffer.from("isomiso2"));
  const moov = box("moov", box("mvhd", mvhdBody));
  return Buffer.concat([ftyp, moov]);
}

export interface VideoCandidateSpec {
  version: number;
  candidate?: number;
  /** 缺省 accepted。 */
  reviewStatus?: MediaReviewStatus;
  seconds: number;
  /** 缺省 true（当前选用）。 */
  selected?: boolean;
}

/**
 * 直接按 CLI 合同落一个视频候选：outputs/video/<对象编号>/ 下写最小 mp4，
 * 素材记录整条重写（沿用既有候选，保持版本链）。
 */
export async function writeVideoCandidate(
  projectRoot: string,
  objectId: string,
  spec: VideoCandidateSpec,
): Promise<string> {
  const identity: MediaIdentity = { category: "video", objectId, purpose: "视频" };
  const candidateNumber = spec.candidate ?? 1;
  const fileName = `${objectId}_v${String(spec.version).padStart(3, "0")}_c${String(candidateNumber).padStart(2, "0")}.mp4`;
  const outputDir = path.join(projectRoot, mediaOutputDirectory(identity));
  mkdirSync(outputDir, { recursive: true });
  const filePath = path.join(outputDir, fileName);
  writeFileSync(filePath, minimalMp4Buffer(spec.seconds));
  const described = await describeMediaFile(filePath);

  const existing: MediaRecord | undefined = await readMediaRecord(projectRoot, identity);
  const now = new Date().toISOString();
  const previous = (existing?.candidates ?? []).map((item) =>
    spec.selected === false ? item : item.selected ? { ...item, selected: false } : item,
  );
  await writeMediaRecord(projectRoot, {
    identity,
    displayName: existing?.displayName ?? `${objectId}·视频`,
    source: existing?.source ?? "imported",
    currentSelection: fileName,
    candidates: [
      ...previous,
      {
        version: spec.version,
        candidate: candidateNumber,
        fileName,
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: spec.reviewStatus ?? "accepted",
        selected: spec.selected ?? true,
        ...(described === undefined ? {} : { bytes: described.bytes, sha256: described.sha256 }),
      },
    ],
    ...(existing?.notes === undefined ? {} : { notes: existing.notes }),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  return fileName;
}

/** 受控假剪映生成器：记录收到的请求，按剧本回成功/降级；可经 hold 挂起制造「执行中」窗口。 */
export interface FakeDraftGenerator {
  generator: ExportDraftGenerator;
  requests: ExportDraftRequest[];
  /** 本次调用进入时点亮（供测试等待进入）。 */
  onEnter?: () => void;
  /** 设置后生成器在此等待（制造执行中窗口；resolve 即放行）。 */
  hold?: Promise<void>;
  /** 剧本：缺省成功（draftDir 落项目旁的临时目录）；设置 degradedReason 则降级。 */
  outcome?: { degradedReason?: string };
}

export function createFakeDraftGenerator(): FakeDraftGenerator {
  const handle: FakeDraftGenerator = {
    requests: [],
    generator: async (request) => {
      handle.requests.push(request);
      handle.onEnter?.();
      if (handle.hold !== undefined) await handle.hold;
      if (handle.outcome?.degradedReason !== undefined) {
        return { generated: false, degraded: true, reason: handle.outcome.degradedReason };
      }
      const draftDir = path.join(path.dirname(request.projectRoot), `${path.basename(request.projectRoot)}-fake-draft`, request.draftName);
      mkdirSync(draftDir, { recursive: true });
      writeFileSync(path.join(draftDir, "draft_content.json.fake.txt"), "fake", "utf8");
      const outcome: ExportDraftOutcome = {
        generated: true,
        draftDir,
        draftName: request.draftName,
        draftId: "fake-draft-id",
        timelineId: "fake-timeline-id",
      };
      return outcome;
    },
  };
  return handle;
}
