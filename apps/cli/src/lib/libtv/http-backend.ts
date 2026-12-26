import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { isTransientPollError, LibTvApiClient } from "./api.js";
import type { LibTvBackend, LibTvCreateGroupInput, LibTvCreateNodeInput, LibTvGenerationInput, LibTvUpdateNodeInput, LibTvUploadInput } from "./backend.js";
import type {
  LibTvGenerationProgress,
  LibTvNodeDetail,
  LibTvNodeType,
  LibTvProjectNodeSummary,
  LibTvToolSpec,
  LibTvUploadResult
} from "./types.js";
import { CliUserError } from "../cli-errors.js";

const execFileAsync = promisify(execFile);
const UNSAFE_CMD_LINE_CHARS = /[\u0000\r\n]/u;
export const DEFAULT_LOCAL_LIBTV_TIMEOUT_MS = 300_000;
export const DEFAULT_LIBTV_ACCOUNT_BASE_URL = "https://api2.liblib.art";
export const DEFAULT_LIBTV_CANVAS_BASE_URL = "https://api.liblib.tv";

export function assertSafeExternalCliArg(value: string, label: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0) {
    throw new CliUserError(`传递给外部 libtv CLI 的 ${label} 不能为空。`, undefined, "invalid-libtv-cli-arg");
  }
  if (trimmed.startsWith("-")) {
    throw new CliUserError(
      `传递给外部 libtv CLI 的 ${label} 不能以 "-" 开头（避免被解析为命令行选项）：${trimmed}`,
      undefined,
      "invalid-libtv-cli-arg"
    );
  }
  return trimmed;
}

export const STRUCTURAL_PARAM_KEYS = new Set([
  "model",
  "prompt",
  "count",
  "modeType",
  "settings",
  "advancedSettings",
  "imageList",
  "videoList",
  "audioList",
  "textList",
  "imageListOrder",
  "mixedListOrder"
]);

function splitSettingParams(params: Record<string, unknown>): {
  flat: Record<string, unknown>;
  nested: Record<string, unknown>;
} {
  const flat: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (!STRUCTURAL_PARAM_KEYS.has(key) && value !== undefined) {
      flat[key] = value;
    }
  }
  const nested: Record<string, unknown> = {};
  if (params.settings !== null && typeof params.settings === "object" && !Array.isArray(params.settings)) {
    for (const [key, value] of Object.entries(params.settings as Record<string, unknown>)) {
      if (value !== undefined) {
        nested[key] = value;
      }
    }
  }
  return { flat, nested };
}

function extractMergedSettings(
  params: Record<string, unknown>,
  defaults: Record<string, unknown> = {},
  overrideParams?: Record<string, unknown>
): Record<string, unknown> {
  const base = splitSettingParams(params);
  if (!overrideParams) {
    if (Object.keys(base.flat).length === 0 && Object.keys(base.nested).length === 0) {
      return { ...defaults };
    }
    return {
      ...defaults,
      ...base.flat,
      ...base.nested
    };
  }
  const override = splitSettingParams(overrideParams);
  return {
    ...defaults,
    ...base.flat,
    ...base.nested,
    ...override.flat,
    ...override.nested
  };
}

function escapeWin32Argv(arg: string): string {
  let result = "";
  let backslashes = 0;
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i]!;
    if (ch === "\\") {
      backslashes += 1;
      result += ch;
    } else if (ch === "\"") {
      result += "\\".repeat(backslashes + 1) + "\"";
      backslashes = 0;
    } else {
      backslashes = 0;
      result += ch;
    }
  }
  result += "\\".repeat(backslashes);
  return `"${result}"`;
}

