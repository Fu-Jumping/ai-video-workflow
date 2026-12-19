/** UI 的完整材料输入。服务侧只能返回已识别正式材料，正文不在阅读器内再裁剪。 */
export interface WorkspaceDocument {
  id: string;
  title: string;
  relPath: string;
  content: string;
  shotId?: string;
}

export type DocumentStep = "planning" | "settings" | "storyboard" | "images" | "videos" | "production" | "delivery";
export type DocumentLoader = (step: DocumentStep) => Promise<{ documents: WorkspaceDocument[]; warnings?: string[]; researchEnabled?: boolean }>;
