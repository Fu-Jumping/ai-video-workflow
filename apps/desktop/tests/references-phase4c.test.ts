import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importProjectReference, readReferencesIndexReadOnly } from "ai-video-workflow/lib/references-library";

import { createRequestHandler } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const fixtures: HealthCheckFixture[] = [];
const servers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
  for (const dir of tempDirs.splice(0).reverse()) await rm(dir, { recursive: true, force: true });
});

function buildMinimalMp4(tag = "avw2"): Buffer {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(24, 0);
  head.write("ftyp", 4, "ascii");
  head.write("isom", 8, "ascii");
  head.write(tag.slice(0, 4).padEnd(4, "0"), 16, "ascii");
  return head;
}

async function startFixtureServer(options?: { disableResearch?: boolean; readonly?: boolean }) {
  const fixture = await createHealthCheckFixture("phase4c-refs");
  fixtures.push(fixture);
  if (options?.disableResearch) {
    const configPath = path.join(fixture.projectRoot, "project.config.yaml");
    const raw = await readFile(configPath, "utf8");
    await writeFile(configPath, raw.replace(/(research_step:\s*\n\s*enabled:\s*)true/u, "$1false"), "utf8");
  }
  const session = createProjectSession(
    options?.readonly ? { env: { AVW_DESKTOP_WRITE_MODE: "readonly" } } : {},
  );
  expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
  const server = createServer(createRequestHandler({ token: "p4c-token", allowedOrigins: [] }, session));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  async function request(method: "GET" | "POST", reqPath: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: {
        authorization: "Bearer p4c-token",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  }

  return { fixture, session, request };
}

describe("方向 4 切片 2（模块 4C）：桌面参考库端点扩展与跨端 .avw/references.json 互通", () => {
  it("POST /api/project/references/import 支持 allowVideo 与结构化来源字段，meta 端点更新字段并拦截非法 sourceUrl", async () => {
    const h = await startFixtureServer();
    const mp4 = buildMinimalMp4("mov1");

    const importedVideo = await h.request("POST", "/api/project/references/import", {
      bytesBase64: mp4.toString("base64"),
      fileName: "camera-pan.mp4",
      allowVideo: true,
      title: "长镜头运镜参考",
      sourceNote: "缓推节奏",
      sourcePlatform: "Runway",
      sourceModel: "Gen-4",
      sourcePrompt: "slow dolly in through misty market",
      sourceUrl: "https://example.invalid/video-ref",
      tags: ["运镜", "雾气"],
      batchNote: "参考组 A",
    });
    expect(importedVideo.status).toBe(200);
    expect(importedVideo.body.ok).toBe(true);
    expect(importedVideo.body.data.item.mediaKind).toBe("video");
    expect(importedVideo.body.data.item.title).toBe("长镜头运镜参考");
    expect(importedVideo.body.data.item.sourcePlatform).toBe("Runway");
    expect(importedVideo.body.data.item.sourceModel).toBe("Gen-4");
    expect(importedVideo.body.data.item.tags).toEqual(["运镜", "雾气"]);

    const refId = importedVideo.body.data.item.id as string;

    // 拦截 javascript: 注入网址
    const badUrl = await h.request("POST", `/api/project/references/${encodeURIComponent(refId)}/meta`, {
      sourceUrl: "javascript:alert(1)",
    });
    expect(badUrl.body.ok).toBe(false);
    expect(badUrl.body.error.code).toBe("invalid-source-url");

    // 正常更新结构化来源字段
    const updated = await h.request("POST", `/api/project/references/${encodeURIComponent(refId)}/meta`, {
      title: "修改后的运镜标题",
      sourceNote: "改成手持微晃",
      sourcePlatform: "Seedance",
      sourceModel: "Seedance 2.5",
      sourcePrompt: "handheld close tracking shot\nwarm lantern light",
      sourceUrl: "https://example.invalid/updated",
      tags: ["手持", "夜戏"],
      batchNote: "修订一轮",
    });
    expect(updated.body.ok).toBe(true);
    expect(updated.body.data.title).toBe("修改后的运镜标题");
    expect(updated.body.data.sourcePlatform).toBe("Seedance");
    expect(updated.body.data.sourcePrompt).toContain("warm lantern light");

    // 跨端互通：CLI 只读函数立刻读到桌面端写入的完整字段
    const cliRead = await readReferencesIndexReadOnly(h.fixture.projectRoot);
    expect(cliRead.ok).toBe(true);
    if (cliRead.ok) {
      expect(cliRead.items).toHaveLength(1);
      expect(cliRead.items[0]?.kind).toBe("video");
      expect(cliRead.items[0]?.title).toBe("修改后的运镜标题");
      expect(cliRead.items[0]?.sourcePlatform).toBe("Seedance");
    }
  });

  it("POST /api/project/references/import-doc 按 Step 0 开关分流，GET /api/project/references 将文档独立返回于 documents 且不污染 5 页签计数", async () => {
    const extRoot = await mkdtemp(path.join(tmpdir(), "avw-p4c-ext-"));
    tempDirs.push(extRoot);
    const docA = path.join(extRoot, "costume-guide.md");
    await writeFile(docA, "# 服装考据文档\n\n明代布衣细节。\n", "utf8");

    // 1) Step 0 开启项目 -> 归入 00_前期研究/_资料库/SRC-0001/raw/
    const researchSrv = await startFixtureServer({ disableResearch: false });
    const imgBuf = buildValidMockPngBuffer(12, 12, [40, 120, 200, 255]);
    const imgImport = await researchSrv.request("POST", "/api/project/references/import", {
      bytesBase64: imgBuf.toString("base64"),
      fileName: "color-key.png",
    });
    expect(imgImport.body.ok).toBe(true);

    const docImport1 = await researchSrv.request("POST", "/api/project/references/import-doc", {
      filePaths: [docA],
      title: "服饰考据简报",
      sourceNote: "第二场造型参考",
      sourceUrl: "https://example.invalid/costume",
      tags: ["服饰"],
    });
    expect(docImport1.status).toBe(200);
    expect(docImport1.body.ok).toBe(true);
    expect(docImport1.body.data.imported).toBe(1);
    expect(docImport1.body.data.deduplicated).toBe(0);
    expect(docImport1.body.data.items[0]?.sourceId).toBe("SRC-0001");
    expect(docImport1.body.data.items[0]?.storageBucket).toBe("research");

    // GET /api/project/references：counts 严格只计 1 张视觉参考，documents 单独含 1 份文档
    const listed1 = await researchSrv.request("GET", "/api/project/references?filter=all");
    expect(listed1.body.ok).toBe(true);
    expect(listed1.body.data.items).toHaveLength(1);
    expect(listed1.body.data.counts).toEqual({
      all: 1,
      external: 1,
      freeform_gen: 0,
      unreferenced: 1,
      missing: 0,
    });
    expect(listed1.body.data.documents).toHaveLength(1);
    expect(listed1.body.data.documents[0]?.sourceId).toBe("SRC-0001");
    expect(listed1.body.data.documents[0]?.title).toBe("服饰考据简报");

    // 2) Step 0 关闭项目 -> 归入 assets/library/docs/DOC-0001/raw/，且 CLI 写入同样被桌面端读取
    const scriptSrv = await startFixtureServer({ disableResearch: true });
    const docB = path.join(extRoot, "world-notes.txt");
    await writeFile(docB, "世界观地理草稿", "utf8");

    const docImport2 = await scriptSrv.request("POST", "/api/project/references/import-doc", {
      filePaths: [docB],
      title: "世界观笔记",
    });
    expect(docImport2.body.ok).toBe(true);
    expect(docImport2.body.data.items[0]?.sourceId).toBe("DOC-0001");
    expect(docImport2.body.data.items[0]?.storageBucket).toBe("docs");
    expect(docImport2.body.data.items[0]?.relativePath).toBe("assets/library/docs/DOC-0001/raw/world-notes.txt");

    // CLI 额外收编一张图和一个文档 -> 桌面端 GET 立即可见
    const cliPng = path.join(extRoot, "cli-ref.png");
    await writeFile(cliPng, buildValidMockPngBuffer(16, 16, [200, 60, 60, 255]));
    await importProjectReference(scriptSrv.fixture.projectRoot, {
      source: cliPng,
      sourcePlatform: "Midjourney",
      sourceNote: "CLI 收编进来的参考图",
    });
    const listed2 = await scriptSrv.request("GET", "/api/project/references?filter=all");
    expect(listed2.body.data.items).toHaveLength(1);
    expect(listed2.body.data.items[0]?.sourcePlatform).toBe("Midjourney");
    expect(listed2.body.data.documents).toHaveLength(1);
  });

  it("只读模式拦截 POST /api/project/references/import-doc", async () => {
    const extRoot = await mkdtemp(path.join(tmpdir(), "avw-p4c-ro-"));
    tempDirs.push(extRoot);
    const docPath = path.join(extRoot, "ro.md");
    await mkdir(extRoot, { recursive: true });
    await writeFile(docPath, "# RO\n", "utf8");

    const roSrv = await startFixtureServer({ readonly: true });
    const res = await roSrv.request("POST", "/api/project/references/import-doc", { filePaths: [docPath] });
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe("write-mode-readonly");
  });
});
