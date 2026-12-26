import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  McpError,
  type CallToolResult,
  type GetPromptResult,
  type ReadResourceResult
} from "@modelcontextprotocol/sdk/types.js";
import fs from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { CliUserError } from "../cli-errors.js";
import { assertExistingNonSymlinkDirectory, assertNoSymlinkInsideRoot } from "../fs-utils.js";
import { listReviewAnnotations } from "../review-queue.js";
import type { Ide } from "../types.js";
import {
  buildMcpContext,
  buildMcpLibtvContext,
  createMcpPathSanitizer,
  type McpPathSanitizer,
  type McpProjectContext
} from "./context.js";
import { buildMcpPrompts, renderMcpPrompt, type McpPromptDefinition } from "./prompts.js";
import {
  buildStaticMcpResources,
  buildWorkflowStepMcpResources,
  listStaticMcpResourceDescriptors,
  type McpResourceDefinition
} from "./resources.js";
import {
  buildMcpDreaminaStatus,
  buildMcpMediaStatus,
  buildMcpReviewQueueStatus,
  buildMcpTools,
  type McpToolDefinition
} from "./tools.js";

export interface CreateAiVideoMcpServerOptions {
  projectRoot: string;
  pack: string;
  ide: Ide;
}

const FALLBACK_VERSION = "0.1.0";
// MCP Resources 规范约定的 Resource Not Found JSON-RPC 错误码
const MCP_RESOURCE_NOT_FOUND = -32002 as ErrorCode;

let cachedVersion: string | undefined;

async function readCliVersion(): Promise<string> {
  if (cachedVersion) {
    return cachedVersion;
  }
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 6; depth += 1) {
      const packageJsonPath = path.join(dir, "package.json");
      if (await fs.pathExists(packageJsonPath)) {
        const packageJson = (await fs.readJson(packageJsonPath)) as { version?: string };
        if (packageJson.version) {
          cachedVersion = packageJson.version;
          return cachedVersion;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  } catch {
    // ignore and fall back to the constant below
  }
  return FALLBACK_VERSION;
}

function textResourceResult(resource: McpResourceDefinition): ReadResourceResult {
  return {
    contents: [
      {
        uri: resource.uri,
        mimeType: resource.mimeType,
        text: resource.text
      }
    ]
  };
}

function promptResult(prompt: McpPromptDefinition, args: Record<string, unknown> = {}): GetPromptResult {
  const rendered = renderMcpPrompt(prompt, args);
  return {
    description: prompt.description,
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: rendered
        }
      }
    ]
  };
}

function toolResult(value: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(value, null, 2)
      }
    ]
  };
}

function sanitizeErrorMessage(error: unknown, sanitizer: McpPathSanitizer): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizer.sanitizeText(raw);
}

function toolErrorResult(error: unknown, sanitizer: McpPathSanitizer): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: sanitizeErrorMessage(error, sanitizer)
      }
    ]
  };
}

function createWireMcpError(code: ErrorCode, message: string, data?: unknown): McpError {
  const cleanMessage = message.replace(/^MCP error -?\d+:\s*/u, "");
  const err = new McpError(code, cleanMessage, data);
  // SDK protocol._onrequest serializes err.message directly into JSON-RPC error.message,
  // and Client wraps it with `MCP error <code>: ` again; strip constructor prefix on the wire.
  err.message = cleanMessage;
  return err;
}

