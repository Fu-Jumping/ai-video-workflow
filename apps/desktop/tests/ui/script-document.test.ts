import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { normalizeSpeakerName, parseScriptDocument } from "../../src/ui/lib/script-document.js";

const yunshang = readFileSync(new URL("../../../../test-projects/script-tests/04-yunshang-zaoshi/剧本.md", import.meta.url), "utf8");

describe("剧本正文解析", () => {
  it("按《云上早市》测试稿识别五场与场首信息", () => {
    const parsed = parseScriptDocument(yunshang);
    expect(parsed.title).toBe("云上早市");
    expect(parsed.type).toBe("奇幻生活短片");
    expect(parsed.logline).toContain("修伞匠");
    expect(parsed.cast).toContain("沈安");
    expect(parsed.scenes.map((scene) => scene.number)).toEqual(["01", "02", "03", "04", "05"]);
    expect(parsed.scenes[0]).toMatchObject({ place: "修伞铺", setting: "内景", time: "清晨前" });
    expect(parsed.scenes[4]).toMatchObject({ place: "云阶与镇口", setting: "外景", time: "日出" });
  });

  it("连续对白按说话人拆分，叙述与原顺序保留，最长场完整", () => {
    const parsed = parseScriptDocument(yunshang);
    const dialogues = parsed.scenes.flatMap((scene) => scene.paragraphs.filter((paragraph) => paragraph.kind === "dialogue"));
    expect(dialogues.length).toBeGreaterThanOrEqual(35);
    expect(dialogues[0]).toMatchObject({ speaker: "小满", speech: "沈安哥，你听见了吗？天上有人叫卖。" });
    expect(dialogues.some((dialogue) => dialogue.speaker === "罗婆婆" && dialogue.speech?.includes("西风换一次告别"))).toBe(true);
    const longest = parsed.scenes.reduce((a, b) => (a.paragraphs.length >= b.paragraphs.length ? a : b));
    expect(longest.number).toBe("04");
    expect(longest.paragraphs.length).toBeGreaterThanOrEqual(25);

    // 每一段原文非空行都要落在某个段落里，解析失败不得吞正文。
    for (const scene of parsed.scenes) {
      const raw = yunshang.split(/\r?\n/u).slice(scene.line, scene.endLine - 1).join("\n");
      const blocks = raw.split(/\n\s*\n/u).map((block) => block.trim()).filter((block) => block.length > 0);
      const joined = scene.paragraphs.map((paragraph) => paragraph.text).join("\n");
      for (const block of blocks) expect(joined).toContain(block.slice(0, 10));
    }
  });

  it("混合写法与未知标题按原文保留，不臆造说话人", () => {
    const parsed = parseScriptDocument(yunshang);
    const mixed = parsed.scenes[2]!.paragraphs.find((paragraph) => paragraph.text.includes("沈安低声说：我只修伞。"));
    expect(mixed).toMatchObject({ kind: "text" });
    const unknown = parseScriptDocument("## 场景九：外景，无处，夜\n\n路人：你好。\n");
    expect(unknown.scenes[0]!.place).toBe("无处");
    expect(unknown.scenes[0]!.paragraphs[0]!.kind).toBe("text");
    expect(unknown.scenes[0]!.paragraphs[0]!.text).toBe("路人：你好。");
  });

  it("识别官方模版的「第 N 场 <场名>」标题写法", () => {
    const template = readFileSync(new URL("../../../../packs/official-ai-video/templates/01_概念策划/剧本.md", import.meta.url), "utf8");
    const parsed = parseScriptDocument(template);
    expect(parsed.scenes.map((scene) => scene.number)).toEqual(["01", "02"]);
    expect(parsed.scenes[0]!.place).toContain("场名");
    expect(parsed.scenes[0]!.setting).toBeNull();
  });

  it("C1-01：无主要人物段落的剧本可识别带语气括号的对白并正确统计人物，且不误判普通冒号行", () => {
    const scriptWithoutCast = [
      "# 雨夜灯塔茶馆",
      "",
      "- 类型：现实电影感治愈短片",
      "",
      "## 第 1 场 礁石老茶馆 · 内 · 雨夜",
      "",
      "备注（非对白）：此处保持雨声环境音。",
      "",
      "阿汐（轻声）：雾这么大，先喝口热的再上塔。",
      "",
      "## 第 2 场 海雾灯塔长廊 · 外 · 雨歇深夜",
      "",
      "林渡（轻声）：亮了。",
      "",
    ].join("\n");
    const parsed = parseScriptDocument(scriptWithoutCast);
    expect(parsed.scenes).toHaveLength(2);
    const dialogues = parsed.scenes.flatMap((scene) => scene.paragraphs.filter((p) => p.kind === "dialogue"));
    expect(dialogues).toHaveLength(2);
    expect(dialogues.map((d) => d.speaker)).toEqual(["阿汐（轻声）", "林渡（轻声）"]);
    const uniqueCast = new Set(dialogues.map((d) => normalizeSpeakerName(d.speaker ?? "")));
    expect(uniqueCast).toEqual(new Set(["阿汐", "林渡"]));
    expect(parsed.scenes[0]!.paragraphs[0]).toMatchObject({ kind: "text" });
  });
});
