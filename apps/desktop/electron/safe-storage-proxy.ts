// B0-B —— 主进程 safeStorage 代理服务（纯 Node 模块，供 AVW_SERVICE_MODE=child 独立服务子进程回调）。
// 仅监听 127.0.0.1 随机端口，使用随机 32 字节 hex Bearer 令牌鉴权，拒绝任何带 Origin 的浏览器请求；
// 仅暴露 GET /status、POST /encrypt、POST /decrypt，带请求体积上限与常量时间令牌比对。

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { SecretCodec } from "../src/service/settings/secret-codec.js";

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const MAX_PLAIN_SECRET_LENGTH = 8192;

export interface SafeStorageProxyOptions {
  codec: SecretCodec;
  port?: number;
  maxBodyBytes?: number;
}

export interface SafeStorageProxyHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly authToken: string;
  close(): Promise<void>;
}

function safeTokenEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function parseBearer(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  const matched = header.trim().match(/^Bearer\s+(.+)$/iu);
  return matched ? matched[1]! : null;
}

function writeJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
  res.end(JSON.stringify(body));
}

class PayloadTooLargeError extends Error {}

function readLimitedJson(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBodyBytes) {
        reject(new PayloadTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
      } catch {
        reject(new SyntaxError("invalid-json"));
      }
    });
    req.on("error", reject);
  });
}

export async function startSafeStorageProxy(options: SafeStorageProxyOptions): Promise<SafeStorageProxyHandle> {
  const authToken = randomBytes(32).toString("hex");
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const codec = options.codec;

  const server = createServer((req, res) => {
    void (async () => {
      if (req.headers.origin !== undefined) {
        writeJson(res, 403, { ok: false, error: "origin-forbidden" });
        return;
      }
      const token = parseBearer(req.headers.authorization);
      if (token === null || !safeTokenEquals(token, authToken)) {
        writeJson(res, 401, { ok: false, error: "unauthorized" }, { "www-authenticate": "Bearer" });
        return;
      }

      let pathname = "/";
      try {
        pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        writeJson(res, 400, { ok: false, error: "invalid-url" });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      if (pathname === "/status") {
        if (method !== "GET") {
          writeJson(res, 405, { ok: false, error: "method-not-allowed" });
          return;
        }
        writeJson(res, 200, {
          ok: true,
          available: codec.isAvailable(),
          reason: codec.unavailableReason(),
        });
        return;
      }

      if (pathname === "/encrypt" || pathname === "/decrypt") {
        if (method !== "POST") {
          writeJson(res, 405, { ok: false, error: "method-not-allowed" });
          return;
        }
        let body: unknown;
        try {
          body = await readLimitedJson(req, maxBodyBytes);
        } catch (error: unknown) {
          if (error instanceof PayloadTooLargeError) {
            writeJson(res, 413, { ok: false, error: "payload-too-large" });
            return;
          }
          writeJson(res, 400, { ok: false, error: "invalid-json" });
          return;
        }
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          writeJson(res, 400, { ok: false, error: "invalid-body" });
          return;
        }
        if (!codec.isAvailable()) {
          writeJson(res, 503, {
            ok: false,
            available: false,
            error: codec.unavailableReason() ?? "安全存储不可用",
          });
          return;
        }

        if (pathname === "/encrypt") {
          const plain = (body as { plain?: unknown }).plain;
          if (typeof plain !== "string" || plain.length === 0 || plain.length > MAX_PLAIN_SECRET_LENGTH) {
            writeJson(res, 400, { ok: false, error: "invalid-plain" });
            return;
          }
          try {
            const encrypted = await (codec.encryptAsync ? codec.encryptAsync(plain) : Promise.resolve(codec.encrypt(plain)));
            writeJson(res, 200, { ok: true, blobBase64: encrypted.toString("base64") });
          } catch {
            writeJson(res, 500, { ok: false, error: "encrypt-failed" });
          }
          return;
        }

        const blobBase64 = (body as { blobBase64?: unknown }).blobBase64;
        if (typeof blobBase64 !== "string" || blobBase64.length === 0) {
          writeJson(res, 400, { ok: false, error: "invalid-blob" });
          return;
        }
        try {
          const blob = Buffer.from(blobBase64, "base64");
          if (blob.byteLength === 0) {
            writeJson(res, 400, { ok: false, error: "invalid-blob" });
            return;
          }
          const plain = await (codec.decryptAsync ? codec.decryptAsync(blob) : Promise.resolve(codec.decrypt(blob)));
          writeJson(res, 200, { ok: true, plain });
        } catch {
          writeJson(res, 400, { ok: false, error: "decrypt-failed" });
        }
        return;
      }

      writeJson(res, 404, { ok: false, error: "not-found" });
    })().catch(() => {
      if (!res.writableEnded) writeJson(res, 500, { ok: false, error: "internal-error" });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });

  const { port } = server.address() as AddressInfo;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    authToken,
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
