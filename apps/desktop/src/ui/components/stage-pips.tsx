// UI 收尾轮 —— 任意任务类型的阶段进度条（体检/生成/导出共用）。
// 按任务视图自带的 stages 渲染（阶段中文名走 stageLabel 对照，未知阶段回退原名）；
// 每步带 stage-{name} 与 data-status，供测试与无障碍读出。
import { Circle, CircleCheck, CircleX, LoaderCircle } from "lucide-react";
import { Fragment } from "react";

import { stageLabel } from "../lib/task-format.js";
import type { StageStatus, TaskStage } from "../lib/types.js";
import { cn } from "../lib/utils.js";

/** 阶段图标：pending 灰圈 / running 旋转 / done 对勾 / failed 红叉。 */
function StageIcon({ status }: { status: StageStatus }) {
  if (status === "running") return <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />;
  if (status === "done") return <CircleCheck aria-hidden className="size-3.5 shrink-0" />;
  if (status === "failed") return <CircleX aria-hidden className="text-destructive size-3.5 shrink-0" />;
  return <Circle aria-hidden className="text-muted-foreground size-3.5 shrink-0" />;
}

/** 阶段进度条：stages 为空（极端情况）时整条不渲染。 */
export function StagePips({ stages }: { stages: TaskStage[] }) {
  if (stages.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="task-stages">
      {stages.map((stage, index) => (
        <Fragment key={stage.name}>
          {index > 0 && (
            <span aria-hidden className="text-muted-foreground text-xs">
              →
            </span>
          )}
          <span
            className={cn("flex items-center gap-1 text-xs", stage.status === "running" && "font-medium")}
            data-testid={`stage-${stage.name}`}
            data-status={stage.status}
          >
            <StageIcon status={stage.status} />
            {stageLabel(stage.name)}
          </span>
        </Fragment>
      ))}
    </div>
  );
}
