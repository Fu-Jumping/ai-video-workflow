import { describe, expect, it } from "vitest";

import { checkVideoDuration, VIDEO_MODEL_OPTIONS, videoDurationCapability, type VideoDurationCapability } from "../src/service/project/model-duration.js";

const FIXTURE_CAPABILITIES: Record<string, VideoDurationCapability> = {
  "fixture-20s": { kind: "range", min: 1, max: 30 },
  "fixture-15s": { kind: "range", min: 4, max: 15 },
};

describe("视频模型时长预检（本地能力表，零外呼）", () => {
  it("20 秒创作时长在测试注入的能力表上分别通过/拒绝，运行态不暴露夹具模型", () => {
    const supported = checkVideoDuration("fixture-20s", 20, FIXTURE_CAPABILITIES);
    expect(supported.supported).toBe(true);
    expect(supported.message).toContain("支持 20 秒");
    expect(videoDurationCapability("fixture-20s", FIXTURE_CAPABILITIES)).toEqual({ kind: "range", min: 1, max: 30 });
    const unsupported = checkVideoDuration("fixture-15s", 20, FIXTURE_CAPABILITIES);
    expect(unsupported.supported).toBe(false);
    expect(unsupported.message).toContain("4—15 秒");
    expect(VIDEO_MODEL_OPTIONS.map((option) => String(option.value))).not.toContain("avw-fixture-20s");
  });

  it("不支持 20 秒的模型在发送前给出可用范围，且不修改时长", () => {
    const check = checkVideoDuration("star-video2", 20);
    expect(check.supported).toBe(false);
    expect(check.seconds).toBe(20);
    expect(check.message).toContain("4—15 秒");
    expect(check.message).toContain("分镜时长不会被改动");
  });

  it("离散值模型按具体秒数校验", () => {
    expect(checkVideoDuration("kling-v2-6", 10).supported).toBe(true);
    expect(checkVideoDuration("kling-v2-6", 8).supported).toBe(false);
    expect(checkVideoDuration("veo-3", 8).supported).toBe(true);
  });
});
