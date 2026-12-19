// UI 收尾轮 —— 镜头编号的展示侧小工具。
// shotId（shot-001）与素材记录的对象编号（镜头-001）在素材合同里是同一个键的两种写法
//（服务端 canonicalMediaObjectId 归一），界面发送时用素材合同的人读写法（记录文件名可读），
// 无法识别的编号原样返回（仍是合法对象编号，由服务端校验兜底）。

function padDigits(digits: string): string {
  return String(Number.parseInt(digits, 10)).padStart(3, "0");
}

/** shotId → 人读镜头键（shot-1 / shot-001 / shot-007a → 镜头-001 / 镜头-007a；不匹配时原样返回）。 */
export function shotKeyOf(shotId: string): string {
  const match = shotId.trim().match(/^shot-(\d+)([a-z]*)$/iu);
  return match === null ? shotId : `镜头-${padDigits(match[1]!)}${(match[2] ?? "").toLowerCase()}`;
}

/** 人读/内部编号 → 内部编号（镜头-001 / 镜头-007a / shot-7A → shot-001 / shot-007a；与素材记录 canonicalMediaObjectId 的归一口径一致）。
 *  任务记录等数据源给的是素材合同的人读写法，跳审核屏定位镜头前先归一到树的 shotId 形态。 */
export function canonicalShotIdOf(objectId: string): string {
  const match = objectId.trim().match(/^(?:镜头|shot)-(\d+)([a-z]*)$/iu);
  return match === null ? objectId : `shot-${padDigits(match[1]!)}${(match[2] ?? "").toLowerCase()}`;
}
