// E0 壳测试辅助 —— 测试专用小工具（非 *.test.ts，不被 vitest 当用例收集）。
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** 向操作系统要一个当前空闲的 TCP 端口（先占后放，存在极小的竞态窗口，测试可接受）。 */
export async function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const blocker = createServer();
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", () => {
      const { port } = blocker.address() as AddressInfo;
      blocker.close(() => resolve(port));
    });
  });
}
