// B0-B —— 供应商请求统一安全门禁（SSRF 防护 / 协议策略 / 手动重定向拦截 / 2MB 响应体上限 / 错误脱敏）。
// test-connection 与 chat-model-resolver 共用同一套 fetch 包装与端口登记表。

import {
  assertResolvedHostSafe,
  classifyProviderHost,
  validateProviderAddress,
  type AssertResolvedHostSafeOptions,
  type ProviderAddressRejectionCode,
} from "./provider-address.js";

export const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;

export type ProviderFetchErrorCode =
  | ProviderAddressRejectionCode
  | "redirect-refused"
  | "response-too-large"
  | "provider-request-refused"
  | "timeout"
  | "network-error";

export class ProviderFetchError extends Error {
  readonly code: ProviderFetchErrorCode;
  readonly status?: number;

  constructor(code: ProviderFetchErrorCode, message: string, status?: number) {
    super(message);
    this.name = "ProviderFetchError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

const forbiddenPortCounts = new Map<number, number>();

/** 登记不允许模型出站请求访问的本机端口（如桌面本地 HTTP 服务端口、safeStorage 代理端口）。 */
export function registerForbiddenLocalPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  forbiddenPortCounts.set(port, (forbiddenPortCounts.get(port) ?? 0) + 1);
}

/** 注销禁止访问的本机端口（按引用计数安全移除）。 */
export function unregisterForbiddenLocalPort(port: number): void {
  const count = forbiddenPortCounts.get(port);
  if (count === undefined) return;
  if (count <= 1) forbiddenPortCounts.delete(port);
  else forbiddenPortCounts.set(port, count - 1);
}

export function getForbiddenLocalPorts(): ReadonlySet<number> {
  return new Set(forbiddenPortCounts.keys());
}

export function assertAllowedProviderUrl(
  rawUrl: string,
  options: { allowInsecureLan?: boolean; requireNoQueryOrHash?: boolean } = {},
): URL {
  const checked = validateProviderAddress(rawUrl, {
    allowInsecureLan: options.allowInsecureLan,
    forbiddenPorts: getForbiddenLocalPorts(),
    requireNoQueryOrHash: options.requireNoQueryOrHash,
  });
  if (!checked.ok) {
    throw new ProviderFetchError(checked.code, checked.message);
  }
  return checked.url;
}

function describeNetworkErrorCode(code: string): string | null {
  if (code === "ECONNREFUSED") return "目标服务拒绝连接，请检查服务是否启动及端口是否正确。";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "无法解析服务域名，请检查 API 地址与网络状态。";
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return "连接服务超时，请稍后重试。";
  if (code === "ECONNRESET" || code === "EPIPE") return "与服务商的连接被意外断开。";
  if (code.startsWith("CERT_") || code.startsWith("ERR_TLS_") || code === "DEPTH_ZERO_SELF_SIGNED_CERT") {
    return "HTTPS 安全证书校验失败。";
  }
  return null;
}

function extractNetworkErrorCode(error: unknown): string | null {
  if (error === null || typeof error !== "object") return null;
  const candidate = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof candidate.code === "string" && candidate.code.length > 0) {
    return candidate.code;
  }
  if (Array.isArray(candidate.errors)) {
    for (const inner of candidate.errors) {
      const code = extractNetworkErrorCode(inner);
      if (code !== null) return code;
    }
  }
  if (candidate.cause !== undefined) {
    return extractNetworkErrorCode(candidate.cause);
  }
  return null;
}

