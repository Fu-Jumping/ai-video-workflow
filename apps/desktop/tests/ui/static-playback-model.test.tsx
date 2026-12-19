import { afterEach, expect, it, vi } from "vitest";
import { createPlayback, playbackDuration, playbackProgress, reducePlayback } from "../../src/ui/lib/static-playback-model.js";
import { previewFixture } from "./static-preview-fixture.js";

afterEach(() => vi.useRealTimers());

it("缺图按计划时长停留，tick 跨段返回前后索引和原因，最终稳定 ended 不循环", () => {
  const view = previewFixture();
  let state = createPlayback(view);
  expect(state.status).toBe("ready");
  state = reducePlayback(view, state, { type: "play", now: 0 });
  expect(state).toMatchObject({ status: "missing-image", isRunning: true, index: 0 });
  state = reducePlayback(view, state, { type: "tick", now: 2500 });
  expect(state).toMatchObject({ index: 1, offsetSeconds: 0.5, transitions: [{ fromIndex: 0, toIndex: 1, reason: "auto" }] });
  state = reducePlayback(view, state, { type: "tick", now: 9000 });
  expect(state).toMatchObject({ status: "ended", index: 1, offsetSeconds: 3, isRunning: false });
  expect(reducePlayback(view, state, { type: "tick", now: 19000 }).status).toBe("ended");
});

it("暂停、toggle、previous、next、jumpTo、seek、reset、end 与显式 loop", () => {
  const view = previewFixture();
  let state = reducePlayback(view, createPlayback(view), { type: "play", now: 0 });
  state = reducePlayback(view, state, { type: "pause", now: 1000 });
  expect(state).toMatchObject({ status: "paused", offsetSeconds: 1 });
  state = reducePlayback(view, state, { type: "tick", now: 9000 });
  expect(state.offsetSeconds).toBe(1);
  state = reducePlayback(view, state, { type: "next", now: 9000 });
  expect(state.transitions[0]).toEqual({ fromIndex: 0, toIndex: 1, reason: "next" });
  state = reducePlayback(view, state, { type: "previous", now: 9000 });
  expect(state.index).toBe(0);
  state = reducePlayback(view, state, { type: "jumpTo", index: 1, now: 9000 });
  expect(state.index).toBe(1);
  state = reducePlayback(view, state, { type: "seek", seconds: 1.5, now: 9000 });
  expect(state).toMatchObject({ index: 0, offsetSeconds: 1.5, status: "paused" });
  state = reducePlayback(view, state, { type: "toggle", now: 9000 });
  expect(state.isRunning).toBe(true);
  state = reducePlayback(view, state, { type: "end", now: 9000 });
  expect(state.status).toBe("ended");
  expect(reducePlayback(view, state, { type: "play", now: 9000 }).transitions).toEqual([{ fromIndex: 1, toIndex: 0, reason: "restart" }]);
  state = reducePlayback(view, state, { type: "reset" });
  expect(state).toMatchObject({ status: "ready", index: 0, offsetSeconds: 0 });
  state = reducePlayback(view, state, { type: "play", now: 0, loop: true });
  expect(reducePlayback(view, state, { type: "tick", now: 6000 })).toMatchObject({ index: 0, offsetSeconds: 1, isRunning: true });
});

it("未知时长仅按播放策略默认三秒，缺图仍停留原位并自动推进，不改变素材事实", () => {
  const view = previewFixture([null, 2]);
  const original = JSON.stringify(view);
  let state = reducePlayback(view, createPlayback(view), { type: "play", now: 0 });
  state = reducePlayback(view, state, { type: "tick", now: 2999 });
  expect(state).toMatchObject({ status: "missing-image", index: 0, isRunning: true });
  state = reducePlayback(view, state, { type: "tick", now: 3000 });
  expect(state).toMatchObject({ index: 1, offsetSeconds: 0, transitions: [{ fromIndex: 0, toIndex: 1, reason: "auto" }] });
  expect(playbackProgress(view, state)).toBe(3);
  expect(playbackDuration(view)).toBe(5);
  expect(reducePlayback(view, state, { type: "tick", now: 5000 })).toMatchObject({ status: "ended", index: 1, offsetSeconds: 2 });
  expect(JSON.stringify(view)).toBe(original);
});

it("seek/end/loop 均采用一致的默认播放时长，不把默认值写回预演事实", () => {
  const view = previewFixture();
  expect(reducePlayback(view, createPlayback(view), { type: "seek", seconds: 999 })).toMatchObject({ status: "ended", index: 1, transitions: [{ fromIndex: 0, toIndex: 1, reason: "seek" }] });
  const unknown = previewFixture([null, 2]);
  expect(reducePlayback(unknown, createPlayback(unknown), { type: "end" })).toMatchObject({ status: "ended", index: 1, transitions: [{ fromIndex: 0, toIndex: 1, reason: "end" }] });
  expect(reducePlayback(unknown, createPlayback(unknown), { type: "seek", seconds: 3.5 })).toMatchObject({ index: 1, offsetSeconds: 0.5, status: "paused" });
  expect(reducePlayback(unknown, createPlayback(unknown), { type: "seek", seconds: 5 })).toMatchObject({ index: 1, status: "ended" });
  const looping = reducePlayback(unknown, createPlayback(unknown), { type: "play", now: 0, loop: true });
  expect(reducePlayback(unknown, looping, { type: "tick", now: 11000 })).toMatchObject({ index: 0, offsetSeconds: 1, isRunning: true });
  expect(unknown.segments[0]).toMatchObject({ durationKnown: false, plannedDurationSeconds: null });
});

it.each(["end", "jumpTo", "seek"] as const)("自动切段与%s同次发生时保留全部真实转场", (type) => {
  const view = previewFixture();
  const state = reducePlayback(view, createPlayback(view), { type: "play", now: 0 });
  const action = type === "jumpTo" ? { type, index: 1, now: 2500 } : type === "seek" ? { type, seconds: 2.5, now: 2500 } : { type, now: 2500 };
  expect(reducePlayback(view, state, action).transitions).toEqual([{ fromIndex: 0, toIndex: 1, reason: "auto" }]);
});

it("注入时钟配合 fake timer，无真实等待；空表 idle，非法跳转 error 可 reset", () => {
  vi.useFakeTimers(); vi.setSystemTime(0);
  const view = previewFixture();
  let state = reducePlayback(view, createPlayback(view), { type: "play", now: Date.now() });
  const timer = setInterval(() => { state = reducePlayback(view, state, { type: "tick", now: Date.now() }); }, 100);
  vi.advanceTimersByTime(2100);
  expect(state.index).toBe(1);
  clearInterval(timer);
  expect(createPlayback(previewFixture([])).status).toBe("idle");
  state = reducePlayback(view, state, { type: "jumpTo", index: 99 });
  expect(state.status).toBe("error");
  expect(reducePlayback(view, state, { type: "reset" }).status).toBe("ready");
});
