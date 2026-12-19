// LibTV 画面生成平台端点安全校验与只读连通性检测（0 生成额度消耗，绝不落盘草稿凭据）。
import type { LibTvAccount, LibTvAccountListResult, LibTvProjectListResult } from "ai-video-workflow/lib/libtv/types";
import { acquireTemporaryRedactedSecret, redactSecrets } from "../log/secret-redactor.js";
import { assertResolvedHostSafe, validateProviderAddress, type ProviderAddressValidation } from "./provider-address.js";
import {
  createProviderFetch,
  getForbiddenLocalPorts,
  MAX_PROVIDER_RESPONSE_BYTES,
  ProviderFetchError,
  readResponseTextBounded,
  sanitizeProviderError,
} from "./provider-fetch.js";
import {
  DEFAULT_LIBTV_ACCOUNT_BASE_URL,
  DEFAULT_LIBTV_CANVAS_BASE_URL,
  type LibTvConnectionTestInput,
  type LibTvConnectionTestResult,
  type LibTvCredentialInput,
  type LibTvStoredCredentials,
  type TestConnectionErrorCategory,
} from "./types.js";

export const LIBTV_READONLY_ACCOUNT_LIST_PATH = "/api/www/account/list";
export const LIBTV_READONLY_PROJECT_LIST_PATH = "/api/canvas/project/list";

export type AddressCategory = Extract<ProviderAddressValidation, { ok: true }>["category"];

export interface LibTvEndpointValidationSuccess {
  ok: true;
  url: URL;
  normalized: string;
  category: AddressCategory;
}

export interface LibTvEndpointValidationFailure {
  ok: false;
  code: string;
  message: string;
}

export type LibTvEndpointValidationResult = LibTvEndpointValidationSuccess | LibTvEndpointValidationFailure;

/**
 * 统一校验 LibTV 服务地址与下载直链地址：
 * - 公网域名强制 https://，禁止云元数据/私有网段/受保护本地端口/内嵌凭据；
 * - 显式环回测试地址（127.0.0.1 / localhost / [::1]）仅在 allowInsecureLocalHttp=true 时允许明文 http://。
 */
export function validateLibTvEndpointUrl(
  rawUrl: string,
  options: { allowInsecureLocalHttp?: boolean; requireNoQueryOrHash?: boolean } = {},
): LibTvEndpointValidationResult {
  const checked = validateProviderAddress(rawUrl, {
    allowInsecureLan: false,
    forbiddenPorts: getForbiddenLocalPorts(),
    requireNoQueryOrHash: options.requireNoQueryOrHash ?? true,
  });
  if (!checked.ok) {
    return { ok: false, code: checked.code, message: checked.message };
  }
  if (checked.category === "lan") {
    return {
      ok: false,
      code: "forbidden-host",
      message: "LibTV 服务地址禁止使用局域网私有网段，请改用公网 https:// 地址。",
    };
  }
  if (checked.url.protocol === "http:") {
    if (checked.category !== "loopback") {
      return {
        ok: false,
        code: "insecure-http-not-allowed",
        message: "LibTV 非本机地址禁止使用明文 http://，请改用 https://。",
      };
    }
    if (options.allowInsecureLocalHttp !== true) {
      return {
        ok: false,
        code: "insecure-http-not-allowed",
        message: "本机明文 http:// 仅限测试使用，请先显式开启「允许本机测试 HTTP」或改用 https://。",
      };
    }
  }
  return {
    ok: true,
    url: checked.url,
    normalized: checked.url.toString().replace(/\/$/u, ""),
    category: checked.category,
  };
}