function formatByteLimitLabel(maxBytes: number): string {
  if (maxBytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(maxBytes / 1024))} KB`;
  }
  return `${Math.round(maxBytes / (1024 * 1024))} MB`;
}

/**
 * 脱敏底层网络/协议错误：绝不将令牌、内嵌账号密码或原始 URL 透传至前端/日志。
 */
export function sanitizeProviderError(error: unknown): string {
  if (error instanceof ProviderFetchError) {
    return error.message;
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "连接超时或请求已取消。";
  }
  const causeCode = extractNetworkErrorCode(error);
  if (causeCode !== null) {
    const described = describeNetworkErrorCode(causeCode);
    if (described !== null) return described;
  }
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = raw
    .replace(/https?:\/\/[^\s"'`<>)]+/giu, "[地址已隐藏]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [凭据已隐藏]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/gu, "[密钥已隐藏]")
    .replace(/(?:api[_-]?key|token|secret|password)=[^\s&"']+/giu, "[凭据已隐藏]")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .trim();
  return redacted.length > 0 ? redacted.slice(0, 180) : "网络请求失败。";
}

function wrapStreamWithLimit(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        controller.error(new ProviderFetchError("response-too-large", `供应商返回内容超过 ${formatByteLimitLabel(maxBytes)} 上限，已中止读取。`));
        return;
      }
      controller.enqueue(value);
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

async function checkContentLength(response: Response, maxBytes: number): Promise<void> {
  const rawLength = response.headers.get("content-length");
  if (rawLength === null) return;
  const trimmed = rawLength.trim();
  if (!/^\d+$/u.test(trimmed)) return;
  const parsed = Number(trimmed);
  if (Number.isFinite(parsed) && parsed > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderFetchError("response-too-large", `供应商返回内容超过 ${formatByteLimitLabel(maxBytes)} 上限，已中止读取。`);
  }
}

/**
 * 有上限地读取响应文本（默认 2 MB）：先核对 Content-Length，再在流式读取过程中严格计数；
 * 超过上限立即中止取消流并抛出 ProviderFetchError("response-too-large")。
 */
export async function readResponseTextBounded(
  response: Response,
  maxBytes: number = MAX_PROVIDER_RESPONSE_BYTES,
): Promise<string> {
  await checkContentLength(response, maxBytes);
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ProviderFetchError(
        "response-too-large",
        `供应商返回内容超过 ${formatByteLimitLabel(maxBytes)} 上限，已中止读取。`,
      );
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join("");
}

export interface ProviderFetchOptions {
  baseUrl?: string;
  timeoutMs?: number;
  allowInsecureLan?: boolean;
  allowInsecureLocalHttp?: boolean;
  lookupImpl?: AssertResolvedHostSafeOptions["lookupImpl"];
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}

/**
 * 创建受安全策略约束的 fetch 函数：
 * - 出站前校验协议（公网强制 https、局域网明文需确认、回环允许 http）与禁止主机/本地端口；
 * - 若绑定 baseUrl，则拒绝跨 origin 请求与内嵌凭据；
 * - 统一 redirect: "manual"，遇 3xx 或 opaqueredirect 立即取消响应体并拒绝；
 * - 强制响应体体积上限（Content-Length + 流式字节计数）。
 */
export function createProviderFetch(options: ProviderFetchOptions = {}): typeof fetch {
  let boundBase: URL | null = null;
  if (options.baseUrl !== undefined) {
    boundBase = assertAllowedProviderUrl(options.baseUrl, {
      allowInsecureLan: options.allowInsecureLan,
      requireNoQueryOrHash: true,
    });
  }
  const timeoutMs = options.timeoutMs;
  const maxBytes = options.maxResponseBytes ?? MAX_PROVIDER_RESPONSE_BYTES;
  const underlyingFetch = options.fetchImpl ?? fetch;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawTarget = input instanceof Request ? input.url : input.toString();
    const target = assertAllowedProviderUrl(rawTarget, {
      allowInsecureLan: options.allowInsecureLan,
      requireNoQueryOrHash: boundBase === null,
    });
    if (boundBase !== null && target.origin !== boundBase.origin) {
      throw new ProviderFetchError("provider-request-refused", "请求地址超出已配置的服务商来源。");
    }
    if (!options.fetchImpl || options.lookupImpl !== undefined) {
      const category = classifyProviderHost(target.hostname);
      try {
        await assertResolvedHostSafe(target.hostname, {
          allowLan:
            category === "lan" && (options.allowInsecureLan === true || target.protocol === "https:"),
          allowLoopback: category === "loopback" && options.allowInsecureLocalHttp !== false,
          ...(options.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
        });
      } catch (dnsError: unknown) {
        throw new ProviderFetchError(
          "forbidden-host",
          dnsError instanceof Error ? dnsError.message : "目标域名解析校验未通过，已拒绝访问。",
        );
      }
    }

    const timeout = timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined;
    const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal = upstream && timeout ? AbortSignal.any([upstream, timeout]) : (upstream ?? timeout);

    const response = await underlyingFetch(input, {
      ...init,
      ...(signal !== undefined ? { signal } : {}),
      redirect: "manual",
    });

    if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") {
      await response.body?.cancel().catch(() => undefined);
      const shown = response.status > 0 ? `HTTP ${response.status}` : "HTTP 3xx";
      throw new ProviderFetchError(
        "redirect-refused",
        `连接未完成，目标返回了 ${shown} 重定向，已拒绝自动跳转以防凭据泄露。`,
        response.status > 0 ? response.status : undefined,
      );
    }

    await checkContentLength(response, maxBytes);
    if (response.body === null) return response;

    return new Response(wrapStreamWithLimit(response.body, maxBytes), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
