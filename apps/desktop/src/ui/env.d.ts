// 渲染层类型补充：CSS 导入、Vite 环境变量（import.meta.env，仅声明用到的成员）与桌面桥的全局声明。
declare module "*.css";
declare module "*.png" {
  const src: string;
  export default src;
}

interface ImportMeta {
  readonly env: {
    /** vite 注入：是否开发构建（demo 桥桩仅在此为 true 且 URL 带 ?demo=1 时装入）。 */
    readonly DEV: boolean;
    readonly MODE: string;
  };
}

declare const __AVW_BUILD_TIME__: string | undefined;
declare const __AVW_GIT_SHA__: string | undefined;