function escapeCmdMetacharacters(token: string): string {
  return token.replace(/([()\[\]%!^"`<>&|;, ])/gu, "^$1");
}

export async function execLocalLibtvBinary(
  binary: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<{ stdout: string; stderr: string }> {
  if (UNSAFE_CMD_LINE_CHARS.test(binary)) {
    throw new CliUserError("本地 libtv 可执行文件路径包含非法换行或空字符。");
  }
  for (const arg of args) {
    if (UNSAFE_CMD_LINE_CHARS.test(arg)) {
      throw new CliUserError("传递给本地 libtv CLI 的参数包含非法换行或空字符。");
    }
  }

  const baseOptions = {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    ...(options.env ? { env: options.env } : {}),
    windowsHide: true
  };

  if (process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(binary)) {
    if (binary.includes("\"") || args.some((arg) => arg.includes("\""))) {
      throw new CliUserError(
        "Windows .cmd/.bat 调用参数或路径不支持双引号字符，请移除双引号或使用可执行文件（.exe）。"
      );
    }
    const comSpec =
      process.env.ComSpec ||
      path.win32.join(process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows", "System32", "cmd.exe");
    const inner = [binary, ...args]
      .map((part) => escapeCmdMetacharacters(escapeWin32Argv(part)))
      .join(" ");
    const result = await execFileAsync(comSpec, ["/d", "/s", "/c", `"${inner}"`], {
      ...baseOptions,
      shell: false,
      windowsVerbatimArguments: true
    });
    return { stdout: String(result.stdout), stderr: String(result.stderr) };
  }

  const result = await execFileAsync(binary, [...args], {
    ...baseOptions,
    shell: false
  });
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
}

/**
 * LibTV HTTP 后端实现：按已核对的接口约定发起账号、画布项目与生成任务请求。
 * 部分请求字段为当前适配约定，若服务端接口调整，以实际接口校验结果为准。
 */

function isExecutableFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(commandName: string, pathEnv: string): string | undefined {
  if (!pathEnv) return undefined;
  const extensions =
    process.platform === "win32" && !path.extname(commandName)
      ? [`${commandName}.exe`, `${commandName}.cmd`, `${commandName}.bat`, commandName]
      : [commandName];
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const candidateName of extensions) {
      const fullPath = path.join(trimmed, candidateName);
      if (isExecutableFile(fullPath)) return fullPath;
    }
  }
  return undefined;
}

export function resolveLocalLibtvBinaryPath(
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir()
): string | undefined {
  const configured = env.LIBTV_CLI_BINARY?.trim();
  if (configured) {
    if (configured.includes("/") || configured.includes("\\") || configured.includes(":")) {
      return isExecutableFile(configured) ? configured : undefined;
    }
    return findInPath(configured, env.PATH ?? env.Path ?? "");
  }

  const binaryName = process.platform === "win32" ? "libtv.exe" : "libtv";
  const localInstall = path.join(homedir, ".libtv", binaryName);
  if (isExecutableFile(localInstall)) return localInstall;

  return findInPath(process.platform === "win32" ? "libtv" : binaryName, env.PATH ?? env.Path ?? "");
}

export function requireLocalLibtvBinary(
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir()
): string {
  const resolved = resolveLocalLibtvBinaryPath(env, homedir);
  if (resolved) return resolved;

  const configured = env.LIBTV_CLI_BINARY?.trim();
  if (configured) {
    throw new CliUserError(
      `环境变量 LIBTV_CLI_BINARY 指向的可执行文件不存在: ${configured}。请检查路径配置，或从 LibTV 官方渠道手动安装 libtv CLI。`
    );
  }
  throw new CliUserError(
    "未找到本地 libtv CLI。请从 LibTV 官方渠道手动安装 libtv CLI，或设置环境变量 LIBTV_CLI_BINARY 指向其可执行文件。"
  );
}

function nodeTypeNumber(type: string): number {
  const map: Record<string, number> = {
    text: 1,
    image: 2,
    video: 3,
    audio: 4,
    group: 5,
    script: 6,
    "video-clip": 7
  };
  return map[type] ?? 1;
}

function buildNodeData(
  type: string,
  name: string,
  data: Record<string, unknown>,
  params: Record<string, unknown> | undefined,
  prompt: string | undefined,
  left: string[] = [],
  leftUrls: Record<string, string> = {}
): Record<string, unknown> {
  const existingParams =
    data.params !== null && typeof data.params === "object" && !Array.isArray(data.params)
      ? (data.params as Record<string, unknown>)
      : {};
  const mergedParams: Record<string, unknown> = {
    ...existingParams,
    ...(params ?? {}),
    ...(prompt !== undefined ? { prompt } : {})
  };
  if (type === "group") {
    return { type: "group", name, childNodeIds: [], ...data };
  }
  const base: Record<string, unknown> = { type, name, ...data };
  if (type === "text") {
    base.content ??= [];
    base.action ??= "text_generate";
    base.generatorType ??= "default";
  } else if (type === "image") {
    base.url ??= [];
    base.alt ??= "图片";
    base.action ??= "image_generate";
    base.generatorType ??= "default";
  } else if (type === "video") {
    base.url ??= [];
    base.poster ??= "";
    base.action ??= "video_generate";
    base.generatorType ??= "default";
  } else if (type === "audio") {
    base.url ??= [];
    base.action ??= "audio_generate";
    base.generatorType ??= "default";
  } else if (type === "script") {
    base.rows ??= [];
    base.action ??= "script_generate";
    base.generatorType ??= "default";
  }
  const nodeParams: Record<string, unknown> = {
    ...mergedParams,
    count: mergedParams.count ?? 1
  };
  if (type === "image") {
    nodeParams.modeType = mergedParams.modeType ?? (left.length > 0 ? "image2image" : "text2image");
    nodeParams.settings = extractMergedSettings(
      existingParams,
      { quality: "medium", resolution: "2K", ratio: "16:9" },
      params ?? {}
    );
    nodeParams.advancedSettings = mergedParams.advancedSettings ?? {};
    if (left.length > 0) {
      nodeParams.imageList = left.map((nodeId) => ({ nodeId, url: leftUrls[nodeId] ?? "" }));
      nodeParams.imageListOrder = left;
    } else {
      nodeParams.imageList ??= [];
      nodeParams.imageListOrder ??= [];
    }
  } else if (type === "video") {
    nodeParams.modeType = mergedParams.modeType ?? (left.length > 0 ? "mixed2video" : "text2video");
    nodeParams.settings = extractMergedSettings(
      existingParams,
      { ratio: "16:9", resolution: "720p", duration: 5, enableSound: "on" },
      params ?? {}
    );
    nodeParams.advancedSettings = mergedParams.advancedSettings ?? { search_enabled: 1, autoCompliance: 1 };
    nodeParams.imageList = mergedParams.imageList ?? left.map((nodeId) => ({ nodeId, url: leftUrls[nodeId] ?? "" }));
    nodeParams.videoList = mergedParams.videoList ?? [];
    nodeParams.audioList = mergedParams.audioList ?? [];
    nodeParams.textList = mergedParams.textList ?? [];
    if (left.length > 0) {
      nodeParams.imageListOrder = left;
      nodeParams.mixedListOrder = left;
    } else {
      nodeParams.imageListOrder ??= [];
      nodeParams.mixedListOrder ??= [];
    }
  }
  base.params = nodeParams;
  return base;
}

function buildNodeRecord(input: {
  projectUuid: string;
  nodeKey: string;
  type: string;
  name: string;
  data?: Record<string, unknown>;
  params?: Record<string, unknown>;
  prompt?: string;
  x?: number;
  y?: number;
  parentKey?: string;
  left?: string[];
  leftUrls?: Record<string, string>;
}): Record<string, unknown> {
  const data = buildNodeData(input.type, input.name, input.data ?? {}, input.params, input.prompt, input.left ?? [], input.leftUrls ?? {});
  const record: Record<string, unknown> = {
    nodeKey: input.nodeKey,
    projectUuid: input.projectUuid,
    type: nodeTypeNumber(input.type),
    name: input.name,
    position: { positionX: String(input.x ?? 0), positionY: String(input.y ?? 0) },
    parentKey: input.parentKey ?? "",
    data: JSON.stringify(data)
  };
  if (input.type === "group") {
    record.measured = { width: "400", height: "300" };
  }
  return record;
}

function inferTaskType(nodeId: string): string {
  const lower = nodeId.toLowerCase();
  if (lower.startsWith("v-")) return "video";
  if (lower.startsWith("i-")) return "image";
  if (lower.startsWith("a-")) return "audio";
  return "text";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function connectionRecord(source: string, target: string): Record<string, unknown> {
  return {
    connectionId: randomUUID(),
    source,
    target,
    sourceHandle: "source",
    targetHandle: "target"
  };
}

export class HttpLibTvBackend implements LibTvBackend {
  private readonly localBinaryTimeoutMs: number;

  constructor(private readonly client: LibTvApiClient, options: { localBinaryTimeoutMs?: number } = {}) {
    this.localBinaryTimeoutMs = options.localBinaryTimeoutMs ?? DEFAULT_LOCAL_LIBTV_TIMEOUT_MS;
  }

  async getAccountInfo() {
    return this.client.getAccountInfo();
  }

  async listAccounts() {
    return this.client.listAccounts();
  }

  async activateAccount(accountId: number | string) {
    return this.client.activateAccount({ accountId });
  }

  async sendLoginPhoneCode(input: { phone: string; captcha?: string }) {
    return this.client.sendLoginPhoneCode(input);
  }

  async loginByPhoneCode(input: { phone: string; code: string; captcha?: string }) {
    return this.client.loginByPhoneCode(input);
  }

  async listProjects(query?: { page?: number; pageSize?: number; orderBy?: string; name?: string; teamId?: number; workspaceId?: number | string }) {
    const result = await this.client.listProjects(query ?? {});
    return result.projectMetaList;
  }

  async getProjectDetail(projectUuid: string) {
    return this.client.getProjectDetail(projectUuid);
  }

  async createProject(input: { name: string; description?: string; coverUrl?: string; teamId?: number; folderId?: number; workspaceId?: number | string }) {
    return this.client.createProject(input);
  }

  async updateProject(projectUuid: string, input: { name?: string; description?: string; coverUrl?: string; folderId?: number }) {
    return this.client.updateProject(projectUuid, input);
  }

  async deleteProject(projectUuid: string, teamId?: number) {
    await this.client.deleteProject(projectUuid, { teamId });
  }

  async listWorkspaces(query?: { page?: number; pageSize?: number; orderBy?: string; name?: string; teamId?: number }) {
    return this.client.listWorkspaces(query ?? {});
  }

  async getWorkspaceDetail(workspaceId: number | string) {
    return this.client.getWorkspaceDetail(workspaceId);
  }

  async createWorkspace(input: { name: string; description?: string; coverUrl?: string; teamId?: number }) {
    return this.client.createWorkspace(input);
  }

  async updateWorkspace(workspaceId: number | string, input: { name?: string; description?: string; coverUrl?: string; teamId?: number }) {
    return this.client.updateWorkspace(workspaceId, input);
  }

  async listNodes(projectUuid: string, groupNodeKey?: string): Promise<LibTvProjectNodeSummary[]> {
    const detail = await this.client.getProjectDetail(projectUuid);
    if (!groupNodeKey) {
      return detail.nodes ?? [];
    }
    const group = (detail.nodes ?? []).find((node) => node.id === groupNodeKey || node.name === groupNodeKey);
    const allowed = new Set<string>([group?.id ?? groupNodeKey]);
    for (const edge of detail.edges ?? []) {
      if (edge.source === group?.id || edge.source === groupNodeKey) {
        allowed.add(edge.target);
      }
      if (edge.target === group?.id || edge.target === groupNodeKey) {
        allowed.add(edge.source);
      }
    }
    return (detail.nodes ?? []).filter((node) => allowed.has(node.id));
  }

  async getNode(projectUuid: string, ref: string): Promise<LibTvNodeDetail | null> {
    const detail = await this.client.getProjectDetail(projectUuid);
    const summary = (detail.nodes ?? []).find((node) => node.id === ref || node.name === ref);
    if (!summary) {
      return null;
    }
    // The official CLI returns full node data through the same project detail flow; the HTTP
    // contract for full data is still pending. Summary is enough for idempotent planning.
    return {
      nodeKey: summary.id,
      nodeType: summary.type as LibTvNodeType | string,
      name: summary.name,
      data: summary.data ?? {}
    };
  }

  async createNode(input: LibTvCreateNodeInput): Promise<LibTvNodeDetail> {
    const nodeKey = randomUUID();
    const nodesCreate = [
      buildNodeRecord({
        projectUuid: input.projectUuid,
        nodeKey,
        type: input.type,
        name: input.name,
        data: input.data,
        params: input.params,
        prompt: input.prompt,
        x: input.x,
        y: input.y,
        parentKey: input.groupNodeKey ? "" : "",
        left: input.left,
        leftUrls: input.leftUrls
      })
    ];
    const connectionsCreate = [
      ...(input.left ?? []).map((source) => connectionRecord(source, nodeKey)),
      ...(input.right ?? []).map((target) => connectionRecord(nodeKey, target)),
      ...(input.groupNodeKey ? [connectionRecord(input.groupNodeKey, nodeKey)] : [])
    ];
    const body = {
      projectUuid: input.projectUuid,
      nodes: { create: nodesCreate },
      connections: connectionsCreate.length > 0 ? { create: connectionsCreate } : {}
    };
    await this.client.batchNodes(body);
    const created = await this.getNode(input.projectUuid, nodeKey);
    if (!created) {
      throw new CliUserError(`节点创建后未找到: ${input.name} (${nodeKey})`);
    }
    if (input.run) {
      return this.runNode(input.projectUuid, created, input.prompt, input.params);
    }
    return created;
  }

  async updateNode(input: LibTvUpdateNodeInput): Promise<LibTvNodeDetail> {
    const existing = await this.getNode(input.projectUuid, input.nodeKey);
    if (!existing) {
      throw new CliUserError(`节点更新前未找到: ${input.nodeKey}`);
    }
    const detail = await this.client.getProjectDetail(input.projectUuid);
    const summary = detail.nodes.find((node) => node.id === existing.nodeKey || node.name === existing.nodeKey);
    const type = summary?.type ?? existing.nodeType;
    const name = input.name ?? existing.name;
    const leftAdd = input.leftAdd ?? [];
    const rightAdd = input.rightAdd ?? [];
    const leftRemove = input.leftRemove ?? [];
    const rightRemove = input.rightRemove ?? [];
    const existingParams = (existing.data?.params ?? {}) as Record<string, unknown>;
    const mergedParams: Record<string, unknown> = { ...existingParams, ...(input.params ?? {}) };
    const prompt = input.prompt ?? (typeof existingParams.prompt === "string" ? existingParams.prompt : undefined);
    const rightRemoveSet = new Set(rightRemove);
    const groupIds = new Set(
      (detail.nodes ?? []).filter((node) => node.type === "group").map((node) => node.id)
    );
    const mixedOrder = Array.isArray(existingParams.mixedListOrder)
      ? (existingParams.mixedListOrder as string[])
      : [];
    const imageOrder = Array.isArray(existingParams.imageListOrder)
      ? (existingParams.imageListOrder as string[])
      : [];
    const existingOrder =
      type === "video"
        ? mixedOrder.length > 0
          ? mixedOrder
          : imageOrder
        : imageOrder.length > 0
          ? imageOrder
          : mixedOrder;

    let leftForRecord: string[];
    let effectiveLeftAdd: string[];
    let effectiveLeftRemoveSet: Set<string>;
    const hasExactLeft = input.left !== undefined;

    if (hasExactLeft) {
      const desiredLeft = [...new Set(input.left!)];
      const desiredSet = new Set(desiredLeft);
      const currentRefSources = (detail.edges ?? [])
        .filter((edge) => edge.target === existing.nodeKey && !groupIds.has(edge.source))
        .map((edge) => edge.source);
      const currentRefSet = new Set(currentRefSources);
      leftForRecord = desiredLeft;
      effectiveLeftAdd = desiredLeft.filter((id) => !currentRefSet.has(id));
      effectiveLeftRemoveSet = new Set(currentRefSources.filter((id) => !desiredSet.has(id)));
    } else {
      const leftRemoveSet = new Set(leftRemove);
      leftForRecord = [
        ...new Set([
          ...existingOrder.filter((id) => !leftRemoveSet.has(id)),
          ...leftAdd
        ])
      ];
      effectiveLeftAdd = leftAdd;
      effectiveLeftRemoveSet = leftRemoveSet;
    }

    const existingImageList = Array.isArray(existingParams.imageList) ? existingParams.imageList as Array<{ nodeId?: string; url?: string }> : [];
    const leftUrls: Record<string, string> = {};
    for (const item of existingImageList) {
      if (item.nodeId && item.url) leftUrls[item.nodeId] = item.url;
    }
    Object.assign(leftUrls, input.leftUrls ?? {});
    if (hasExactLeft || leftAdd.length > 0 || leftRemove.length > 0) {
      if (leftForRecord.length === 0) {
        mergedParams.imageList = [];
        mergedParams.imageListOrder = [];
        if (type === "video") {
          mergedParams.mixedListOrder = [];
        }
      } else {
        mergedParams.imageList = leftForRecord.map((nodeId) => ({ nodeId, url: leftUrls[nodeId] ?? "" }));
        mergedParams.imageListOrder = leftForRecord;
        if (type === "video") {
          mergedParams.mixedListOrder = leftForRecord;
        }
      }
      if (hasExactLeft && input.params?.modeType === undefined) {
        if (type === "image") {
          mergedParams.modeType = leftForRecord.length > 0 ? "image2image" : "text2image";
        } else if (type === "video") {
          mergedParams.modeType = leftForRecord.length > 0 ? "mixed2video" : "text2video";
        }
      }
    }
    const nodesUpdate = [
      buildNodeRecord({
        projectUuid: input.projectUuid,
        nodeKey: existing.nodeKey,
        type,
        name,
        data: {
          ...(existing.data ?? {}),
          ...(input.data ?? {})
        },
        params: mergedParams,
        prompt,
        x: input.x ?? summary?.position?.x,
        y: input.y ?? summary?.position?.y,
        parentKey: "",
        left: leftForRecord,
        leftUrls
      })
    ];
    const connectionsCreate = [
      ...effectiveLeftAdd.map((source) => connectionRecord(source, existing.nodeKey)),
      ...rightAdd.map((target) => connectionRecord(existing.nodeKey, target))
    ];
    const connectionsDelete = (detail.edges ?? []).filter(
      (edge) =>
        (edge.target === existing.nodeKey &&
          effectiveLeftRemoveSet.has(edge.source) &&
          (!hasExactLeft || !groupIds.has(edge.source))) ||
        (edge.source === existing.nodeKey && rightRemoveSet.has(edge.target))
    );
    const body = {
      projectUuid: input.projectUuid,
      nodes: { update: nodesUpdate },
      connections: {
        ...(connectionsCreate.length > 0 ? { create: connectionsCreate } : {}),
        ...(connectionsDelete.length > 0 ? { delete: connectionsDelete.map((edge) => ({
          connectionId: edge.id,
          source: edge.source,
          target: edge.target,
          sourceHandle: edge.sourceHandle ?? "source",
          targetHandle: edge.targetHandle ?? "target"
        })) } : {})
      }
    };
    await this.client.batchNodes(body);
    const updated = await this.getNode(input.projectUuid, existing.nodeKey);
    if (!updated) {
      throw new CliUserError(`节点更新后未找到: ${input.nodeKey}`);
    }
    if (input.run) {
      return this.runNode(input.projectUuid, updated, input.prompt, input.params);
    }
    return updated;
  }

  async deleteNode(projectUuid: string, nodeKey: string): Promise<void> {
    const existing = await this.getNode(projectUuid, nodeKey);
    if (!existing) return;
    const detail = await this.client.getProjectDetail(projectUuid);
    const summary = detail.nodes.find((node) => node.id === existing.nodeKey || node.name === existing.nodeKey);
    const record = buildNodeRecord({
      projectUuid,
      nodeKey: existing.nodeKey,
      type: summary?.type ?? existing.nodeType,
      name: existing.name,
      data: existing.data ?? {},
      x: summary?.position?.x,
      y: summary?.position?.y,
      parentKey: ""
    });
    const connectedEdges = (detail.edges ?? []).filter((edge) => edge.source === existing.nodeKey || edge.target === existing.nodeKey);
    if (connectedEdges.length > 0) {
      await this.client.batchNodes({
        projectUuid,
        nodes: {},
        connections: {
          delete: connectedEdges.map((edge) => ({
            connectionId: edge.id,
            source: edge.source,
            target: edge.target,
            sourceHandle: edge.sourceHandle ?? "source",
            targetHandle: edge.targetHandle ?? "target"
          }))
        }
      });
    }
    await this.client.batchNodes({
      projectUuid,
      nodes: { delete: [record] },
      connections: {}
    });
  }

  async listGroups(projectUuid: string, parentGroupNodeKey?: string): Promise<LibTvProjectNodeSummary[]> {
    const detail = await this.client.getProjectDetail(projectUuid);
    const groups = (detail.nodes ?? []).filter((node) => node.type === "group");
    if (!parentGroupNodeKey) {
      return groups;
    }
    const parent = (detail.nodes ?? []).find((node) => node.id === parentGroupNodeKey || node.name === parentGroupNodeKey);
    const allowed = new Set<string>([parent?.id ?? parentGroupNodeKey]);
    for (const edge of detail.edges ?? []) {
      if (edge.source === parent?.id || edge.source === parentGroupNodeKey) {
        allowed.add(edge.target);
      }
      if (edge.target === parent?.id || edge.target === parentGroupNodeKey) {
        allowed.add(edge.source);
      }
    }
    return groups.filter((node) => allowed.has(node.id));
  }

  async createGroup(input: LibTvCreateGroupInput): Promise<LibTvProjectNodeSummary> {
    if (input.run) {
      throw new CliUserError(
        "HttpLibTvBackend 暂不支持 `libtv group create --run` 整组自动生成（缺少官方整组执行 HTTP 契约）；请先不带 `-r` 创建分组，再对需要生成的节点执行 `libtv apply --allow-generation` 或 `libtv node <节点> -r --allow-generation`。",
        undefined,
        "libtv-group-run-unsupported"
      );
    }
    const groupKey = randomUUID();
    const nodesCreate = [
      buildNodeRecord({
        projectUuid: input.projectUuid,
        nodeKey: groupKey,
        type: "group",
        name: input.name,
        data: { childNodeIds: (input.nodeKeys ?? []) },
        x: 0,
        y: 0
      })
    ];
    const connectionsCreate = [
      ...(input.parentGroupNodeKey ? [connectionRecord(input.parentGroupNodeKey, groupKey)] : []),
      ...(input.nodeKeys ?? []).map((childKey) => connectionRecord(groupKey, childKey))
    ];
    const body = {
      projectUuid: input.projectUuid,
      nodes: { create: nodesCreate },
      connections: connectionsCreate.length > 0 ? { create: connectionsCreate } : {}
    };
    await this.client.batchNodes(body);
    const groups = await this.listGroups(input.projectUuid, input.parentGroupNodeKey);
    const created = groups.find((node) => node.id === groupKey);
    if (!created) {
      throw new CliUserError(`分组创建后未找到: ${input.name} (${groupKey})`);
    }
    return created;
  }

  private async runNode(
    projectUuid: string,
    node: LibTvNodeDetail,
    prompt?: string,
    params?: Record<string, unknown>
  ): Promise<LibTvNodeDetail> {
    const dataParams = (node.data?.params ?? {}) as Record<string, unknown>;
    const modelKey = typeof params?.model === "string"
      ? params.model
      : typeof dataParams.model === "string"
        ? dataParams.model
        : undefined;
    if (!modelKey) {
      throw new CliUserError(`无法确定生成模型，请通过 -s model=... 指定`);
    }
    const taskType = node.nodeType === "video" ? "video" : node.nodeType === "image" ? "image" : node.nodeType === "audio" ? "audio" : "text";
    const result = await this.createGeneration({
      projectUuid,
      nodeId: node.nodeKey,
      modelKey,
      prompt: prompt ?? (typeof dataParams.prompt === "string" ? dataParams.prompt : ""),
      taskType,
      params: { ...dataParams, ...(params ?? {}) }
    });
    if (!result.taskId) {
      return node;
    }
    const maxConsecutivePollErrors = 3;
    let consecutivePollErrors = 0;
    for (let i = 0; i < 600; i += 1) {
      await sleep(2000);
      let progress: LibTvGenerationProgress[];
      try {
        progress = await this.client.getGenerationProgress({ taskIds: [result.taskId] });
        consecutivePollErrors = 0;
      } catch (error) {
        if (isTransientPollError(error) && consecutivePollErrors < maxConsecutivePollErrors) {
          consecutivePollErrors += 1;
          continue;
        }
        throw new CliUserError(
          `查询生成进度失败 (taskId: ${result.taskId}): ${error instanceof Error ? error.message : String(error)}`
        );
      }
      const current = progress?.[0];
      if (current?.status === 2 || current?.status === 3) {
        if (current.status === 3) {
          throw new CliUserError(`生成失败 (taskId: ${result.taskId}): status=${current.status} result=${typeof current.taskResult === "string" ? current.taskResult.slice(0, 200) : ""}`);
        }
        if (current.status === 2) {
          await this.saveGenerationResult({ projectUuid, node, progress: current });
        }
        return (await this.getNode(projectUuid, node.nodeKey)) ?? node;
      }
    }
    throw new CliUserError(`生成超时 (taskId: ${result.taskId})`);
  }

  async saveGenerationResult(
    input: { projectUuid: string; node: LibTvNodeDetail; progress: LibTvGenerationProgress }
  ): Promise<LibTvNodeDetail> {
    const { projectUuid, node, progress } = input;
    const detail = await this.client.getProjectDetail(projectUuid);
    const summary = detail.nodes.find((candidate) => candidate.id === node.nodeKey || candidate.name === node.nodeKey);
    const updatedData: Record<string, unknown> = {
      ...(summary?.data ?? {}),
      ...(node.data ?? {})
    };
    const preservedParams =
      updatedData.params !== null && typeof updatedData.params === "object" && !Array.isArray(updatedData.params)
        ? (updatedData.params as Record<string, unknown>)
        : undefined;
    let parsedResult: Record<string, unknown> | null = null;
    if (typeof progress.taskResult === "string" && progress.taskResult.trim().length > 0) {
      try {
        const parsed = JSON.parse(progress.taskResult) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsedResult = parsed as Record<string, unknown>;
        }
      } catch {
        // ignore malformed taskResult
      }
    } else if (progress.taskResult !== null && typeof progress.taskResult === "object" && !Array.isArray(progress.taskResult)) {
      parsedResult = progress.taskResult as Record<string, unknown>;
    }
    if (parsedResult) {
      if (Array.isArray(parsedResult.texts)) {
        updatedData.content = parsedResult.texts;
      }
      if (Array.isArray(parsedResult.images)) {
        updatedData.url = (parsedResult.images as Array<unknown>).map((item) =>
          typeof item === "string" ? item : (item as { url?: string })?.url ?? ""
        );
      }
      if (Array.isArray(parsedResult.videos)) {
        updatedData.url = (parsedResult.videos as Array<unknown>).map((item) => {
          if (typeof item === "string") return item;
          const record = item as { url?: string; previewPath?: string };
          return record.url ?? record.previewPath ?? "";
        });
      }
      if (Array.isArray(parsedResult.audios)) {
        updatedData.url = (parsedResult.audios as Array<unknown>).map((item) =>
          typeof item === "string" ? item : (item as { url?: string })?.url ?? ""
        );
      }
    }
    updatedData.taskInfo = {
      taskId: progress.taskId ?? "",
      loading: false,
      status: 2,
      progressPercent: progress.progressPercent ?? 100
    };
    const record = buildNodeRecord({
      projectUuid,
      nodeKey: node.nodeKey,
      type: summary?.type ?? node.nodeType,
      name: node.name,
      data: updatedData,
      params: preservedParams,
      x: summary?.position?.x,
      y: summary?.position?.y,
      parentKey: ""
    });
    await this.client.batchNodes({
      projectUuid,
      nodes: { update: [record] },
      connections: {}
    });
    return (await this.getNode(projectUuid, node.nodeKey)) ?? node;
  }

  async uploadAsset(input: LibTvUploadInput): Promise<LibTvUploadResult> {
    // TODO: Replace with a pure HTTP OSS presign upload when the bridge contract is available.
    // For now, fall back to the locally installed official `libtv` CLI so `upload` is usable.
    const safeNodeName = assertSafeExternalCliArg(input.nodeName, "节点名称");
    const safeProjectUuid = assertSafeExternalCliArg(input.projectUuid, "项目 UUID");
    const safeGroupNodeKey =
      input.groupNodeKey !== undefined ? assertSafeExternalCliArg(input.groupNodeKey, "分组 ID") : undefined;
    const safeKind = input.kind ? assertSafeExternalCliArg(input.kind, "媒体类型") : undefined;
    const resolvedFilePath = path.resolve(input.filePath);
    const binary = await this.ensureLibtvBinary();
    const hasCustomBaseUrl =
      this.client.accountBaseUrl !== DEFAULT_LIBTV_ACCOUNT_BASE_URL ||
      this.client.canvasBaseUrl !== DEFAULT_LIBTV_CANVAS_BASE_URL;
    const childEnv: NodeJS.ProcessEnv | undefined = hasCustomBaseUrl
      ? {
          ...process.env,
          LIBTV_API_BASE_URL: this.client.accountBaseUrl,
          LIBTV_CANVAS_API_BASE_URL: this.client.canvasBaseUrl
        }
      : undefined;
    if (hasCustomBaseUrl) {
      console.error(
        `[libtv] 警告：当前配置了自定义 API 地址（account=${this.client.accountBaseUrl}, canvas=${this.client.canvasBaseUrl}），已通过环境变量透传，但外部 libtv CLI 可能忽略自定义 --base-url 并连接默认地址。`
      );
    }
    const args = [
      "upload",
      safeNodeName,
      "--project",
      safeProjectUuid,
      "-f",
      resolvedFilePath,
      ...(safeGroupNodeKey ? ["-g", safeGroupNodeKey] : []),
      ...(safeKind ? ["-t", safeKind] : []),
      "--x",
      String(input.x ?? 0),
      "--y",
      String(input.y ?? 0)
    ];
    const { stdout } = await execLocalLibtvBinary(binary, args, {
      cwd: process.cwd(),
      timeoutMs: this.localBinaryTimeoutMs,
      ...(childEnv ? { env: childEnv } : {})
    });
    try {
      return JSON.parse(stdout) as LibTvUploadResult;
    } catch {
      throw new CliUserError(`libtv upload 输出无法解析: ${stdout.slice(0, 500)}`);
    }
  }

  private resolveLibtvBinarySync(): string | undefined {
    return resolveLocalLibtvBinaryPath();
  }

  private async ensureLibtvBinary(): Promise<string> {
    return requireLocalLibtvBinary();
  }

  async createGeneration(input: LibTvGenerationInput) {
    const schema = await this.getModelSchema(input.modelKey);
    const provider = typeof schema?.modelVendor === "string"
      ? schema.modelVendor.toLowerCase()
      : input.modelKey.split("-")[0]?.toLowerCase() ?? input.modelKey.toLowerCase();
    const taskType = input.taskType ?? inferTaskType(input.nodeId);
    const dataParams = (input.params ?? {}) as Record<string, unknown>;
    const settings = extractMergedSettings(dataParams);
    const imageList = Array.isArray(dataParams.imageList)
      ? (dataParams.imageList as Array<unknown>).map((item) => typeof item === "string" ? item : (item as { url?: string })?.url ?? "")
      : [];
    const videoList = Array.isArray(dataParams.videoList)
      ? (dataParams.videoList as Array<unknown>).map((item) => typeof item === "string" ? item : (item as { url?: string })?.url ?? "")
      : [];
    const audioList = Array.isArray(dataParams.audioList)
      ? (dataParams.audioList as Array<unknown>).map((item) => typeof item === "string" ? item : (item as { url?: string })?.url ?? "")
      : [];
    const body = {
      params: {
        prompt: input.prompt,
        model: input.modelKey,
        count: dataParams.count ?? 1,
        modeType: dataParams.modeType,
        ...settings,
        textList: dataParams.textList ?? [],
        imageList,
        videoList,
        audioList
      },
      metadata: {
        node_id: input.nodeId,
        project_id: input.projectUuid
      },
      provider,
      model: input.modelKey,
      taskType,
      requestId: input.requestId?.trim() || randomUUID()
    };
    return this.client.createGeneration(body);
  }

  async getGenerationProgress(taskIds: string[]) {
    return this.client.getGenerationProgress({ taskIds });
  }

  async lookupGenerationByRequestId(requestId: string): Promise<LibTvGenerationProgress | null> {
    const trimmed = requestId.trim();
    if (!trimmed) return null;
    const progresses = await this.client.getGenerationProgress({ taskIds: [], requestId: trimmed });
    return progresses.find((item) => typeof item.taskId === "string" && item.taskId.trim().length > 0) ?? progresses[0] ?? null;
  }

  async listModels(nodeType?: string) {
    const result = await this.client.listToolSpecs({ nodeType });
    return result.matches ?? [];
  }

  async getModelSchema(ref: string): Promise<LibTvToolSpec | null> {
    const models = await this.listModels();
    const match = models.find((model) => model.modelKey === ref || model.modelName === ref);
    return match ? (match as LibTvToolSpec) : null;
  }
}