export function normalizeLibTvCredentialsInput(input: LibTvCredentialInput | null | undefined): LibTvStoredCredentials | null {
  if (!input || typeof input !== "object") return null;
  const usertoken = (input.usertoken ?? input.token ?? "").trim();
  const useruuid = input.useruuid?.trim() || undefined;
  const webid = input.webid?.trim() || undefined;
  const accessKey = input.accessKey?.trim() || undefined;
  const secretKey = input.secretKey?.trim() || undefined;
  const rawAccountId = input.activeAccountId;
  let activeAccountId: number | undefined;
  if (typeof rawAccountId === "number" && Number.isInteger(rawAccountId) && rawAccountId > 0) {
    activeAccountId = rawAccountId;
  } else if (typeof rawAccountId === "string" && /^\d+$/u.test(rawAccountId.trim())) {
    const parsed = Number.parseInt(rawAccountId.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) activeAccountId = parsed;
  }
  const hasPrimaryToken = usertoken.length > 0;
  const hasKeyPair = Boolean(accessKey && secretKey);
  if (!hasPrimaryToken && !hasKeyPair) return null;
  return {
    usertoken,
    ...(useruuid ? { useruuid } : {}),
    ...(webid ? { webid } : {}),
    ...(activeAccountId !== undefined ? { activeAccountId } : {}),
    ...(accessKey ? { accessKey } : {}),
    ...(secretKey ? { secretKey } : {}),
  };
}

export function buildLibTvRequestHeaders(creds: LibTvStoredCredentials): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "X-from-client": "cli",
  };
  if (creds.usertoken.trim().length > 0) {
    headers.token = creds.usertoken.trim();
  }
  if (creds.activeAccountId !== undefined) {
    headers["x-account-id"] = String(creds.activeAccountId);
  }
  if (creds.accessKey && creds.secretKey) {
    headers["x-access-key"] = creds.accessKey;
    headers["x-secret-key"] = creds.secretKey;
  }
  return headers;
}

export function parseLibTvStoredCredentialsBlob(raw: string): LibTvStoredCredentials | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      return normalizeLibTvCredentialsInput({
        usertoken: typeof parsed.usertoken === "string" ? parsed.usertoken : undefined,
        token: typeof parsed.token === "string" ? parsed.token : undefined,
        useruuid: typeof parsed.useruuid === "string" ? parsed.useruuid : undefined,
        webid: typeof parsed.webid === "string" ? parsed.webid : undefined,
        activeAccountId:
          typeof parsed.activeAccountId === "number" || typeof parsed.activeAccountId === "string"
            ? parsed.activeAccountId
            : undefined,
        accessKey: typeof parsed.accessKey === "string" ? parsed.accessKey : undefined,
        secretKey: typeof parsed.secretKey === "string" ? parsed.secretKey : undefined,
      });
    } catch {
      return null;
    }
  }
  return { usertoken: trimmed };
}

function maskAccountDisplay(account: LibTvAccount | undefined): string | undefined {
  if (!account) return undefined;
  const name = account.accountName?.trim();
  const idText = Number.isFinite(account.accountId) && account.accountId > 0 ? String(account.accountId) : "";
  const maskedId = idText.length > 4 ? `${idText.slice(0, 2)}****${idText.slice(-2)}` : idText ? `****${idText.slice(-2)}` : "";
  if (name && maskedId) return `${name} (${maskedId})`;
  return name || maskedId || undefined;
}

function safeErrorText(raw: string): string {
  return redactSecrets(sanitizeProviderError(new Error(raw)));
}

function mapFailureCategory(status?: number, platformCode?: number): TestConnectionErrorCategory {
  if (status === 401 || status === 403 || platformCode === 401 || platformCode === 403) return "auth";
  if (status === 402 || platformCode === 402) return "billing";
  if (status === 429 || platformCode === 1303) return "rate-limit";
  if (status !== undefined && status >= 500) return "server";
  return "endpoint";
}

