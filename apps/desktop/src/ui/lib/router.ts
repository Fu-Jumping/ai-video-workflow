// E1 界面 —— 极简哈希路由：统一 7 步工作流 + 项目级视图 + 居中浮层弹窗路由（app-settings / project-config）。
// 用 hash 而非 history API：打包后以 file:// 加载，hash 路由无路径重写问题。
// 旧路由 workbench -> storyboard、sequence / delivery -> production（保留 shot / view 参数兼容深链接）。

/** 严格 7 步工作流路由（策划与剧本 → 世界设定 → 分镜脚本 → 图片提示词 → 视频提示词 → 成片制作与导出 → 发布物料）。 */
export type StepRoute = "planning" | "settings" | "storyboard" | "images" | "videos" | "production" | "publish";

/** 项目配置弹窗支持的 5 个页签（specs / style / image / video / collab）。 */
export type ProjectConfigTab = "specs" | "style" | "image" | "video" | "collab";

export type ProjectRoute =
  | StepRoute
  | "overview"
  | "review"
  | "generation"
  | "library"
  | "project-config"
  | "app-settings";

/** workbench / sequence / delivery 保留为旧调用面；应用入口通过 canonicalRoute 转入规范页面。 */
export type RouteName = "open" | ProjectRoute | "workbench" | "sequence" | "delivery";

/** overview 页的聚焦目标（当前只有任务中心）。 */
export type OverviewFocus = "tasks";

/** 页面可选参数：
 * - open 消费 action（new：直达新建项目弹层）；
 * - workbench / step / production 消费 shot、document；
 * - production / delivery / sequence 消费 view（preview | delivery）；
 * - overview 消费 focus；
 * - review 消费 proposal、shot、batch；
 * - project-config 消费 tab（specs | style | image | video | collab）。 */
export interface RouteParams {
  action?: "new";
  shot?: string;
  focus?: OverviewFocus;
  proposal?: string;
  batch?: string;
  document?: string;
  /** 成片制作与导出页：兼容旧深链接定位（preview | delivery）。 */
  view?: "preview" | "delivery";
  /** 项目配置浮层弹窗默认页签。 */
  tab?: ProjectConfigTab;
}

/** 解析结果：页名 + 参数。 */
export interface ResolvedRoute {
  name: RouteName;
  params: RouteParams;
}

const PROJECT_CONFIG_TABS: ReadonlySet<string> = new Set<ProjectConfigTab>(["specs", "style", "image", "video", "collab"]);

/** 页名 ↔ 哈希路径段（不含查询参数）。 */
const HASH_BY_ROUTE: Record<RouteName, string> = {
  open: "#/open",
  overview: "#/overview",
  workbench: "#/workbench",
  sequence: "#/sequence",
  review: "#/review",
  planning: "#/planning",
  settings: "#/settings",
  storyboard: "#/storyboard",
  images: "#/images",
  videos: "#/videos",
  production: "#/production",
  publish: "#/publish",
  generation: "#/generation",
  library: "#/library",
  delivery: "#/delivery",
  "project-config": "#/project-config",
  "app-settings": "#/app-settings",
};

export const STEP_ROUTES: readonly StepRoute[] = [
  "planning",
  "settings",
  "storyboard",
  "images",
  "videos",
  "production",
  "publish",
];

export function isStepRoute(route: RouteName): route is StepRoute {
  return STEP_ROUTES.includes(route as StepRoute);
}

/** 规范化旧路由，保留深链接对象参数：
 * - workbench -> storyboard
 * - sequence / delivery -> production
 * - overview?focus=tasks -> generation */
export function canonicalRoute(route: ResolvedRoute): ResolvedRoute & { name: "open" | ProjectRoute } {
  if (route.name === "workbench") return { name: "storyboard", params: route.params };
  if (route.name === "sequence" || route.name === "delivery") return { name: "production", params: route.params };
  if (route.name === "overview" && route.params.focus === "tasks") return { name: "generation", params: {} };
  return route as ResolvedRoute & { name: "open" | ProjectRoute };
}

/** 从当前 location.hash 解析页名与参数；未知/为空回退到打开页。 */
export function resolveRoute(): ResolvedRoute {
  const hash = window.location.hash;
  const queryIndex = hash.indexOf("?");
  const path = queryIndex === -1 ? hash : hash.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : hash.slice(queryIndex + 1);
  let name: RouteName = "open";
  name = (Object.keys(HASH_BY_ROUTE) as RouteName[]).find((route) => HASH_BY_ROUTE[route] === path) ?? "open";
  const params: RouteParams = {};
  if (query.length > 0) {
    const search = new URLSearchParams(query);
    if (name === "open") {
      const action = search.get("action");
      if (action === "new") params.action = "new";
    }
    if (name === "workbench") {
      const shot = search.get("shot");
      if (shot !== null && shot.length > 0) params.shot = shot;
    }
    if (name === "overview") {
      const focus = search.get("focus");
      if (focus === "tasks") params.focus = focus;
    }
    if (name === "review") {
      const shot = search.get("shot");
      if (shot !== null && shot.length > 0) params.shot = shot;
      const proposal = search.get("proposal");
      if (proposal !== null && proposal.length > 0) params.proposal = proposal;
      const batch = search.get("batch");
      if (batch !== null && batch.length > 0) params.batch = batch;
    }
    if (name === "project-config") {
      const tab = search.get("tab");
      if (tab !== null && PROJECT_CONFIG_TABS.has(tab)) params.tab = tab as ProjectConfigTab;
    }
    if (isStepRoute(name) || name === "delivery" || name === "sequence") {
      const shot = search.get("shot");
      if (shot !== null && shot.length > 0) params.shot = shot;
      const document = search.get("document");
      if (document !== null && document.length > 0) params.document = document;
      if (name === "production" || name === "delivery" || name === "sequence") {
        const view = search.get("view");
        if (view === "delivery" || view === "preview") params.view = view;
      }
    }
  }
  return { name, params };
}

