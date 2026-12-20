// Round 3 Electron 壳、有损 WebP（VP8/ALPH）与桌面后端加固回归测试（全离线、零额度、零个人路径）。
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { parseYaml, stringifyYaml } from "ai-video-workflow/lib/yaml";
import { SERVICE_CHILD_READY, SERVICE_CHILD_SHUTDOWN } from "../electron/service-child-protocol.js";
import { startSafeStorageProxy } from "../electron/safe-storage-proxy.js";
import { startServiceChild, type ServiceChildHandle } from "../electron/service-supervisor.js";
import { renderFcp7Xml } from "../src/service/export/fcp7xml.js";
import { renderOtioTimeline } from "../src/service/export/otio.js";
import type { ExportPlanClip } from "../src/service/export/types.js";
import { DREAMINA_BINDINGS_REL_PATH } from "../src/service/extensions/dreamina-bindings.js";
import { DREAMINA_CLI_PATH_ENV_VAR } from "../src/service/extensions/dreamina-cli-runner.js";
import { unregisterGenerationExtension } from "../src/service/extensions/generation-slot.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import {
  parsePromptFileHeader,
  previewStep5Prompt,
  readStep4Workspace,
  readStep5Workspace,
  resolveStep4Conflict,
  saveStep5Prompt,
  syncAutoPromptFiles,
} from "../src/service/project/prompt-workspace.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { saveStoryboard } from "../src/service/project/storyboard-write.js";
import { createStructureEditor } from "../src/service/project/structure-editor.js";
import { readStructureSnapshot } from "../src/service/project/structure-model.js";
import { exportCroppedCover, generateDedicatedMasterCover } from "../src/service/publish/cover-crop.js";
import { decodeWebpPixels } from "../src/service/publish/image-codecs.js";
import { readEmptyJsonObjectBody, readParsedJsonBody } from "../src/service/routes/types.js";
import { createAesGcmSecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { createRealJianyingDraftGenerator } from "../src/service/tasks/jianying-draft-runner.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

// 由 libwebp 编码的离线固定样本（无外部工具依赖、无本机路径依赖）。
const WEBP_RED_16X16 = Buffer.from(
  "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoQABAAAUAmJaACdLoB+AADsAD+82mX/mwK5rn3+//pcH6XB+lwf+i4AAA=",
  "base64",
);
const WEBP_TESTSRC_64X48 = Buffer.from(
  "UklGRvoCAABXRUJQVlA4IO4CAAAwEwCdASpAADAAPm0ykUWkIyGWrmW0QAbEtgBkDqC8AOlKszzP8YP2A6SXXruH+wGWu8geAB+GfyA+wD1AP5z+PXAA/Sf9Y+EA/2vUeegB5QX+q/3Xwhfsz+qHtAZoB2Af25VgOrLlN9cD9APYA/SATQCW8FlUoSYVgcVVqcqHoipWfCtsr3yBk5ozSmYyANy+sQ/YUc2Kpq8U14BGCt9xNQAA/vfbGfoKCocv+D9tUXVxcEW+pnNNgzXXgIJAwltNy/jxMP2X+sdWzfyFSXwji2AJBo5/H6/jlaz+riV2amvZAHwFum4uLJGg5Lh9q3//wFwsjXZ65z7PW3pCvmQa+Ptd5I78/RaEvkikglzvHBYTWn6/RaTH66KHH424/385rG1jHUhB7hXvvaz80IFbKvWabEHP9Kl2WIrVz0ZYpIN+NRdPLmfU2xzLyTW4JOaj5Vu9x34ebmPGZzcRq4qj+wNP+8F2yevwCFGiJzAFP/HL3T6D4juKp1veEs7j7MSbc/+qyfE/ExweP5MnqwcNeVrBfIjfL7+M4CGxvAPlDrRRYdn/xTEJ2bq7+N44Ec6IR78z2Dz0F2KMQ/y3hXnktj7uKUvWTrn6FHRvGcf7i9hCBzqQGMWqosDcgdWSTZSgur/QvnWk4NCkMDGzI1ivhJNTasyyhDXKZeK+D79kLUOwtyBCMLweF37m2RP5ab5ZyXh7iQpG1GpxoLro9OMMOWqMZFuGjVvsRMnsSVmLWXdLRS2zO1vVidDU/6QDMlv8gbDJN2aYRx9VIrTQepO8e3Uq9WKWHBS0JLAtnFHe3py0Kr2L2cAh+iLS8Aq4S0gwjDfbCuH7WOu9EgnGyP0krJIsMdopRGOAIJhK/rrwSfkyk7ZerqhD7x9u/yAVTq2X+SX/ct8k9+HxA+ZCshPx/xpynjvL/foZbhcyQtxBr/H6BhJGV6b3GSBHE9e+RTWGHmZq/ocFcuzw6XdITlg/ngx0uYY+2zLT4TRAAAA=",
  "base64",
);
const WEBP_TESTSRC_64X48_REF_RGB = inflateSync(
  Buffer.from(
    "eJztmXlwVdUdx793fUsSMAgmpeJUDTiCqKUouBSkQZagUIRhZCtWR2u1QFtRpE7VWrcaHcelgQ6rInWwAkbCVhGxIgouaF0RlA7FiiGBl+Tlvbucc7+dc28SIiYaGItxyp1P3tz8kZfP+Z3fOed3zgFafhxNQUQcR5wg1Ys2btOAiVuKabjUsgQJOpoCCFpESq1FNL+D5ndo+AdBHrzEwG0jCp48tTD77x6sgUfUSzMtzLQA02A6oGyRVvQP8e9C/STG4h4wcUvxWfMLiDoi9Y35Z23I3AteG3r+1iH5qZ2d63YhLeAxGQJ6oHe4/o3mJmEK5DJWgBnXDNz5poq8kk9TdyJ/Xwt8rWX5r/C3fd32dUPCUP2qgTYythZ0oNaRyBv58cfDPvgADuHQcjKWkzkifyPyJzq6SAzc+eaAHW+EaZNS8o358w34C4AGZB5knkQOtY6YNatk+3bNp+Yz7rtH5H8CUVgDTSIPM6de+tZm3QmQEZFzI+mQgK3If4V/YwfrYFMvKBojpn6b/Pa2K979J1gD1pCyRVr370oU0OxMLf+n72y5fMfbpkfL59H0x6+nXffJTtA5Av9agJaN234zYMcbKvJ1bjgPuNFojXImMt8X477YYY/fmKfHPD1yjnIpGtEpw0wZDf5+EnU6Rle9P3T364frH6hRpQ/Y8Ub/916JB1RNYBasP5r+Mlc1AbdeO3jXli+Zi4jW/J8+48Il3c8xWJOkozvRZLMfrJQQLXKk+XMo1ZZZbZkNWZR/fJ1hLe9h8U/XsuEJ1I/wGIiI1vyXdD+Hdz5qshZOZaN/FVh1FP2teitWq5vlp8fLT4836gvhOcJzAuFFtOZv8IDJlCFpk6ag7jE3K3KzLct/g/5CLTeN8deTLuDk5KZjcTWlUGbr66L4f61/DrNw98ao/HXv2/GXYRM+B1KGqQHCc0g2D35r/r7vG66aLWOk4VMXgS6CaMr8X/s3mcumXggBkDAN5Z/NUIomWsgcw5BSWj5tEcp77cI/pmthCtHP1H+Fv6ZpjqO6CUyB1VHOROamL0z/qOZP9H7AVNgaNMDW0Fy+xfiTdF0XrAar2o9/TNeiLnDqalvz1zTNNM1oojKk1IVAECKpCAIEwRfrh4O07o8WQaC3iASaEM2wdFvlNkzfEVJV0w3r2CGZL4Qg6XmeLkS78jc1S4cR0Zp/lDwkHcdpb/4GTB2GqVmWbrfmr+t6FH8ZJk+78ld6MIxwIv2O+qsRCl3Vlj6/0/7N69Bj/v+n/q2sX8f8j/kf8z/m3378o/fD8ifZDv11GC35J0N0QDd02BZk8DmZgvQOQReKRuHo8EqEeIQHo1aheYpmQvShEIrIPPqbhgXrC/LqLJGIiLYw8ZAklSGATkCMB90dSae5vx7u0QJWktXtz78TkA8kM5kv+GtqT2kbIXrYyOCAS7chWyKi/bvlKTwj7RlpX3d8daQVuagWaQ03HiKETdDXQg62IqK5cyNodn5rELoHeI03KTCTRrwDNF1tryhCMh4zzf0BxGB1QELt379Nf52wDvWHCS2WETIrg+b+XhLsHBfnggNj9deBM5AuQ7AImVfBd+DsN5jNfZ/mNg9PB1iSxQ3Mn+rmXOLlDknb3bycLrUGRJ7FLuBw8FLwJvBm+MvAclNsj/NjZIkqideJjVlzDnG/wPXEFCfvXOK0dDzhWXa2F7w+4BhkJtiyFHWPwF+JzHqDVVpQpU6Ja0NWEiuIu4g7aJZQH+Zb3Ry9azv0fxheBbJt9PeVvy376vxxjnu1xuk54gGbs4+r24LgXWT2x5g97n3Gt7naMwJL63EtrSuJn9C80EeXICcvYyA4Hvw+xKXgaCXP32nuMkuWJ/wP8rhD3WFVE68RL2RjZcR9nvVLYnI6eZ5Ez/12goYte4F9wHFITbaypZAPgc9ArLG4x3b22I6PvT72UltB/I34I3F7YJcIc1jWPjltnNTe/O9H8HDov9psk7+XCxZC9AcHx2uvh7wpJzMnj48XZF5JBts6Zaoh06ikudvFE8Q8iVsZm+mgmLiAyCcShCa7Jdg9zJ9LwJngLHjluqyw3U+ScnciIKoP4NUs1u/Lm088SO06YhJxjoszUnaS0P2zwL7g5aj5mZ693cjcFfefAzeCe1C530in8GHW3kV9A7GWuJ+4VxgjHZSkjRNTKNwPMB9+P3Bozn+moH6akS7L4eLC1IumfDPfrwUD7MrgoxosIuYK/D6wb8xgUOgfJ+AA6c4QJyIYApYgmAHerMsKi2uScnceP9WzLvZVY6uLjQdsFf9A+U8h+jroXRPPpWYFp4fxn4C6K23/Dsu5OyGeA18AK5GqjTns8FkKHxKriHKBu3zcKc1R0hzlxH5Qb3Z76Ie9513Y/8mxA56dMnzdjSUv/2Hc23Mm7Vz8Cz44iHNK+PwIbrpsOu+dxnuu4LQpnLr3sQX/+kvZ5gWzNy+YvaRs0bwHZpeVrlj46NoLVnoD1wTF6zhkPYf9nSXrOWoDL3uR13z28/EfjR29aWTx6ouKFxb3e6Tf2bf0KZreA9OG46oBKBmMgedh6HBcMlIbMyg+YdiL9qjNOWPfs2ZuT9zy154rnum7bnLJpxOG7t7Y877nT7tnbdGM1af8dlX3yStPnbj85Iuf6jaoGLgYGAQMBs4EzgbOCj+3F+LDAiw/E8t6Y0zqV2NrppbIy0cE4xdPGj9/3Jh7rxhfetWkGVdPv37SNVdPuHXaVfeg7y3ofxvOfwgD/owzF6DP4/hRBfqtncNHHuWDizh/Iect5dKlXFrB1RVcff7mx857edHg51ZdvH71mJWrLnu2YvKK+ROXzX0pPrrJv6zrQt7N8gVcPpd8ldxE/iNkK/kauXU/N1fCjMOIQdMR1RBAIkSa8NWSUkgULOnZk6WlMamurGvjQW08oE1pNFRuvp7x9Yy6KFb44ZrjhYml8KiFRHfpB4kJzfZhuJbp2ZAhDeuX4tmTO6zpcbwepBUyo8sMM1RkQ9wQT9EW/4VFRQuLinSHMcnPULcXaReH5+9QrQNt99/QuyvvvqFN/jlh+War9bmhAeFTH0OdBQdmFgbzzH3A4qJOLJ31Vq8Nr5yyqjLxaarjvub1s436kKyFjAXPgGOoT4+EDBBExYNvKFyLrpV0cxJO0vIM2zc1qQCTYPKiUf0Gjjy3c5YnuE3fnQJTjqAj6EqFT+FTCLqCblv8RVJjnrm4qNNTvb6XGvHJe2e/9Hl8Txv9ZaCuBxrKnjb4P7XusSdWzu1Uz9wDBOXX+v8XRXh9jw==",
    "base64",
  ),
);
const WEBP_RGBA_GRAD_32X32 = Buffer.from(
  "UklGRmICAABXRUJQVlA4WAoAAAAQAAAAHwAAHwAAQUxQSBMAAAAFDzAIERFCLJj4SzeC/oj+R3gDAFZQOCAoAgAAkA8AnQEqIAAgAD5pKpFFpCKhm/qsAEAGhLYATpfA/APxg/DPnDNj+zu0IkC6Kfon43f1XeAP5fugP1c/x39m99jdAP5R7AH8A/s3oAekN+s3wS/sj/sfVhu8v55yAXrBagFQe/u83j/0HlozNf9nvMxuE88hF365yDsnDF7TQpBKOMfQAAD+/qrq3e1+JLjd5XXshZAf+6Km2N7HzdLqHqbFEidB3ltsIaXJJ6CKrDg/CH1M3/AXhFFX/t7+DBHSeGWp+Zimvn7GoWoq1QC9ox9l3nKFVeviOAdQ5n/goCw+/2mj/CQ0HN0dO5wDrfWY670Bbm/m5Ksseocf68BrGesQFStOIfKt0LMLEZCbqTqSVbLA1xN+57uys4yQNfqpRC/G3sDTs+sPOOgKGq/iWY7+fKd1ik6j/uVtLTOC7fbdDQTErXTrwu5mzUpa4PHxCCH9a+wMs7N+4FTabtUEPEx2V/9vQV5v3vP35uYGaM3FFQ1Mb2It2T/oTSkyrkbK4I3LDbIk363Jfkd7plRV2ZyXb6C6V3NbMBq//d7j9qc6HY/FZRyGDY9gxP/8tb7XRDrjJppsavhbkDhpVNEEZ4dyqzlRK++1w26MOs6zgeXEPf63TZ1ztzfcwzKdU1rw7nCpZqb3hLbirWSva/35v9/xj3dwJX6JofFAn/2n5+9xhRXINavFn/P462m7sUBD8KziYsTJeCzT4HI9KznTt7FPqQ5jhgAA",
  "base64",
);
const WEBP_HIGHQP_64X48 = Buffer.from(
  "UklGRiABAABXRUJQVlA4IBQBAAAwCQCdASpAADAAP83g4mc/uj+nrVzLa/A5iWwAw+ArR5/AcdA0zt52/+AngESTzD1aB+rhprgeuTL5T0yTKchEiyBOfkIDEdKnlStoavg9MWYAAP65Cy0J9qiPxm1eVsu+bwZoG5xDvj/KaM+KL8FkIZy+9zOtmiB8VsE3ZSLiORdDTTlAFkYF5T/0vdRWUTDnOeSd9PdlmS7sOZq9VGyjOV36CEN7Og6XZU9OgFkv4gtGMCeGfoLFoEjdW/Vp9FKs+WlMK6tO858rY7id7y44xpbN4lc32JKv6cUtVfl/RwJdu8Q4AgnZjIAe3ybk1r0AfFpmEjVm+WB32fRJ+qWg14ERVpi61aJKQ3UTQGMFGGHgAAA=",
  "base64",
);

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];
const links: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const servers: Array<{ close: () => Promise<void> }> = [];
const sessions: ProjectSession[] = [];
const handles: ServiceChildHandle[] = [];
const envSnapshots: Array<{ key: string; value: string | undefined }> = [];

