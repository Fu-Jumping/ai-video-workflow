// 外部只读参考客户端：统一走桌面桥 apiRequest 代理（Authorization 由主进程附加）。
import type { ApiRequestMethod } from "../../../electron/ipc-contract.js";
import type { ExternalRefView } from "../../service/project/external-refs.js";
import { ApiError } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import type { EndpointBody } from "./types.js";

export type { ExternalRefView };

function isStructuredError(
  body: unknown,
): body is { ok: false; error: { code: string; message: string } } {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { ok?: unknown }).ok === false &&
    typeof (body as { error?: unknown }).error === "object" &&
    (body as { error: { code?: unknown } }).error.code !== undefined
  );
}

async function call<T>(method: ApiRequestMethod, path: string, body?: unknown): Promise<T> {
  let result: { status: number; body: unknown };
  try {
    result = await getDesktopBridge().apiRequest(method, path, body);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError("bridge-unavailable", message, 0);
  }
  if (isStructuredError(result.body)) {
    const errBody = result.body.error;
    throw new ApiError(errBody.code, errBody.message, result.status);
  }
  const payload = result.body as EndpointBody<T> | null;
  if (payload !== null && typeof payload === "object" && payload.ok === true) {
    return payload.data;
  }
  throw new ApiError("unexpected-response", `服务响应异常（${result.status}）`, result.status);
}

export const externalRefsClient = {
  /** 读取当前项目已授权的外部只读参考清单。 */
  listExternalRefs: (conversationId?: string): Promise<{ refs: ExternalRefView[] }> =>
    call(
      "GET",
      conversationId ? `/api/project/external-refs?conversationId=${encodeURIComponent(conversationId)}` : "/api/project/external-refs",
    ),

  /** 授权新增一条外部只读参考。 */
  addExternalRef: (input: {
    path: string;
    grant?: "once" | "persistent";
    source?: "settings" | "drag" | "selectFiles" | "chat-confirm";
    conversationId?: string;
  }): Promise<{ ref: ExternalRefView }> => call("POST", "/api/project/external-refs", input),

  /** 缺失外部路径重新关联到新位置。 */
  relinkExternalRef: (id: string, newPath: string): Promise<{ ref: ExternalRefView }> =>
    call("POST", "/api/project/external-refs/relink", { id, newPath }),

  /** 移除外部只读参考授权（不删除原盘文件）。 */
  removeExternalRef: (id: string, conversationId?: string): Promise<{ removed: boolean }> =>
    call("POST", "/api/project/external-refs/remove", { id, ...(conversationId ? { conversationId } : {}) }),
};