function readTemplateVariable(variables: Record<string, string | string[]>, key: string): string {
  const raw = variables[key];
  const value = Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? "");
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function registerDynamicResources(
  server: McpServer,
  options: CreateAiVideoMcpServerOptions,
  loadContext: () => Promise<McpProjectContext>,
  sanitizer: McpPathSanitizer
): void {
  const withSanitizedReadError = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      const sanitized = sanitizeErrorMessage(error, sanitizer);
      if (error instanceof McpError) {
        const sanitizedData =
          error.data === undefined ? undefined : sanitizer.sanitizeUnknownDeep(error.data);
        throw createWireMcpError(error.code, sanitized, sanitizedData);
      }
      throw new Error(sanitized);
    }
  };

  // 单次 resources/list 请求级去重：以 MCP SDK 透传的 extra 引用为键，严禁固定时间 TTL。
  const listContextCache = new WeakMap<object, Promise<McpProjectContext>>();
  const loadContextForList = (extra: unknown): Promise<McpProjectContext> => {
    if (!extra || typeof extra !== "object") {
      return loadContext();
    }
    const existing = listContextCache.get(extra);
    if (existing) {
      return existing;
    }
    const pending = loadContext().catch((error) => {
      listContextCache.delete(extra);
      throw error;
    });
    listContextCache.set(extra, pending);
    return pending;
  };

  const staticDescriptors = listStaticMcpResourceDescriptors(options.pack);
  for (const resource of staticDescriptors) {
    server.registerResource(
      resource.name,
      resource.uri,
      {
        title: resource.name,
        mimeType: resource.mimeType
      },
      async () =>
        withSanitizedReadError(async () => {
          if (resource.uri === "cranefilm://libtv/status") {
            const libtv = await buildMcpLibtvContext(options.projectRoot);
            return textResourceResult({
              ...resource,
              text: JSON.stringify(libtv, null, 2)
            });
          }
          if (resource.uri === "cranefilm://review/annotations") {
            await assertExistingNonSymlinkDirectory(options.projectRoot, "Project root");
            const listed = await listReviewAnnotations(options.projectRoot, { includeResolved: true });
            if (!listed.ok) {
              throw new Error(listed.error.message);
            }
            const sanitized = sanitizer.sanitizeUnknownDeep({
              openCount: listed.openCount,
              resolvedCount: listed.resolvedCount,
              totalCount: listed.totalCount,
              hasLegacyNotes: listed.hasLegacyNotes,
              updatedAt: listed.updatedAt,
              annotationsRelPath: listed.annotationsRelPath,
              markdownRelPath: listed.markdownRelPath,
              annotations: listed.annotations
            });
            return textResourceResult({
              ...resource,
              text: JSON.stringify(sanitized, null, 2)
            });
          }
          if (resource.uri === "cranefilm://review/queue") {
            const queueStatus = await buildMcpReviewQueueStatus(options.projectRoot, {
              includeChecks: false,
              includeDiffs: false
            });
            return textResourceResult({
              ...resource,
              text: JSON.stringify(queueStatus, null, 2)
            });
          }
          if (resource.uri === "cranefilm://media/status") {
            const mediaStatus = await buildMcpMediaStatus(options.projectRoot, {
              includeReferences: true,
              includeSettings: true
            });
            return textResourceResult({
              ...resource,
              text: JSON.stringify(mediaStatus, null, 2)
            });
          }
          if (resource.uri === "cranefilm://dreamina/status") {
            const dreaminaStatus = await buildMcpDreaminaStatus(options.projectRoot);
            return textResourceResult({
              ...resource,
              text: JSON.stringify(dreaminaStatus, null, 2)
            });
          }
          const latest = await loadContext();
          const found = buildStaticMcpResources(latest).find((candidate) => candidate.uri === resource.uri);
          if (!found) {
            throw new McpError(MCP_RESOURCE_NOT_FOUND, `Resource not found: ${resource.uri}`);
          }
          return textResourceResult(found);
        })
    );
  }

  server.registerResource(
    "workflow-step",
    new ResourceTemplate("cranefilm://workflow/step/{step}", {
      list: async (extra) => {
        try {
          const latest = await loadContextForList(extra);
          const stepResources = buildWorkflowStepMcpResources(latest).filter(
            (item) => /^cranefilm:\/\/workflow\/step\/[^/]+$/u.test(item.uri)
          );
          return {
            resources: stepResources.map((item) => ({
              uri: item.uri,
              name: item.name,
              title: item.name,
              mimeType: item.mimeType
            }))
          };
        } catch {
          return { resources: [] };
        }
      }
    }),
    {
      title: "工作流步骤",
      mimeType: "application/json"
    },
    async (uri, variables) =>
      withSanitizedReadError(async () => {
        const rawStep = readTemplateVariable(variables, "step");
        if (!/^\d+$/u.test(rawStep)) {
          throw new McpError(ErrorCode.InvalidParams, `Invalid workflow step: ${rawStep}`);
        }
        const latest = await loadContext();
        const found = buildWorkflowStepMcpResources(latest).find((item) => item.uri === uri.toString());
        if (!found) {
          throw new McpError(MCP_RESOURCE_NOT_FOUND, `Unknown workflow step resource: ${uri.toString()}`);
        }
        return textResourceResult(found);
      })
  );

  server.registerResource(
    "workflow-step-dir",
    new ResourceTemplate("cranefilm://workflow/step/{step}/{directory}", {
      list: async (extra) => {
        try {
          const latest = await loadContextForList(extra);
          const nestedStepResources = buildWorkflowStepMcpResources(latest).filter(
            (item) => /^cranefilm:\/\/workflow\/step\/[^/]+\/[^/]+$/u.test(item.uri)
          );
          return {
            resources: nestedStepResources.map((item) => ({
              uri: item.uri,
              name: item.name,
              title: item.name,
              mimeType: item.mimeType
            }))
          };
        } catch {
          return { resources: [] };
        }
      }
    }),
    {
      title: "工作流步骤（目录区分）",
      mimeType: "application/json"
    },
    async (uri, variables) =>
      withSanitizedReadError(async () => {
        const latest = await loadContext();
        const stepResources = buildWorkflowStepMcpResources(latest);
        const exact = stepResources.find((item) => item.uri === uri.toString());
        if (exact) {
          return textResourceResult(exact);
        }
        const rawStep = readTemplateVariable(variables, "step");
        if (!/^\d+$/u.test(rawStep)) {
          throw new McpError(ErrorCode.InvalidParams, `Invalid workflow step: ${rawStep}`);
        }
        const stepNumber = Number.parseInt(rawStep, 10);
        const directory = readTemplateVariable(variables, "directory");
        const matchedStep = latest.steps.find((item) => item.step === stepNumber && item.directory === directory);
        if (!matchedStep) {
          throw new McpError(MCP_RESOURCE_NOT_FOUND, `Unknown workflow step resource: ${uri.toString()}`);
        }
        return {
          contents: [
            {
              uri: uri.toString(),
              mimeType: "application/json",
              text: JSON.stringify(matchedStep, null, 2)
            }
          ]
        };
      })
  );

  server.registerResource(
    "shot-context",
    new ResourceTemplate("cranefilm://shots/{shotId}", {
      list: async (extra) => {
        try {
          const latest = await loadContextForList(extra);
          return {
            resources: latest.shots.map((shot) => ({
              uri: `cranefilm://shots/${shot.id}`,
              name: `镜头上下文: ${shot.id}`,
              title: `镜头上下文: ${shot.id}`,
              mimeType: "application/json"
            }))
          };
        } catch {
          return { resources: [] };
        }
      },
      complete: {
        shotId: async (value) => {
          try {
            const latest = await loadContext();
            const prefix = value.toLowerCase();
            return latest.shots
              .map((shot) => shot.id)
              .filter((id) => id.toLowerCase().startsWith(prefix));
          } catch {
            return [];
          }
        }
      }
    }),
    {
      title: "镜头上下文",
      mimeType: "application/json"
    },
    async (uri, variables) =>
      withSanitizedReadError(async () => {
        const shotId = readTemplateVariable(variables, "shotId");
        const latest = await loadContext();
        const shot = latest.shots.find((candidate) => candidate.id === shotId);
        if (!shot) {
          throw new McpError(MCP_RESOURCE_NOT_FOUND, `Unknown shotId: ${shotId}`);
        }
        return {
          contents: [
            {
              uri: uri.toString(),
              mimeType: "application/json",
              text: JSON.stringify(shot, null, 2)
            }
          ]
        };
      })
  );
}