/** 从当前 location.hash 解析页名；未知/为空回退到打开页（兼容旧调用面）。 */
export function currentRoute(): RouteName {
  return resolveRoute().name;
}

/** 跳到指定页（设置 hash，触发 hashchange 订阅者）；params 以查询串附加在对应页上。 */
export function routeHref(route: RouteName, params: RouteParams = {}): string {
  let hash = HASH_BY_ROUTE[route];
  if (route === "open" && params.action === "new") {
    hash += "?action=new";
  }
  if (route === "workbench" && params.shot !== undefined && params.shot.length > 0) {
    hash += `?shot=${encodeURIComponent(params.shot)}`;
  }
  if (route === "overview" && params.focus !== undefined) {
    hash += `?focus=${params.focus}`;
  }
  if (route === "review") {
    const search = new URLSearchParams();
    if (params.proposal !== undefined && params.proposal.length > 0) search.set("proposal", params.proposal);
    if (params.shot !== undefined && params.shot.length > 0) search.set("shot", params.shot);
    if (params.batch !== undefined && params.batch.length > 0) search.set("batch", params.batch);
    const query = search.toString();
    if (query.length > 0) hash += `?${query}`;
  }
  if (route === "project-config" && params.tab !== undefined && PROJECT_CONFIG_TABS.has(params.tab)) {
    hash += `?tab=${encodeURIComponent(params.tab)}`;
  }
  if (isStepRoute(route) || route === "delivery" || route === "sequence") {
    const search = new URLSearchParams();
    if (params.shot) search.set("shot", params.shot);
    if (params.document) search.set("document", params.document);
    if ((route === "production" || route === "delivery" || route === "sequence") && params.view) {
      search.set("view", params.view);
    }
    const query = search.toString();
    if (query) hash += `?${query}`;
  }
  return hash;
}

function parseRouteNameFromHash(hash: string): RouteName {
  const queryIndex = hash.indexOf("?");
  const path = queryIndex === -1 ? hash : hash.slice(0, queryIndex);
  return (Object.keys(HASH_BY_ROUTE) as RouteName[]).find((route) => HASH_BY_ROUTE[route] === path) ?? "open";
}

function isOverlayRouteName(name: RouteName): boolean {
  return name === "app-settings" || name === "project-config";
}

