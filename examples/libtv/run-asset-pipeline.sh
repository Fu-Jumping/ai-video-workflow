#!/usr/bin/env bash
# 示例：本地 AI 视频项目 -> LibTV 素材执行链路
# 用法：
#   默认 mock 模式（零扣费，不访问真实远端）：
#     PROJECT=<项目路径> bash examples/libtv/run-asset-pipeline.sh
#   真实画布模式（需先登录并绑定真实画布 UUID，默认仅执行 --dry-run 预演）：
#     MODE=real PROJECT=<项目路径> CANVAS=<画布UUID> bash examples/libtv/run-asset-pipeline.sh
set -euo pipefail

PROJECT="${PROJECT:?需要设置 PROJECT 为本地项目路径}"
MODE="${MODE:-mock}"

if [[ "$MODE" != "mock" && "$MODE" != "real" ]]; then
  echo "错误：MODE 仅支持 mock 或 real，当前为: $MODE" >&2
  exit 1
fi

if [[ "$MODE" == "mock" ]]; then
  CANVAS="${CANVAS:-mock-project}"
  MODE_ARGS=(--mock)
else
  CANVAS="${CANVAS:?真实模式（MODE=real）下需要设置 CANVAS 为画布 UUID}"
  MODE_ARGS=()
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI_ENTRY="${SCRIPT_DIR}/../../apps/cli/dist/index.js"

if [[ -n "${CRANEFILM_CLI:-}" ]]; then
  CLI=("$CRANEFILM_CLI")
elif [[ -f "$CLI_ENTRY" ]]; then
  CLI=(node "$CLI_ENTRY")
elif command -v cranefilm >/dev/null 2>&1; then
  CLI=(cranefilm)
else
  echo "错误：未找到已构建的 CLI（$CLI_ENTRY），也未在 PATH 中检测到 cranefilm。请先在仓库根目录运行：pnpm --filter ./apps/cli build" >&2
  exit 1
fi

echo "== 绑定画布 (${MODE}) =="
(cd "$PROJECT" && "${CLI[@]}" libtv ${MODE_ARGS[@]+"${MODE_ARGS[@]}"} project use "$CANVAS")

echo "== 计划 =="
"${CLI[@]}" libtv plan --project "$PROJECT"

echo "== 上传锚点（dry-run）=="
"${CLI[@]}" libtv ${MODE_ARGS[@]+"${MODE_ARGS[@]}"} apply --project "$PROJECT" --only anchors --dry-run

echo "== 生成关键帧（dry-run）=="
"${CLI[@]}" libtv ${MODE_ARGS[@]+"${MODE_ARGS[@]}"} apply --project "$PROJECT" --only keyframes --dry-run

echo "== 状态 =="
"${CLI[@]}" libtv ${MODE_ARGS[@]+"${MODE_ARGS[@]}"} status --project "$PROJECT"