function registerPrompts(server: McpServer, prompts: McpPromptDefinition[]): void {
  for (const prompt of prompts) {
    const argsSchema = Object.fromEntries(
      prompt.arguments.map((argument) => {
        const schema = z.string().describe(argument.description);
        return [argument.name, argument.required ? schema : schema.optional()];
      })
    );
    server.registerPrompt(
      prompt.name,
      {
        title: prompt.name,
        description: prompt.description,
        argsSchema
      },
      (args) => promptResult(prompt, args)
    );
  }
}

function registerTools(server: McpServer, tools: McpToolDefinition[], sanitizer: McpPathSanitizer): void {
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: false,
          idempotentHint: tool.readOnly,
          openWorldHint: false
        }
      },
      async (input) => {
        try {
          const payload = tool.inputSchema ? (input as Record<string, unknown>) : undefined;
          return toolResult(await tool.handler(payload));
        } catch (error) {
          return toolErrorResult(error, sanitizer);
        }
      }
    );
  }
}

/**
 * 校验 MCP 服务的项目根目录边界：
 * - projectRoot 必须存在且为非符号链接目录；
 * - 目录下必须存在非符号链接的普通文件 project.config.yaml；
 * - 刻意不要求 YAML 语法完整，以保留 D4 坏配置诊断容错契约（供 run_project_verify 与 list_open_annotations 诊断）。
 */
