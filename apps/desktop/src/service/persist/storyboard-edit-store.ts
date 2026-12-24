import { readFile, realpath } from "node:fs/promises";
import { z } from "zod";

import { AVW_STRUCTURE_EDITS_REL_DIR } from "./avw-paths.js";
import { structureStorePath } from "./structure-edit-store.js";
import { atomicWriteFile } from "../project/atomic-write.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const fileReceiptSchema = z.object({
  relPath: z.string().min(1),
  action: z.enum(["create", "update"]),
  beforeSha256: digest.nullable(),
  afterSha256: digest,
  status: z.enum(["pending", "written", "failed", "skipped"]),
  reason: z.string().optional(),
}).strict();

export const storyboardReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().uuid(),
  createdAt: z.string(),
  updatedAt: z.string(),
  operation: z.enum(["save"]),
  shotId: z.string().min(1),
  fingerprint: digest,
  backupDirectory: z.string().nullable(),
  status: z.enum(["applying", "success", "partial", "write-failed", "self-check-failed"]),
  files: z.array(fileReceiptSchema),
  notes: z.array(z.string()),
  error: z.string().optional(),
}).strict();
export type StoryboardReceipt = z.infer<typeof storyboardReceiptSchema>;

/**
 * 分镜回执复用既有「.cranefilm/snapshots/structure-edits」持久化根，不新增顶层合同：
 * 回执文件带「storyboard-」前缀，结构编辑的收据列表只认纯 UUID 文件，不会混读。
 * 备份目录沿用「.cranefilm/snapshots/structure-edits/backups/<uuid>」。
 */
const receiptDirectory = AVW_STRUCTURE_EDITS_REL_DIR;

export async function saveStoryboardReceipt(root: string, receipt: StoryboardReceipt): Promise<void> {
  const value = storyboardReceiptSchema.parse(receipt);
  const destination = await structureStorePath(root, `${receiptDirectory}/storyboard-${receipt.id}.json`);
  await atomicWriteFile(destination, `${JSON.stringify(value, null, 2)}\n`, { allowedRoot: await realpath(root) });
}

export async function readStoryboardReceipt(root: string, id: string): Promise<StoryboardReceipt> {
  if (!z.string().uuid().safeParse(id).success) throw new Error("分镜写入回执 ID 不合法。");
  try {
    return storyboardReceiptSchema.parse(JSON.parse(await readFile(await structureStorePath(root, `${receiptDirectory}/storyboard-${id}.json`), "utf8")));
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") throw new Error("分镜写入回执不存在。");
    throw new Error("分镜写入回执损坏或不可读，保留原字节。");
  }
}
