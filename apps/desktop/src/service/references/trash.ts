// 孤儿参考图安全回收站：严禁使用 fs.unlink 直接硬删；优先调注入的 trashItem，未注入或失败则移入 .cranefilm/trash/。
import { access, lstat, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { trashDirPath } from "../persist/avw-paths.js";
import { verifyNoSymlinkInsideRoot } from "./safe-media-ref.js";

export type TrashItemFn = (absolutePath: string) => Promise<boolean | void>;

export interface SafeTrashResult {
  moved: boolean;
  method: "os-trash" | "avw-trash";
  trashPath?: string;
}

export async function moveFileToSafeTrash(
  projectRoot: string,
  absolutePath: string,
  trashItem?: TrashItemFn,
): Promise<SafeTrashResult> {
  await access(absolutePath);
  const srcInfo = await lstat(absolutePath);
  if (!srcInfo.isFile() || srcInfo.isSymbolicLink()) {
    throw new Error("拒绝将符号链接或非常规文件移入回收站。");
  }
  const srcCheck = await verifyNoSymlinkInsideRoot(projectRoot, absolutePath, { expect: "file" });
  if (!srcCheck.ok) {
    throw new Error("待清理文件不在项目边界内或路径包含符号链接。");
  }
  if (trashItem !== undefined) {
    try {
      const outcome = await trashItem(srcCheck.realPath ?? absolutePath);
      if (outcome !== false) {
        return { moved: true, method: "os-trash" };
      }
    } catch {
      // OS 回收站不可用时退回项目内 .cranefilm/trash/ 隔离区，仍不直接硬删。
    }
  }
  const trashRoot = trashDirPath(projectRoot);
  const trashCheck = await verifyNoSymlinkInsideRoot(projectRoot, trashRoot, { allowMissing: true, expect: "dir" });
  if (!trashCheck.ok) {
    throw new Error("项目回收站目录（.cranefilm/trash）包含符号链接或越界，已拒绝移入。");
  }
  const realTrashRoot = trashCheck.resolvedTarget;
  await mkdir(realTrashRoot, { recursive: true });
  const baseName = path.basename(srcCheck.realPath ?? absolutePath);
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const target = path.join(realTrashRoot, `${stamp}_${randomUUID().slice(0, 6)}_${baseName}`);
  await rename(srcCheck.realPath ?? absolutePath, target);
  return {
    moved: true,
    method: "avw-trash",
    trashPath: path.relative(trashCheck.realRoot, target).replaceAll("\\", "/"),
  };
}
