// 桌面端「从空文件夹新建项目」——service 层真实目录测试。
// 覆盖：空目录成功（所选目录即项目根、结构符合现有规范、可被现有 openProject 打开）、
// 非空目录零覆盖拒绝、已有项目拒绝、嵌套项目拒绝、路径不存在/非目录/非法名/空路径、
// 失败折叠、自动打开前的只读预检不写盘；
// 以及失败路径的两处安全性质：临时目录被换成链接时绝不删到链接目标，
// 发布换名失败后回执只说目标目录的真实状态。
// 夹具一律写在系统临时目录，绝不触碰仓库或用户现有项目。
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ProjectCreateError,
  createProjectAt,
  foldCreateError,
  planCreateTarget,
} from "../src/service/project/create-project.js";
import { openProject } from "../src/service/project/open-project.js";
import { startDesktopService } from "../src/service/main.js";
import * as projectCreation from "../src/service/project/create-project.js";

// 故障注入一：把 CLI 的 createProject 包一层「跑之前先执行探针」。探针可以只写一半文件再抛错，
// 或模拟「初始化期间用户在所选文件夹里放了东西 / 临时目录被换成了链接」，
// 用来覆盖真实磁盘很难稳定复现的中间态。探针为空时完全透传给真实实现，因此不影响其它用例。
const createHook = vi.hoisted(() => ({
  beforeCreate: null as null | ((options: { targetRoot: string; projectName: string; target: string }) => Promise<void>),
  target: "",
}));

vi.mock("ai-video-workflow/lib/init", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai-video-workflow/lib/init")>();
  return {
    ...actual,
    createProject: async (options: Parameters<typeof actual.createProject>[0]) => {
      const hook = createHook.beforeCreate;
      if (hook !== null) {
        await hook({ targetRoot: options.targetRoot, projectName: options.projectName, target: createHook.target });
      }
      return actual.createProject(options);
    },
  };
});

// 故障注入二：让「临时目录 → 所选目录」的换名失败。真实磁盘上这一步失败几乎不可控
// （要在 rmdir 与 rename 之间插手），所以在这里拦截；只有目标路径命中时才接管，
// 其它 rename 全部透传，不影响 CLI 初始化自身。
// 返回 true 表示已接管（可能已抛错），返回 false 表示交回真实实现。
const fsHook = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => boolean | Promise<boolean>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string): Promise<void> => {
      const hook = fsHook.rename;
      if (hook !== null && (await hook(from, to))) return;
      return actual.rename(from, to);
    },
  };
});

const roots: string[] = [];

function freshRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "avw-desktop-create-"));
  roots.push(root);
  return root;
}

/**
 * 手写递归删除（node:fs 的递归 rm 在本机 vitest worker 中会崩进程）。
 * 一律先 lstat：链接/junction 只摘链接本身，绝不进入它指向的目录 —— 否则测试自己
 * 的清理就会删掉「外部哨兵」，把要验证的安全性反过来破坏掉。
 */
function rmTree(target: string): void {
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info === undefined) return;
  if (info.isSymbolicLink()) {
    try {
      unlinkSync(target);
    } catch {
      rmdirSync(target); // junction：RemoveDirectory 只摘重解析点，不动目标内容
    }
    return;
  }
  if (!info.isDirectory()) {
    unlinkSync(target);
    return;
  }
  for (const name of readdirSync(target)) rmTree(path.join(target, name));
  rmdirSync(target);
}

/** 目录树指纹：relPath → size:mtimeMs:sha256；任何创建/修改/删除都会改变它。 */
function fingerprintTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const stat = statSync(full);
      const sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
      out.set(path.relative(root, full).split(path.sep).join("/"), `${stat.size}:${stat.mtimeMs}:${sha256}`);
    }
  };
  walk(root);
  return out;
}

function emptyDir(root: string, name = "新项目"): string {
  const dir = path.join(root, name);
  mkdirSync(dir);
  return dir;
}

