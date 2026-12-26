/**
 * 测试夹具模板缓存池（U-194）：
 * 在单个测试文件生命周期内，对相同参数的 `createProject()` / `syncProject()` / 基础投影快照
 * 仅构建一次只读基准目录，每个用例通过 `fsp.cp(..., { recursive: true, force: true })` 克隆独立副本，
 * 并在 `afterAll` 统一销毁缓存基准目录。
 *
 * 约定：
 * - 基准目录严格只读，用例绝不直接在其上写入，只能操作 `clone()` 出的隔离副本；
 * - 仅用于纯夹具初始化，绝不缓存直接断言 `createProject` / `syncProject` / `exportObsidianVault`
 *   自身副作用或返回值的用例。
 */
import fs from "fs-extra";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface CachedTemplatePool {
  /** 按 key 懒构建（并发安全）并返回只读基准目录路径；builder 接收临时根 scratchRoot 并返回实际模板目录。 */
  getOrCreate(key: string, builder: (scratchRoot: string) => Promise<string>): Promise<string>;
  /** 将指定 key 的基准目录深拷贝到独立目标 destDir（如尚不存在基准则先构建）。 */
  clone(key: string, destDir: string, builder: (scratchRoot: string) => Promise<string>): Promise<string>;
  /** 在 afterAll 中释放本池创建的所有临时基准目录。 */
  disposeAll(): Promise<void>;
}

export function createCachedTemplatePool(prefix = "avw-test-tpl-"): CachedTemplatePool {
  const entries = new Map<string, Promise<string>>();
  const createdRoots: string[] = [];

  async function getOrCreate(
    key: string,
    builder: (scratchRoot: string) => Promise<string>
  ): Promise<string> {
    const existing = entries.get(key);
    if (existing) {
      return existing;
    }
    const pending = (async () => {
      const scratchRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
      createdRoots.push(scratchRoot);
      try {
        return await builder(scratchRoot);
      } catch (error) {
        entries.delete(key);
        await fs.remove(scratchRoot).catch(() => undefined);
        throw error;
      }
    })();
    entries.set(key, pending);
    return pending;
  }

  async function clone(
    key: string,
    destDir: string,
    builder: (scratchRoot: string) => Promise<string>
  ): Promise<string> {
    const baseDir = await getOrCreate(key, builder);
    await fsp.mkdir(path.dirname(destDir), { recursive: true });
    await fsp.cp(baseDir, destDir, { recursive: true, force: true });
    return destDir;
  }

  async function disposeAll(): Promise<void> {
    const dirs = createdRoots.splice(0);
    entries.clear();
    await Promise.all(dirs.map((dir) => fs.remove(dir).catch(() => undefined)));
  }

  return { getOrCreate, clone, disposeAll };
}
