// 孤儿参考图安全回收站：严禁使用 fs.unlink 直接硬删；优先调注入的 trashItem，未注入或失败则移入 .avw/trash/。
import { access, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { trashDirPath } from "../persist/avw-paths.js";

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
  if (trashItem !== undefined) {
    try {
      const outcome = await trashItem(absolutePath);
      if (outcome !== false) {
        return { moved: true, method: "os-trash" };
      }
    } catch {
      // OS 回收站不可用时退回项目内 .avw/trash/ 隔离区，仍不直接硬删。
    }
  }
  const trashRoot = trashDirPath(projectRoot);
  await mkdir(trashRoot, { recursive: true });
  const baseName = path.basename(absolutePath);
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const target = path.join(trashRoot, `${stamp}_${randomUUID().slice(0, 6)}_${baseName}`);
  await rename(absolutePath, target);
  return {
    moved: true,
    method: "avw-trash",
    trashPath: path.relative(projectRoot, target).replaceAll("\\", "/"),
  };
}
