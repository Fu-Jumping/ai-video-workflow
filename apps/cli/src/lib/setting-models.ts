/** Step 2 新格式设定模型：导出纯核心解析函数与 Node 文件扫描辅助。 */

import fsp from "node:fs/promises";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import {
  SETTING_CATEGORY_DIRS,
  SETTING_CATEGORY_DIR_NAMES,
  SETTING_OVERVIEW_FILE
} from "./constants.js";
import {
  CATEGORY_DIR_TO_KIND,
  compareDeterministic,
  isValidSettingId,
  parseSettingDocument,
  type Step2SettingDocument,
  type TopLevelSettingKind
} from "./setting-models-core.js";

export * from "./setting-models-core.js";

/** 扫描 02_世界设定/{角色,场景,道具,风格}/<实体名>/ 下的全部设定 Markdown 文档。 */
export async function listStep2SettingDocuments(projectRoot: string): Promise<Step2SettingDocument[]> {
  const docs: Step2SettingDocument[] = [];
  const step2Root = path.join(projectRoot, "02_世界设定");
  const step2Stat = await fsp.lstat(step2Root).catch(() => null);
  if (!step2Stat || step2Stat.isSymbolicLink() || !step2Stat.isDirectory()) {
    return docs;
  }

  for (const categoryDir of SETTING_CATEGORY_DIR_NAMES) {
    const category = CATEGORY_DIR_TO_KIND[categoryDir]!;
    const categoryAbs = path.join(step2Root, categoryDir);
    const categoryStat = await fsp.lstat(categoryAbs).catch(() => null);
    if (!categoryStat || categoryStat.isSymbolicLink() || !categoryStat.isDirectory()) {
      continue;
    }
    let entityEntries;
    try {
      entityEntries = await fsp.readdir(categoryAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    const entityDirs = entityEntries
      .filter(
        (entry) =>
          !entry.isSymbolicLink() &&
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          entry.name !== "_媒体" &&
          entry.name !== "_衔接帧"
      )
      .map((entry) => entry.name)
      .sort(compareDeterministic);

    for (const entityDir of entityDirs) {
      const entityAbs = path.join(categoryAbs, entityDir);
      const entityStat = await fsp.lstat(entityAbs).catch(() => null);
      if (!entityStat || entityStat.isSymbolicLink() || !entityStat.isDirectory()) {
        continue;
      }
      let fileEntries;
      try {
        fileEntries = await fsp.readdir(entityAbs, { withFileTypes: true });
      } catch {
        continue;
      }
      const fileNames = fileEntries
        .filter(
          (entry) =>
            !entry.isSymbolicLink() &&
            entry.isFile() &&
            !entry.name.startsWith(".") &&
            entry.name.toLowerCase().endsWith(".md") &&
            entry.name !== SETTING_OVERVIEW_FILE
        )
        .map((entry) => entry.name)
        .sort((a, b) => {
          const aZero = a.startsWith("00_") ? 0 : 1;
          const bZero = b.startsWith("00_") ? 0 : 1;
          if (aZero !== bZero) return aZero - bZero;
          return compareDeterministic(a, b);
        });

      for (const fileName of fileNames) {
        const fileAbs = path.join(entityAbs, fileName);
        const fileStat = await fsp.lstat(fileAbs).catch(() => null);
        if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
          continue;
        }
        const content = await fsp.readFile(fileAbs, "utf8");
        docs.push({
          relPath: `02_世界设定/${categoryDir}/${entityDir}/${fileName}`,
          category,
          entityDir,
          fileName,
          content
        });
      }
    }
  }
  return docs;
}

/** 根据稳定 ID（主实体或状态/角度子项）定位所属主实体目录与主文档路径。 */
export async function resolveSettingEntityDir(
  projectRoot: string,
  stableId: string
): Promise<{ category: TopLevelSettingKind; entityDir: string; relDir: string; relPath: string; name: string } | null> {
  if (!isValidSettingId(stableId)) {
    return null;
  }
  const docs = await listStep2SettingDocuments(projectRoot);
  const matches = new Map<
    string,
    { category: TopLevelSettingKind; entityDir: string; relDir: string; relPath: string; name: string }
  >();
  for (const doc of docs) {
    const parsed = parseSettingDocument(doc.content, doc.relPath);
    for (const item of parsed.items) {
      if (item.id === stableId || item.children.some((child) => child.id === stableId)) {
        const categoryDir = SETTING_CATEGORY_DIRS[item.kind];
        const relDir = `02_世界设定/${categoryDir}/${doc.entityDir}`;
        if (!matches.has(relDir)) {
          const primaryDoc = docs.find(
            (candidate) =>
              candidate.category === item.kind &&
              candidate.entityDir === doc.entityDir &&
              candidate.fileName.startsWith("00_")
          );
          matches.set(relDir, {
            category: item.kind,
            entityDir: doc.entityDir,
            relDir,
            relPath: primaryDoc?.relPath ?? doc.relPath,
            name: item.name
          });
        }
      }
    }
  }
  if (matches.size === 0) {
    return null;
  }
  if (matches.size > 1) {
    const conflictingDirs = [...matches.keys()].sort(compareDeterministic);
    throw new CliUserError(
      `设定编号「${stableId}」在多个实体目录中重复声明，无法确定归属：${conflictingDirs.join("、")}。请先修复重复编号后再重试。`
    );
  }
  return matches.values().next().value ?? null;
}
