// UI 收尾轮 —— 单任务跟踪 hook：生成面板与导出区共用（触发方就在眼前的进度条）。
// 与任务中心的 useTaskCenter 同一套轮询纪律（最新序号作废过期响应、页面隐藏暂停、
// 连败指数退避），但只跟踪「本面板自己发起的那一个任务」，不带整表刷新与触发逻辑；
// 到终态后保留视图供回执展示，clear 归零。

import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, desktopClient } from "./api-client.js";
import { getOpenSummary } from "./session-store.js";
import type { TaskView } from "./types.js";

/** 轮询基础间隔（毫秒）。 */
const BASE_INTERVAL_MS = 1000;
/** 轮询间隔上限（毫秒）。 */
const MAX_INTERVAL_MS = 10000;

function isPageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export interface UseTrackedTask {
  /** 正在跟踪（或已到终态保留展示）的任务视图；null = 本面板没有任务。 */
  task: TaskView | null;
  /** 开始跟踪一个任务（带触发端点返回的初始视图，进度块立即上屏）。 */
  start(initial: TaskView): void;
  /** 丢弃跟踪视图（关闭面板/重开新任务时归零）。 */
  clear(): void;
}

export function useTrackedTask(): UseTrackedTask {
  const [task, setTask] = useState<TaskView | null>(null);

  const mountedRef = useRef(false);
  /** 跟踪中的任务 id（null = 未跟踪）。 */
  const idRef = useRef<string | null>(null);
  /** 轮询请求序号：只认最新一次 getTask 的响应。 */
  const tokenRef = useRef(0);
  /** 连续失败计数（退避用；成功清零）。 */
  const failuresRef = useRef(0);
  /** 发起跟踪时的项目根目录（用于切换项目时丢弃在途响应）。 */
  const startedRootRef = useRef<string | null>(null);
  /** 唯一待触发的轮询定时器句柄。 */
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function isProjectStillOpen(startedRoot: string | null): boolean {
    if (startedRoot === null) return true;
    return (getOpenSummary()?.projectRoot ?? null) === startedRoot;
  }

  function clearTimer(): void {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }

  function schedulePoll(delay: number): void {
    if (!mountedRef.current || idRef.current === null) return;
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void pollOnce();
    }, delay);
  }

  async function pollOnce(): Promise<void> {
    const id = idRef.current;
    if (id === null) return;
    const startedRoot = startedRootRef.current;
    if (!isProjectStillOpen(startedRoot)) {
      idRef.current = null;
      clearTimer();
      return;
    }
    if (isPageHidden()) return; // 隐藏期间暂停，visibilitychange 唤醒补询
    const token = ++tokenRef.current;
    try {
      const view = await desktopClient.getTask(id);
      if (!mountedRef.current || token !== tokenRef.current || idRef.current !== id) return;
      if (!isProjectStillOpen(startedRoot)) {
        idRef.current = null;
        clearTimer();
        return;
      }
      failuresRef.current = 0;
      setTask(view);
      if (view.state === "finished") {
        idRef.current = null;
        clearTimer();
      } else {
        schedulePoll(BASE_INTERVAL_MS);
      }
    } catch (error: unknown) {
      if (!mountedRef.current || token !== tokenRef.current || idRef.current !== id) return;
      if (!isProjectStillOpen(startedRoot)) {
        idRef.current = null;
        clearTimer();
        return;
      }
      if (error instanceof ApiError && error.code === "task-not-found") {
        idRef.current = null;
        clearTimer();
        return;
      }
      failuresRef.current += 1;
      schedulePoll(Math.min(BASE_INTERVAL_MS * 2 ** failuresRef.current, MAX_INTERVAL_MS));
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    function onVisibilityChange(): void {
      if (!mountedRef.current) return;
      if (isPageHidden()) {
        clearTimer();
        return;
      }
      if (idRef.current !== null) void pollOnce();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      mountedRef.current = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearTimer();
    };
  }, []);

  const start = useCallback((initial: TaskView): void => {
    tokenRef.current += 1;
    failuresRef.current = 0;
    clearTimer();
    setTask(initial);
    if (initial.state === "finished") {
      idRef.current = null;
      startedRootRef.current = null;
      return;
    }
    idRef.current = initial.id;
    startedRootRef.current = getOpenSummary()?.projectRoot ?? null;
    if (isPageHidden()) return;
    schedulePoll(BASE_INTERVAL_MS);
  }, []);

  const clear = useCallback((): void => {
    idRef.current = null;
    startedRootRef.current = null;
    tokenRef.current += 1;
    clearTimer();
    setTask(null);
  }, []);

  return { task, start, clear };
}
