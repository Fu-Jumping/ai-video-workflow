import { describe, expect, it } from "vitest";

import { matchFormalReferences, referenceIdentityMatches, referencePurposeMatches } from "../src/service/project/storyboard-review.js";

// 本镜设定的引用判定只认正式 token、类别、用途与精确名称，不用正文名称子串或遍历顺序猜关联。
describe("本镜设定：正式引用与素材记录的关联", () => {
  it("类别与规范化名称精确相等才命中", () => {
    expect(referenceIdentityMatches({ name: "沈安", kind: "character-triview" }, { displayName: "沈安", category: "character" })).toBe(true);
    expect(referenceIdentityMatches({ name: "沈安", kind: "character-triview" }, { displayName: "沈安三视图", category: "character" })).toBe(true);
    expect(referenceIdentityMatches({ name: "小镇修伞铺", kind: "scene-image" }, { displayName: "小镇修伞铺场景图", category: "scene" })).toBe(true);
  });

  it("拒绝名称子串、空名称和类别错配", () => {
    expect(referenceIdentityMatches({ name: "沈安", kind: "character-triview" }, { displayName: "小沈安", category: "character" })).toBe(false);
    expect(referenceIdentityMatches({ name: "小镇", kind: "scene-image" }, { displayName: "小镇修伞铺", category: "scene" })).toBe(false);
    expect(referenceIdentityMatches({ name: "沈安", kind: "character-triview" }, { displayName: "沈安", category: "scene" })).toBe(false);
    expect(referenceIdentityMatches({ name: "", kind: "character-triview" }, { displayName: "", category: "character" })).toBe(false);
  });

  it("按引用类型限定素材用途", () => {
    expect(referencePurposeMatches({ kind: "character-triview" }, "三视图")).toBe(true);
    expect(referencePurposeMatches({ kind: "scene-image" }, "环境场景图")).toBe(true);
    expect(referencePurposeMatches({ kind: "character-triview" }, "造型-01")).toBe(false);
    expect(referencePurposeMatches({ kind: "scene-image" }, "关键道具")).toBe(false);
  });

  it("同名不同用途时不误取首条记录", () => {
    const tokens = [{ token: "@沈安三视图", name: "沈安", kind: "character-triview" } as const];
    const result = matchFormalReferences(tokens, [
      { identityKey: "character:角色-001/造型-01", displayName: "沈安", category: "character", purpose: "造型-01" },
      { identityKey: "character:角色-001/三视图", displayName: "沈安", category: "character", purpose: "三视图" },
    ]);
    expect(result.byToken.get("@沈安三视图")).toBe("character:角色-001/三视图");
    expect(result.ambiguousTokens.size).toBe(0);
  });

  it("同名同用途多条记录视为歧义，不猜缩略图", () => {
    const tokens = [{ token: "@沈安三视图", name: "沈安", kind: "character-triview" } as const];
    const result = matchFormalReferences(tokens, [
      { identityKey: "character:角色-001/三视图", displayName: "沈安", category: "character", purpose: "三视图" },
      { identityKey: "character:角色-002/三视图", displayName: "沈安", category: "character", purpose: "三视图" },
    ]);
    expect(result.byToken.get("@沈安三视图")).toBeNull();
    expect(result.ambiguousTokens.has("@沈安三视图")).toBe(true);
    expect(result.byIdentity.size).toBe(0);
  });
});
