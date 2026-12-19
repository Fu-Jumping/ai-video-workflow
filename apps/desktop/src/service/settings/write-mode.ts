// 写入档位解析与来源（设置页保存值优先，其次环境变量，最后缺省审批档）。
// 三档：readonly（只读保护，禁止写盘触发）/ approval（默认，确认后才可写入）/ direct（无待拍板项自动应用，待拍板项仍需审批）。
export type WriteMode = "readonly" | "approval" | "direct";

/** 写入档位的环境变量名。 */
export const WRITE_MODE_ENV_VAR = "AVW_DESKTOP_WRITE_MODE";

/** 解析写入模式：支持 readonly / direct，其余（含缺省）一律 approval。 */
export function resolveWriteMode(env: NodeJS.ProcessEnv = process.env): WriteMode {
  const raw = env[WRITE_MODE_ENV_VAR];
  if (raw === "direct" || raw === "readonly") return raw;
  return "approval";
}

/** GET /api/settings/write-mode 的既有返回形状：档位 + 来源（环境变量/缺省）+ 原始值（有设才带）。 */
export interface WriteModeInfo {
  mode: WriteMode;
  source: "env" | "default";
  envVar: string;
  envValue?: string;
}

/** 解析写入档位与来源：变量有设（非空）即 source=env；未设为缺省审批档。 */
export function resolveWriteModeInfo(env: NodeJS.ProcessEnv = process.env): WriteModeInfo {
  const raw = env[WRITE_MODE_ENV_VAR];
  const hasEnv = typeof raw === "string" && raw.length > 0;
  return {
    mode: resolveWriteMode(env),
    source: hasEnv ? "env" : "default",
    envVar: WRITE_MODE_ENV_VAR,
    ...(hasEnv ? { envValue: raw } : {}),
  };
}