/** 断言创建失败抛出带指定 code 的结构化错误。 */
async function expectCreateError(target: () => Promise<unknown>, code: string): Promise<ProjectCreateError> {
  try {
    await target();
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectCreateError);
    const createError = error as ProjectCreateError;
    expect(createError.code).toBe(code);
    return createError;
  }
  throw new Error(`期望抛出 ${code}，但调用成功了`);
}

afterEach(() => {
  createHook.beforeCreate = null;
  createHook.target = "";
  fsHook.rename = null;
  for (const root of roots.splice(0)) rmTree(root);
});

it.each(["success", "failure"])("P-1 新建 A 晚到 %s，先成功打开的 B 仍是服务当前项目", async (outcome) => {
  const root = freshRoot();
  const targetA = emptyDir(root, "新建-A");
  const targetB = emptyDir(root, "已有-B");
  await createProjectAt(targetB);
  const originalB = fingerprintTree(targetB);
  const service = await startDesktopService({ token: "project-order-test", env: { AVW_DESKTOP_MODEL: "mock" }, announce: false });
  const base = `http://127.0.0.1:${service.port}`;
  const headers = { authorization: `Bearer ${service.getToken()}`, "content-type": "application/json" };
  const request = async (action: "create" | "open", target: string) => {
    const response = await fetch(`${base}/api/project/${action}`, { method: "POST", headers, body: JSON.stringify({ path: target }) });
    expect(response.status).toBe(200);
    return response.json();
  };
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  createHook.beforeCreate = async () => { enter(); await paused; };
  const creating = request("create", targetA);
  try {
    await entered;
    expect(await request("open", targetB)).toMatchObject({ ok: true, data: { projectRoot: targetB } });
    expect(service.session.dataSource?.snapshot.projectRoot).toBe(targetB);
    if (outcome === "failure") writeFileSync(path.join(targetA, "用户新增.txt"), "原字节");
    release();

    const oldReply = await creating;
    expect(service.session.dataSource?.snapshot.projectRoot).toBe(targetB);
    expect(await (await fetch(`${base}/api/project/overview`, { headers })).json())
      .toMatchObject({ ok: true, data: { projectName: "已有-B" } });
    const duringLock = fingerprintTree(targetB);
    expect([...duringLock.keys()].filter((k) => !originalB.has(k))).toEqual([".avw/project.lock"]);
    for (const [k, v] of originalB) expect(duringLock.get(k)).toBe(v);
    if (outcome === "success") {
      expect(oldReply).toMatchObject({ ok: false, error: { message: expect.stringContaining("较新的项目操作") } });
      expect(existsSync(path.join(targetA, "project.config.yaml"))).toBe(true);
    } else {
      expect(oldReply).toMatchObject({ ok: false, error: {
        code: "create-failed", message: expect.stringContaining("创建过程中所选文件夹里出现了其他文件"),
      } });
      expect(readdirSync(targetA)).toEqual(["用户新增.txt"]);
      expect(readFileSync(path.join(targetA, "用户新增.txt"), "utf8")).toBe("原字节");
    }
  } finally {
    release();
    await creating.catch(() => undefined);
    await service.close();
    expect(fingerprintTree(targetB)).toEqual(originalB);
  }
});