export async function assertMcpProjectRoot(projectRoot: string): Promise<string> {
  const resolvedRoot = path.resolve(projectRoot);
  await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
  const configPath = path.join(resolvedRoot, "project.config.yaml");
  await assertNoSymlinkInsideRoot(resolvedRoot, configPath, "project.config.yaml");
  const configStat = await fs.lstat(configPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (!configStat) {
    throw new CliUserError(`Project root is missing project.config.yaml: ${resolvedRoot}`);
  }
  if (configStat.isSymbolicLink() || !configStat.isFile()) {
    throw new CliUserError(`project.config.yaml must be a regular non-symlink file: ${configPath}`);
  }
  return resolvedRoot;
}

export async function createAiVideoMcpServer(options: CreateAiVideoMcpServerOptions): Promise<McpServer> {
  const resolvedRoot = await assertMcpProjectRoot(options.projectRoot);
  const normalizedOptions: CreateAiVideoMcpServerOptions = {
    ...options,
    projectRoot: resolvedRoot
  };
  const loadContext = () => buildMcpContext({ projectRoot: normalizedOptions.projectRoot, pack: normalizedOptions.pack });
  const sanitizer = createMcpPathSanitizer(normalizedOptions.projectRoot);
  const server = new McpServer({
    name: "cranefilm",
    version: await readCliVersion()
  });

  const prompts = buildMcpPrompts();
  const tools = buildMcpTools(normalizedOptions);
  const allOptionalPromptNames = new Set(
    prompts.filter((prompt) => prompt.arguments.every((arg) => !arg.required)).map((prompt) => prompt.name)
  );
  const allOptionalToolNames = new Set(
    tools
      .filter((tool) => {
        if (!tool.inputSchema) return true;
        return Object.values(tool.inputSchema).every((fieldSchema) => fieldSchema.isOptional());
      })
      .map((tool) => tool.name)
  );

  registerDynamicResources(server, normalizedOptions, loadContext, sanitizer);

  // 兼容按 MCP 规范省略可选 arguments 的严格客户端：仅对全参数可选的 prompt/tool 将 undefined 归一为 {}，
  // 保留 tools/list 与 prompts/list 完整参数 schema，且不放宽带必填参数工具/提示词的 -32602 校验。
  const originalSetRequestHandler = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = ((requestSchema, handler) => {
    const schemaUnknown: unknown = requestSchema;
    if (schemaUnknown === CallToolRequestSchema || schemaUnknown === GetPromptRequestSchema) {
      const optionalNames =
        schemaUnknown === CallToolRequestSchema ? allOptionalToolNames : allOptionalPromptNames;
      const wrappedHandler: typeof handler = (request, extra) => {
        const params =
          request && typeof request === "object" && "params" in request
            ? (request as { params?: { name?: unknown; arguments?: unknown } }).params
            : undefined;
        if (
          params &&
          typeof params.name === "string" &&
          params.arguments === undefined &&
          optionalNames.has(params.name)
        ) {
          const normalizedRequest = {
            ...(request as Record<string, unknown>),
            params: {
              ...params,
              arguments: {}
            }
          } as typeof request;
          return handler(normalizedRequest, extra);
        }
        return handler(request, extra);
      };
      return originalSetRequestHandler(requestSchema, wrappedHandler);
    }
    return originalSetRequestHandler(requestSchema, handler);
  }) as typeof server.server.setRequestHandler;
  try {
    registerPrompts(server, prompts);
    registerTools(server, tools, sanitizer);
  } finally {
    server.server.setRequestHandler = originalSetRequestHandler;
  }

  return server;
}

export async function startMcpServer(options: CreateAiVideoMcpServerOptions): Promise<McpServer> {
  const server = await createAiVideoMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}
