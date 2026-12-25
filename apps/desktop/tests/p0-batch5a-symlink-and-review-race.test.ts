// Batch 5a P0 回归测试（零真实额度 / 零外部网络调用）：
// - U-002：符号链接 / Junction 作为 projectRoot（含直接链接与父目录链接）时全链路读写、锁互斥、
//   方式乙回收站与 Desktop→CLI 边界均正常，且根目录内部任何符号链接/逃逸继续严格拦截。
// - U-011：review-routes 全部 9 个外部审阅写路由 + 7 个提案写路由在读取请求体期间遭遇会话关闭或切项目时，
//   严格 fail-closed（not-open / 409 project-switched），无跨项目误写/NPE，且写后 refreshProject 守卫生效。
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";

import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";
import {
  mediaIdentityCanonicalKey,
  mediaOutputDirectory,
  writeMediaRecord,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import {
  initOrReadReviewBaseline,
  pushReviewBatch,
  UNPUSHED_BATCH_ID,
} from "cranefilm/lib/review-queue";

import { startServiceChild } from "../electron/service-supervisor.js";
import {
  bindDreaminaCanvas,
  readDreaminaBindings,
  unbindDreaminaCanvas,
  upsertDreaminaReference,
} from "../src/service/extensions/dreamina-bindings.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { AVW_PROPOSALS_PENDING_REL_DIR, avwDirPath } from "../src/service/persist/avw-paths.js";
import { markMediaNeedsRecheck } from "../src/service/persist/media-review-store.js";
import { createFileProposalStore, type ProposalRecord } from "../src/service/persist/proposal-store.js";
import { atomicWriteFile, AtomicWriteError } from "../src/service/project/atomic-write.js";
import { getCollabStatus, syncCollabIdes } from "../src/service/project/collab-service.js";
import { sha256Of } from "../src/service/project/diff-engine.js";
import {
  rollbackDirectEditSnapshot,
  saveDirectEditSnapshot,
} from "../src/service/project/direct-edit-snapshots.js";
import {
  initExternalReviewBaseline,
  keepExternalReviewItems,
  revertExternalReviewItems,
  setRevisionAnnotationStatus,
  writeRevisionAnnotation,
} from "../src/service/project/external-review-service.js";
import { applyMediaReview } from "../src/service/project/media-review.js";
import { applyMediaSelection } from "../src/service/project/media-select.js";
import { openProject } from "../src/service/project/open-project.js";
import { updateProjectConfig } from "../src/service/project/project-config-service.js";
import { acquireProjectLock } from "../src/service/project/project-lock.js";
import { acknowledgeRecheck } from "../src/service/project/recheck.js";
import { peekReviewTarget } from "../src/service/project/review-peek-rebase.js";
import { writeSequenceTable } from "../src/service/project/sequence-store.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import {
  applySettingRename,
  createStep2SettingEntry,
  previewSettingRename,
} from "../src/service/project/setting-rename.js";
import { executeProposalWrite, rollbackProposalWrite } from "../src/service/project/write-executor.js";
import { readPublishWorkspace, writePublishWorkspace } from "../src/service/publish/store.js";
import { importReferenceDocuments, readReferencesIndexZeroWrite } from "../src/service/references/library.js";
import {
  assertSafeProjectMediaReference,
  assertSafeProjectMediaReferenceSync,
  SafeMediaRefError,
  verifyNoSymlinkInsideRoot,
} from "../src/service/references/safe-media-ref.js";
import { moveFileToSafeTrash } from "../src/service/references/trash.js";

const DIR_LINK_TYPE: "junction" | "dir" = process.platform === "win32" ? "junction" : "dir";
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
  0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
  0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

const tempRoots: string[] = [];
const openedSessions: ProjectSession[] = [];