it("P-1 旧打开已进入装配时，较新的新建成功后进入新项目", async () => {
  const root = freshRoot();
  const targetA = emptyDir(root, "已有-A");
  const targetB = emptyDir(root, "新建-B");
  await createProjectAt(targetA);
  const originalA = fingerprintTree(targetA);
  const service = await startDesktopService({ token: "project-order-test", env: { AVW_DESKTOP_MODEL: "mock" }, announce: false });
  const request = async (action: "open" | "create", target: string) => (await fetch(
    `http://127.0.0.1:${service.port}/api/project/${action}`, {
      method: "POST", headers: { authorization: `Bearer ${service.getToken()}` }, body: JSON.stringify({ path: target }),
    },
  )).json();

  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  const open = service.session.openProject.bind(service.session);
  service.session.openProject = async (target) => {
    if (target === targetA) { enter(); await paused; }
    return open(target);
  };

  let published!: () => void;
  const publication = new Promise<void>(resolve => { published = resolve; });
  const create = projectCreation.createProjectAt;
  const createSpy = vi.spyOn(projectCreation, "createProjectAt").mockImplementation(async target => {
    try {
      return await create(target);
    } finally {
      // 先让 HTTP 处理器走到自动进入，再释放被暂停的旧装配。
      setImmediate(published);
    }
  });
  const older = request("open", targetA);
  let newer: ReturnType<typeof request> | undefined;
  try {
    await entered;
    newer = request("create", targetB);
    await publication;
    release();
    expect(await newer).toMatchObject({ ok: true, data: { projectRoot: targetB } });
    await older;
    expect(service.session.dataSource?.snapshot.projectRoot).toBe(targetB);
    expect(fingerprintTree(targetA)).toEqual(originalA);
  } finally {
    release();
    await Promise.allSettled([older, newer]);
    createSpy.mockRestore();
    await service.close();
  }
});

describe("planCreateTarget（纯函数：所选目录即项目根）", () => {
  it("把选定目录拆成父目录 + 文件夹名，projectRoot 精确等于所选目录", () => {
    const root = freshRoot();
    const target = path.join(root, "我的项目");
    const plan = planCreateTarget(target);
    expect(plan.projectRoot).toBe(path.resolve(target));
    expect(plan.targetRoot).toBe(path.resolve(root));
    expect(plan.projectName).toBe("我的项目");
  });

  it("空路径与纯空白路径一律拒绝，不产生任何写入", () => {
    // planCreateTarget 是纯函数，同步抛错；断言它带结构化错误码而非裸 Error。
    expect(() => planCreateTarget("")).toThrowError(expect.objectContaining({ code: "create-path-not-found" }));
    expect(() => planCreateTarget("   ")).toThrowError(expect.objectContaining({ code: "create-path-not-found" }));
  });

  it("文件夹名不符合 CLI 命名规则时折叠为 create-invalid-name", () => {
    // 用原始路径字符串拼接而非 path.join：Windows 下 path.join 会先把 ".." 与内嵌的
    // 路径分隔符规范化掉，那样传给 planCreateTarget 的其实已是一个合法名字，测不到命名校验。
    const root = freshRoot();
    for (const name of ["CON", "con.txt", "trailing-dot.", "trailing-space ", "..", "含\u0000控制字符"]) {
      expect(() => planCreateTarget(`${root}${path.sep}${name}`)).toThrowError(
        expect.objectContaining({ code: "create-invalid-name" }),
      );
    }
  });
});

