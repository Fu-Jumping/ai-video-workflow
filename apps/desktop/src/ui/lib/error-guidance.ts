// E1 界面 —— 结构化错误码 → 人话标题 + 可处理做法提示。
// 码值与 src/service 的端点错误码对齐（open-project.ts 的 ProjectOpenErrorCode、
// main.ts 的协议层码、read-tools.ts 的折叠码、bridge.ts 的代理层码）；
// 服务下发的 message 已含上下文，这里补的是「用户下一步该做什么」。

/** 一条错误的展示材料：短标题、可处理做法、来源（决定展示语气，接口方错误附上状态码）。 */
export interface ErrorGuidance {
  title: string;
  advice: string;
}

/** 按错误码给可处理提示；未知码回退为通用提示（不白屏、不裸崩）。 */
export function errorGuidance(code: string): ErrorGuidance {
  const guidance = GUIDANCE_BY_CODE[code];
  if (guidance !== undefined) return guidance;
  return {
    title: "出了点问题",
    advice: "请重试；若反复失败，截图反馈错误码。",
  };
}

const GUIDANCE_BY_CODE: Record<string, ErrorGuidance> = {
  "project-not-found": {
    title: "找不到这个文件夹",
    advice: "确认文件夹未被移动或删除，重新选择。",
  },
  "empty-directory": {
    title: "这是一个空文件夹",
    advice: "可直接在此新建项目，或改选其他项目文件夹。",
  },
  "not-a-project": {
    title: "所选文件夹不是创作项目",
    advice: "缺少创作项目标识，请选择项目文件夹或空目录新建。",
  },
  "legacy-or-incomplete-project": {
    title: "旧版或不完整项目",
    advice: "已拦截打开，建议新建项目并导入原有素材。",
  },
  "newer-version-project": {
    title: "需要更新版桌面端",
    advice: "该项目由更新版本创建，请升级 CraneFilm 桌面端后再打开。",
  },
  "invalid-project-config": {
    title: "项目配置损坏",
    advice: "请检查或恢复项目配置文件后再打开。",
  },
  "unsupported-content-format": {
    title: "项目格式不兼容",
    advice: "请升级应用，或新建项目后迁移资料。",
  },
  "step-directory-missing": {
    title: "缺少必需的步骤目录",
    advice: "确认项目根目录中的 01–07 文件夹完整。",
  },
  "project-locked-active": {
    title: "项目已在另一处打开",
    advice: "请先关闭占用该项目的窗口再重试。",
  },
  "project-locked-stale": {
    title: "项目被上次异常退出锁定",
    advice: "超过 30 秒无活动，可解锁后继续打开。",
  },
  "open-failed": {
    title: "打开项目失败",
    advice: "请检查文件夹权限或是否被占用后重试。",
  },
  "project-read-failed": {
    title: "读取项目失败",
    advice: "请检查文件夹是否可读或被占用后重试。",
  },
  /* ============== 从空文件夹新建项目 ============== */
  "create-path-not-found": {
    title: "目标文件夹不存在",
    advice: "请先建好空文件夹再选中。",
  },
  "create-not-a-directory": {
    title: "所选路径不是文件夹",
    advice: "请选择文件夹，不要选单个文件。",
  },
  "create-unsafe-directory": {
    title: "不能选系统或根目录",
    advice: "请在其下新建专属空子文件夹后再选。",
  },
  "create-existing-project": {
    title: "该目录已是项目",
    advice: "未改动文件。请点「打开项目」，或另选空目录。",
  },
  "create-directory-not-empty": {
    title: "所选文件夹不是空的",
    advice: "未做改动，请更换空文件夹或清空后再试。",
  },
  "create-nested-project": {
    title: "不能在项目内部新建",
    advice: "请在已有项目之外另选空文件夹。",
  },
  "create-invalid-name": {
    title: "文件夹名不可用作项目名",
    advice: "请勿以点/空格结尾或使用系统保留名。",
  },
  "create-failed": {
    title: "新建项目失败",
    advice: "未留下半成品，请确认目录可写且磁盘空间充足后重试。",
  },
  "not-open": {
    title: "尚未打开项目",
    advice: "请先打开一个项目。",
  },
  "not_found": {
    title: "未找到对应内容",
    advice: "请刷新或重新打开项目。",
  },
  "source_error": {
    title: "读取项目数据出错",
    advice: "请重试或重新打开项目。",
  },
  "invalid-input": {
    title: "请求参数无效",
    advice: "请重试；若反复失败，反馈错误码。",
  },
  "payload-too-large": {
    title: "请求内容过大",
    advice: "请精简内容后重试；若反复失败，反馈错误码。",
  },
  "service-unreachable": {
    title: "本地服务不可达",
    advice: "请重启 CraneFilm 桌面端后重试。",
  },
  "bridge-unavailable": {
    title: "桌面壳未就绪",
    advice: "请在 CraneFilm 桌面应用窗口内使用。",
  },
  "internal-error": {
    title: "服务内部错误",
    advice: "请重试；若反复失败，重启应用并反馈错误码。",
  },
  "unexpected-response": {
    title: "服务响应异常",
    advice: "请重启应用后再试。",
  },
  "health-check-in-progress": {
    title: "体检正在进行",
    advice: "请等当前体检完成后再试。",
  },
  "task-not-found": {
    title: "未找到该任务",
    advice: "请刷新任务列表后再试。",
  },
  "not-cancellable": {
    title: "任务已结束",
    advice: "任务已完成或取消，无法再取消。",
  },
  "task-cancelled": {
    title: "任务已取消",
    advice: "需要时可重新发起。",
  },
  "health-check-failed": {
    title: "体检失败",
    advice: "请重试；若反复失败，反馈错误信息。",
  },
  /* ============== 轮 B —— 聊天与提案操作错误码 ============== */
  "run-active": {
    title: "已有对话正在处理",
    advice: "请等当前对话完成或停止后再试。",
  },
  "chat-approval-required": {
    title: "当前模式不允许直接修改",
    advice: "请在应用设置中切换为「审批档」后重试。",
  },
  "write-mode-readonly": {
    title: "当前处于只读模式",
    advice: "已拦截写入，请在应用设置切换为「审批档」或「直写档」。",
  },
  "memory-context-too-large": {
    title: "上下文超出容量",
    advice: "请缩短内容或缩小引用范围后重试。",
  },
  "model-unavailable": {
    title: "模型不可用",
    advice: "请打开设置检查模型地址与密钥后重试。",
  },
  "diagnostic-redline-failed": {
    title: "检测到敏感信息，已中止导出",
    advice: "摘要可能含未清理的敏感内容，已保护性中止。",
  },
  "diagnostic-dir-unavailable": {
    title: "未配置诊断导出目录",
    advice: "请在桌面窗口的「关于与诊断」中导出。",
  },
  "diagnostic-path-unsafe": {
    title: "导出路径不安全",
    advice: "诊断包仅可导出至应用数据目录，不能放入项目目录。",
  },
  "ask-not-found": {
    title: "提问已失效",
    advice: "该问题已应答或失效，可直接继续。",
  },
  "baseline-conflict": {
    title: "文件内容已变化",
    advice: "磁盘内容与提案不一致，请核对后重新生成或修改。",
  },
  "review-file-drifted": {
    title: "文稿已变动，存在冲突",
    advice: "本地文稿自本批次推送后已有新变化，请刷新队列核对，或对自动汇总总单执行一键重新拼装。",
  },
  "content-summary-manual-drift": {
    title: "自动总单含人工修改，已拒绝覆盖",
    advice: "检测到总单手写区或自动区已被手工改动，为防误覆盖已停止自动重拼，请人工核对后再处理。",
  },
  "review-auto-summary-unsupported": {
    title: "不支持自动重拼该文稿",
    advice: "仅自动汇总总单支持一键重拼，主分镜与人工正文请人工核对处理。",
  },
  "review-baseline-missing": {
    title: "尚未建立对照原稿",
    advice: "请先建立对照原稿基线后再继续审核外部改动。",
  },
  "write-failed": {
    title: "保存未成功",
    advice: "查看失败原因后重试或拒绝。",
  },
  "no-confirmed-targets": {
    title: "尚未勾选文件",
    advice: "至少勾选一个文件后再确认。",
  },
  "unknown-target": {
    title: "文件列表已过期",
    advice: "刷新后重试。",
  },
  "proposal-not-pending": {
    title: "提案已处理",
    advice: "刷新列表查看最新状态。",
  },
  "proposal-not-found": {
    title: "未找到该提案",
    advice: "刷新列表后再试。",
  },
  "version-not-found": {
    title: "未找到历史版本",
    advice: "该提案没有可对比的上一版。",
  },
  "no-new-comments": {
    title: "暂无新意见",
    advice: "请先写下修改意见后再重试。",
  },
  "nothing-to-rollback": {
    title: "无可撤回的修改",
    advice: "该提案尚未写入任何文件。",
  },
  "already-rolled-back": {
    title: "已撤回",
    advice: "无需重复操作。",
  },
  /* ============== UI 收尾轮 —— 生成 / 顺序表 / 导出错误码 ============== */
  "generate-unauthorized": {
    title: "需要先确认授权",
    advice: "勾选确认并填写授权人后再生成。",
  },
  "generation-payment-failed": {
    title: "平台扣费失败",
    advice: "查看原因处理后重新发起（不会自动重试）。",
  },
  "generation-download-failed": {
    title: "下载结果不完整",
    advice: "文件为空或损坏，请重新生成。",
  },
  "generation-failed": {
    title: "生成失败",
    advice: "请重试；若反复失败，反馈错误信息。",
  },
  "generation-abandoned": {
    title: "已停止跟踪该任务",
    advice: "平台侧仍继续运行，需要素材请重新发起。",
  },
  "sequence-not-available": {
    title: "顺序表不可用",
    advice: "请确认项目目录结构完整后再试。",
  },
  "sequence-file-invalid": {
    title: "顺序表文件损坏",
    advice: "请在顺序表页重新保存一次。",
  },
  "sequence-unknown-shot": {
    title: "包含不存在的镜头",
    advice: "移除无效片段或刷新后再保存。",
  },
  "sequence-duplicate-shot": {
    title: "镜头重复",
    advice: "删掉重复行后再保存。",
  },
  "sequence-unknown-storyboard": {
    title: "分镜归属不一致",
    advice: "刷新或清空该片段的分镜引用后重试。",
  },
  "sequence-invalid-trim": {
    title: "入点晚于出点",
    advice: "入点必须早于出点，修正后重试。",
  },
  "export-empty-sequence": {
    title: "顺序表为空",
    advice: "请先添加片段并保存后再导出。",
  },
  "export-conflict": {
    title: "导出目录重名",
    advice: "未覆盖已有文件，请稍后重试。",
  },
  "export-sequence-error": {
    title: "无法读取顺序表",
    advice: "请先在顺序表页确认能正常保存，再导出。",
  },
  "export-failed": {
    title: "导出失败",
    advice: "请重试；若反复失败，反馈错误信息。",
  },
  /* ============== v3 B3-C —— 成片时间线 / 导出预检 / 封面裁切错误码 ============== */
  "sequence-duplicate-usage": {
    title: "片段编号重复",
    advice: "刷新顺序表或移除重复项后重存。",
  },
  "sequence-invalid-draft-path": {
    title: "自由视频路径无效",
    advice: "仅支持引用项目内 drafts 目录下的视频。",
  },
  "sequence-duplicate-subtitle": {
    title: "字幕编号重复",
    advice: "删掉重复条目后再保存。",
  },
  "sequence-invalid-subtitle": {
    title: "字幕时间不合法",
    advice: "结束时间须晚于开始时间，且至少 0.2 秒。",
  },
  "sequence-draft-conflict": {
    title: "磁盘顺序表已有更新",
    advice: "未覆盖磁盘内容，请刷新后再改。",
  },
  "sequence-confirmation-failed": {
    title: "保存未成功",
    advice: "请核对片段范围与文件权限后重试。",
  },
  "export-sequence-version-required": {
    title: "顺序表尚未保存",
    advice: "请先加载并保存顺序表后再导出。",
  },
  "export-sequence-version-conflict": {
    title: "导出期间顺序表已变更",
    advice: "请刷新后再以最新版导出。",
  },
  "export-recalculation-blocked": {
    title: "片段时长不足",
    advice: "请调整标红片段入出点或更换视频后导出。",
  },
  "export-unknown-shot": {
    title: "包含已移除的镜头",
    advice: "删除无效行并保存后再导出。",
  },
  "export-intentional-still-missing": {
    title: "静图段缺少图片",
    advice: "请先为该镜头选定关键帧，或切换段落类型。",
  },
  "export-invalid-usage-duration": {
    title: "片段时长不足 0.2 秒",
    advice: "请拉宽裁切范围至 0.2 秒以上或删除该段。",
  },
  "export-source-changed": {
    title: "导出期间源视频被改动",
    advice: "请重新核对素材并再次导出。",
  },
  "export-ffmpeg-missing": {
    title: "未找到可用 FFmpeg",
    advice: "请在设置中配置可用的 FFmpeg 路径。",
  },
  "export-ffmpeg-failed": {
    title: "视频拼接或烧录字幕失败",
    advice: "请查看错误详情，或检查源视频编码。",
  },
  "export-staging-incomplete": {
    title: "导出文件不完整",
    advice: "未覆盖历史目录，请清理磁盘空间后重试。",
  },
  "export-disk-full": {
    title: "磁盘空间不足",
    advice: "请清理所在磁盘空间后重试。",
  },
  "export-permission-denied": {
    title: "无写入目标目录权限",
    advice: "请确认目录未被占用、锁定或设为只读。",
  },
  "export-file-busy": {
    title: "目标文件被占用",
    advice: "请关闭正在使用该文件的程序后重试。",
  },
  "export-io-failed": {
    title: "读写导出文件失败",
    advice: "请检查磁盘连接、权限与剩余空间后重试。",
  },
  "cover-source-missing": {
    title: "暂无主封面底图",
    advice: "请先选好主封面底图后再裁切。",
  },
  "cover-crop-invalid-image": {
    title: "无法解码封面图片",
    advice: "仅支持未损坏的 PNG / JPEG / WebP 图片（PNG 需为标准 8 位非隔行格式）。",
  },
  "cover-crop-path-escaped": {
    title: "封面路径越出项目目录",
    advice: "仅支持读取项目目录内的文件。",
  },
  "cover-crop-failed": {
    title: "导出裁切封面失败",
    advice: "请检查目录权限与只读状态后重试。",
  },
  "review-annotations-corrupt": {
    title: "返修工单记录文件损坏",
    advice: "系统已保护原文件未覆盖，请检查或修复 .cranefilm/review-annotations.json 后刷新。",
  },
  "review-annotation-not-found": {
    title: "未找到该返修工单",
    advice: "请刷新返修工单列表查看最新状态。",
  },
  "review-partial-merge-conflict": {
    title: "字段局部合并存在冲突",
    advice: "本次勾选未通过安全一致性校验，系统已中止写盘且未改动原文件。请改用整份「保留」或「撤销」。",
  },
  "review-partial-not-capable": {
    title: "当前文稿不支持按字段局部保留",
    advice: "请直接对该文稿执行整份「保留」或「撤销」。",
  },
  "review-partial-invalid-selection": {
    title: "勾选范围无效",
    advice: "请刷新队列核对可编辑字段后重试。",
  },
};