function makeTempRoot(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function seedShotDoc(projectRoot: string, shotNumber: string): void {
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    [
      `# 镜头 ${shotNumber}：夹具镜头`,
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "",
      "- 目标时长：10秒",
      "- 参考链接：[故事内核](../../../../01_概念策划/故事内核.md)",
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
      "- 景别与视角：近景。",
      `- 画面与动作：镜头 ${shotNumber} 的原始画面描述。`,
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      `- 关键时刻：镜头 ${shotNumber} 的关键时刻。`,
      "",
      "```text",
      `Close-up shot ${shotNumber}: original fixture frame.`,
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      `镜头${shotNumber}：原始提示词，无配乐，无字幕。`,
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

async function createSampleProject(name: string): Promise<{ parentDir: string; projectRoot: string }> {
  const parentDir = makeTempRoot(`p0-b5a-${name}-`);
  const projectRoot = await createProject({
    targetRoot: parentDir,
    projectName: `${name}-proj`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  writeFileSync(
    path.join(projectRoot, "01_概念策划", "故事内核.md"),
    "# 故事内核\n\n原始基线版本。\n",
    "utf8",
  );
  seedShotDoc(projectRoot, "001");
  await assembleContentTree(projectRoot, { skipBackup: true });
  return { parentDir, projectRoot };
}

async function seedKeyframeMedia(projectRoot: string, shotNumber: string): Promise<void> {
  const identity = { category: "keyframe" as const, objectId: `镜头-${shotNumber}`, purpose: "关键帧-01" };
  const dirRel = mediaOutputDirectory(identity);
  mkdirSync(path.join(projectRoot, dirRel), { recursive: true });
  writeFileSync(path.join(projectRoot, dirRel, "kf-v1-c1.png"), PNG_BYTES);
  const record: MediaRecord = {
    identity,
    displayName: `镜头 ${shotNumber} 关键帧`,
    source: "generated",
    candidates: [
      {
        version: 1,
        candidate: 1,
        fileName: "kf-v1-c1.png",
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "unreviewed",
        selected: false,
        bytes: PNG_BYTES.length,
      },
    ],
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
  };
  await writeMediaRecord(projectRoot, record);
}

function seedPendingProposal(
  projectRoot: string,
  id: string,
  options: { confirmed?: boolean; relPath?: string; oldText?: string; newText?: string } = {},
): ProposalRecord {
  const relPath = options.relPath ?? "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
  const absPath = path.join(projectRoot, ...relPath.split("/"));
  const currentContent = readFileSync(absPath, "utf8");
  const record: ProposalRecord = {
    id,
    version: 1,
    status: "pending",
    flags: [],
    origin: { userMessage: "夹具修订请求", agentRestatement: "夹具复述" },
    targets: [
      {
        relPath,
        anchor: { oldText: options.oldText ?? "- 目标时长：10秒" },
        newText: options.newText ?? "- 目标时长：12秒",
        reason: "夹具修订理由",
        baselineSha256: sha256Of(currentContent),
        confirmation: {
          confirmed: options.confirmed === true,
          at: options.confirmed === true ? "2026-12-25T00:00:00.000Z" : null,
        },
      },
    ],
    shotIds: ["shot-001"],
    requirements: {
      original: ["夹具原始诉求"],
      newGoal: "夹具新目标",
      candidateKeeps: [],
      conflicts: [],
    },
    discussion: [],
    writeResult: null,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
  };
  const pendingDir = path.join(projectRoot, AVW_PROPOSALS_PENDING_REL_DIR);
  mkdirSync(pendingDir, { recursive: true });
  writeFileSync(path.join(pendingDir, `${id}.proposal.json`), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return record;
}

interface MockResponseOutcome {
  status: number;
  body: Record<string, unknown>;
  raw: string;
}

/**
 * 构造可确定性暂停在 readParsedJsonBody / readEmptyJsonObjectBody 的请求：
 * handler 启动后，请求体尚未喂入，此时已同步完成前置鉴权与 source 锁定并挂起在读取请求体；
 * 调用方在 `onSuspended` 中执行 session.close() 或 session.openProject(projectB)，随后放行请求体。
 */
async function sendPausedPost(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  options: {
    token: string;
    pathname: string;
    body: unknown;
    onSuspended: () => Promise<void>;
  },
): Promise<MockResponseOutcome> {
  const reqStream = new PassThrough();
  const fakeReq = Object.assign(reqStream, {
    method: "POST",
    url: options.pathname,
    headers: {
      authorization: `Bearer ${options.token}`,
      "content-type": "application/json",
      host: "127.0.0.1:41234",
    },
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;

  const resEmitter = new EventEmitter();
  const chunks: Buffer[] = [];
  const headerMap = new Map<string, string | string[]>();
  let resolveEnd!: () => void;
  const endPromise = new Promise<void>((resolve) => {
    resolveEnd = resolve;
  });

  const rawRes = Object.assign(resEmitter, {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name: string, value: string | string[]) {
      headerMap.set(name.toLowerCase(), value);
      return rawRes;
    },
    getHeader(name: string) {
      return headerMap.get(name.toLowerCase());
    },
    writeHead(code: number, headers?: Record<string, string | string[]>) {
      rawRes.statusCode = code;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          headerMap.set(k.toLowerCase(), v);
        }
      }
      return rawRes;
    },
    write(chunk: Buffer | string) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
      }
      rawRes.headersSent = true;
      rawRes.writableEnded = true;
      resolveEnd();
      resEmitter.emit("finish");
      return rawRes;
    },
  });
  const fakeRes = rawRes as unknown as ServerResponse;

  const handlerPromise = Promise.resolve(handler(fakeReq, fakeRes));
  // 等一个事件循环节拍，确保路由已进入 await readParsedJsonBody / readEmptyJsonObjectBody
  await new Promise<void>((resolve) => setImmediate(resolve));
  await options.onSuspended();
  reqStream.end(JSON.stringify(options.body));
  await Promise.all([handlerPromise, endPromise]);

  const raw = Buffer.concat(chunks).toString("utf8");
  const parsed = raw.trim().length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
  return { status: rawRes.statusCode, body: parsed, raw };
}

afterAll(async () => {
  for (const session of openedSessions.splice(0).reverse()) {
    await session.close().catch(() => undefined);
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("U-002: Symlink / Junction projectRoot 全链路写入、锁互斥、方式乙回收站与 CLI 边界", () => {
  it("1. 直接 Junction 作为 projectRoot：openProject 保留原路径，且全部核心写入与安全检查通过", async () => {
    const { projectRoot: realRoot } = await createSampleProject("u002-matrix");
    await seedKeyframeMedia(realRoot, "001");
    const linkParent = makeTempRoot("p0-b5a-link-");
    const junctionRoot = path.join(linkParent, "linked-project");
    symlinkSync(realRoot, junctionRoot, DIR_LINK_TYPE);

    // 1) openProject 保持 A2 Option 1：返回用户选中的路径（未擅自替换为 realpath）
    const opened = await openProject(junctionRoot);
    expect(opened.projectRoot).toBe(path.resolve(junctionRoot));

    // 2) 删除 .cranefilm/ 后首次通过 junctionRoot 写顺序表（验证 allowedRoot 改为 projectRoot 后不误报）
    rmSync(avwDirPath(realRoot), { recursive: true, force: true });
    const seqRes = await writeSequenceTable(junctionRoot, {
      usages: [
        {
          usageId: "u-001",
          shotId: "shot-001",
          storyboardIds: ["分镜-01"],
          clipType: "missing_placeholder",
        },
      ],
    });
    expect(seqRes.ok).toBe(true);
    expect(existsSync(path.join(realRoot, ".cranefilm", "sequence.json"))).toBe(true);

    // 3) 锁获取与心跳刷新
    const lockRes = await acquireProjectLock(junctionRoot);
    expect(lockRes.ok).toBe(true);
    if (lockRes.ok) {
      await expect(lockRes.handle.refreshHeartbeat()).resolves.toBeUndefined();
      await lockRes.handle.release();
    }

    // 4) 提案写入与回滚（含 content-tree verifyProject 刷新）
    const propRecord = seedPendingProposal(junctionRoot, "prop-20261225-0001", { confirmed: true });
    const store = createFileProposalStore(junctionRoot);
    const applied = await executeProposalWrite({ projectRoot: junctionRoot, store }, propRecord);
    expect(applied.ok).toBe(true);
    expect(readFileSync(path.join(realRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"), "utf8")).toContain(
      "- 目标时长：12秒",
    );
    const rolled = await rollbackProposalWrite({ projectRoot: junctionRoot, store }, applied.record);
    expect(rolled.ok).toBe(true);
    expect(readFileSync(path.join(realRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"), "utf8")).toContain(
      "- 目标时长：10秒",
    );

    // 5) 项目配置更新
    const updatedCfg = await updateProjectConfig(junctionRoot, { aspectRatio: "9:16" });
    expect(updatedCfg.aspectRatio).toBe("9:16");

    // 6) 设定改名：通过 junctionRoot 预览，再通过 realRoot 应用（验证 previewCache 规范化比对）
    const createdEntity = await createStep2SettingEntry(junctionRoot, {
      category: "character",
      name: "旅人甲",
      overview: "测试角色概述",
    });
    const preview = await previewSettingRename(junctionRoot, {
      entityId: createdEntity.entity.entityId,
      newName: "旅人乙",
    });
    const renamed = await applySettingRename(realRoot, {
      previewId: preview.previewId,
      expectedFingerprints: Object.fromEntries(preview.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(renamed.newName).toBe("旅人乙");

    // 7) 重看确认、直写快照与回滚、发布物料写回
    const ack = await acknowledgeRecheck(junctionRoot, { shotId: "shot-001", scope: "all" });
    expect(ack.shotId).toBe("shot-001");

    const coreAbs = path.join(junctionRoot, "01_概念策划", "故事内核.md");
    const beforeCore = readFileSync(coreAbs, "utf8");
    const afterCore = `${beforeCore}\n新增直写行。\n`;
    await atomicWriteFile(coreAbs, afterCore, { allowedRoot: junctionRoot });
    const snap = await saveDirectEditSnapshot({
      projectRoot: junctionRoot,
      conversationId: "conv-u002",
      turnId: "turn-1",
      title: "直写快照夹具",
      summary: "测试 junction 直写回滚",
      targets: [
        {
          relPath: "01_概念策划/故事内核.md",
          existedBefore: true,
          sha256Before: sha256Of(beforeCore),
          contentBefore: beforeCore,
          sha256After: sha256Of(afterCore),
          contentAfter: afterCore,
        },
      ],
    });
    const rbSnap = await rollbackDirectEditSnapshot({ projectRoot: junctionRoot, directEditId: snap.directEditId });
    expect(rbSnap.restoredFiles).toEqual([{ relPath: "01_概念策划/故事内核.md", action: "restored" }]);
    expect(readFileSync(path.join(realRoot, "01_概念策划", "故事内核.md"), "utf8")).toBe(beforeCore);

    const pubBundle = await readPublishWorkspace(junctionRoot);
    const savedPub = await writePublishWorkspace(junctionRoot, {
      ...pubBundle,
      cover: {
        ...pubBundle.cover,
        coverTitles: { ...pubBundle.cover.coverTitles, main: "Junction 封面标题" },
      },
    });
    expect(savedPub.cover.coverTitles.main).toBe("Junction 封面标题");

    // 8) 媒体参考校验、安全回收站（回退 .cranefilm/trash/ 与自定义 trashItem）、媒体审核与选用
    const assetsDir = path.join(realRoot, "assets", "samples");
    mkdirSync(assetsDir, { recursive: true });
    const sampleImgAbs = path.join(assetsDir, "sample.png");
    const orphanImgAbs = path.join(assetsDir, "orphan.png");
    writeFileSync(sampleImgAbs, PNG_BYTES);
    writeFileSync(orphanImgAbs, PNG_BYTES);

    const asyncRef = await assertSafeProjectMediaReference(junctionRoot, "assets/samples/sample.png");
    expect(asyncRef.absPath).toBe(realpathSync(sampleImgAbs));
    const syncRef = assertSafeProjectMediaReferenceSync(junctionRoot, "assets/samples/sample.png");
    expect(syncRef.absPath).toBe(realpathSync(sampleImgAbs));
    const innerOk = await verifyNoSymlinkInsideRoot(junctionRoot, path.join(junctionRoot, "assets", "samples", "sample.png"), {
      expect: "file",
    });
    expect(innerOk.ok).toBe(true);

    const trashedFallback = await moveFileToSafeTrash(junctionRoot, path.join(junctionRoot, "assets", "samples", "orphan.png"));
    expect(trashedFallback.moved).toBe(true);
    expect(trashedFallback.method).toBe("avw-trash");
    expect(trashedFallback.trashPath?.startsWith(".cranefilm/trash/")).toBe(true);
    expect(existsSync(orphanImgAbs)).toBe(false);

    const kfCanonicalKey = mediaIdentityCanonicalKey({
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
    });
    await markMediaNeedsRecheck(junctionRoot, {
      identityKey: kfCanonicalKey,
      version: 1,
      candidate: 1,
      fileName: "kf-v1-c1.png",
      at: "2026-12-25T00:00:00.000Z",
    });
    const selRes = await applyMediaSelection(junctionRoot, {
      shotId: "shot-001",
      identityKey: kfCanonicalKey,
      version: 1,
      candidate: 1,
    });
    expect(selRes.ok).toBe(true);
    const revRes = await applyMediaReview(junctionRoot, {
      shotId: "shot-001",
      identityKey: kfCanonicalKey,
      version: 1,
      candidate: 1,
      decision: "accepted",
    });
    expect(revRes.ok).toBe(true);
  }, 60_000);

  it("2. 负向安全测试：Junction projectRoot 内部出现符号链接/逃逸时全部严格拦截，rejectSymlinkRoot 保持生效", async () => {
    const { projectRoot: realRoot } = await createSampleProject("u002-sec");
    const outsideDir = makeTempRoot("p0-b5a-outside-");
    writeFileSync(path.join(outsideDir, "secret.png"), PNG_BYTES);
    writeFileSync(path.join(outsideDir, "secret.md"), "# outside\n", "utf8");

    const linkParent = makeTempRoot("p0-b5a-sec-link-");
    const junctionRoot = path.join(linkParent, "sec-linked-proj");
    symlinkSync(realRoot, junctionRoot, DIR_LINK_TYPE);

    // 内部符号链接目录：evil-dir、assets/escape-dir、.cranefilm/evil-sub
    symlinkSync(outsideDir, path.join(realRoot, "evil-dir"), DIR_LINK_TYPE);
    mkdirSync(path.join(realRoot, "assets"), { recursive: true });
    symlinkSync(outsideDir, path.join(realRoot, "assets", "escape-dir"), DIR_LINK_TYPE);
    mkdirSync(path.join(realRoot, ".cranefilm"), { recursive: true });
    symlinkSync(outsideDir, path.join(realRoot, ".cranefilm", "evil-sub"), DIR_LINK_TYPE);

    // 1) atomicWriteFile 拒绝根目录内部符号链接
    await expect(
      atomicWriteFile(path.join(junctionRoot, "evil-dir", "pwn.md"), "bad", { allowedRoot: junctionRoot }),
    ).rejects.toMatchObject({ code: "symlink-unsafe" });
    await expect(
      atomicWriteFile(path.join(junctionRoot, ".cranefilm", "evil-sub", "pwn.json"), "{}", { allowedRoot: junctionRoot }),
    ).rejects.toMatchObject({ code: "symlink-unsafe" });

    // 2) diagnostic-pack 模式（rejectSymlinkRoot: true）仍拒绝符号链接根目录本身
    await expect(
      atomicWriteFile(path.join(junctionRoot, "01_概念策划", "diag.txt"), "ok", {
        allowedRoot: junctionRoot,
        rejectSymlinkRoot: true,
      }),
    ).rejects.toBeInstanceOf(AtomicWriteError);

    // 3) 整目录 .cranefilm 为符号链接时也必须拒绝
    const { projectRoot: realRoot2 } = await createSampleProject("u002-sec-avw");
    rmSync(avwDirPath(realRoot2), { recursive: true, force: true });
    symlinkSync(outsideDir, avwDirPath(realRoot2), DIR_LINK_TYPE);
    const junctionRoot2 = path.join(linkParent, "sec-linked-proj-2");
    symlinkSync(realRoot2, junctionRoot2, DIR_LINK_TYPE);
    await expect(
      atomicWriteFile(path.join(junctionRoot2, ".cranefilm", "sequence.json"), "{}", { allowedRoot: junctionRoot2 }),
    ).rejects.toMatchObject({ code: "symlink-unsafe" });

    // 4) safe-media-ref 异步与同步校验拒绝内部符号链接目录
    await expect(
      assertSafeProjectMediaReference(junctionRoot, "assets/escape-dir/secret.png"),
    ).rejects.toMatchObject({ code: "media-ref-symlink-blocked" });
    expect(() => assertSafeProjectMediaReferenceSync(junctionRoot, "assets/escape-dir/secret.png")).toThrow(
      SafeMediaRefError,
    );
    const verifyEvil = await verifyNoSymlinkInsideRoot(
      junctionRoot,
      path.join(junctionRoot, ".cranefilm", "evil-sub", "a.json"),
      { allowMissing: true },
    );
    expect(verifyEvil).toEqual({ ok: false, reason: "symlink" });
    expect(existsSync(path.join(outsideDir, "pwn.md"))).toBe(false);
    expect(existsSync(path.join(outsideDir, "pwn.json"))).toBe(false);
  });

  it("3. 同一项目以真实路径与 Junction 别名重复打开不自锁，跨别名并发获取项目锁正确互斥", async () => {
    const { projectRoot: realRoot } = await createSampleProject("u002-lock");
    const linkParent = makeTempRoot("p0-b5a-lock-link-");
    const junctionRoot = path.join(linkParent, "lock-linked-proj");
    symlinkSync(realRoot, junctionRoot, DIR_LINK_TYPE);

    const session = createProjectSession();
    openedSessions.push(session);

    // 先开真实路径，再开 Junction 别名，再开回真实路径：全程不自锁
    const open1 = await session.openProject(realRoot);
    expect(open1.ok).toBe(true);
    const open2 = await session.openProject(junctionRoot);
    expect(open2.ok).toBe(true);
    if (open2.ok) {
      expect(open2.data.projectRoot).toBe(path.resolve(junctionRoot));
    }
    const open3 = await session.openProject(realRoot);
    expect(open3.ok).toBe(true);

    // 会话层写提案评论与迭代在 Junction 下正常
    seedPendingProposal(realRoot, "prop-20261225-0099");
    await session.openProject(junctionRoot);
    const commented = await session.addProposalComment("prop-20261225-0099", { text: "测试 Junction 迭代评论" });
    expect(commented.ok).toBe(true);
    const iterated = await session.iterateProposal("prop-20261225-0099");
    expect(iterated.ok).toBe(true);
    await session.close();

    // 独立锁验证：先锁 realRoot，再通过 junctionRoot 抢锁必须返回 active-lock
    const firstLock = await acquireProjectLock(realRoot);
    expect(firstLock.ok).toBe(true);
    try {
      const secondLock = await acquireProjectLock(junctionRoot);
      expect(secondLock.ok).toBe(false);
      if (!secondLock.ok) {
        expect(secondLock.status).toBe("active-lock");
      }
    } finally {
      if (firstLock.ok) {
        await firstLock.handle.release();
      }
    }
  });

  it("4. 方式乙 service-supervisor 回收站校验兼容 Junction 根目录（含 realpath 与别名目标），且继续拒绝内部符号链接与越界路径", async () => {
    const tmp = makeTempRoot("p0-b5a-sup-trash-");
    const realProject = path.join(tmp, "real-project");
    const outsideDir = path.join(tmp, "outside");
    const linkParent = path.join(tmp, "link-parent");
    mkdirSync(realProject, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(linkParent, { recursive: true });

    const junctionProject = path.join(linkParent, "junction-project");
    symlinkSync(realProject, junctionProject, DIR_LINK_TYPE);

    const fileA = path.join(realProject, "a.png");
    const fileB = path.join(realProject, "b.png");
    const outsideFile = path.join(outsideDir, "secret.png");
    writeFileSync(fileA, PNG_BYTES);
    writeFileSync(fileB, PNG_BYTES);
    writeFileSync(outsideFile, PNG_BYTES);
    symlinkSync(outsideDir, path.join(realProject, "escape-dir"), DIR_LINK_TYPE);

    const resultsFile = path.join(tmp, "trash-results.json");
    const fakeChildScript = path.join(tmp, "fake-trash-child.mjs");
    writeFileSync(
      fakeChildScript,
      `
      import { createServer } from "node:http";
      import { writeFileSync } from "node:fs";
      const responses = [];
      process.on("message", (msg) => {
        if (msg?.type === "avw-service-child-shutdown") process.exit(0);
        if (msg?.type === "avw-service-trash-response") {
          responses.push(msg);
          if (responses.length === 4) {
            writeFileSync(${JSON.stringify(resultsFile)}, JSON.stringify(responses), "utf8");
          }
        }
      });
      const srv = createServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, service: "cranefilm-desktop" }));
      });
      srv.listen(0, "127.0.0.1", () => {
        const port = srv.address().port;
        process.send({ type: "avw-service-child-ready", port, tokenSource: "internal" });
        process.send({ type: "avw-service-trash-request", id: "real-target", path: ${JSON.stringify(realpathSync(fileA))} });
        process.send({ type: "avw-service-trash-request", id: "junction-target", path: ${JSON.stringify(path.join(junctionProject, "b.png"))} });
        process.send({ type: "avw-service-trash-request", id: "interior-symlink", path: ${JSON.stringify(path.join(junctionProject, "escape-dir", "secret.png"))} });
        process.send({ type: "avw-service-trash-request", id: "outside-file", path: ${JSON.stringify(outsideFile)} });
      });
      `,
      "utf8",
    );

    const trashed: string[] = [];
    const handle = await startServiceChild({
      childScript: fakeChildScript,
      getAllowedTrashRoot: () => junctionProject,
      trashItem: async (absPath) => {
        trashed.push(absPath);
        return true;
      },
    });
    try {
      await vi.waitFor(() => expect(existsSync(resultsFile)).toBe(true), { timeout: 10_000 });
      const responses = JSON.parse(readFileSync(resultsFile, "utf8")) as Array<{ id: string; ok: boolean }>;
      const byId = new Map(responses.map((r) => [r.id, r.ok]));
      expect(byId.get("real-target")).toBe(true);
      expect(byId.get("junction-target")).toBe(true);
      expect(byId.get("interior-symlink")).toBe(false);
      expect(byId.get("outside-file")).toBe(false);
      expect(trashed).toEqual([realpathSync(fileA), realpathSync(fileB)]);
    } finally {
      await handle.close();
    }
  });

  it("5. Desktop→CLI 适配边界在直接 Junction projectRoot 下配合 CLI U-005 全链打通", async () => {
    const { projectRoot: realRoot } = await createSampleProject("u002-cli-bridge");
    const linkParent = makeTempRoot("p0-b5a-cli-link-");
    const junctionRoot = path.join(linkParent, "cli-linked-proj");
    symlinkSync(realRoot, junctionRoot, DIR_LINK_TYPE);

    const session = createProjectSession();
    openedSessions.push(session);
    const opened = await session.openProject(junctionRoot);
    expect(opened.ok).toBe(true);

    // 1) 外部审阅基线、保留、批注与基线预览（均跨 Desktop→CLI review-queue / review-annotations）
    const initRes = await initExternalReviewBaseline(session);
    expect(initRes.ok).toBe(true);
    const coreRel = "01_概念策划/故事内核.md";
    writeFileSync(path.join(realRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\n通过 Junction 修改的新版。\n", "utf8");
    const peekBase = await peekReviewTarget(session, { path: coreRel, view: "baseline" });
    expect(peekBase.ok).toBe(true);
    const annRes = await writeRevisionAnnotation(junctionRoot, {
      relPath: coreRel,
      instruction: "检查 Junction 下的批注写入",
    });
    expect(annRes.ok).toBe(true);
    if (annRes.ok) {
      const statusRes = await setRevisionAnnotationStatus(junctionRoot, {
        annotationId: annRes.data.annotationId,
        status: "resolved",
      });
      expect(statusRes.ok).toBe(true);
    }
    const keepRes = await keepExternalReviewItems(junctionRoot, {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [coreRel],
    });
    expect(keepRes.ok).toBe(true);

    // 2) 即梦画布绑定写读与解绑（跨 Desktop→CLI dreamina-bindings）
    const bound = await bindDreaminaCanvas(junctionRoot, {
      canvasId: "canvas-u002",
      title: "Junction 测试画布",
    });
    expect(bound.canvas?.canvasId).toBe("canvas-u002");
    const upserted = await upsertDreaminaReference(junctionRoot, {
      sha256: "a".repeat(64),
      canvasId: "canvas-u002",
      resourceId: "res-u002",
      mediaType: "image",
      relativePath: "assets/ref.png",
    });
    expect(Object.keys(upserted.references)).toHaveLength(1);
    const readBack = await readDreaminaBindings(junctionRoot);
    expect(readBack.canvas?.canvasId).toBe("canvas-u002");
    const unbound = await unbindDreaminaCanvas(junctionRoot);
    expect(unbound.canvas).toBeNull();

    // 3) 外部协作状态与 IDE 同步（跨 Desktop→CLI sync）
    const status = await getCollabStatus(session);
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.data.project.projectRoot).toBe(path.resolve(junctionRoot));
    }
    const synced = await syncCollabIdes(session, { ides: ["codex"] });
    expect(synced.ok).toBe(true);

    // 4) 参考素材库只读与文档导入（跨 Desktop→CLI references-library）
    const refIdx = await readReferencesIndexZeroWrite(junctionRoot);
    expect(Array.isArray(refIdx.items)).toBe(true);
    const extDocDir = makeTempRoot("p0-b5a-ext-doc-");
    const extDocPath = path.join(extDocDir, "note.txt");
    writeFileSync(extDocPath, "参考文档测试正文。\n", "utf8");
    const importedDoc = await importReferenceDocuments(junctionRoot, {
      filePaths: [extDocPath],
      title: "测试参考文档",
    });
    expect(importedDoc.ok).toBe(true);

    // 5) /api/media/ingest 通过 Junction 打开的会话执行真实批量入库（跨 Desktop→CLI media-ingest）
    const extMediaDir = makeTempRoot("p0-b5a-ingest-");
    const extPng = path.join(extMediaDir, "shot_001.png");
    writeFileSync(extPng, PNG_BYTES);
    const token = "u002-ingest-token";
    const handler = createRequestHandler({ token, allowedOrigins: [] }, session);
    const ingestRes = await sendPausedPost(handler, {
      token,
      pathname: "/api/media/ingest",
      body: {
        mode: "batch",
        sourceDir: extMediaDir,
        dryRun: false,
      },
      onSuspended: async () => undefined,
    });
    expect(ingestRes.status).toBe(200);
    expect(ingestRes.body.ok).toBe(true);

    await session.close();
  }, 60_000);
});

describe("U-011: review-routes 读取请求体期间会话关闭或切换项目的竞态防护与写后刷新守卫", () => {
  it("1. 读取请求体期间 session.close()：/keep、/annotate、/annotations/status、/revert 均返回 not-open，绝不 NPE 抛 500", async () => {
    const { projectRoot: projA } = await createSampleProject("u011-close");
    await initOrReadReviewBaseline(projA, { force: true });

    const token = "u011-close-token";

    const cases: Array<{ pathname: string; body: unknown }> = [
      { pathname: "/api/review/external/keep", body: { relPaths: ["01_概念策划/故事内核.md"] } },
      { pathname: "/api/review/external/revert", body: { relPaths: ["01_概念策划/故事内核.md"] } },
      {
        pathname: "/api/review/external/annotate",
        body: { relPath: "01_概念策划/故事内核.md", instruction: "关闭会话时不应 NPE" },
      },
      {
        pathname: "/api/review/external/annotations/status",
        body: { annotationId: "ann-fake-1", status: "resolved" },
      },
    ];

    for (const testCase of cases) {
      // session.close() 是一次性终态关闭，每轮使用独立会话复现「请求体读取中关闭会话」
      const session = createProjectSession();
      openedSessions.push(session);
      const handler = createRequestHandler({ token, allowedOrigins: [] }, session);
      const opened = await session.openProject(projA);
      expect(opened.ok).toBe(true);
      const outcome = await sendPausedPost(handler, {
        token,
        pathname: testCase.pathname,
        body: testCase.body,
        onSuspended: async () => {
          await session.close();
        },
      });
      expect(outcome.status, testCase.pathname).toBe(200);
      expect(outcome.body.ok, testCase.pathname).toBe(false);
      expect((outcome.body.error as { code: string }).code, testCase.pathname).toBe("not-open");
    }
  });

  it("2. 读取请求体期间切换项目：全部 9 个外部审阅写路由均返回 409 project-switched，零跨项目写入", async () => {
    const { projectRoot: projA } = await createSampleProject("u011-ext-a");
    const { projectRoot: projB } = await createSampleProject("u011-ext-b");
    const coreRel = "01_概念策划/故事内核.md";

    await initOrReadReviewBaseline(projA, { force: true });
    await initOrReadReviewBaseline(projB, { force: true });

    // 给项目 A 和项目 B 各自制造可命中的外部变更与批次，验证切项目后不会误伤项目 B
    writeFileSync(path.join(projA, "01_概念策划", "故事内核.md"), "# 故事内核\n\n项目 A 改后内容。\n", "utf8");
    const batchA = (await pushReviewBatch({ projectRoot: projA, title: "A 批次", summary: "A" })).batch.batchId;

    const projBOriginalAfter = "# 故事内核\n\n项目 B 改后内容。\n";
    writeFileSync(path.join(projB, "01_概念策划", "故事内核.md"), projBOriginalAfter, "utf8");

    const session = createProjectSession();
    openedSessions.push(session);
    const token = "u011-ext-switch-token";
    const handler = createRequestHandler({ token, allowedOrigins: [] }, session);

    const routes: Array<{ pathname: string; body: unknown }> = [
      { pathname: "/api/review/external/keep", body: { batchId: batchA, relPaths: [coreRel] } },
      { pathname: "/api/review/external/revert", body: { batchId: batchA, relPaths: [coreRel] } },
      {
        pathname: "/api/review/external/partial",
        body: { batchId: batchA, relPath: coreRel, keepFieldKeys: ["body"], revertFieldKeys: [] },
      },
      { pathname: "/api/review/external/realign-auto", body: { batchId: batchA, relPaths: [coreRel] } },
      { pathname: "/api/review/external/baseline-init", body: {} },
      { pathname: "/api/review/external/archive", body: { keepRecent: 5 } },
      { pathname: "/api/review/external/dismiss", body: { batchId: batchA, relPaths: [coreRel], reason: "test" } },
      { pathname: "/api/review/external/annotate", body: { relPath: coreRel, instruction: "不应落到项目 B" } },
      {
        pathname: "/api/review/external/annotations/status",
        body: { annotationId: "ann-test-1", status: "resolved" },
      },
    ];

    for (const route of routes) {
      const openedA = await session.openProject(projA);
      expect(openedA.ok).toBe(true);
      const refreshSpy = vi.spyOn(session, "refreshProject");
      try {
        const outcome = await sendPausedPost(handler, {
          token,
          pathname: route.pathname,
          body: route.body,
          onSuspended: async () => {
            const openedB = await session.openProject(projB);
            expect(openedB.ok).toBe(true);
          },
        });
        expect(outcome.status, route.pathname).toBe(409);
        expect(outcome.body.ok, route.pathname).toBe(false);
        expect((outcome.body.error as { code: string }).code, route.pathname).toBe("project-switched");
        expect(refreshSpy, route.pathname).not.toHaveBeenCalled();
      } finally {
        refreshSpy.mockRestore();
      }
    }

    // 确认项目 A 与项目 B 磁盘内容均未被静默篡改
    expect(readFileSync(path.join(projA, "01_概念策划", "故事内核.md"), "utf8")).toBe("# 故事内核\n\n项目 A 改后内容。\n");
    expect(readFileSync(path.join(projB, "01_概念策划", "故事内核.md"), "utf8")).toBe(projBOriginalAfter);
    expect(existsSync(path.join(projB, ".cranefilm", "review-annotations.json"))).toBe(false);
  }, 60_000);

  it("3. 读取请求体期间切换项目：全部 7 个提案写路由在同名提案 ID 碰撞下均返回 409 project-switched，项目 B 提案零篡改", async () => {
    const { projectRoot: projA } = await createSampleProject("u011-prop-a");
    const { projectRoot: projB } = await createSampleProject("u011-prop-b");
    const sharedId = "prop-20261225-0001";

    seedPendingProposal(projA, sharedId, { confirmed: true });
    seedPendingProposal(projB, sharedId, { confirmed: true });
    const projBProposalPath = path.join(projB, AVW_PROPOSALS_PENDING_REL_DIR, `${sharedId}.proposal.json`);
    const projBProposalBefore = readFileSync(projBProposalPath, "utf8");
    const projBShotPath = path.join(projB, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md");
    const projBShotBefore = readFileSync(projBShotPath, "utf8");

    const session = createProjectSession();
    openedSessions.push(session);
    const token = "u011-prop-switch-token";
    const handler = createRequestHandler({ token, allowedOrigins: [] }, session);

    const proposalRoutes: Array<{ pathname: string; body: unknown }> = [
      { pathname: `/api/proposals/${sharedId}/reject`, body: {} },
      { pathname: `/api/proposals/${sharedId}/confirm`, body: { targets: [{ index: 0, confirmed: false }] } },
      { pathname: `/api/proposals/${sharedId}/apply`, body: {} },
      { pathname: `/api/proposals/${sharedId}/rollback`, body: {} },
      { pathname: `/api/proposals/${sharedId}/comments`, body: { body: "不应写入项目 B" } },
      { pathname: `/api/proposals/${sharedId}/iterate`, body: {} },
      { pathname: `/api/proposals/${sharedId}/rebase`, body: {} },
    ];

    for (const route of proposalRoutes) {
      const openedA = await session.openProject(projA);
      expect(openedA.ok).toBe(true);
      const outcome = await sendPausedPost(handler, {
        token,
        pathname: route.pathname,
        body: route.body,
        onSuspended: async () => {
          const openedB = await session.openProject(projB);
          expect(openedB.ok).toBe(true);
        },
      });
      expect(outcome.status, route.pathname).toBe(409);
      expect(outcome.body.ok, route.pathname).toBe(false);
      expect((outcome.body.error as { code: string }).code, route.pathname).toBe("project-switched");
    }

    // 项目 B 的同名提案与镜头文档必须一字未改
    expect(readFileSync(projBProposalPath, "utf8")).toBe(projBProposalBefore);
    expect(readFileSync(projBShotPath, "utf8")).toBe(projBShotBefore);
  }, 60_000);

  it("4. 写盘期间项目已切换时：服务层使用固定 source 操作旧项目，且不触发新项目的 session.refreshProject()", async () => {
    const { projectRoot: projA } = await createSampleProject("u011-mid-a");
    const { projectRoot: projB } = await createSampleProject("u011-mid-b");
    const coreRel = "01_概念策划/故事内核.md";

    await initOrReadReviewBaseline(projA, { force: true });
    await initOrReadReviewBaseline(projB, { force: true });
    writeFileSync(path.join(projA, "01_概念策划", "故事内核.md"), "# 故事内核\n\n项目 A 待撤回改动。\n", "utf8");
    const projBModified = "# 故事内核\n\n项目 B 应原样保留。\n";
    writeFileSync(path.join(projB, "01_概念策划", "故事内核.md"), projBModified, "utf8");

    const session = createProjectSession();
    openedSessions.push(session);
    expect((await session.openProject(projA)).ok).toBe(true);
    const sourceA = session.dataSource!;

    // 模拟路由拿到 sourceA 后、服务落盘完成前会话已经切到项目 B
    expect((await session.openProject(projB)).ok).toBe(true);
    expect(session.dataSource).not.toBe(sourceA);

    const refreshSpy = vi.spyOn(session, "refreshProject");
    try {
      const rev = await revertExternalReviewItems(
        session,
        { batchId: UNPUSHED_BATCH_ID, relPaths: [coreRel] },
        { source: sourceA },
      );
      expect(rev.ok).toBe(true);
      // 仅恢复项目 A，项目 B 丝毫未动，且未错误刷新项目 B 的会话快照
      expect(readFileSync(path.join(projA, "01_概念策划", "故事内核.md"), "utf8")).toBe("# 故事内核\n\n原始基线版本。\n");
      expect(readFileSync(path.join(projB, "01_概念策划", "故事内核.md"), "utf8")).toBe(projBModified);
      expect(refreshSpy).not.toHaveBeenCalled();
    } finally {
      refreshSpy.mockRestore();
    }
  });
});