function tryParseJson(raw: string): unknown {
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export async function testLibTvConnection(
  input: LibTvConnectionTestInput,
  saved: { credentials: LibTvStoredCredentials | null; error: { code: string; message: string } | null },
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  } = {},
): Promise<LibTvConnectionTestResult> {
  const allowInsecureLocalHttp = input.allowInsecureLocalHttp === true;
  const accountBaseRaw = input.accountBaseUrl?.trim() || DEFAULT_LIBTV_ACCOUNT_BASE_URL;
  const canvasBaseRaw = input.canvasBaseUrl?.trim() || DEFAULT_LIBTV_CANVAS_BASE_URL;

  const accountValidation = validateLibTvEndpointUrl(accountBaseRaw, { allowInsecureLocalHttp });
  if (!accountValidation.ok) {
    return {
      ok: false,
      code: accountValidation.code,
      category: "endpoint",
      message: `账号接口地址校验失败：${accountValidation.message}`,
    };
  }
  const canvasValidation = validateLibTvEndpointUrl(canvasBaseRaw, { allowInsecureLocalHttp });
  if (!canvasValidation.ok) {
    return {
      ok: false,
      code: canvasValidation.code,
      category: "endpoint",
      message: `画布接口地址校验失败：${canvasValidation.message}`,
    };
  }

  const hasDraftInput = [
    input.usertoken,
    input.token,
    input.accessKey,
    input.secretKey,
  ].some((item) => typeof item === "string" && item.trim().length > 0);

  const draftCreds = hasDraftInput
    ? normalizeLibTvCredentialsInput({
        usertoken: input.usertoken ?? undefined,
        token: input.token ?? undefined,
        useruuid: input.useruuid ?? undefined,
        webid: input.webid ?? undefined,
        activeAccountId: input.activeAccountId,
        accessKey: input.accessKey ?? undefined,
        secretKey: input.secretKey ?? undefined,
      })
    : null;

  if (hasDraftInput && draftCreds === null) {
    return {
      ok: false,
      code: "libtv-credentials-incomplete",
      category: "auth",
      message: "请填写有效的登录令牌（usertoken），或同时填写 accessKey 与 secretKey。",
    };
  }

  let effectiveCreds: LibTvStoredCredentials | null = draftCreds;
  if (!hasDraftInput) {
    if (saved.error !== null) {
      return {
        ok: false,
        code: saved.error.code,
        category: "auth",
        message: saved.error.message,
      };
    }
    effectiveCreds = saved.credentials;
  }

  if (effectiveCreds === null) {
    return {
      ok: false,
      code: "libtv-credentials-missing",
      category: "auth",
      message: "尚未填写或保存 LibTV 凭据，请先填写凭据后再测通。",
    };
  }

  const candidateSecrets = [
    effectiveCreds.usertoken,
    effectiveCreds.useruuid,
    effectiveCreds.webid,
    effectiveCreds.accessKey,
    effectiveCreds.secretKey,
  ];
  const releaseLeases = candidateSecrets.map((secret) => acquireTemporaryRedactedSecret(secret));

  const timeoutMs = options.timeoutMs ?? 8000;
  try {
    if (!options.fetchImpl || options.lookupImpl !== undefined) {
      for (const validation of [accountValidation, canvasValidation]) {
        if (validation.category === "public") {
          try {
            await assertResolvedHostSafe(validation.url.hostname, {
              allowLan: false,
              allowLoopback: false,
              ...(options.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
            });
          } catch (dnsError: unknown) {
            throw new ProviderFetchError(
              "forbidden-host",
              dnsError instanceof Error ? dnsError.message : "目标域名解析校验未通过，已拒绝访问。",
            );
          }
        }
      }
    }
    const accountFetch = createProviderFetch({
      baseUrl: accountValidation.url.origin,
      timeoutMs,
      fetchImpl: options.fetchImpl,
      maxResponseBytes: MAX_PROVIDER_RESPONSE_BYTES,
    });
    const canvasFetch = createProviderFetch({
      baseUrl: canvasValidation.url.origin,
      timeoutMs,
      fetchImpl: options.fetchImpl,
      maxResponseBytes: MAX_PROVIDER_RESPONSE_BYTES,
    });

    const headers = buildLibTvRequestHeaders(effectiveCreds);
    const accountTarget = new URL(LIBTV_READONLY_ACCOUNT_LIST_PATH, accountValidation.url).toString();
    const accountResp = await accountFetch(accountTarget, { method: "GET", headers });
    const accountRaw = await readResponseTextBounded(accountResp, MAX_PROVIDER_RESPONSE_BYTES);
    const accountJson = tryParseJson(accountRaw) as { code?: number; msg?: unknown; data?: LibTvAccountListResult } | null;

    if (!accountResp.ok) {
      const msg = typeof accountJson?.msg === "string" && accountJson.msg.trim().length > 0
        ? safeErrorText(accountJson.msg)
        : `账号只读接口返回 HTTP ${accountResp.status}`;
      return {
        ok: false,
        code: `libtv-http-${accountResp.status}`,
        category: mapFailureCategory(accountResp.status, accountJson?.code),
        status: accountResp.status,
        message: msg,
      };
    }
    if (!accountJson || typeof accountJson.code !== "number" || accountJson.code !== 0) {
      const code = typeof accountJson?.code === "number" ? accountJson.code : undefined;
      const msg = typeof accountJson?.msg === "string" && accountJson.msg.trim().length > 0
        ? safeErrorText(accountJson.msg)
        : "LibTV 账号只读校验未通过，请核对凭据是否有效。";
      return {
        ok: false,
        code: code !== undefined ? `libtv-code-${code}` : "libtv-invalid-response",
        category: mapFailureCategory(accountResp.status, code),
        status: accountResp.status,
        message: msg,
      };
    }

    const accounts = Array.isArray(accountJson.data?.accounts) ? accountJson.data.accounts : [];
    const activeAccount = accounts.find((item) => item.isActive) ?? accounts[0];

    const projectTarget = new URL(LIBTV_READONLY_PROJECT_LIST_PATH, canvasValidation.url).toString();
    const projectResp = await canvasFetch(projectTarget, {
      method: "POST",
      headers,
      body: JSON.stringify({ page: 1, pageSize: 5, orderBy: "updated_at_desc", name: "" }),
    });
    const projectRaw = await readResponseTextBounded(projectResp, MAX_PROVIDER_RESPONSE_BYTES);
    const projectJson = tryParseJson(projectRaw) as { code?: number; msg?: unknown; data?: LibTvProjectListResult } | null;

    if (!projectResp.ok) {
      const msg = typeof projectJson?.msg === "string" && projectJson.msg.trim().length > 0
        ? safeErrorText(projectJson.msg)
        : `画布只读接口返回 HTTP ${projectResp.status}`;
      return {
        ok: false,
        code: `libtv-http-${projectResp.status}`,
        category: mapFailureCategory(projectResp.status, projectJson?.code),
        status: projectResp.status,
        message: msg,
      };
    }
    if (!projectJson || typeof projectJson.code !== "number" || projectJson.code !== 0 || !Array.isArray(projectJson.data?.projectMetaList)) {
      const code = typeof projectJson?.code === "number" ? projectJson.code : undefined;
      const msg = typeof projectJson?.msg === "string" && projectJson.msg.trim().length > 0
        ? safeErrorText(projectJson.msg)
        : "LibTV 画布列表只读响应异常，请确认令牌未过期且画布地址正确。";
      return {
        ok: false,
        code: code !== undefined ? `libtv-code-${code}` : "libtv-project-list-invalid",
        category: code !== undefined ? mapFailureCategory(projectResp.status, code) : "auth",
        status: projectResp.status,
        message: msg,
      };
    }

    const projectsCount = projectJson.data.projectMetaList.length;
    const accountLabel = maskAccountDisplay(activeAccount);
    return {
      ok: true,
      message: `只读测通成功（0 生成额度消耗）：检测到 ${accounts.length} 个账号、${projectsCount} 个画布项目。`,
      status: 200,
      accountsCount: accounts.length,
      projectsCount,
      ...(accountLabel ? { accountLabel } : {}),
    };
  } catch (error: unknown) {
    if (error instanceof ProviderFetchError) {
      const category: TestConnectionErrorCategory = error.code === "timeout" ? "timeout" : "endpoint";
      return {
        ok: false,
        code: error.code === "redirect-refused" ? "provider-redirect-refused" : error.code,
        category,
        ...(error.status !== undefined ? { status: error.status } : {}),
        message: redactSecrets(error.message),
      };
    }
    return {
      ok: false,
      code: "network-error",
      category: "network",
      message: redactSecrets(sanitizeProviderError(error)),
    };
  } finally {
    for (const release of releaseLeases) {
      release();
    }
  }
}
