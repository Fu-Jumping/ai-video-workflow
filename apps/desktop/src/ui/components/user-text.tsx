// 保护用户创作内容免受 LocaleBridge DOM 机器翻译影响（项目名、路径、角色/场景名、分镜标题、字幕、批注正文等）。
import type { ComponentPropsWithoutRef, ReactNode } from "react";

export const USER_TEXT_ATTR = { "data-i18n-skip": "true" } as const;

export type UserTextTag =
  | "span"
  | "div"
  | "p"
  | "strong"
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "code"
  | "li"
  | "dd"
  | "dt"
  | "pre"
  | "blockquote"
  | "figcaption";

export type UserTextProps<T extends UserTextTag = "span"> = {
  as?: T;
  children?: ReactNode;
} & Omit<ComponentPropsWithoutRef<T>, "as" | "children">;

export function UserText<T extends UserTextTag = "span">({
  as,
  children,
  ...rest
}: UserTextProps<T>) {
  const Tag = (as ?? "span") as UserTextTag;
  const props = rest as Record<string, unknown>;
  return (
    <Tag {...props} {...USER_TEXT_ATTR}>
      {children}
    </Tag>
  );
}
