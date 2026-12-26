// 非破坏局部裁切：原图在磁盘与哈希上保持一像素不改，裁切结果写到 .cranefilm/cache/crops/<cropSha256>.png。
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

import { cacheCropsDirPath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { cropDecodedPng, decodePngPixels } from "../publish/cover-crop.js";
import { detectImageContainer, inspectImageBuffer } from "./dedupe.js";
import { isSafeProjectFilePresent, readReferencesIndex, toReferenceViewItem, writeReferencesIndexUnsafe } from "./library.js";
import { isBase64WithinMaxBytes } from "./safe-media-ref.js";
import type { ReferenceCropRect, ReferenceCropRecord, ReferenceViewItem } from "./types.js";

const MAX_CROP_BYTES = 32 * 1024 * 1024;
const UNSUPPORTED_PNG_ENCODING_RE = /当前仅支持标准非隔行 8 位 PNG/u;

function validateSuppliedCroppedPng(
  rawBase64: string,
  expectedWidth: number,
  expectedHeight: number,
): { ok: true; buffer: Buffer } | { ok: false; code: string; message: string } {
  if (!isBase64WithinMaxBytes(rawBase64, MAX_CROP_BYTES)) {
    return { ok: false, code: "reference-too-large", message: "裁切输出数据超过 32MB 上限。" };
  }
  const supplied = Buffer.from(rawBase64, "base64");
  if (supplied.length <= 0 || supplied.length > MAX_CROP_BYTES) {
    return { ok: false, code: "reference-too-large", message: "裁切输出数据为空或超过 32MB 上限。" };
  }
  if (detectImageContainer(supplied) !== "png") {
    return { ok: false, code: "invalid-media-format", message: "裁切输出数据必须是合法 PNG。" };
  }
  let decodedSupplied: ReturnType<typeof decodePngPixels>;
  try {
    decodedSupplied = decodePngPixels(supplied);
  } catch (error: unknown) {
    return {
      ok: false,
      code: "invalid-media-format",
      message: `传入裁切 PNG 数据异常或已损坏：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (decodedSupplied.width !== expectedWidth || decodedSupplied.height !== expectedHeight) {
    return { ok: false, code: "crop-out-of-bounds", message: "传入裁切图宽高与请求裁切矩形不一致。" };
  }
  return { ok: true, buffer: supplied };
}

export type CropReferenceResult =
  | { ok: true; crop: ReferenceCropRecord; item: ReferenceViewItem }
  | { ok: false; code: string; message: string };

export async function cropReferenceImage(
  projectRoot: string,
  input: {
    referenceId: string;
    rect: ReferenceCropRect;
    /** 若原图为 JPEG/WEBP 且在浏览器 canvas 完成了裁切像素渲染，可附带 PNG 字节（经容器与精确尺寸校验后落盘）。 */
    croppedPngBase64?: string;
  },
): Promise<CropReferenceResult> {
  const { x, y, width, height } = input.rect;
  if (
    !Number.isInteger(x)
    || !Number.isInteger(y)
    || !Number.isInteger(width)
    || !Number.isInteger(height)
    || x < 0
    || y < 0
    || width <= 0
    || height <= 0
  ) {
    return { ok: false, code: "crop-out-of-bounds", message: "裁切矩形必须是正整数坐标且宽高大于 0。" };
  }

  return withProjectWriteLock(projectRoot, async () => {
    const index = await readReferencesIndex(projectRoot);
    const idx = index.items.findIndex((item) => item.id === input.referenceId);
    if (idx < 0) {
      return { ok: false as const, code: "reference-not-found", message: `未找到参考图记录：${input.referenceId}` };
    }
    const item = index.items[idx]!;
    if (item.kind === "document" || item.mediaKind !== "image") {
      return { ok: false as const, code: "crop-unsupported-media", message: "只有参考图片支持局部裁切。" };
    }

    const fileCheck = await isSafeProjectFilePresent(projectRoot, item.relativePath);
    if (!fileCheck.present || fileCheck.absolutePath === undefined) {
      return { ok: false as const, code: "reference-file-missing", message: "原图在磁盘缺失，请先重连原图后再裁切。" };
    }

    const origStat = await lstat(fileCheck.absolutePath).catch(() => null);
    if (!origStat || !origStat.isFile() || origStat.isSymbolicLink() || origStat.size <= 0 || origStat.size > MAX_CROP_BYTES) {
      return { ok: false as const, code: "reference-too-large", message: "原图为空、不是常规文件或超过 32MB 上限。" };
    }
    const originalBytes = await readFile(fileCheck.absolutePath);
    let origInspected: ReturnType<typeof inspectImageBuffer>;
    try {
      origInspected = inspectImageBuffer(originalBytes);
    } catch (error: unknown) {
      return {
        ok: false as const,
        code: "invalid-media-format",
        message: `原图格式异常或已损坏：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    if (x + width > origInspected.width || y + height > origInspected.height) {
      return {
        ok: false as const,
        code: "crop-out-of-bounds",
        message: `裁切区域超出原图尺寸（原图 ${origInspected.width}x${origInspected.height}，请求区域 x=${x}, y=${y}, w=${width}, h=${height}）。`,
      };
    }

    let croppedPngBuffer: Buffer;
    if (origInspected.format === "png") {
      try {
        const decoded = decodePngPixels(originalBytes);
        croppedPngBuffer = cropDecodedPng({
          source: decoded,
          x,
          y,
          width,
          height,
        });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        if (
          UNSUPPORTED_PNG_ENCODING_RE.test(msg)
          && typeof input.croppedPngBase64 === "string"
          && input.croppedPngBase64.length > 0
        ) {
          const validated = validateSuppliedCroppedPng(input.croppedPngBase64, width, height);
          if (!validated.ok) return validated;
          croppedPngBuffer = validated.buffer;
        } else {
          return {
            ok: false as const,
            code: "invalid-media-format",
            message: `PNG 原图无法解码：${msg}`,
          };
        }
      }
    } else if (typeof input.croppedPngBase64 === "string" && input.croppedPngBase64.length > 0) {
      const validated = validateSuppliedCroppedPng(input.croppedPngBase64, width, height);
      if (!validated.ok) return validated;
      croppedPngBuffer = validated.buffer;
    } else {
      return {
        ok: false as const,
        code: "crop-requires-png-pixels",
        message: "非 PNG 原图请由界面画布提供裁切后的 PNG 像素数据。",
      };
    }

    const cropSha256 = createHash("sha256").update(croppedPngBuffer).digest("hex");
    const cropAbs = cacheCropsDirPath(projectRoot, `${cropSha256}.png`);
    await atomicWriteFile(cropAbs, croppedPngBuffer, { mediaKind: "png", allowedRoot: projectRoot });
    const relativePath = path.relative(projectRoot, cropAbs).replaceAll("\\", "/");

    const existingCrop = item.crops.find((c) => c.sha256 === cropSha256);
    const cropRecord: ReferenceCropRecord = existingCrop ?? {
      id: `crop_${randomUUID().slice(0, 10)}`,
      rect: { x, y, width, height },
      relativePath,
      sha256: cropSha256,
      createdAt: new Date().toISOString(),
    };

    const nextCrops = existingCrop ? item.crops : [...item.crops, cropRecord];
    const updatedItem = {
      ...item,
      crops: nextCrops,
      updatedAt: new Date().toISOString(),
    };
    const nextItems = index.items.slice();
    nextItems[idx] = updatedItem;
    await writeReferencesIndexUnsafe(projectRoot, { version: 1, items: nextItems, updatedAt: updatedItem.updatedAt });
    return {
      ok: true as const,
      crop: cropRecord,
      item: await toReferenceViewItem(projectRoot, updatedItem),
    };
  });
}
