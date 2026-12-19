// 图标层 —— 原型图标统一封装（DESIGN.md·Icon Button：16px 单色描边图标，stroke-width 1.5）。
// 原型 .figma/image 下的 44 个 SVG 为加密文件（同密钥流加密，只读不可还原），
// 向量来源改用已装依赖 lucide-react（同为 24 viewBox 线性风格、currentColor 继承），
// 本层统一钳制默认 16px 与 1.5 线宽；组件名沿用原型 Material Symbols 的语义位
// （图标 → 原型名映射表见轮 A 报告）。逐个调用时仍可覆盖 size / strokeWidth。
import type { ComponentProps, ReactNode } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Brain,
  ListVideo,
  PenLine,
  ShieldCheck,
  Sparkles,
  Check,
  ChevronDown,
  ChevronsUpDown,
  CircleAlert,
  CircleDot,
  ClipboardCheck,
  ClipboardList,
  Download,
  FileText,
  GitCompare,
  GitFork,
  History,
  LayoutDashboard,
  MessageSquarePlus,
  PanelRight,
  RefreshCw,
  RotateCcw,
  Rows3,
  Settings,
  SlidersHorizontal,
  Square,
  Users,
  Wrench,
  X,
} from "lucide-react";

/** 统一图标属性：Lucide 原生属性，仅默认值不同（16px / 1.5 线宽）。 */
export type IconProps = ComponentProps<typeof ArrowUp>;

/** 封装后的图标组件型（与 lucide 的调用签名对齐：返回 ReactNode）。 */
type IconComponent = (props: IconProps) => ReactNode;

/** 包一层默认值：规范口径 16px、stroke 1.5；调用方 props 仍可覆盖。 */
function tuned(Name: IconComponent): IconComponent {
  return function Icon({ size = 16, strokeWidth = 1.5, ...props }: IconProps) {
    return <Name size={size} strokeWidth={strokeWidth} {...props} />;
  };
}

/* 原型 Material Symbols 名 → 本层图标（括号内为原型语义位） */
export const IconScript = tuned(FileText); // description：剧本/文档
export const IconShotList = tuned(Rows3); // view_list：分镜/镜头列表
export const IconCast = tuned(Users); // group：角色设定
export const IconTune = tuned(SlidersHorizontal); // tune：素材/调节
export const IconGear = tuned(Settings); // settings：设置
export const IconAgent = tuned(Brain); // psychology：AI 剧本助手
export const IconSend = tuned(ArrowUp); // arrow_upward：聊天发送
export const IconBranch = tuned(GitFork); // fork_right：git 分支 chip
export const IconCompare = tuned(GitCompare); // difference：顶栏「对比」
export const IconExport = tuned(Download); // file_download：导出 (PDF)
export const IconAddComment = tuned(MessageSquarePlus); // add_comment：行内评论锚点
export const IconHistory = tuned(History); // history：历史对话
export const IconUnfold = tuned(ChevronsUpDown); // unfold_more：展开收起历史
export const IconExpand = tuned(ChevronDown); // expand_more：下拉箭头
export const IconReset = tuned(RotateCcw); // restart_alt：重置会话
export const IconIterate = tuned(RefreshCw); // autorenew：继续迭代
export const IconClose = tuned(X); // close：关闭批注卡
export const IconCheck = tuned(Check); // check：采纳修改
export const IconRadioChecked = tuned(CircleDot); // radio_button_checked：单选选中态
export const IconPriority = tuned(CircleAlert); // priority_high：AI 标注警示
export const IconAssistantPanel = tuned(PanelRight); // 右侧 AI 面板开合（交互占位，原型为快捷键入口）
export const IconStop = tuned(Square); // 轮 B：聊天停止
export const IconTool = tuned(Wrench); // 轮 B：工具调用条目
export const IconLeft = tuned(ArrowLeft); // 轮 B：返回上一级
export const IconRight = tuned(ArrowRight); // 轮 B：前进/下一镜
export const IconArrowUp = tuned(ArrowUp); // UI 收尾轮：顺序表上移
export const IconArrowDown = tuned(ArrowDown); // UI 收尾轮：顺序表下移
export const IconSequence = tuned(ListVideo); // UI 收尾轮：顺序表（成片顺序编辑）
export const IconSparkles = tuned(Sparkles); // UI 收尾轮：生成入口
export const IconShieldCheck = tuned(ShieldCheck); // UI 收尾轮：授权卡
export const IconPenLine = tuned(PenLine); // UI 收尾轮：直写/审批档位徽章
export const IconOverview = tuned(LayoutDashboard); // UI 打磨轮：图标轨「项目总览」（原型无此语义位，新增导航槽）
export const IconTasks = tuned(ClipboardList); // UI 打磨轮：图标轨「任务中心」（与任务中心卡标题同源图标）
export const IconReview = tuned(ClipboardCheck); // V1 审核屏：图标轨「审核」（待审汇总与对照处理）
