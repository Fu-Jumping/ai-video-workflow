import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  existingMediaVersions,
  matchMediaFileName,
  type MediaIdentity
} from "../src/lib/media-records.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.remove(dir);
  }
});

describe("challenger regression: existingMediaVersions prefix isolation", () => {
  it("does not cross-contaminate versions when numbered objectId shares a prefix (道具-001 vs 道具-001_完整)", async () => {
    const root = await makeTempDir("avw-reg-num-prefix-");
    const mediaDir = path.join(root, "02_世界设定", "_媒体", "道具");
    await fs.ensureDir(mediaDir);
    await fs.writeFile(path.join(mediaDir, "道具-001_完整_道具图_v001_c01.png"), "img");
    await fs.writeFile(path.join(mediaDir, "道具-001_完整_道具图_v002_c01.png"), "img");

    const prop001: MediaIdentity = {
      category: "prop",
      objectId: "道具-001",
      purpose: "道具图",
      mediaDir: "02_世界设定/_媒体/道具"
    };

    expect(matchMediaFileName("道具-001_完整_道具图_v001_c01.png", prop001)).toBe(false);
    expect(await existingMediaVersions(root, prop001)).toEqual([]);
  });

  it("does not cross-contaminate versions when identity carries shortTitle and another asset shares its prefix (道具_橘子 vs 道具_橘子_完整)", async () => {
    const root = await makeTempDir("avw-reg-shorttitle-prefix-");
    const mediaDir = path.join(root, "02_世界设定", "_媒体", "道具");
    await fs.ensureDir(mediaDir);
    await fs.writeFile(path.join(mediaDir, "道具_橘子_完整_道具图_v001_c01.png"), "img");

    const orangeBaseWithShortTitle: MediaIdentity = {
      category: "prop",
      objectId: "道具_橘子",
      purpose: "道具图",
      shortTitle: "橘子",
      mediaDir: "02_世界设定/_媒体/道具"
    };

    expect(matchMediaFileName("道具_橘子_完整_道具图_v001_c01.png", orangeBaseWithShortTitle)).toBe(false);
    expect(await existingMediaVersions(root, orangeBaseWithShortTitle)).toEqual([]);
  });
});
