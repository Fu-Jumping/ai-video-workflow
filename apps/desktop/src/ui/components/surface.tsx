// 界面骨架层 —— 主内容卡与助手卡共用的「卡头」与分区标题。
// 口径（本轮）：两张卡片的卡头同高、同内边距、同动作簇。
import type { ReactNode } from "react";

/** 卡头：lead（图标 + 标题 + 徽章）/ 可选 tabs / actions。所有宽高由 CSS 的 .surface-header 统一给出。 */
export function SurfaceHeader({
  icon,
  title,
  meta,
  tabs,
  actions,
  className,
}: {
  icon?: ReactNode;
  title?: ReactNode;
  meta?: ReactNode;
  tabs?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={className === undefined ? "surface-header" : `surface-header ${className}`} data-slot="surface-header">
      <div className="surface-header__lead">
        {icon !== undefined && <span className="surface-header__icon" aria-hidden>{icon}</span>}
        {title !== undefined && <h1 className="surface-header__title">{title}</h1>}
        {meta !== undefined && <div className="surface-header__meta">{meta}</div>}
      </div>
      {tabs}
      {actions !== undefined && <div className="surface-header__actions">{actions}</div>}
    </header>
  );
}

/**
 * 分区（无卡）：一行小标题 + 一条发丝线，内容直接铺在面上。
 * 三个界面都不再用「卡片套卡片」：页面只有一层工作面，分区靠留白与发丝线分层。
 */
export function Zone({
  title,
  aside,
  children,
  className,
  bodyClassName,
}: {
  title?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={className === undefined ? "zone" : `zone ${className}`} data-slot="zone">
      {title !== undefined && (
        <header className="zone__head">
          <h2 className="zone__title">{title}</h2>
          {aside !== undefined && <div className="zone__aside">{aside}</div>}
        </header>
      )}
      <div className={bodyClassName === undefined ? "zone__body" : `zone__body ${bodyClassName}`}>{children}</div>
    </section>
  );
}
