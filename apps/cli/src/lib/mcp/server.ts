import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, GetPromptResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import fs from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { Ide } from "../types.js";
import { buildMcpContext, type McpProjectContext } from "./context.js";
import { buildMcpPrompts, renderMcpPrompt, type McpPromptDefinition } from "./prompts.js";
import {
  buildStaticMcpResources,
  buildWorkflowStepMcpResources,
  type McpResourceDefinition
} from "./resources.js";
import { buildMcpTools, type McpToolDefinition } from "./tools.js";

export interface CreateAiVideoMcpServerOptions {
  projectRoot: string;
  pack: string;
  ide: Ide;
}

const FALLBACK_VERSION = "0.1.0";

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
  initialContext: McpProjectContext,
  loadContext: () => Promise<McpProjectContext>
): void {
  const staticResources = buildStaticMcpResources(initialContext);
  for (const resource of staticResources) {
    server.registerResource(
      resource.name,
      resource.uri,
      {
        title: resource.name,
        mimeType: resource.mimeType
      },
      async () => {
        const latest = await loadContext();
        const found = buildStaticMcpResources(latest).find((candidate) => candidate.uri === resource.uri);
        if (!found) {
          throw new Error(`Resource not found: ${resource.uri}`);
        }
        return textResourceResult(found);
      }
    );
  }

  server.registerResource(
    "workflow-step",
    new ResourceTemplate("ai-video-workflow://workflow/step/{step}", {
      list: async () => {
        const latest = await loadContext();
        const stepResources = buildWorkflowStepMcpResources(latest).filter(
          (item) => /^ai-video-workflow:\/\/workflow\/step\/[^/]+$/u.test(item.uri)
        );
        return {
          resources: stepResources.map((item) => ({
            uri: item.uri,
            name: item.name,
            title: item.name,
            mimeType: item.mimeType
          }))
        };
      }
    }),
    {
      title: "工作流步骤",
      mimeType: "application/json"
    },
    async (uri) => {
      const latest = await loadContext();
      const found = buildWorkflowStepMcpResources(latest).find((item) => item.uri === uri.toString());
      if (!found) {
        throw new Error(`Unknown workflow step resource: ${uri.toString()}`);
      }
      return textResourceResult(found);
    }
  );

  server.registerResource(
    "workflow-step-dir",
    new ResourceTemplate("ai-video-workflow://workflow/step/{step}/{directory}", {
      list: async () => {
        const latest = await loadContext();
        const nestedStepResources = buildWorkflowStepMcpResources(latest).filter(
          (item) => /^ai-video-workflow:\/\/workflow\/step\/[^/]+\/[^/]+$/u.test(item.uri)
        );
        return {
          resources: nestedStepResources.map((item) => ({
            uri: item.uri,
            name: item.name,
            title: item.name,
            mimeType: item.mimeType
          }))
        };
      }
    }),
    {
      title: "工作流步骤（目录区分）",
      mimeType: "application/json"
    },
    async (uri, variables) => {
      const latest = await loadContext();
      const stepResources = buildWorkflowStepMcpResources(latest);
      const exact = stepResources.find((item) => item.uri === uri.toString());
      if (exact) {
        return textResourceResult(exact);
      }
      const stepNumber = Number.parseInt(readTemplateVariable(variables, "step"), 10);
      const directory = readTemplateVariable(variables, "directory");
      const matchedStep = latest.steps.find((item) => item.step === stepNumber && item.directory === directory);
      if (!matchedStep) {
        throw new Error(`Unknown workflow step resource: ${uri.toString()}`);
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
    }
  );

  server.registerResource(
    "shot-context",
    new ResourceTemplate("ai-video-workflow://shots/{shotId}", {
      list: async () => {
        const latest = await loadContext();
        return {
          resources: latest.shots.map((shot) => ({
            uri: `ai-video-workflow://shots/${shot.id}`,
            name: `镜头上下文: ${shot.id}`,
            title: `镜头上下文: ${shot.id}`,
            mimeType: "application/json"
          }))
        };
      },
      complete: {
        shotId: async (value) => {
          const latest = await loadContext();
          const prefix = value.toLowerCase();
          return latest.shots
            .map((shot) => shot.id)
            .filter((id) => id.toLowerCase().startsWith(prefix));
        }
      }
    }),
    {
      title: "镜头上下文",
      mimeType: "application/json"
    },
    async (uri, variables) => {
      const shotId = readTemplateVariable(variables, "shotId");
      const latest = await loadContext();
      const shot = latest.shots.find((candidate) => candidate.id === shotId);
      if (!shot) {
        throw new Error(`Unknown shotId: ${shotId}`);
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
    }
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

function registerTools(server: McpServer, tools: McpToolDefinition[]): void {
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: tool.readOnly
        }
      },
      async (input) => toolResult(await tool.handler(input as Record<string, unknown>))
    );
  }
}

export async function createAiVideoMcpServer(options: CreateAiVideoMcpServerOptions): Promise<McpServer> {
  const loadContext = () => buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack });
  const initialContext = await loadContext();
  const server = new McpServer({
    name: "ai-video-workflow",
    version: await readCliVersion()
  });

  registerDynamicResources(server, initialContext, loadContext);
  registerPrompts(server, buildMcpPrompts());
  registerTools(server, buildMcpTools(options));

  return server;
}

export async function startMcpServer(options: CreateAiVideoMcpServerOptions): Promise<void> {
  const server = await createAiVideoMcpServer(options);
  await server.connect(new StdioServerTransport());
}