function setEnvTemp(key: string, value: string | undefined): void {
  envSnapshots.push({ key, value: process.env[key] });
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeClip(overrides: Partial<ExportPlanClip> & { usageId: string }): ExportPlanClip {
  return {
    order: overrides.order ?? 1,
    usageId: overrides.usageId,
    shotId: overrides.shotId ?? overrides.usageId,
    shotKey: overrides.shotKey ?? overrides.usageId,
    storyboardNames: overrides.storyboardNames ?? ["分镜-01.md"],
    timelineClipName: overrides.timelineClipName ?? `#01_${overrides.usageId}`,
    clipType: overrides.clipType ?? "video",
    fitMode: overrides.fitMode ?? "contain",
    segmentDirName: overrides.segmentDirName ?? `01_${overrides.usageId}`,
    startSeconds: overrides.startSeconds ?? 0,
    endSeconds: overrides.endSeconds ?? 1,
    effectiveSeconds: overrides.effectiveSeconds ?? 1,
    trimStartSeconds: overrides.trimStartSeconds ?? 0,
    trimEndSeconds: overrides.trimEndSeconds ?? null,
    sourceDurationSeconds: overrides.sourceDurationSeconds ?? null,
    stagedMediaAbsolutePath: overrides.stagedMediaAbsolutePath ?? null,
    packageMediaRelativePath: overrides.packageMediaRelativePath === undefined ? `media/${overrides.usageId}.mp4` : overrides.packageMediaRelativePath,
    fileName: overrides.fileName ?? `${overrides.usageId}.mp4`,
    audioEnabled: true,
    audioVolume: 1,
    missing: overrides.missing ?? overrides.packageMediaRelativePath === null,
    ...(overrides.missingReason !== undefined ? { missingReason: overrides.missingReason } : {}),
  };
}

function buildRiffWebp(chunks: Array<{ id: string; payload: Buffer }>): Buffer {
  const parts: Buffer[] = [Buffer.from("WEBP", "ascii")];
  for (const chunk of chunks) {
    const hdr = Buffer.alloc(8);
    hdr.write(chunk.id, 0, 4, "ascii");
    hdr.writeUInt32LE(chunk.payload.length, 4);
    parts.push(hdr, chunk.payload);
    if ((chunk.payload.length & 1) === 1) parts.push(Buffer.from([0]));
  }
  const body = Buffer.concat(parts);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function extractChunkPayload(webp: Buffer, id: string): Buffer {
  let off = 12;
  while (off + 8 <= webp.length) {
    const cid = webp.subarray(off, off + 4).toString("ascii");
    const sz = webp.readUInt32LE(off + 4);
    if (cid === id) return webp.subarray(off + 8, off + 8 + sz);
    off += 8 + sz + (sz & 1);
  }
  throw new Error(`chunk not found: ${id}`);
}

class LsbBitWriter {
  private bitBuf = 0;
  private bitCount = 0;
  private readonly bytes: number[] = [];

  writeBits(val: number, n: number): void {
    this.bitBuf |= val << this.bitCount;
    this.bitCount += n;
    while (this.bitCount >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCount -= 8;
    }
  }

  finish(): Buffer {
    if (this.bitCount > 0) this.bytes.push(this.bitBuf & 0xff);
    return Buffer.from(this.bytes);
  }
}

function waitForPidExit(pid: number, timeoutMs = 6_000): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      try {
        process.kill(pid, 0);
      } catch {
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

afterEach(async () => {
  unregisterGenerationExtension();
  for (const snap of envSnapshots.splice(0).reverse()) {
    if (snap.value === undefined) delete process.env[snap.key];
    else process.env[snap.key] = snap.value;
  }
  for (const h of handles.splice(0).reverse()) await h.close().catch(() => undefined);
  for (const s of sessions.splice(0).reverse()) await s.close().catch(() => undefined);
  for (const srv of servers.splice(0).reverse()) await srv.close().catch(() => undefined);
  for (const link of links.splice(0).reverse()) await unlink(link).catch(() => undefined);
  for (const fx of fixtures.splice(0).reverse()) fx.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

describe("Round 3: Lossy WebP (VP8 / ALPH / VP8L) decoder fixes", () => {
  it("P0-1: accurately decodes solid red 16x16 and multi-MB testsrc 64x48 lossy WebP", () => {
    const red = decodeWebpPixels(WEBP_RED_16X16);
    expect(red.width).toBe(16);
    expect(red.height).toBe(16);
    expect(Math.abs(red.pixels[0]! - 253)).toBeLessThanOrEqual(3);
    expect(red.pixels[1]).toBe(0);
    expect(red.pixels[2]).toBe(0);

    const testsrc = decodeWebpPixels(WEBP_TESTSRC_64X48);
    expect(testsrc.width).toBe(64);
    expect(testsrc.height).toBe(48);
    expect(testsrc.pixels.length).toBe(WEBP_TESTSRC_64X48_REF_RGB.length);
    let sumAbsDiff = 0;
    let maxDiff = 0;
    for (let i = 0; i < testsrc.pixels.length; i += 1) {
      const diff = Math.abs(testsrc.pixels[i]! - WEBP_TESTSRC_64X48_REF_RGB[i]!);
      sumAbsDiff += diff;
      if (diff > maxDiff) maxDiff = diff;
    }
    const meanAbsDiff = sumAbsDiff / testsrc.pixels.length;
    expect(meanAbsDiff).toBeLessThan(2);
    expect(maxDiff).toBeLessThanOrEqual(12);

    const q1 = decodeWebpPixels(WEBP_HIGHQP_64X48);
    expect(q1.width).toBe(64);
    expect(q1.height).toBe(48);
    expect(q1.channels).toBe(3);
  });

  it("P1-1: applies RFC 9649 §2.7.2 ALPH horizontal, vertical, and gradient unfiltering", () => {
    const rgba = decodeWebpPixels(WEBP_RGBA_GRAD_32X32);
    expect(rgba.width).toBe(32);
    expect(rgba.height).toBe(32);
    expect(rgba.channels).toBe(4);
    const row0Alpha = Array.from({ length: 8 }, (_, x) => rgba.pixels[x * 4 + 3]);
    expect(row0Alpha).toEqual([0, 8, 16, 24, 32, 40, 48, 56]);

    // Synthetic ALPH filtering=2 (Vertical) and filtering=3 (Gradient) with compression=0
    const vp8Payload = extractChunkPayload(WEBP_RED_16X16, "VP8 ");
    const w = 16;
    const h = 16;
    const expectedAlpha = new Uint8Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        expectedAlpha[y * w + x] = (x * 7 + y * 13) & 0xff;
      }
    }

    // Encode Vertical residuals (filtering = 2 -> flags = 2 << 2 = 8)
    const vRes = new Uint8Array(1 + w * h);
    vRes[0] = 2 << 2;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const pred = y > 0 ? expectedAlpha[(y - 1) * w + x]! : x > 0 ? expectedAlpha[x - 1]! : 0;
        vRes[1 + y * w + x] = (expectedAlpha[y * w + x]! - pred) & 0xff;
      }
    }
    const vDecoded = decodeWebpPixels(buildRiffWebp([{ id: "ALPH", payload: Buffer.from(vRes) }, { id: "VP8 ", payload: vp8Payload }]));
    expect(vDecoded.channels).toBe(4);
    for (let i = 0; i < w * h; i += 1) {
      expect(vDecoded.pixels[i * 4 + 3]).toBe(expectedAlpha[i]);
    }

    // Encode Gradient residuals (filtering = 3 -> flags = 3 << 2 = 12)
    const gRes = new Uint8Array(1 + w * h);
    gRes[0] = 3 << 2;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = y * w + x;
        const pred =
          x === 0 && y === 0
            ? 0
            : y === 0
              ? expectedAlpha[x - 1]!
              : x === 0
                ? expectedAlpha[(y - 1) * w]!
                : Math.max(0, Math.min(255, expectedAlpha[idx - 1]! + expectedAlpha[idx - w]! - expectedAlpha[idx - w - 1]!));
        gRes[1 + idx] = (expectedAlpha[idx]! - pred) & 0xff;
      }
    }
    const gDecoded = decodeWebpPixels(buildRiffWebp([{ id: "ALPH", payload: Buffer.from(gRes) }, { id: "VP8 ", payload: vp8Payload }]));
    expect(gDecoded.channels).toBe(4);
    for (let i = 0; i < w * h; i += 1) {
      expect(gDecoded.pixels[i * 4 + 3]).toBe(expectedAlpha[i]);
    }
  });

  it("P2-3: preserves VP8L 2-symbol simple Huffman bit order (sym0 > sym1) and rejects out-of-bounds VP8 partitions", () => {
    // 2x1 VP8L image: green uses 2-symbol simple code with sym0=200 (bit 0), sym1=10 (bit 1).
    const bw = new LsbBitWriter();
    bw.writeBits(0, 1); // no transform
    bw.writeBits(0, 1); // no color cache
    bw.writeBits(0, 1); // no meta Huffman
    // Green tree: simple, numSymbols=2 (1), isFirst8Bits=1, sym0=200, sym1=10
    bw.writeBits(1, 1);
    bw.writeBits(1, 1);
    bw.writeBits(1, 1);
    bw.writeBits(200, 8);
    bw.writeBits(10, 8);
    // Red tree: single symbol 50
    bw.writeBits(1, 1); bw.writeBits(0, 1); bw.writeBits(1, 1); bw.writeBits(50, 8);
    // Blue tree: single symbol 70
    bw.writeBits(1, 1); bw.writeBits(0, 1); bw.writeBits(1, 1); bw.writeBits(70, 8);
    // Alpha tree: single symbol 255
    bw.writeBits(1, 1); bw.writeBits(0, 1); bw.writeBits(1, 1); bw.writeBits(255, 8);
    // Distance tree: single symbol 0
    bw.writeBits(1, 1); bw.writeBits(0, 1); bw.writeBits(0, 1); bw.writeBits(0, 1);
    // Pixel 0 green bit = 0 -> sym0 = 200; Pixel 1 green bit = 1 -> sym1 = 10
    bw.writeBits(0, 1);
    bw.writeBits(1, 1);
    const header = Buffer.from([0x2f, 0x01, 0x00, 0x00, 0x00]); // 2x1, no alpha
    const vp8l = buildRiffWebp([{ id: "VP8L", payload: Buffer.concat([header, bw.finish()]) }]);
    const decoded = decodeWebpPixels(vp8l);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(1);
    expect([decoded.pixels[0], decoded.pixels[1], decoded.pixels[2]]).toEqual([50, 200, 70]);
    expect([decoded.pixels[3], decoded.pixels[4], decoded.pixels[5]]).toEqual([50, 10, 70]);

    // Truncated VP8 firstPartitionLen >= payload.length
    const badPart = Buffer.from(extractChunkPayload(WEBP_RED_16X16, "VP8 "));
    const hugeTag = (0 | (0 << 4) | (500 << 5)) >>> 0;
    badPart[0] = hugeTag & 0xff;
    badPart[1] = (hugeTag >> 8) & 0xff;
    badPart[2] = (hugeTag >> 16) & 0xff;
    expect(() => decodeWebpPixels(buildRiffWebp([{ id: "VP8 ", payload: badPart }]))).toThrow();
  });
});

