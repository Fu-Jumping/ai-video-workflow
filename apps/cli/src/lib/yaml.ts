import YAML from "yaml";

import { CliUserError } from "./cli-errors.js";

export const DEFAULT_MAX_YAML_BYTES = 5 * 1024 * 1024;

export interface ParseYamlOptions {
  maxBytes?: number;
}

function stripUnsafeProtoKeys(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      stripUnsafeProtoKeys(value[index], seen);
    }
    return value;
  }
  const record = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, "__proto__")) {
    delete record.__proto__;
  }
  for (const key of Object.keys(record)) {
    stripUnsafeProtoKeys(record[key], seen);
  }
  return value;
}

export function stringifyYaml(value: unknown): string {
  return YAML.stringify(value, { indent: 2 });
}

export function parseYaml<T>(content: string, options: ParseYamlOptions = {}): T {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_YAML_BYTES;
  const actualBytes = Buffer.byteLength(content, "utf8");
  if (actualBytes > maxBytes) {
    throw new CliUserError(
      `YAML input exceeds maximum allowed size (${actualBytes} bytes > ${maxBytes} bytes).`,
      undefined,
      "yaml-too-large"
    );
  }
  const parsed = YAML.parse(content, (key, value) => (key === "__proto__" ? undefined : value));
  return stripUnsafeProtoKeys(parsed) as T;
}
