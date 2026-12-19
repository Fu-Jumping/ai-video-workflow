// 交付页「下一步」按钮组：导出门槛与导出回执共用同一套呈现。
// 只做页面内定位、回到既有页面或复用既有导出入口——不新增导出按钮，也不新增事实来源。
// testid 约定：容器 testId（可选）+ 每个按钮 `${prefix}-${key}`（NextStepAction.testId 可覆盖）。
import { Button } from "../../components/ui/button.js";

/** 一条可执行的下一步：人话文案 + 页面内动作 + 稳定 testid。 */
export interface NextStepAction {
  key: string;
  label: string;
  /** 点击动作：滚动/聚焦定位、回既有页面或复用既有导出入口。 */
  onSelect: () => void;
  /** 覆盖默认 testid（默认 `${prefix}-${key}`）。 */
  testId?: string;
  disabled?: boolean;
  /** 悬停说明（这一步为什么现在能或不能执行）。 */
  title?: string;
}

export function DeliveryNextSteps({ steps, prefix, testId, label = "下一步", className }: {
  steps: readonly NextStepAction[];
  /** 按钮 testid 前缀：`${prefix}-${key}`。 */
  prefix: string;
  /** 容器 testid；省略时不挂容器属性（用于嵌在门槛行内的单按钮）。 */
  testId?: string;
  /** 组标题；传空串表示不渲染标题（行内复用）。 */
  label?: string;
  className?: string;
}) {
  if (steps.length === 0) return null;
  return (
    <div className={className ?? "mt-2 flex flex-wrap items-center gap-2"} {...(testId !== undefined ? { "data-testid": testId } : {})}>
      {label.length > 0 && <span className="text-ink-muted text-label-xs shrink-0">{label}</span>}
      {steps.map((step) => (
        <Button
          key={step.key}
          size="sm"
          variant="outline"
          disabled={step.disabled === true}
          {...(step.title !== undefined ? { title: step.title } : {})}
          onClick={step.onSelect}
          data-testid={step.testId ?? `${prefix}-${step.key}`}
        >
          {step.label}
        </Button>
      ))}
    </div>
  );
}