describe("Round 3: Electron supervisor, HTTP 413 delivery, export timing, realpath, routes & Dreamina", () => {
  it("P1-2: kills zombie child when health probe fails after READY", async () => {
    const dir = await makeTempDir("avw-r3-sup-");
    const pidFile = path.join(dir, "child.pid");
    const badChild = path.join(dir, "bad-ready-child.mjs");
    // Sends READY with an unused port (1) that never answers /api/health, and stays alive unless killed.
    await writeFile(
      badChild,
      [
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");`,
        `process.send?.({ type: ${JSON.stringify(SERVICE_CHILD_READY)}, port: 1, tokenSource: "internal" });`,
        `setInterval(() => {}, 10_000);`,
        `process.on("message", (msg) => { if (msg?.type === ${JSON.stringify(SERVICE_CHILD_SHUTDOWN)}) process.exit(0); });`,
      ].join("\n"),
      "utf8",
    );

    await expect(startServiceChild({ childScript: badChild, readyTimeoutMs: 450 })).rejects.toThrow(/健康探针超时/u);
    const spawnedPid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
    expect(Number.isFinite(spawnedPid) && spawnedPid > 0).toBe(true);
    expect(await waitForPidExit(spawnedPid, 4_000)).toBe(true);
  });

  it("P1-3: delivers HTTP 413 JSON cleanly on oversized bodies without resetting TCP socket", async () => {
    const srv = createServer((req, res) => {
      void (async () => {
        if (req.url === "/parsed") {
          const parsed = await readParsedJsonBody(req, res, false, 64);
          if (!parsed.ok) return;
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/empty") {
          const ok = await readEmptyJsonObjectBody(req, res, "/empty");
          if (!ok) return;
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.statusCode = 404;
        res.end();
      })();
    });
    const port = await new Promise<number>((resolve) => srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port)));
    servers.push({ close: () => new Promise<void>((resolve) => { srv.closeAllConnections(); srv.close(() => resolve()); }) });

    const r1 = await fetch(`http://127.0.0.1:${port}/parsed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: "x".repeat(512) }),
    });
    expect(r1.status).toBe(413);
    const j1 = (await r1.json()) as { ok: boolean; error: { code: string } };
    expect(j1.ok).toBe(false);
    expect(j1.error.code).toBe("payload-too-large");

    const r1b = await fetch(`http://127.0.0.1:${port}/parsed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: "x".repeat(120_000) }),
    });
    expect(r1b.status).toBe(413);
    expect(((await r1b.json()) as { error: { code: string } }).error.code).toBe("payload-too-large");

    const r2 = await fetch(`http://127.0.0.1:${port}/empty`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "y".repeat(1_050_000) }),
    });
    expect(r2.status).toBe(413);
    const j2 = (await r2.json()) as { ok: boolean; error: { code: string } };
    expect(j2.ok).toBe(false);
    expect(j2.error.code).toBe("payload-too-large");

    const proxy = await startSafeStorageProxy({
      codec: createAesGcmSecretCodec(randomBytes(32)),
      maxBodyBytes: 64,
    });
    servers.push(proxy);
    const r3 = await fetch(`${proxy.baseUrl}/encrypt`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxy.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ plain: "z".repeat(120_000) }),
    });
    expect(r3.status).toBe(413);
    const j3 = (await r3.json()) as { ok: boolean; error: string };
    expect(j3).toEqual({ ok: false, error: "payload-too-large" });
  });

  it("P1-4: keeps FCP7 XML sequential with matching duration and clamps OTIO available_range", () => {
    const overlapClips = [
      makeClip({ usageId: "u1", startSeconds: 0, endSeconds: 1.03, effectiveSeconds: 1.03 }),
      makeClip({ usageId: "u2", startSeconds: 1.03, endSeconds: 2.06, effectiveSeconds: 1.03 }),
      makeClip({ usageId: "u3", startSeconds: 2.06, endSeconds: 3.09, effectiveSeconds: 1.03 }),
    ];
    const xml1 = renderFcp7Xml({ name: "seq", fps: 24, aspectRatio: "16:9", clips: overlapClips });
    const starts1 = [...xml1.matchAll(/<start>(\d+)<\/start>/gu)].map((m) => Number(m[1]));
    const ends1 = [...xml1.matchAll(/<end>(\d+)<\/end>/gu)].map((m) => Number(m[1]));
    expect(starts1).toEqual([0, 25, 50]);
    expect(ends1).toEqual([25, 50, 75]);
    expect(xml1).toContain("<duration>75</duration>");

    const gapClips = [
      makeClip({ usageId: "g1", startSeconds: 0, endSeconds: 1.02, effectiveSeconds: 1.02 }),
      makeClip({ usageId: "g2", startSeconds: 1.02, endSeconds: 2.04, effectiveSeconds: 1.02 }),
      makeClip({ usageId: "g3", startSeconds: 2.04, endSeconds: 3.06, effectiveSeconds: 1.02 }),
    ];
    const xml2 = renderFcp7Xml({ name: "seq2", fps: 24, aspectRatio: "16:9", clips: gapClips });
    const starts2 = [...xml2.matchAll(/<start>(\d+)<\/start>/gu)].map((m) => Number(m[1]));
    const ends2 = [...xml2.matchAll(/<end>(\d+)<\/end>/gu)].map((m) => Number(m[1]));
    expect(starts2).toEqual([0, 24, 48]);
    expect(ends2).toEqual([24, 48, 72]);
    expect(xml2).toContain("<duration>72</duration>");

    const otioRaw = renderOtioTimeline({
      name: "otio-seq",
      fps: 24,
      aspectRatio: "16:9",
      subtitles: [],
      clips: [
        makeClip({
          usageId: "ext1",
          trimStartSeconds: 1.03,
          effectiveSeconds: 1.03,
          sourceDurationSeconds: 2.06,
        }),
        makeClip({
          usageId: "miss1",
          packageMediaRelativePath: null,
          trimStartSeconds: 1.5,
          effectiveSeconds: 1.0,
          sourceDurationSeconds: null,
        }),
      ],
    });
    const otio = JSON.parse(otioRaw) as {
      tracks: {
        children: Array<{
          children: Array<{
            source_range: { start_time: { value: number }; duration: { value: number } };
            media_reference: { OTIO_SCHEMA: string; available_range: { duration: { value: number } } };
          }>;
        }>;
      };
    };
    const [extClip, missClip] = otio.tracks.children[0]!.children;
    expect(extClip!.media_reference.available_range.duration.value).toBeGreaterThanOrEqual(
      extClip!.source_range.start_time.value + extClip!.source_range.duration.value,
    );
    expect(extClip!.media_reference.available_range.duration.value).toBe(50);
    expect(missClip!.media_reference.OTIO_SCHEMA).toBe("MissingReference.1");
    expect(missClip!.media_reference.available_range.duration.value).toBe(60);
  });

  it("P1-5: supports symlink/junction project roots across cover-crop, storyboard-review, storyboard-write, and structure-editor", async () => {
    const fx = await createHealthCheckFixture("r3-symlink");
    fixtures.push(fx);
    const aliasDir = await makeTempDir("avw-r3-link-");
    const parentLink = path.join(aliasDir, "ws-link");
    await symlink(path.dirname(fx.projectRoot), parentLink, process.platform === "win32" ? "junction" : "dir");
    links.push(parentLink);
    const linkPath = path.join(parentLink, path.basename(fx.projectRoot));

    // cover-crop generate + export
    const master = await generateDedicatedMasterCover({ projectRoot: linkPath, orientation: "16:9" });
    expect(master.masterCoverRelPath).toContain("master-16x9.png");
    const cropped = await exportCroppedCover({
      projectRoot: linkPath,
      sourceRelPath: master.masterCoverRelPath,
      ratio: "3:4",
      crop: { x: 0, y: 0, width: 810, height: 1080 },
    });
    expect(cropped.exportedWidth).toBeGreaterThan(0);

    // storyboard-review + storyboard-write via junction root
    const session = createProjectSession({});
    sessions.push(session);
    const opened = await session.openProject(linkPath);
    expect(opened.ok).toBe(true);
    const snapshot = session.dataSource!.snapshot;
    const reviewBefore = await readStoryboardReview(linkPath, snapshot);
    expect(reviewBefore.scenes.length).toBeGreaterThan(0);
    const firstShot = reviewBefore.scenes[0]!.groups[0]!.shots[0]!;
    const firstSeg = firstShot.segments[0]!;
    const saved = await saveStoryboard(linkPath, snapshot, {
      shotId: firstShot.shotId,
      baseline: {
        summarySha256: firstShot.summarySha256,
        segments: firstShot.segments.map((seg) => ({ relPath: seg.relPath, sha256: seg.sha256 })),
      },
      segments: [
        {
          relPath: firstSeg.relPath,
          fields: {
            action: "主角推开木门查看走廊。",
          },
        },
      ],
    });
    expect(saved.receipt.error ?? "").toBe("");
    expect(saved.receipt.status).toBe("success");

    // structure-editor apply via junction root
    const structSnap = await readStructureSnapshot(linkPath);
    const sceneNode = structSnap.nodes.find((node) => node.kind === "scene")!;
    const editor = createStructureEditor(linkPath);
    const preview = await editor.prepare([
      { type: "rename", nodeId: sceneNode.id, name: "新场名" },
    ]);
    const applied = await editor.apply({
      previewId: preview.id,
      fingerprint: preview.fingerprint,
      confirmationScope: preview.confirmationScope,
    });
    expect(applied.status).toBe("success");
  });

  it("P1-6: replaces exact occurrence, preserves literal $-patterns, and handles offset-0/multi-line oldText in settings/propose", async () => {
    const fx = await createHealthCheckFixture("r3-propose");
    fixtures.push(fx);
    const docRel = "02_世界设定/角色/测试角色/00_测试角色.md";
    const docAbs = path.join(fx.projectRoot, docRel);
    await mkdir(path.dirname(docAbs), { recursive: true });
    await writeFile(docAbs, "\n甲甲\n第一行\n第二行\n", "utf8");

    const session = createProjectSession({});
    sessions.push(session);
    const cfg: AccessConfig = { token: "r3-token", allowedOrigins: [] };
    const srv = createServer(createRequestHandler(cfg, session) as never);
    const port = await new Promise<number>((resolve) => srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port)));
    servers.push({ close: () => new Promise<void>((resolve) => { srv.closeAllConnections(); srv.close(() => resolve()); }) });
    const base = `http://127.0.0.1:${port}`;
    const post = async (urlPath: string, body: unknown) => {
      const res = await fetch(`${base}${urlPath}`, {
        method: "POST",
        headers: { authorization: "Bearer r3-token", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as { ok: boolean; data?: { targets: Array<{ anchor: { oldText: string }; newText: string }> } } };
    };
    expect((await post("/api/project/open", { path: fx.projectRoot })).json.ok).toBe(true);

    // 1. Duplicate on same line + $-pattern literal replacement
    const rDup = await post("/api/project/settings/propose", {
      userMessage: "修改第二个",
      targets: [{ relPath: docRel, oldText: "甲", occurrence: 1, newText: "$&$$乙" }],
    });
    expect(rDup.status).toBe(200);
    expect(rDup.json.data!.targets[0]!.anchor.oldText).toBe("甲甲");
    expect(rDup.json.data!.targets[0]!.newText).toBe("甲$&$$乙");

    // 2. Offset-0 leading newline
    const rZero = await post("/api/project/settings/propose", {
      userMessage: "改开头换行",
      targets: [{ relPath: docRel, oldText: "\n", occurrence: 0, newText: "头\n" }],
    });
    expect(rZero.status).toBe(200);
    expect(rZero.json.data!.targets[0]!.anchor.oldText).toBe("\n甲甲");
    expect(rZero.json.data!.targets[0]!.newText).toBe("头\n甲甲");

    // 3. Multi-line oldText
    const rMulti = await post("/api/project/settings/propose", {
      userMessage: "改多行",
      targets: [{ relPath: docRel, oldText: "第一行\n第二行", occurrence: 0, newText: "新一行\n新二行" }],
    });
    expect(rMulti.status).toBe(200);
    expect(rMulti.json.data!.targets[0]!.anchor.oldText).toBe("第一行\n第二行");
    expect(rMulti.json.data!.targets[0]!.newText).toBe("新一行\n新二行");
  });

  it("P1-7: rejects dreamina canvas action=create with 409 before calling canvasCreate when bindings JSON is corrupt", async () => {
    const fx = await createHealthCheckFixture("r3-dreamina");
    fixtures.push(fx);
    const settingsDir = await makeTempDir("avw-r3-settings-");
    const callLogPath = path.join(settingsDir, "calls.log");
    const stubCliPath = path.join(settingsDir, "stub-dreamina-cli.mjs");
    await writeFile(
      stubCliPath,
      [
        `import { appendFileSync } from "node:fs";`,
        `appendFileSync(${JSON.stringify(callLogPath)}, process.argv.slice(2).join(" ") + "\\n", "utf8");`,
        `process.stdout.write(JSON.stringify({ ok: true, data: { projectId: "canvas-leak-1", title: "x" } }));`,
      ].join("\n"),
      "utf8",
    );
    setEnvTemp(DREAMINA_CLI_PATH_ENV_VAR, stubCliPath);

    // Corrupt local bindings file
    const bindingsAbs = path.join(fx.projectRoot, DREAMINA_BINDINGS_REL_PATH);
    await mkdir(path.dirname(bindingsAbs), { recursive: true });
    await writeFile(bindingsAbs, "{ not valid json", "utf8");

    const settings = createSettingsRuntime({
      directory: settingsDir,
      secretCodec: createAesGcmSecretCodec(randomBytes(32)),
    });
    const savedSettings = await settings.save({
      generationExtension: { enabled: true, provider: "dreamina", dreaminaCliPath: stubCliPath },
    });
    expect(savedSettings.ok).toBe(true);
    const session = createProjectSession({ settings });
    sessions.push(session);
    const cfg: AccessConfig = { token: "r3-d-token", allowedOrigins: [] };
    const srv = createServer(createRequestHandler(cfg, session) as never);
    const port = await new Promise<number>((resolve) => srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port)));
    servers.push({ close: () => new Promise<void>((resolve) => { srv.closeAllConnections(); srv.close(() => resolve()); }) });

    const openRes = await fetch(`http://127.0.0.1:${port}/api/project/open`, {
      method: "POST",
      headers: { authorization: "Bearer r3-d-token", "content-type": "application/json" },
      body: JSON.stringify({ path: fx.projectRoot }),
    });
    expect(openRes.status).toBe(200);

    const bindRes = await fetch(`http://127.0.0.1:${port}/api/extensions/generation/dreamina/canvas/bind`, {
      method: "POST",
      headers: { authorization: "Bearer r3-d-token", "content-type": "application/json" },
      body: JSON.stringify({ action: "create", title: "新画布" }),
    });
    expect(bindRes.status).toBe(409);
    const body = (await bindRes.json()) as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("dreamina-bindings-corrupt");
    expect(existsSync(callLogPath)).toBe(false);
  });

  it("P2-1 & P2-2: aligns step4 reset/sync upstream body and respects tailStyle-only draft on manual-locked step5 shots", async () => {
    const fx = await createHealthCheckFixture("r3-prompts");
    fixtures.push(fx);
    const cfgPath = path.join(fx.projectRoot, "project.config.yaml");
    const cfgObj = parseYaml(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
    cfgObj.platforms = { image: { default: "gpt-image-2" }, video: { default: "seedance" } };
    cfgObj.image_avoid_words = ["水印"];
    await writeFile(cfgPath, stringifyYaml(cfgObj), "utf8");

    const sbPath = path.join(fx.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const sbRaw = await readFile(sbPath, "utf8");
    const patchedSb = sbRaw.replace(
      "## 二、本段关键帧",
      "- 分镜时长：5 秒\n\n## 二、本段关键帧",
    );
    await writeFile(sbPath, patchedSb, "utf8");
    await assembleContentTree(fx.projectRoot, { force: true, skipBackup: true });

    // P2-1: syncAutoPromptFiles & resolveStep4Conflict should strip entity-ref syntax & use defaultPlatform
    const ws4 = await readStep4Workspace(fx.projectRoot);
    const shot4 = ws4.shots[0]!;
    const kf4 = shot4.keyframes[0]!;
    await writeFile(
      path.join(fx.projectRoot, ".avw", "shot-overrides.json"),
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        shots: {
          [shot4.shotId]: {
            keyframes: [{ id: kf4.id, no: kf4.no, segmentNumber: kf4.segmentNumber, moment: kf4.moment, platform: "midjourney" }],
          },
        },
      }),
      "utf8",
    );
    const resetRes = await resolveStep4Conflict(fx.projectRoot, {
      shotId: shot4.shotId,
      keyframeId: kf4.id,
      action: "reset-to-upstream",
    });
    expect(resetRes.keyframe.syncState).toBe("auto");
    expect(resetRes.keyframe.relPath).toBe("04_关键帧生成/00_图片发片提示词总单.md");
    expect(resetRes.keyframe.assembledPrompt).not.toContain("[@");
    expect(resetRes.keyframe.assembledPrompt).not.toContain("--no ");
    const resetRaw = await readFile(path.join(fx.projectRoot, resetRes.keyframe.relPath), "utf8");
    const resetBody = parsePromptFileHeader(resetRaw).body;
    expect(resetBody).not.toContain("[@");
    expect(resetBody).not.toContain("--no ");

    const syncRes = await syncAutoPromptFiles(fx.projectRoot, "step4", shot4.shotId);
    expect(syncRes.updatedRelPaths.length).toBeGreaterThanOrEqual(0);
    const afterSyncRaw = await readFile(path.join(fx.projectRoot, resetRes.keyframe.relPath), "utf8");
    expect(parsePromptFileHeader(afterSyncRaw).body).not.toContain("[@");

    // P2-2: tailStyle-only draft on manual-locked step5 shot (D64 stores lock state in .avw/shot-overrides.json)
    const ws5 = await readStep5Workspace(fx.projectRoot);
    const shot5 = ws5.shots[0]!;
    expect(shot5.relPath).toBe("05_视频生成/00_视频发片提示词总单.md");
    const saved = await saveStep5Prompt(fx.projectRoot, {
      shotId: shot5.shotId,
      manualEdit: true,
      assembledPrompt: shot5.assembledPrompt,
    });
    expect(saved.shot.syncState).toBe("manual-locked");

    const preview = await previewStep5Prompt(fx.projectRoot, {
      shotId: shot5.shotId,
      tailStyle: "胶片颗粒与冷青暗部",
    });
    expect(preview.syncState).toBe("manual-locked");
    expect(preview.assembledPrompt).toContain("胶片颗粒与冷青暗部");
  });

  it("Mirror fix: discovers JianyingPro under LOCALAPPDATA before registry lookup", async () => {
    const localApp = await makeTempDir("avw-r3-localapp-");
    const versionDir = path.join(localApp, "JianyingPro", "11.6.0.14552");
    await mkdir(versionDir, { recursive: true });
    await writeFile(path.join(versionDir, "videoeditor.dll"), Buffer.from("fake-dll"));

    setEnvTemp("AVW_JIANYING_DIR", undefined);
    setEnvTemp("LOCALAPPDATA", localApp);

    const generator = createRealJianyingDraftGenerator({
      resolveJianyingProfile: async (dir) => {
        expect(dir).toBe(versionDir);
        return {
          profile: { jianying: "11.6.0.14552", sha256: "00", newVersion: "189.0.0", appVersion: "11.6.0" },
          issues: [{ code: "missing-config", message: "已命中 LOCALAPPDATA", severity: "error" }],
        };
      },
    });
    const outcome = await generator({
      projectRoot: localApp,
      draftName: "r3-test",
      segments: [],
      skipped: [],
    });
    expect(outcome.generated).toBe(false);
    if (!outcome.generated) {
      expect(outcome.reason).toContain("已命中 LOCALAPPDATA");
    }
  });
});

// Keep TINY_PNG referenced for sanity
export { TINY_PNG };
