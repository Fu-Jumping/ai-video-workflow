// V4′ 设置能力 —— 本机密钥编解码。
// 原则：密钥只能以密文落盘；安全存储不可用时宁可不保存，也不降级写明文（测试用的 AES 编解码只活在测试注入）。
// B0-B 升级：Linux basic_text 明文后端拒绝；新增异步加解密封装与子进程代管 createRemoteSecretCodec。
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** 密钥编解码抽象：Electron safeStorage（DPAPI）为主，测试用 AES-256-GCM，兜底为不可用。 */
export interface SecretCodec {
  readonly kind: "electron-safe-storage" | "aes-256-gcm" | "unavailable";
  /** 技术明细展示名（不含任何密钥材料）。 */
  readonly label: string;
  isAvailable(): boolean;
  /** 不可用原因（可给用户看的一句话；可用时为 null）。 */
  unavailableReason(): string | null;
  encrypt(plain: string): Buffer;
  decrypt(blob: Buffer): string;
  encryptAsync?(plain: string): Promise<Buffer>;
  decryptAsync?(blob: Buffer): Promise<string>;
  probeAvailability?(): Promise<boolean>;
}

/** Electron safeStorage 的最小形状（避免服务层 import electron，便于纯 Node 测试）。 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
  getSelectedStorageBackend?: () => string;
  encryptStringAsync?: (value: string) => Promise<Buffer>;
  decryptStringAsync?: (value: Buffer) => Promise<string | { result: string }>;
}

const DEFAULT_UNAVAILABLE_REASON =
  "当前系统没有可用的安全存储（如 Linux 缺少密钥环），API Key 无法安全保存。请改用默认启动方式，或在系统中启用密钥环后重试。";
const LINUX_BASIC_TEXT_REASON =
  "当前 Linux 环境仅提供了明文安全存储后端（basic_text），系统拒绝以明文方式保存 API Key。请在系统中启用密钥环（libsecret / KWallet）后重试。";

/** Electron 安全存储：Windows 走 DPAPI，macOS 走钥匙串，Linux 需可用的非 basic_text 密钥环。 */
export function createSafeStorageSecretCodec(
  storage: SafeStorageLike,
  platform: NodeJS.Platform = process.platform,
): SecretCodec {
  const backendCheck = (): { available: boolean; reason: string | null } => {
    try {
      if (!storage.isEncryptionAvailable()) {
        return { available: false, reason: DEFAULT_UNAVAILABLE_REASON };
      }
      if (platform === "linux" && storage.getSelectedStorageBackend?.() === "basic_text") {
        return { available: false, reason: LINUX_BASIC_TEXT_REASON };
      }
      return { available: true, reason: null };
    } catch {
      return { available: false, reason: DEFAULT_UNAVAILABLE_REASON };
    }
  };

  const encrypt = (plain: string): Buffer => {
    const status = backendCheck();
    if (!status.available) throw new Error(status.reason ?? DEFAULT_UNAVAILABLE_REASON);
    return storage.encryptString(plain);
  };
  const decrypt = (blob: Buffer): string => {
    const status = backendCheck();
    if (!status.available) throw new Error(status.reason ?? DEFAULT_UNAVAILABLE_REASON);
    return storage.decryptString(blob);
  };

  return {
    kind: "electron-safe-storage",
    label: "系统安全存储（Electron safeStorage）",
    isAvailable: () => backendCheck().available,
    unavailableReason: () => backendCheck().reason,
    encrypt,
    decrypt,
    encryptAsync: async (plain) => {
      const status = backendCheck();
      if (!status.available) throw new Error(status.reason ?? DEFAULT_UNAVAILABLE_REASON);
      if (storage.encryptStringAsync) return storage.encryptStringAsync(plain);
      return storage.encryptString(plain);
    },
    decryptAsync: async (blob) => {
      const status = backendCheck();
      if (!status.available) throw new Error(status.reason ?? DEFAULT_UNAVAILABLE_REASON);
      if (storage.decryptStringAsync) {
        const decrypted = await storage.decryptStringAsync(blob);
        return typeof decrypted === "string" ? decrypted : decrypted.result;
      }
      return storage.decryptString(blob);
    },
  };
}

export interface RemoteSecretCodecOptions {
  baseUrl: string;
  authToken: string;
}

function parseLoopbackSecretProxyBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("远程安全存储代理地址格式无效，仅允许 http://127.0.0.1:<port>。");
  }
  if (
    parsed.protocol !== "http:"
    || parsed.hostname !== "127.0.0.1"
    || parsed.username.length > 0
    || parsed.password.length > 0
    || parsed.search.length > 0
    || parsed.hash.length > 0
    || (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    throw new Error("远程安全存储代理地址必须严格为 http://127.0.0.1:<port>（禁止公网、非本机主机或附加路径参数）。");
  }
  const portNum = Number.parseInt(parsed.port, 10);
  if (!/^\d{1,5}$/u.test(parsed.port) || portNum < 1 || portNum > 65535) {
    throw new Error("远程安全存储代理地址缺少有效端口（1-65535）。");
  }
  return `http://127.0.0.1:${portNum}`;
}