describe("createProjectAt —— 空文件夹初始化", () => {
  it("成功：所选目录成为项目根，生成配置与规范要求的初始文件，且能被现有 openProject 打开", async () => {
    const root = freshRoot();
    const target = emptyDir(root);

    const result = await createProjectAt(target);

    expect(result.projectRoot).toBe(path.resolve(target));
    expect(existsSync(path.join(target, "project.config.yaml"))).toBe(true);
    expect(existsSync(path.join(target, "01_概念策划", "故事内核.md"))).toBe(true);
    expect(existsSync(path.join(target, "07_发布物料"))).toBe(true);
    expect(existsSync(path.join(target, "02_世界设定", "00_设定总表.md"))).toBe(true);
    expect(existsSync(path.join(target, "03_分镜与镜头", "00_镜头总表.md"))).toBe(true);
    expect(existsSync(path.join(target, "03_分镜与镜头", "01_分镜总表.md"))).toBe(true);
    expect(existsSync(path.join(target, "04_关键帧生成", "00_图片发片提示词总单.md"))).toBe(true);
    expect(existsSync(path.join(target, "05_视频生成", "00_视频发片提示词总单.md"))).toBe(true);
    expect(existsSync(path.join(target, "05_视频生成", "_衔接帧"))).toBe(true);
    expect(existsSync(path.join(target, "内容"))).toBe(false);
    expect(existsSync(path.join(target, "03_分镜脚本"))).toBe(false);
    expect(existsSync(path.join(target, "04_图片提示词"))).toBe(false);
    expect(existsSync(path.join(target, "05_视频提示词"))).toBe(false);
    expect(existsSync(path.join(target, ".codex", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"))).toBe(true);
    // 项目名取自所选文件夹名，与现有打开流程的 basename 口径一致。
    const opened = await openProject(target);
    expect(opened.projectRoot).toBe(path.resolve(target));
    expect(opened.projectName).toBe("新项目");
    expect(opened.mode).toBe("content-tree");
    expect(opened.formatVersion).toBe(1);
    // 先在临时目录里生成、再换名发布，项目名必须仍是用户选的文件夹名，不能残留临时目录名。
    expect(readFileSync(path.join(target, "README.md"), "utf8").startsWith("# 新项目")).toBe(true);
    expect(readdirSync(root).filter((name) => name.startsWith(".avw-create-"))).toEqual([]);
  });

  it("零覆盖：非空目录被拒绝，原有用户文件字节不变、目录内不新增任何文件", async () => {
    const root = freshRoot();
    const target = emptyDir(root);
    const userFile = path.join(target, "我的草稿.md");
    writeFileSync(userFile, "# 用户原有内容，绝不能被覆盖\n", "utf8");
    const before = fingerprintTree(target);

    const error = await expectCreateError(() => createProjectAt(target), "create-directory-not-empty");

    expect(error.hint).toBeTruthy();
    expect(fingerprintTree(target)).toEqual(before);
    expect(readFileSync(userFile, "utf8")).toBe("# 用户原有内容，绝不能被覆盖\n");
    expect(existsSync(path.join(target, "project.config.yaml"))).toBe(false);
  });

  it("已有项目被拒绝，且已有 project.config.yaml 与步骤目录保持原样", async () => {
    const root = freshRoot();
    const target = emptyDir(root);
    await createProjectAt(target);
    const configPath = path.join(target, "project.config.yaml");
    const originalConfig = readFileSync(configPath, "utf8");
    const before = fingerprintTree(target);

    await expectCreateError(() => createProjectAt(target), "create-existing-project");

    expect(readFileSync(configPath, "utf8")).toBe(originalConfig);
    expect(fingerprintTree(target)).toEqual(before);
  });

  it("嵌套在已有项目内部的空目录被拒绝，不写入任何文件", async () => {
    const root = freshRoot();
    const parent = emptyDir(root, "外层项目");
    await createProjectAt(parent);
    const nested = path.join(parent, "空子目录");
    mkdirSync(nested);
    const before = fingerprintTree(nested);

    await expectCreateError(() => createProjectAt(nested), "create-nested-project");

    expect(fingerprintTree(nested)).toEqual(before);
    expect(readdirSync(nested)).toEqual([]);
  });

  it("路径不存在或不是文件夹时明确拒绝", async () => {
    const root = freshRoot();
    await expectCreateError(() => createProjectAt(path.join(root, "不存在的目录")), "create-path-not-found");

    const file = path.join(root, "一个文件.txt");
    writeFileSync(file, "hello\n", "utf8");
    await expectCreateError(() => createProjectAt(file), "create-not-a-directory");
    expect(readFileSync(file, "utf8")).toBe("hello\n");
  });
});

describe("createProjectAt —— 初始化中途失败的安全恢复（故障注入）", () => {
  it("写了几个文件后中断：不留下半成品，所选文件夹仍是空目录，同一路径可直接重试", async () => {
    const root = freshRoot();
    const target = emptyDir(root);
    createHook.target = target;
    createHook.beforeCreate = async (options) => {
      // 复现「CLI 已写了几步然后抛错」：目录里出现配置和一个半截文件。
      const staged = path.join(options.targetRoot, options.projectName);
      mkdirSync(path.join(staged, "01_概念策划"), { recursive: true });
      writeFileSync(path.join(staged, "project.config.yaml"), "pack: official-ai-video\n", "utf8");
      writeFileSync(path.join(staged, "01_概念策划", "故事内核.md"), "只写了一半\n", "utf8");
      throw new Error("磁盘写入中断（故障注入）");
    };

    const error = await expectCreateError(() => createProjectAt(target), "create-failed");

    expect(error.message).toContain("磁盘写入中断（故障注入）");
    expect(error.message).toContain("没有被写入任何内容");
    // 用户选中的目录必须一尘不染：既没有半成品，也不存在「看起来像项目」的残留。
    expect(readdirSync(target)).toEqual([]);
    expect(existsSync(path.join(target, "project.config.yaml"))).toBe(false);
    // 临时目录由我们自己回收，不能在父目录留下垃圾。
    expect(readdirSync(root).filter((name) => name.startsWith(".avw-create-"))).toEqual([]);

    // 失败后同一路径必须能安全重试（就地写入的旧实现会卡在「目录非空」而永远无法重试）。
    createHook.beforeCreate = null;
    const result = await createProjectAt(target);
    expect(result.projectRoot).toBe(path.resolve(target));
    expect(existsSync(path.join(target, "project.config.yaml"))).toBe(true);
    await expect(openProject(target)).resolves.toMatchObject({ projectName: "新项目" });
  });

  it("生成成功但发布前出现外部文件：拒绝发布，外部文件原样保留且不覆盖", async () => {
    const root = freshRoot();
    const target = emptyDir(root);
    createHook.target = target;
    // 探针不抛错：初始化本身顺利结束，冲突要在「发布」这一步被拦住。
    createHook.beforeCreate = async () => {
      writeFileSync(path.join(target, "我的备注.txt"), "用户中途放进来的内容\n", "utf8");
    };

    const error = await expectCreateError(() => createProjectAt(target), "create-failed");

    expect(error.message).toContain("出现了其他文件");
    // 只保留用户自己的文件：没有配置、没有骨架，也没有把外部文件连带删掉。
    expect(readdirSync(target)).toEqual(["我的备注.txt"]);
    expect(readFileSync(path.join(target, "我的备注.txt"), "utf8")).toBe("用户中途放进来的内容\n");
    expect(existsSync(path.join(target, "project.config.yaml"))).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith(".avw-create-"))).toEqual([]);
  });
});

describe("失败清理的安全性（临时根被换成链接 / 目标目录恢复失败）", () => {
  it("临时根被换成指向外部的 junction：不跟随遍历，外部哨兵一字节不删，回执说「跳过清理」而非「已清理」", async () => {
    const root = freshRoot();
    const target = emptyDir(root);

    // 外部哨兵目录：与项目完全无关的另一个系统临时目录，内容是可识别、可校验的。
    const sentinel = mkdtempSync(path.join(tmpdir(), "avw-sentinel-"));
    roots.push(sentinel);
    mkdirSync(path.join(sentinel, "子目录"));
    const outerFile = path.join(sentinel, "贵重文件.txt");
    const innerFile = path.join(sentinel, "子目录", "深层文件.txt");
    writeFileSync(outerFile, "外部哨兵：绝不能被新建项目的清理删掉\n", "utf8");
    writeFileSync(innerFile, "深层哨兵\n", "utf8");
    const sentinelBefore = fingerprintTree(sentinel);

    let stagingRoot = "";
    createHook.beforeCreate = async (options) => {
      // 复现「初始化失败后，临时目录位置被换成了指向外部哨兵的链接」。
      // 用 junction：Windows 上不需要管理员权限或开发者模式，也不会因为权限被跳过而让测试失真。
      stagingRoot = options.targetRoot;
      rmdirSync(stagingRoot);
      symlinkSync(sentinel, stagingRoot, "junction");
      throw new Error("初始化中断（故障注入）");
    };

    const error = await expectCreateError(() => createProjectAt(target), "create-failed");

    expect(error.message).toContain("初始化中断（故障注入）");
    // 回执必须承认「没清理」，并给出残留路径；不能把跳过说成已清理。
    expect(error.message).toContain("停止自动清理");
    expect(error.message).toContain(stagingRoot);
    expect(error.message).not.toContain("已清理");
    // 哨兵目录：路径集合、大小、mtime、内容全部未变（包含深层子目录里的文件）。
    expect(fingerprintTree(sentinel)).toEqual(sentinelBefore);
    expect(readFileSync(outerFile, "utf8")).toBe("外部哨兵：绝不能被新建项目的清理删掉\n");
    expect(readFileSync(innerFile, "utf8")).toBe("深层哨兵\n");
    // 链接本身被跳过（还在原处），用户选中的文件夹依旧为空、没有被写入。
    expect(lstatSync(stagingRoot).isSymbolicLink()).toBe(true);
    expect(readdirSync(target)).toEqual([]);

    // 自己摘掉链接：避免测试夹具清理去碰哨兵目录（链接只摘重解析点，不动目标内容）。
    if (process.platform === "win32") {
      rmdirSync(stagingRoot);
    } else {
      unlinkSync(stagingRoot);
    }
  });

  it("换名失败但空文件夹放得回去：回执写明确认恢复，且不残留临时目录", async () => {
    const root = freshRoot();
    const target = emptyDir(root);
    fsHook.rename = (_from, to) => {
      if (path.resolve(to) !== path.resolve(target)) return false;
      throw Object.assign(new Error("模拟换名失败：EPERM"), { code: "EPERM" });
    };

    const error = await expectCreateError(() => createProjectAt(target), "create-failed");

    expect(error.message).toContain("项目已生成，但放入所选文件夹时失败");
    expect(error.message).toContain("已恢复为空目录");
    expect(error.hint).toContain("可以直接重试");
    // 恢复是真实的：目录存在且为空，用户可以直接重试。
    expect(existsSync(target)).toBe(true);
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(root).filter((name) => name.startsWith(".avw-create-"))).toEqual([]);
  });

  it("换名失败且目标位置被外部文件占住：不虚报已恢复，回执写明真实状态且保留外部文件", async () => {
    const root = freshRoot();
    const target = emptyDir(root);
    const occupant = path.join(target, "外部占用.txt");
    fsHook.rename = (_from, to) => {
      if (path.resolve(to) !== path.resolve(target)) return false;
      // 复现「rmdir 之后、rename 之前有人占住了目标位置」——这是恢复失败唯一现实的来源。
      mkdirSync(target);
      writeFileSync(occupant, "外部占用，不能删\n", "utf8");
      throw Object.assign(new Error("模拟换名失败：ENOTEMPTY"), { code: "ENOTEMPTY" });
    };

    const error = await expectCreateError(() => createProjectAt(target), "create-failed");

    // 不虚报：把「现在不是空目录」和「该怎么做」都说清楚，不再给确定的恢复结论。
    expect(error.message).toContain("现在不是空目录");
    expect(error.message).not.toContain("已恢复为空目录");
    expect(error.hint).not.toContain("已恢复为空目录");
    expect(error.hint).toContain("请先手动处理");
    // 外部占用文件原样保留，项目半成品没有被写进用户目录。
    expect(readFileSync(occupant, "utf8")).toBe("外部占用，不能删\n");
    expect(readdirSync(target)).toEqual(["外部占用.txt"]);
    expect(existsSync(path.join(target, "project.config.yaml"))).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith(".avw-create-"))).toEqual([]);
  });
});

describe("foldCreateError（失败折叠：任何初始化异常都不裸崩）", () => {
  it("已知结构化错误原样透传，未知异常折叠为 create-failed 并保留原消息", () => {
    const known = new ProjectCreateError("create-directory-not-empty", "非空", "换个空文件夹");
    expect(foldCreateError(known)).toBe(known);

    const folded = foldCreateError(new Error("模板读取失败：ENOENT"));
    expect(folded).toBeInstanceOf(ProjectCreateError);
    expect(folded.code).toBe("create-failed");
    expect(folded.message).toContain("模板读取失败：ENOENT");

    const nonError = foldCreateError("字符串异常");
    expect(nonError.code).toBe("create-failed");
    expect(nonError.message).toContain("字符串异常");
  });
});
