// B0-B —— C-22 avw-media:// 四重校验协议回归测试（包含目录连接逃逸、Range 206 与 nosniff）。
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAvwMediaHandler } from "../electron/media-protocol.js";

let sandboxDir: string;
let projectRoot: string;
let outsideDir: string;

beforeEach(async () => {
  sandboxDir = await mkdtemp(path.join(tmpdir(), "avw-media-proto-"));
  projectRoot = path.join(sandboxDir, "project");
  outsideDir = path.join(sandboxDir, "outside");
  await mkdir(path.join(projectRoot, "outputs"), { recursive: true });
  await mkdir(path.join(projectRoot, ".cranefilm", "cache"), { recursive: true });
  await mkdir(path.join(projectRoot, ".git"), { recursive: true });
  await mkdir(path.join(projectRoot, "folder.png"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  await writeFile(path.join(projectRoot, "outputs", "shot 1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(path.join(projectRoot, "outputs", "frame.bmp"), Buffer.from([0x42, 0x4d, 0x10, 0x00]));
  await writeFile(path.join(projectRoot, "outputs", "clip.mp4"), Buffer.from("0123456789abcdef"));
  await writeFile(path.join(projectRoot, ".cranefilm", "cache", "thumb.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(path.join(projectRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(projectRoot, ".git", "secret-img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(path.join(projectRoot, ".env"), "SECRET=1\n");
  await writeFile(path.join(projectRoot, ".env.png"), "hidden");
  await writeFile(path.join(projectRoot, "outputs", "data.json"), "{}");
  await writeFile(path.join(projectRoot, "outputs", "notes.md"), "# md");
  await writeFile(path.join(projectRoot, "outputs", "page.html"), "<h1>hi</h1>");
  await writeFile(path.join(projectRoot, "outputs", "cfg.yaml"), "a: 1\n");
  await writeFile(path.join(projectRoot, "outputs", "readme.txt"), "txt");
  await writeFile(path.join(outsideDir, "secret.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  await symlink(
    outsideDir,
    path.join(projectRoot, "outputs", "escape-link"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await symlink(
    path.join(projectRoot, ".git"),
    path.join(projectRoot, "outputs", "sneaky-git"),
    process.platform === "win32" ? "junction" : "dir",
  );
});

afterEach(async () => {
  await rm(sandboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("electron/media-protocol 四重校验（C-22）", () => {
  it("① 无已打开项目、错误 host/凭据/端口返 403，非 GET/HEAD 返 405", async () => {
    const noProjectHandler = createAvwMediaHandler({ getProjectRoot: () => null });
    expect((await noProjectHandler(new Request("avw-media://project/outputs/clip.mp4"))).status).toBe(403);

    const handler = createAvwMediaHandler({ getProjectRoot: () => projectRoot });
    expect((await handler(new Request("avw-media://project/outputs/clip.mp4", { method: "POST" }))).status).toBe(405);
    expect((await handler(new Request("avw-media://project/outputs/clip.mp4", { method: "DELETE" }))).status).toBe(405);

    for (const badUrl of [
      "avw-media://other/outputs/clip.mp4",
      "avw-media://user:pw@project/outputs/clip.mp4",
      "avw-media://project:8080/outputs/clip.mp4",
      "avw-media://project/",
    ]) {
      // 标准 Fetch Request 构造器本身禁止内嵌凭据；使用最小 Request 形态模拟 Electron 原生传入以验证四重校验兜底。
      const fakeReq = { url: badUrl, method: "GET", headers: new Headers() } as unknown as Request;
      const res = await handler(fakeReq);
      expect(res.status, badUrl).toBe(403);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });

  it("② 拦截编码/原始遍历、空字节、反斜杠、盘符冒号及非 .cranefilm 隐藏敏区", async () => {
    const fetchFile = vi.fn();
    const handler = createAvwMediaHandler({ getProjectRoot: () => projectRoot, fetchFile });

    const blockedUrls = [
      "avw-media://project/../outside/secret.png",
      "avw-media://project/%2e%2e/outside/secret.png",
      "avw-media://project/outputs/../../outside/secret.png",
      "avw-media://project/outputs%2fshot%201.png",
      "avw-media://project/outputs%5cshot%201.png",
      "avw-media://project/outputs\\shot%201.png",
      "avw-media://project/outputs//shot%201.png",
      "avw-media://project/outputs/./shot%201.png",
      "avw-media://project/outputs/shot%00.png",
      "avw-media://project/C:/Windows/win.ini",
      "avw-media://project/.git/HEAD",
      "avw-media://project/.env",
      "avw-media://project/.env.png",
    ];
    for (const url of blockedUrls) {
      const fakeReq = { url, method: "GET", headers: new Headers() } as unknown as Request;
      const res = await handler(fakeReq);
      expect(res.status, url).toBe(403);
    }
    // 若外层 Fetch Request 已先将标准 URL 折返为 avw-media://project/outside/secret.png，仍限于项目根内且绝不读取项目外文件。
    const normalizedReqRes = await handler(new Request("avw-media://project/../outside/secret.png"));
    expect([403, 404]).toContain(normalizedReqRes.status);
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("③ realpath 封死 junction/symlink 逃逸，缺失返 404，目录返 403", async () => {
    const fetchFile = vi.fn();
    const handler = createAvwMediaHandler({ getProjectRoot: () => projectRoot, fetchFile });

    expect((await handler(new Request("avw-media://project/outputs/escape-link/secret.png"))).status).toBe(403);
    expect((await handler(new Request("avw-media://project/outputs/sneaky-git/secret-img.png"))).status).toBe(403);
    expect((await handler(new Request("avw-media://project/outputs/missing.png"))).status).toBe(404);
    expect((await handler(new Request("avw-media://project/folder.png"))).status).toBe(403);
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("④ 非媒体文件一概返 403；合法媒体放行 .cranefilm 与正常路径并透传 Range 206 及 nosniff", async () => {
    const fetchFile = vi.fn(async (fileUrl: string, init: { method: string; headers: Headers }) => {
      return new Response("2345", {
        status: init.headers.has("range") ? 206 : 200,
        headers: {
          "content-type": fileUrl.endsWith(".mp4") ? "video/mp4" : "image/png",
          "content-range": "bytes 2-5/16",
        },
      });
    });
    const handler = createAvwMediaHandler({ getProjectRoot: () => projectRoot, fetchFile });

    for (const nonMedia of [
      "avw-media://project/outputs/data.json",
      "avw-media://project/outputs/notes.md",
      "avw-media://project/outputs/page.html",
      "avw-media://project/outputs/cfg.yaml",
      "avw-media://project/outputs/readme.txt",
    ]) {
      expect((await handler(new Request(nonMedia))).status, nonMedia).toBe(403);
    }

    const okMedia = await handler(
      new Request("avw-media://project/outputs/clip.mp4", {
        method: "GET",
        headers: {
          Range: "bytes=2-5",
          "If-Range": '"etag-1"',
          "If-None-Match": '"etag-0"',
          "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT",
          "X-Evil-Header": "should-not-forward",
        },
      }),
    );
    expect(okMedia.status).toBe(206);
    expect(okMedia.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(fetchFile).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchFile.mock.calls[0]!;
    expect(calledUrl).toBe(pathToFileURL(await import("node:fs/promises").then((fs) => fs.realpath(path.join(projectRoot, "outputs", "clip.mp4")))).toString());
    expect(calledInit.method).toBe("GET");
    expect(calledInit.headers.get("range")).toBe("bytes=2-5");
    expect(calledInit.headers.get("if-range")).toBe('"etag-1"');
    expect(calledInit.headers.get("if-none-match")).toBe('"etag-0"');
    expect(calledInit.headers.get("if-modified-since")).toBe("Wed, 21 Oct 2015 07:28:00 GMT");
    expect(calledInit.headers.get("x-evil-header")).toBeNull();

    // .cranefilm 内缓存图片与含空格文件名同样允许；HEAD 与 204/304 无体响应显式置空 body 且不抛错
    const avwThumb = await handler(new Request("avw-media://project/.cranefilm/cache/thumb.png", { method: "HEAD" }));
    expect(avwThumb.status).toBe(200);
    expect(avwThumb.body).toBeNull();
    const spaced = await handler(new Request("avw-media://project/outputs/shot%201.png"));
    expect(spaced.status).toBe(200);

    const notModifiedHandler = createAvwMediaHandler({
      getProjectRoot: () => projectRoot,
      fetchFile: async () => new Response(null, { status: 304 }),
    });
    const notModified = await notModifiedHandler(new Request("avw-media://project/outputs/shot%201.png"));
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // F-P1-33：.bmp 与 media-ingest 统一放行并带 image/bmp 与 Cache-Control: no-store
    const bmpHandler = createAvwMediaHandler({
      getProjectRoot: () => projectRoot,
      fetchFile: async () => new Response(Buffer.from([0x42, 0x4d, 0x10, 0x00]), { status: 200 }),
    });
    const bmpRes = await bmpHandler(new Request("avw-media://project/outputs/frame.bmp?v=123"));
    expect(bmpRes.status).toBe(200);
    expect(bmpRes.headers.get("Content-Type")).toBe("image/bmp");
    expect(bmpRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(bmpRes.headers.get("Cache-Control")).toBe("no-store");
  });

  it("U1-01 & U1-02: 默认 node:fs 直出支持 200/HEAD/206/416 完整 Range、全 MIME 与无条件 Cache-Control: no-store", async () => {
    await writeFile(path.join(projectRoot, "outputs", "empty.mp4"), Buffer.alloc(0));
    await writeFile(path.join(projectRoot, "outputs", "audio.mp3"), Buffer.from("ID3-audio"));
    await writeFile(path.join(projectRoot, "outputs", "clip.webm"), Buffer.from("webm-data"));

    let activeRoot = projectRoot;
    const handler = createAvwMediaHandler({ getProjectRoot: () => activeRoot });

    // 普通 GET 200：Accept-Ranges / Content-Length / Content-Type / Cache-Control: no-store
    const fullRes = await handler(new Request("avw-media://project/outputs/clip.mp4"));
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(fullRes.headers.get("Content-Length")).toBe("16");
    expect(fullRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(fullRes.headers.get("Cache-Control")).toBe("no-store");
    expect(fullRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await fullRes.text()).toBe("0123456789abcdef");

    // 普通 HEAD 200：无 body，仍保留完整长度与头
    const headRes = await handler(new Request("avw-media://project/outputs/clip.mp4", { method: "HEAD" }));
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();
    expect(headRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(headRes.headers.get("Content-Length")).toBe("16");
    expect(headRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(headRes.headers.get("Cache-Control")).toBe("no-store");

    // 单区间 bytes=start-end -> 206 Partial Content
    const boundedRes = await handler(
      new Request("avw-media://project/outputs/clip.mp4", { headers: { Range: "bytes=2-5" } }),
    );
    expect(boundedRes.status).toBe(206);
    expect(boundedRes.headers.get("Content-Range")).toBe("bytes 2-5/16");
    expect(boundedRes.headers.get("Content-Length")).toBe("4");
    expect(boundedRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(boundedRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(boundedRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await boundedRes.text()).toBe("2345");

    // 开放尾部 bytes=start- -> 206
    const openEndRes = await handler(
      new Request("avw-media://project/outputs/clip.mp4", { headers: { Range: "bytes=10-" } }),
    );
    expect(openEndRes.status).toBe(206);
    expect(openEndRes.headers.get("Content-Range")).toBe("bytes 10-15/16");
    expect(openEndRes.headers.get("Content-Length")).toBe("6");
    expect(await openEndRes.text()).toBe("abcdef");

    // 末尾后缀 bytes=-suffix -> 206
    const suffixRes = await handler(
      new Request("avw-media://project/outputs/clip.mp4", { headers: { Range: "bytes=-4" } }),
    );
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get("Content-Range")).toBe("bytes 12-15/16");
    expect(suffixRes.headers.get("Content-Length")).toBe("4");
    expect(await suffixRes.text()).toBe("cdef");

    // 超出总长的上界裁剪到 size - 1
    const clampedRes = await handler(
      new Request("avw-media://project/outputs/clip.mp4", { headers: { Range: "bytes=12-999" } }),
    );
    expect(clampedRes.status).toBe(206);
    expect(clampedRes.headers.get("Content-Range")).toBe("bytes 12-15/16");
    expect(clampedRes.headers.get("Content-Length")).toBe("4");
    expect(await clampedRes.text()).toBe("cdef");

    // 越界 / 倒置 / -0 Range -> 416 + Content-Range: bytes */size
    for (const invalidRange of ["bytes=16-20", "bytes=16-", "bytes=8-3", "bytes=-0"]) {
      const res416 = await handler(
        new Request("avw-media://project/outputs/clip.mp4", { headers: { Range: invalidRange } }),
      );
      expect(res416.status, invalidRange).toBe(416);
      expect(res416.headers.get("Content-Range")).toBe("bytes */16");
      expect(res416.headers.get("Accept-Ranges")).toBe("bytes");
      expect(res416.headers.get("Cache-Control")).toBe("no-store");
    }

    // 空文件：普通 GET 返 200 (0 字节)，Range 返 416 (bytes */0)
    const emptyOk = await handler(new Request("avw-media://project/outputs/empty.mp4"));
    expect(emptyOk.status).toBe(200);
    expect(emptyOk.headers.get("Content-Length")).toBe("0");
    expect((await emptyOk.arrayBuffer()).byteLength).toBe(0);
    const empty416 = await handler(
      new Request("avw-media://project/outputs/empty.mp4", { headers: { Range: "bytes=0-1" } }),
    );
    expect(empty416.status).toBe(416);
    expect(empty416.headers.get("Content-Range")).toBe("bytes */0");

    // 已中止的请求抵达时直接返回 499 空体响应且带 no-store，不打开流也不折叠为 404
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedGet = await handler(
      new Request("avw-media://project/outputs/clip.mp4", { signal: abortedController.signal }),
    );
    expect(abortedGet.status).toBe(499);
    expect(abortedGet.headers.get("Cache-Control")).toBe("no-store");
    expect((await abortedGet.arrayBuffer()).byteLength).toBe(0);

    const abortedRange = await handler(
      new Request("avw-media://project/outputs/clip.mp4", {
        headers: { Range: "bytes=2-5" },
        signal: abortedController.signal,
      }),
    );
    expect(abortedRange.status).toBe(499);
    expect(abortedRange.headers.get("Cache-Control")).toBe("no-store");
    expect((await abortedRange.arrayBuffer()).byteLength).toBe(0);

    // D05a-01: 仅对 Origin: null（file://）与白名单 allowedOrigins 回传精准 CORS 头，绝不回传 * 或信任外部站点
    const corsHandler = createAvwMediaHandler({
      getProjectRoot: () => activeRoot,
      allowedOrigins: ["http://127.0.0.1:5173"],
    });
    const nullOriginRes = await corsHandler(
      new Request("avw-media://project/outputs/clip.mp4", { headers: { Origin: "null" } }),
    );
    expect(nullOriginRes.headers.get("Access-Control-Allow-Origin")).toBe("null");
    expect(nullOriginRes.headers.get("Vary")).toBe("Origin");

    for (const allowedDest of ["image", "audio", "video", "track"]) {
      const res = await corsHandler(
        new Request("avw-media://project/outputs/clip.mp4", {
          headers: { Origin: "null", "Sec-Fetch-Dest": allowedDest },
        }),
      );
      expect(res.headers.get("Access-Control-Allow-Origin"), allowedDest).toBe("null");
      expect(res.headers.get("Vary"), allowedDest).toBe("Origin");
    }

    for (const deniedDest of ["empty", "document", "iframe", "script"]) {
      const res = await corsHandler(
        new Request("avw-media://project/outputs/clip.mp4", {
          headers: { Origin: "null", "Sec-Fetch-Dest": deniedDest },
        }),
      );
      expect(res.headers.get("Access-Control-Allow-Origin"), deniedDest).toBeNull();
    }

    const devOriginRes = await corsHandler(
      new Request("avw-media://project/outputs/clip.mp4", { headers: { Origin: "http://127.0.0.1:5173" } }),
    );
    expect(devOriginRes.headers.get("Access-Control-Allow-Origin")).toBe("http://127.0.0.1:5173");
    expect(devOriginRes.headers.get("Vary")).toBe("Origin");

    const evilOriginRes = await corsHandler(
      new Request("avw-media://project/outputs/clip.mp4", { headers: { Origin: "https://evil.example" } }),
    );
    expect(evilOriginRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const noOriginRes = await corsHandler(new Request("avw-media://project/outputs/clip.mp4"));
    expect(noOriginRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    // 常规图片（无 ?v= 且非封面目录）同样无条件返回 Cache-Control: no-store 与正确 MIME
    const pngRes = await handler(new Request("avw-media://project/outputs/shot%201.png"));
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("Content-Type")).toBe("image/png");
    expect(pngRes.headers.get("Cache-Control")).toBe("no-store");
    const bmpNativeRes = await handler(new Request("avw-media://project/outputs/frame.bmp"));
    expect(bmpNativeRes.headers.get("Content-Type")).toBe("image/bmp");
    expect(bmpNativeRes.headers.get("Cache-Control")).toBe("no-store");
    const mp3Res = await handler(new Request("avw-media://project/outputs/audio.mp3"));
    expect(mp3Res.headers.get("Content-Type")).toBe("audio/mpeg");
    const webmRes = await handler(new Request("avw-media://project/outputs/clip.webm"));
    expect(webmRes.headers.get("Content-Type")).toBe("video/webm");

    // 切换项目后同名路径立刻返回新项目文件且仍带 no-store
    const projectB = path.join(sandboxDir, "project-b");
    await mkdir(path.join(projectB, "outputs"), { recursive: true });
    await writeFile(path.join(projectB, "outputs", "clip.mp4"), Buffer.from("PROJECT-B-VIDEO!"));
    activeRoot = projectB;
    const projectBRes = await handler(new Request("avw-media://project/outputs/clip.mp4"));
    expect(projectBRes.status).toBe(200);
    expect(projectBRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await projectBRes.text()).toBe("PROJECT-B-VIDEO!");
  });
});
