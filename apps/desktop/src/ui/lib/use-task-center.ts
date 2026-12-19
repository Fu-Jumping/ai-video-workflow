// E2 界面 —— 生成与账本客户端（generationRequest / generationClient）。
// 仅依赖 api-client、desktop 桥接与镜像类型，供暗房选片台消费。

import { ApiError } from "./api-client.js";
import type { BatchSnapshot, EndpointBody, LedgerView, TaskView } from "./types.js";
import { getDesktopBridge } from "./desktop.js";

export async function generationRequest<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const response = await getDesktopBridge().apiRequest(method, path, body);
  const payload = response.body as EndpointBody<T> | null;
  if (payload?.ok === true) return payload.data;
  if (payload?.ok === false) throw new ApiError(payload.error.code, payload.error.message, response.status);
  throw new ApiError("unexpected-response", "服务响应异常", response.status);
}

export const generationClient = {
  prepare: (input: unknown): Promise<BatchSnapshot> => generationRequest("POST", "/api/generation/batches/prepare", input),
  authorize: (snapshot: BatchSnapshot, authorizedBy: string): Promise<{ batchId: string; tasks: TaskView[] }> =>
    generationRequest("POST", "/api/generation/batches/authorize", { snapshot, authorized: true, authorizedBy }),
  ledger: (): Promise<LedgerView> => generationRequest("GET", "/api/generation/ledger"),
  exportLedger: (): Promise<{ content: string; fileName: string; mimeType: string }> =>
    generationRequest("GET", "/api/generation/ledger/export"),
  clear: (ids: string[]): Promise<{ cleared: number }> => generationRequest("POST", "/api/task-history/clear", { ids }),
};