type NavigationGuard = (proceed: () => void) => void;
const navigationGuards = new Set<NavigationGuard>();
let approvingGuardDepth = 0;
function runNavigationGuards(proceed: () => void): void {
  if (approvingGuardDepth > 0) {
    proceed();
    return;
  }
  const guards = [...navigationGuards];
  const next = (index: number): void => {
    const guard = guards[index];
    if (!guard) {
      approvingGuardDepth += 1;
      try {
        proceed();
      } finally {
        approvingGuardDepth -= 1;
      }
      return;
    }
    if (!navigationGuards.has(guard)) { next(index + 1); return; }
    let resumed = false;
    guard(() => { if (!resumed) { resumed = true; next(index + 1); } });
  };
  next(0);
}
let bypassHash: string | null = null;
const routeListeners = new Set<(route: ResolvedRoute) => void>();
const INDEX_KEY = "__avwHashIndex";
let installed = false;
let acceptedHash = "";
let lastNonOverlayHash = "";
let acceptedIndex = 0;
let restoring: { after?: () => void } | null = null;
function rememberNonOverlayHash(hash: string): void {
  if (!isOverlayRouteName(parseRouteNameFromHash(hash))) {
    lastNonOverlayHash = hash;
  }
}
/** 浮层路由（应用设置 / 项目配置）进入、互切或关闭返回原底层页面均不卸载工作区，豁免未保存离页守卫。 */
function isOverlayTransitionExempt(fromHash: string, toHash: string): boolean {
  const fromName = parseRouteNameFromHash(fromHash);
  const toName = parseRouteNameFromHash(toHash);
  if (isOverlayRouteName(toName)) return true;
  if (isOverlayRouteName(fromName) && toHash === lastNonOverlayHash) return true;
  return false;
}
function markIndex(index: number): void {
  window.history.replaceState({ ...window.history.state, [INDEX_KEY]: index }, "");
}
function prepareRouter(): void {
  if (installed) return;
  installed = true;
  acceptedHash = window.location.hash;
  rememberNonOverlayHash(acceptedHash);
  acceptedIndex = typeof window.history.state?.[INDEX_KEY] === "number" ? window.history.state[INDEX_KEY] : 0;
  markIndex(acceptedIndex);
  document.addEventListener("click", (event: MouseEvent) => {
    if (!navigationGuards.size || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
    if (!anchor || anchor.target === "_blank") return;
    const url = new URL(anchor.href, window.location.href);
    if (url.origin !== window.location.origin || url.pathname !== window.location.pathname || url.hash === window.location.hash) return;
    if (isOverlayTransitionExempt(window.location.hash, url.hash)) return;
    event.preventDefault();
    runNavigationGuards(() => { bypassHash = url.hash; window.location.hash = url.hash; });
  }, true);
  window.addEventListener("beforeunload", (event: BeforeUnloadEvent) => {
    if (navigationGuards.size) { event.preventDefault(); event.returnValue = ""; }
  });
  window.addEventListener("hashchange", () => {
    const next = window.location.hash;
    if (restoring && next === acceptedHash) {
      const after = restoring.after; restoring = null; after?.(); return;
    }
    const nextIndex = typeof window.history.state?.[INDEX_KEY] === "number" ? window.history.state[INDEX_KEY] : acceptedIndex + 1;
    if (typeof window.history.state?.[INDEX_KEY] !== "number") markIndex(nextIndex);
    if (next === acceptedHash) { acceptedIndex = nextIndex; return; }
    if (navigationGuards.size > 0 && bypassHash !== next && !isOverlayTransitionExempt(acceptedHash, next)) {
      const fromIndex = acceptedIndex;
      const restore = { after: undefined as (() => void) | undefined };
      restoring = restore;
      window.history.go(fromIndex - nextIndex);
      runNavigationGuards(() => {
        const resume = (): void => { bypassHash = next; window.history.go(nextIndex - fromIndex); };
        if (restoring === restore) restore.after = resume; else resume();
      });
      return;
    }
    bypassHash = null; acceptedHash = next; rememberNonOverlayHash(next); acceptedIndex = nextIndex;
    routeListeners.forEach((listener) => listener(resolveRoute()));
  });
}

/** 所有应用内离开入口共用此门禁；返回 true 表示立即获准。 */
export function requestWorkspaceNavigation(proceed: () => void): boolean {
  prepareRouter();
  if (approvingGuardDepth > 0) {
    proceed();
    return true;
  }
  if (navigationGuards.size > 0) { runNavigationGuards(proceed); return false; }
  proceed(); return true;
}
export function registerNavigationGuard(guard: NavigationGuard): () => void {
  prepareRouter();
  if (navigationGuards.size === 0 && routeListeners.size === 0) {
    acceptedHash = window.location.hash;
    rememberNonOverlayHash(acceptedHash);
  }
  navigationGuards.add(guard);
  return () => { navigationGuards.delete(guard); };
}

function applyHashNavigation(hash: string): void {
  bypassHash = hash;
  window.location.hash = hash;
  // 同步推进 acceptedHash 并通知已注册监听者，避免依赖异步 hashchange 宏任务导致
  // 跨项目切换（如 quickOpen）与路由变更之间出现单帧错位；随后到达的 hashchange 因
  // next === acceptedHash 自动去重，不会双触发。
  const nextIndex =
    typeof window.history.state?.[INDEX_KEY] === "number" ? window.history.state[INDEX_KEY] : acceptedIndex + 1;
  if (typeof window.history.state?.[INDEX_KEY] !== "number") markIndex(nextIndex);
  bypassHash = null;
  acceptedHash = hash;
  rememberNonOverlayHash(hash);
  acceptedIndex = nextIndex;
  routeListeners.forEach((listener) => listener(resolveRoute()));
}

export function navigate(
  route: RouteName,
  params: RouteParams = {},
  options?: { skipGuards?: boolean; onProceed?: () => void },
): boolean {
  prepareRouter();
  const hash = routeHref(route, params);
  if (hash === window.location.hash) {
    options?.onProceed?.();
    return true;
  }
  if (options?.skipGuards || isOverlayTransitionExempt(window.location.hash, hash)) {
    options?.onProceed?.();
    applyHashNavigation(hash);
    return true;
  }
  return requestWorkspaceNavigation(() => {
    options?.onProceed?.();
    applyHashNavigation(hash);
  });
}

/** 订阅路由变化（hashchange），返回取消订阅函数；回调带解析结果。 */
export function onRouteChange(listener: (route: ResolvedRoute) => void): () => void {
  prepareRouter();
  if (routeListeners.size === 0) {
    acceptedHash = window.location.hash;
    rememberNonOverlayHash(acceptedHash);
    acceptedIndex = typeof window.history.state?.[INDEX_KEY] === "number" ? window.history.state[INDEX_KEY] : acceptedIndex + 1;
    markIndex(acceptedIndex);
  }
  routeListeners.add(listener);
  return () => { routeListeners.delete(listener); };
}