/** 方式乙（独立子进程）经本机 127.0.0.1 受控代理委托主进程 safeStorage 加解密。 */
export function createRemoteSecretCodec(options: RemoteSecretCodecOptions): SecretCodec {
  const baseUrl = parseLoopbackSecretProxyBaseUrl(options.baseUrl);
  const headers = {
    authorization: `Bearer ${options.authToken}`,
    "content-type": "application/json",
  };
  let available = false;
  let unavailableMessage: string | null = "主进程安全存储代管尚未完成探活。";

  const probeAvailability = async (): Promise<boolean> => {
    try {
      const res = await fetch(`${baseUrl}/status`, {
        method: "GET",
        headers: { authorization: headers.authorization },
        redirect: "manual",
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) {
        available = false;
        unavailableMessage = "主进程安全存储代理拒绝访问。";
        return false;
      }
      const body = (await res.json()) as { ok?: boolean; available?: boolean; reason?: string | null };
      if (body.ok === true && body.available === true) {
        available = true;
        unavailableMessage = null;
        return true;
      }
      available = false;
      unavailableMessage = typeof body.reason === "string" && body.reason.length > 0 ? body.reason : DEFAULT_UNAVAILABLE_REASON;
      return false;
    } catch {
      available = false;
      unavailableMessage = "无法连接主进程安全存储代理，API Key 无法安全存取。";
      return false;
    }
  };

  const syncUnsupported = (): never => {
    throw new Error("远程安全存储代理仅支持异步加解密（请使用 encryptAsync/decryptAsync 或先调用 load 预热）。");
  };

  return {
    kind: "electron-safe-storage",
    label: "系统安全存储（主进程代管）",
    isAvailable: () => available,
    unavailableReason: () => (available ? null : unavailableMessage),
    encrypt: syncUnsupported,
    decrypt: syncUnsupported,
    probeAvailability,
    encryptAsync: async (plain: string): Promise<Buffer> => {
      const res = await fetch(`${baseUrl}/encrypt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ plain }),
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; blobBase64?: string; error?: string; available?: boolean } | null;
      if (!res.ok || body?.ok !== true || typeof body.blobBase64 !== "string") {
        if (res.status === 503 || body?.available === false) {
          available = false;
          unavailableMessage = body?.error ?? DEFAULT_UNAVAILABLE_REASON;
        }
        throw new Error(body?.error ?? "安全存储加密失败");
      }
      available = true;
      unavailableMessage = null;
      return Buffer.from(body.blobBase64, "base64");
    },
    decryptAsync: async (blob: Buffer): Promise<string> => {
      const res = await fetch(`${baseUrl}/decrypt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ blobBase64: blob.toString("base64") }),
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; plain?: string; error?: string; available?: boolean } | null;
      if (!res.ok || body?.ok !== true || typeof body.plain !== "string") {
        if (res.status === 503 || body?.available === false) {
          available = false;
          unavailableMessage = body?.error ?? DEFAULT_UNAVAILABLE_REASON;
        }
        throw new Error(body?.error ?? "安全存储解密失败");
      }
      available = true;
      unavailableMessage = null;
      return body.plain;
    },
  };
}

/** 测试/受控环境的 AES-256-GCM 编解码：密钥由调用方注入，不落盘、不打印。 */
export function createAesGcmSecretCodec(key: Buffer): SecretCodec {
  if (key.length !== 32) throw new Error("AES 密钥必须是 32 字节");
  const encrypt = (plain: string): Buffer => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  };
  const decrypt = (blob: Buffer): string => {
    if (blob.length < 28) throw new Error("密文长度不合法");
    const iv = blob.subarray(0, 12);
    const tag = blob.subarray(12, 28);
    const ciphertext = blob.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  };
  return {
    kind: "aes-256-gcm",
    label: "本机加密（AES-256-GCM）",
    isAvailable: () => true,
    unavailableReason: () => null,
    encrypt,
    decrypt,
    encryptAsync: async (plain) => encrypt(plain),
    decryptAsync: async (blob) => decrypt(blob),
  };
}

/** 兜底：当前进程没有安全存储（纯 Node 子进程/测试未注入），保存密钥必须结构化失败。 */
export function createUnavailableSecretCodec(reason: string): SecretCodec {
  const fail = (): never => {
    throw new Error(reason);
  };
  return {
    kind: "unavailable",
    label: "不可用",
    isAvailable: () => false,
    unavailableReason: () => reason,
    encrypt: fail,
    decrypt: fail,
    encryptAsync: async () => fail(),
    decryptAsync: async () => fail(),
  };
}
