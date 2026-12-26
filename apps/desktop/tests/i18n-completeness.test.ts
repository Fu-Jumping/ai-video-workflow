// Multilingual architecture completeness & zero-leak static AST gate (zh-CN / zh-TW / en / ja / fr / es).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { getMainProcessStrings, MAIN_PROCESS_STRINGS, translateMainDynamicText } from "../electron/i18n-main.js";
import { EN_CATALOG } from "../src/shared/i18n/catalogs/en.js";
import { ES_CATALOG } from "../src/shared/i18n/catalogs/es.js";
import { FR_CATALOG } from "../src/shared/i18n/catalogs/fr.js";
import { JA_CATALOG } from "../src/shared/i18n/catalogs/ja.js";
import { ZH_TW_CATALOG } from "../src/shared/i18n/catalogs/zh-TW.js";
import { LOCALE_CATALOGS, translateUiText } from "../src/shared/i18n/engine.js";
import {
  formatDurationMs,
  formatMessage,
  formatRelativeOpenedAt,
  formatTimestampLocalized,
} from "../src/shared/i18n/formatter.js";
import {
  LOCALE_METADATA,
  LOCALE_MODES,
  resolveEffectiveLocale,
  SUPPORTED_LOCALES,
  TARGET_LOCALES,
} from "../src/shared/i18n/locales.js";
import patternsData from "../src/shared/i18n/patterns-data.json" with { type: "json" };
import { SHARED_PATTERN_RULES } from "../src/shared/i18n/patterns.js";

const CJK_RE = /[\u4e00-\u9fff]/u;
const ALLOWED_CJK_LITERALS =
  /简体中文|繁體中文|日本語|00_研究总览\.md|01_资料索引\.md|02_摘录卡片\.md|03_主题归纳\.md|04_创作简报\.md|00_图片发片提示词总单\.md|00_视频发片提示词总单\.md|0[0-7]_[概念策划世界设定分镜与镜头关键帧生成视频生成成片制作导出发布物料前期研究]+|文档\/|导出\/|待返修批注\.md/gu;
const SIMP_ONLY_RE = /[这为请们将仅无错录镜图频览审设帧导发档备检败删选换载构调齐码标签]/u;
const NON_IDIOMATIC_TW_TERMS = [
  "視頻",
  "文件夾",
  "默認",
  "網絡",
  "軟件",
  "硬件",
  "導出",
  "導入",
  "緩存",
  "剪貼板",
  "回收站",
  "內存",
  "磁盤",
  "只讀",
  "分辨率",
  "智能體",
  "佔位符",
  "字體",
  "數據",
  "關鍵幀",
  "環境變量",
  "命令行",
  "菜單",
  "時間線",
  "登錄",
  "卸載",
  "密鑰",
  "賬號",
];

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UI_ROOT = path.join(DESKTOP_ROOT, "src", "ui");
const ELECTRON_APP_PATH = path.join(DESKTOP_ROOT, "electron", "app.ts");

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSourceFiles(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

const NON_UI_DATA_RE = /^(?:0[0-7]_[\u4e00-\u9fff]+(?:\/.*)?|文档\/.*|导出\/.*|#{1,6}\s+.*|\*\*[^*]+\*\*)$/u;

function isUiStringNode(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  let child: ts.Node = node;
  while (cur) {
    if (ts.isNewExpression(cur) && cur.expression.getText() === "RegExp") return false;
    if (ts.isCallExpression(cur)) {
      const expr = cur.expression.getText();
      if (expr.startsWith("console.") || expr.endsWith(".localeCompare")) return false;
      if (
        (expr.endsWith(".includes") ||
          expr.endsWith(".startsWith") ||
          expr.endsWith(".endsWith") ||
          expr.endsWith(".indexOf") ||
          expr.endsWith(".split") ||
          expr.endsWith(".match")) &&
        cur.arguments.some((a) => a === node || (a.pos <= node.pos && node.end <= a.end))
      ) {
        return false;
      }
      if (expr.endsWith(".replace") || expr.endsWith(".replaceAll")) {
        // Skip only arg 0 (search pattern); inspect arg 1 (display replacement string or callback return).
        const arg0 = cur.arguments[0];
        if (arg0 && (arg0 === node || (arg0.pos <= node.pos && node.end <= arg0.end))) {
          return false;
        }
      }
    }
    if (
      ts.isBinaryExpression(cur) &&
      (cur.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        cur.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
    ) {
      return false;
    }
    // Skip only the `case <expr>:` discriminant, NOT the case body statements.
    if (ts.isCaseClause(cur)) {
      if (cur.expression === child || (cur.expression.pos <= node.pos && node.end <= cur.expression.end)) {
        return false;
      }
    }
    child = cur;
    cur = cur.parent;
  }
  return true;
}

function isEmptyStringLiteral(node: ts.Node): boolean {
  return (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === "";
}

function exprHasConditionalEmptyBranch(expr: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return exprHasConditionalEmptyBranch(expr.expression);
  }
  if (ts.isConditionalExpression(expr)) {
    return (
      isEmptyStringLiteral(expr.whenTrue) ||
      isEmptyStringLiteral(expr.whenFalse) ||
      exprHasConditionalEmptyBranch(expr.whenTrue) ||
      exprHasConditionalEmptyBranch(expr.whenFalse)
    );
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return isEmptyStringLiteral(expr.right) || exprHasConditionalEmptyBranch(expr.right);
    }
  }
  return false;
}

function isOptionalClauseBranch(node: ts.Expression): boolean {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return CJK_RE.test(node.text) || /^[（，；·=]/u.test(node.text.trim());
  }
  if (ts.isTemplateExpression(node)) {
    const raw = node.head.text + node.templateSpans.map((s) => s.literal.text).join("");
    return CJK_RE.test(raw) || /^[（，；·=]/u.test(node.head.text.trim());
  }
  return false;
}

function varInitIsOptionalClause(expr: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return varInitIsOptionalClause(expr.expression);
  }
  if (ts.isConditionalExpression(expr)) {
    return (
      (isEmptyStringLiteral(expr.whenFalse) && isOptionalClauseBranch(expr.whenTrue)) ||
      (isEmptyStringLiteral(expr.whenTrue) && isOptionalClauseBranch(expr.whenFalse))
    );
  }
  return false;
}

function findScopedEmptyVars(node: ts.Node): Set<string> {
  const vars = new Set<string>();
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      for (const stmt of cur.statements) {
        if (stmt.pos >= node.pos) break;
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.initializer && varInitIsOptionalClause(decl.initializer)) {
              vars.add(decl.name.text);
            }
          }
        }
      }
    }
    cur = cur.parent;
  }
  return vars;
}

function findOptionalSpanIndices(tmpl: ts.TemplateExpression): number[] {
  const scopedEmpty = findScopedEmptyVars(tmpl);
  const out: number[] = [];
  tmpl.templateSpans.forEach((span, idx) => {
    const e = span.expression;
    if (exprHasConditionalEmptyBranch(e) || (ts.isIdentifier(e) && scopedEmpty.has(e.text))) {
      out.push(idx);
    }
  });
  return out;
}

function fillTemplateSample(skeleton: string, emptyIndices: readonly number[] = []): string {
  if (emptyIndices.length === 0 && (skeleton === "新建{0}" || skeleton === "删除{0}" || skeleton === "关闭{0}")) {
    return skeleton.replace("{0}", "角色");
  }
  return skeleton
    .replace(/\{(\d+)\}/gu, (_, n: string) =>
      emptyIndices.includes(Number(n)) ? "" : n === "0" ? "3" : n === "1" ? "5" : `V${n}`,
    )
    .trim();
}

describe("Shared i18n architecture completeness (6 languages incl. zh-TW)", () => {
  it("registers all 6 supported locales + system mode with native autonyms", () => {
    expect(SUPPORTED_LOCALES).toEqual(["zh-CN", "zh-TW", "en", "ja", "fr", "es"]);
    expect(LOCALE_MODES).toEqual(["system", "zh-CN", "zh-TW", "en", "ja", "fr", "es"]);
    expect(LOCALE_METADATA["zh-CN"].autonym).toBe("简体中文");
    expect(LOCALE_METADATA["zh-TW"].autonym).toBe("繁體中文");
    expect(LOCALE_METADATA.en.autonym).toBe("English");
    expect(LOCALE_METADATA.ja.autonym).toBe("日本語");
    expect(LOCALE_METADATA.fr.autonym).toBe("Français");
    expect(LOCALE_METADATA.es.autonym).toBe("Español");
  });

  it("keeps ZH-TW, EN, JA, FR, and ES catalog key sets 100% identical with idiomatic, clean translations", () => {
    const enKeys = Object.keys(EN_CATALOG).sort();
    expect(enKeys.length).toBeGreaterThan(3000);
    expect(Object.keys(ZH_TW_CATALOG).sort()).toEqual(enKeys);
    expect(Object.keys(JA_CATALOG).sort()).toEqual(enKeys);
    expect(Object.keys(FR_CATALOG).sort()).toEqual(enKeys);
    expect(Object.keys(ES_CATALOG).sort()).toEqual(enKeys);

    const emptyEntries: string[] = [];
    const cjkLeaks: string[] = [];
    const simpLeaks: string[] = [];
    const nonIdiomaticTw: string[] = [];

    for (const locale of TARGET_LOCALES) {
      const dict = LOCALE_CATALOGS[locale];
      for (const key of enKeys) {
        const val = dict[key];
        if (typeof val !== "string" || val.trim().length === 0) {
          emptyEntries.push(`${locale}:${key}`);
          continue;
        }
        const stripped = val.replace(ALLOWED_CJK_LITERALS, "");
        if (locale === "en" || locale === "fr" || locale === "es") {
          if (CJK_RE.test(stripped)) cjkLeaks.push(`${locale}:${key} => ${val}`);
        } else if (SIMP_ONLY_RE.test(stripped)) {
          simpLeaks.push(`${locale}:${key} => ${val}`);
        }
        if (locale === "zh-TW") {
          for (const bad of NON_IDIOMATIC_TW_TERMS) {
            if (stripped.includes(bad)) {
              nonIdiomaticTw.push(`zh-TW:${key} (${bad}) => ${val}`);
              break;
            }
          }
        }
      }
    }

    expect(emptyEntries).toEqual([]);
    expect(cjkLeaks).toEqual([]);
    expect(simpLeaks).toEqual([]);
    expect(nonIdiomaticTw).toEqual([]);
  });

  it("formats ICU plurals, dates, relative times, and durations across all 6 locales", () => {
    expect(formatMessage("{n, plural, one {# shot} other {# shots}}", { n: 1 }, "en")).toBe("1 shot");
    expect(formatMessage("{n, plural, one {# shot} other {# shots}}", { n: 3 }, "en")).toBe("3 shots");
    expect(formatMessage("{n, plural, one {# plan} other {# plans}}", { n: 0 }, "fr")).toBe("0 plan");
    expect(formatMessage("{n, plural, one {# plan} other {# plans}}", { n: 1 }, "fr")).toBe("1 plan");
    expect(formatMessage("{n, plural, one {# plan} other {# plans}}", { n: 2 }, "fr")).toBe("2 plans");
    expect(formatMessage("{n, plural, one {# plano} other {# planos}}", { n: 1 }, "es")).toBe("1 plano");
    expect(formatMessage("{n, plural, one {# plano} other {# planos}}", { n: 4 }, "es")).toBe("4 planos");

    const now = Date.parse("2026-12-24T12:00:00.000Z");
    const justNow = "2026-12-24T11:59:45.000Z";
    const tenMinAgo = "2026-12-24T11:50:00.000Z";
    expect(formatRelativeOpenedAt(justNow, "zh-CN", now)).toBe("刚刚");
    expect(formatRelativeOpenedAt(justNow, "zh-TW", now)).toBe("剛剛");
    expect(formatRelativeOpenedAt(tenMinAgo, "zh-TW", now)).toBe("10 分鐘前");
    expect(formatRelativeOpenedAt(justNow, "en", now)).toBe("Just now");
    expect(formatRelativeOpenedAt(justNow, "ja", now)).toBe("たった今");
    expect(formatRelativeOpenedAt(justNow, "fr", now)).toBe("À l'instant");
    expect(formatRelativeOpenedAt(justNow, "es", now)).toBe("Ahora mismo");

    for (const loc of ["en", "fr", "es"] as const) {
      expect(formatRelativeOpenedAt(tenMinAgo, loc, now)).not.toMatch(CJK_RE);
      expect(formatTimestampLocalized(now.toString(), loc)).toBeTruthy();
      expect(formatDurationMs(5400, loc)).not.toMatch(CJK_RE);
      expect(formatDurationMs(125_000, loc)).not.toMatch(CJK_RE);
    }
    expect(formatDurationMs(5400, "zh-CN")).toBe("5.4 秒");
    expect(formatDurationMs(5400, "zh-TW")).toBe("5.4 秒");
    expect(formatDurationMs(5400, "ja")).toBe("5.4秒");
    expect(formatDurationMs(125_000, "ja")).toBe("2分05秒");
  });

  it("resolves Electron main-process native dialog catalogs cleanly for all 6 locales", () => {
    for (const loc of SUPPORTED_LOCALES) {
      const strings = MAIN_PROCESS_STRINGS[loc];
      for (const [k, val] of Object.entries(strings)) {
        expect(val.trim().length, `${loc}.${k}`).toBeGreaterThan(0);
        if (loc === "en" || loc === "fr" || loc === "es") {
          expect(val, `${loc}.${k}`).not.toMatch(CJK_RE);
        }
        if (loc === "zh-TW") {
          expect(val, `zh-TW.${k}`).not.toMatch(SIMP_ONLY_RE);
        }
      }
    }
    expect(getMainProcessStrings("system", ["zh-TW"]).selectProjectFolderTitle).toBe("選擇創作專案資料夾");
    expect(getMainProcessStrings("system", ["zh-HK"]).selectProjectFolderTitle).toBe("選擇創作專案資料夾");
    expect(getMainProcessStrings("system", ["ja-JP"]).selectProjectFolderTitle).toBe("制作プロジェクトフォルダを選択");
    expect(getMainProcessStrings("system", ["fr-FR"]).selectProjectFolderTitle).toBe("Sélectionner un dossier de projet");
    expect(getMainProcessStrings("system", ["es-MX"]).selectProjectFolderTitle).toBe("Seleccionar carpeta del proyecto");
    expect(translateMainDynamicText("选择本地 ffmpeg.exe", "en", ["zh-CN"])).not.toMatch(CJK_RE);
    expect(translateMainDynamicText("选择本地 ffmpeg.exe", "zh-TW", ["zh-CN"])).toBe("選擇本機 ffmpeg.exe");
    expect(translateMainDynamicText("图片", "fr", ["zh-CN"])).toBe("Images");
  });

  it("translates representative dynamic patterns & idiomatic zh-TW vocabulary cleanly across all 5 target locales", () => {
    expect(translateUiText("打开项目", "zh-TW")).toBe("開啟專案");
    expect(translateUiText("关键帧生成", "zh-TW")).toBe("關鍵影格生成");
    expect(translateUiText("视频生成", "zh-TW")).toBe("影片生成");
    expect(translateUiText("项目总览", "zh-TW")).toBe("專案總覽");

    const samples = [
      "已完成 3 项，失败 1 项",
      "错误 2 · 提醒 4 · 过期 1",
      "镜头时长 8 / 12 秒（1 段未填）",
      "第 2 步 · 世界设定",
      "保留 2 / 4 张",
      "已保留 3 份",
      "已导入 5 张参考图（SRC-0001）",
      "模型：seedance-2.0（多图参考）",
      "选择角色定妆图",
      "恢复失败：读取超时",
    ];

    for (const sample of samples) {
      for (const loc of TARGET_LOCALES) {
        const translated = translateUiText(sample, loc);
        if (loc !== "zh-TW" || SIMP_ONLY_RE.test(sample)) {
          expect(translated, `${loc}: ${sample}`).not.toBe(sample);
        }
        const stripped = translated.replace(ALLOWED_CJK_LITERALS, "");
        if (loc === "en" || loc === "fr" || loc === "es") {
          expect(stripped, `${loc}: ${sample}`).not.toMatch(CJK_RE);
        } else {
          expect(stripped, `${loc}: ${sample}`).not.toMatch(SIMP_ONLY_RE);
        }
      }
    }

    expect(SHARED_PATTERN_RULES.length).toBeGreaterThan(300);
    expect(resolveEffectiveLocale("system", ["pt-BR", "es-ES"])).toBe("es");
    expect(resolveEffectiveLocale("system", ["zh-Hant-HK"])).toBe("zh-TW");
  });

  it("AST zero-leak gate: 100% of static UI chrome strings translate cleanly in zh-TW / en / ja / fr / es", () => {
    const files = walkSourceFiles(UI_ROOT).filter(
      (f) =>
        !f.endsWith("i18n-catalog-en.ts") &&
        !f.endsWith("i18n.ts") &&
        !f.endsWith("demo.ts"),
    );

    const staticStrings = new Set<string>();
    for (const file of files) {
      const code = fs.readFileSync(file, "utf8");
      const sf = ts.createSourceFile(
        file,
        code,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const visit = (node: ts.Node): void => {
        if (ts.isJsxText(node)) {
          const text = node.getText(sf).replace(/\s+/gu, " ").trim();
          if (text && CJK_RE.test(text) && !NON_UI_DATA_RE.test(text)) staticStrings.add(text);
        } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          const text = node.text.trim();
          if (text && CJK_RE.test(text) && !NON_UI_DATA_RE.test(text) && isUiStringNode(node)) {
            staticStrings.add(text);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    const leaks: string[] = [];
    for (const text of staticStrings) {
      if (text === "简体中文" || text === "繁體中文" || text === "日本語") continue;
      if (/^0[0-4]_(?:研究总览|资料索引|摘录卡片|主题归纳|创作简报)\.md$/u.test(text)) continue;
      for (const loc of TARGET_LOCALES) {
        const out = translateUiText(text, loc);
        const stripped = out.replace(ALLOWED_CJK_LITERALS, "");
        if (loc === "ja" || loc === "zh-TW") {
          const catalog = loc === "ja" ? JA_CATALOG : ZH_TW_CATALOG;
          const inCatalog = Object.prototype.hasOwnProperty.call(catalog, text);
          const matchedPattern = SHARED_PATTERN_RULES.some((rule) => rule.pattern.test(text));
          if ((!inCatalog && !matchedPattern && out === text) || SIMP_ONLY_RE.test(stripped)) {
            leaks.push(`[${loc}] ${text} -> ${out}`);
          }
        } else if (out === text || CJK_RE.test(stripped)) {
          leaks.push(`[${loc}] ${text} -> ${out}`);
        }
      }
    }

    expect(leaks).toEqual([]);
  });

  it("handles optional-branch dynamic patterns (empty & populated) and protects user-authored names from over-translation", () => {
    const optionalSamples = [
      "导出目标文件或播放器正在占用资源。请先关闭正在播放或打开该目录的程序后再试。",
      "导出目标文件或播放器正在占用资源（目标位置：C:/out.mp4）。请先关闭正在播放或打开该目录的程序后再试。",
      "没有目标目录写入权限或被安全软件拦住。请检查文件夹权限或关闭占用后再试。",
      "找不到源素材或目标目录已移动。请刷新顺序表核对素材状态后重试。",
      "磁盘空间不足，无法写入导出文件。请清理该磁盘可用空间后重试。",
      "已识别 FFmpeg 7.1。",
      "已识别 FFmpeg 7.1（纯 LGPL 配置）。",
      "来自环境变量 AVW_WRITE_MODE",
      "来自环境变量 AVW_WRITE_MODE=direct",
      "- 目标位置：镜头-01",
      "- 目标位置：镜头-01（04_关键帧生成/00_图片发片提示词总单.md，只读汇总总单）",
      "- 执行模型 / 规格：seedance（i2v） · 16:9",
      "- 执行模型 / 规格：seedance（i2v） · 16:9 · 目标 5 秒",
      "计划 5s · 生成 5s",
      "计划 5s · 生成 8s · 差 +3s",
      "已导入 3 个素材",
      "已导入 3 个素材，重复 1 个",
      "已导入 3 个素材，重复 1 个，去重跳过 2 个",
      "已导入 3 个素材至暗房",
      "已导入 3 张",
      "已导入 3 张，重复跳过 1 张",
      "已重连 3 张",
      "已收编 3 份文档",
      "已撤销 3 份",
      "已撤销 3 份并已刷新关联",
      "已重拼 2 份总单并刷新对比，核对后请点击「保留」确认",
      "已写入 待返修批注.md，已复制指令",
      "已写入 待返修批注.md，请点击下方复制",
      "已保存 3 项",
      "已改名为「新名」，更新 2 个文件",
      "已安装",
      "已安装 · v1.2.0",
      "3 笔 · 预估 10 点 · 实扣 8 点",
      "3 笔 · 估算 10 点 · 实扣 8 点",
      "3 笔 · 估算 10 点 · 实扣 8 点（历史模拟 2 点）",
      "3 笔 · 估算 10 点（真实 8 · 模拟 2） · 实扣 8 点",
      "3 笔 · 模拟 10 点（不扣费）",
      "3 笔 · 模拟 10 点（不扣费） · 未知 1 笔",
    ];
    for (const sample of optionalSamples) {
      for (const loc of TARGET_LOCALES) {
        const out = translateUiText(sample, loc);
        const stripped = out.replace(ALLOWED_CJK_LITERALS, "").replace(/新名/gu, "");
        if (loc === "en" || loc === "fr" || loc === "es") {
          expect(stripped, `[${loc}] ${sample}`).not.toMatch(CJK_RE);
          expect(out, `[${loc}] stray spacing: ${sample}`).not.toMatch(/ {2,}| [.,)]/u);
        } else {
          expect(stripped, `[${loc}] ${sample}`).not.toMatch(SIMP_ONLY_RE);
        }
      }
    }

    // U-095: user-authored names and user-content colon values must never be machine-translated
    expect(translateUiText("新建茶馆分镜", "en")).toBe("新建茶馆分镜");
    expect(translateUiText("新建雨夜茶馆", "en")).toBe("新建雨夜茶馆");
    expect(translateUiText("删除雨夜斗笠", "en")).toBe("删除雨夜斗笠");
    expect(translateUiText("关闭老街茶馆", "en")).toBe("关闭老街茶馆");
    expect(translateUiText("角色：雨夜斗笠", "en")).toBe("Character: 雨夜斗笠");
    expect(translateUiText("场景：老街茶馆", "en")).toBe("Scene: 老街茶馆");
    expect(translateUiText("名称：特写", "en")).toBe("Name: 特写");
    expect(translateUiText("- 目标位置：镜头-01", "en")).toBe("- Target location: Shot-01");
  });

  it("AST Electron IPC gate: ipcMain.handle callbacks in electron/app.ts do not hardcode raw Han strings", () => {
    const code = fs.readFileSync(ELECTRON_APP_PATH, "utf8");
    const sf = ts.createSourceFile(ELECTRON_APP_PATH, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const leaks: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(sf) === "ipcMain.handle") {
        const channel = node.arguments[0]?.getText(sf) ?? "unknown";
        const cb = node.arguments[1];
        if (cb) {
          const scan = (n: ts.Node): void => {
            if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && CJK_RE.test(n.text)) {
              const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
              leaks.push(`electron/app.ts:${line} [${channel}] ${JSON.stringify(n.text)}`);
            } else if (ts.isTemplateExpression(n) && CJK_RE.test(n.getText(sf))) {
              const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
              leaks.push(`electron/app.ts:${line} [${channel}] ${n.getText(sf)}`);
            }
            ts.forEachChild(n, scan);
          };
          scan(cb);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(leaks).toEqual([]);
  });

  it("AST dynamic template zero-leak gate: all UI template literals (populated & empty optional branches) translate cleanly across zh-TW / en / ja / fr / es", () => {
    const files = walkSourceFiles(UI_ROOT).filter(
      (f) =>
        !f.endsWith("i18n-catalog-en.ts") &&
        !f.endsWith("i18n.ts") &&
        !f.endsWith("demo.ts"),
    );

    const templates = new Map<string, { rel: string; optIdx: number[] }>();
    for (const file of files) {
      const code = fs.readFileSync(file, "utf8");
      const sf = ts.createSourceFile(
        file,
        code,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const rel = path.relative(DESKTOP_ROOT, file).replace(/\\/gu, "/");
      const visit = (node: ts.Node): void => {
        if (ts.isTemplateExpression(node)) {
          const raw = node.getText(sf);
          if (CJK_RE.test(raw) && isUiStringNode(node)) {
            let skeleton = node.head.text;
            node.templateSpans.forEach((span, idx) => {
              skeleton += `{${idx}}${span.literal.text}`;
            });
            skeleton = skeleton.trim();
            if (
              skeleton &&
              !NON_UI_DATA_RE.test(skeleton) &&
              !skeleton.includes("<!-- 请确认下方待合入修改 -->") &&
              CJK_RE.test(skeleton.replace(/\{\d+\}/gu, ""))
            ) {
              const optIdx = findOptionalSpanIndices(node);
              const prev = templates.get(skeleton);
              if (!prev) templates.set(skeleton, { rel, optIdx });
              else if (optIdx.length > prev.optIdx.length) prev.optIdx = optIdx;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    const leaks: string[] = [];
    for (const [skeleton, { rel, optIdx }] of templates.entries()) {
      const variants: Array<{ kind: string; sample: string }> = [
        { kind: "full", sample: fillTemplateSample(skeleton) },
      ];
      if (optIdx.length > 0) {
        const emptySample = fillTemplateSample(skeleton, optIdx);
        if (emptySample && CJK_RE.test(emptySample) && emptySample !== variants[0]!.sample) {
          variants.push({ kind: "empty", sample: emptySample });
        }
      }
      for (const variant of variants) {
        for (const loc of TARGET_LOCALES) {
          const out = translateUiText(variant.sample, loc);
          const stripped = out.replace(ALLOWED_CJK_LITERALS, "");
          if ((loc === "en" || loc === "fr" || loc === "es") && CJK_RE.test(stripped)) {
            leaks.push(`[${loc}:${variant.kind}] ${skeleton} (${rel}) -> ${out}`);
          } else if ((loc === "ja" || loc === "zh-TW") && SIMP_ONLY_RE.test(stripped)) {
            leaks.push(`[${loc}:${variant.kind}] ${skeleton} (${rel}) -> ${out}`);
          }
        }
      }
    }

    expect(leaks).toEqual([]);
  });

  it("AST service user-facing messages zero-leak gate: exhaustive service statics, errors & templates (populated & empty optional branches) translate across zh-TW / en / ja / fr / es", () => {
    const SERVICE_ROOT = path.join(DESKTOP_ROOT, "src", "service");
    const USER_FACING_PROPS = new Set([
      "message", "title", "label", "summary", "note", "detail", "reason",
      "warning", "advice", "hint", "description", "statusLabel", "nextStep",
      "actionLabel", "groupLabel", "categoryLabel", "stageLabel", "badge",
      "progressHint", "error", "errorMessage", "actionHint", "statusMessage",
      "issueMessage", "partialBlockedReason", "notice", "minRefsWarning",
      "stateLabel", "expectedResult", "stepLabel", "typeLabel", "kindLabel",
      "subtitle", "targetLabel",
    ]);
    const ERROR_HELPER_CALLS = new Set([
      "writeInvalidInput", "writeError", "fail", "failure", "apiError", "routeError",
      "onStageUpdate", "enterStage", "degraded", "pauseStaleBatchTasks",
      "notifyStaleTasksAndRefresh", "createUnavailableSecretCodec",
    ]);
    const PASS_THROUGH_WRAPPERS = new Set(["redactSecrets", "sanitizeCreatorText"]);
    const files = walkSourceFiles(SERVICE_ROOT);
    const statics = new Set<string>();
    const templates = new Map<string, { rel: string; optIdx: number[] }>();

    const collectExpr = (expr: ts.Expression | undefined, sf: ts.SourceFile, rel: string): void => {
      if (!expr) return;
      if (
        ts.isParenthesizedExpression(expr) ||
        ts.isAsExpression(expr) ||
        ts.isTypeAssertionExpression(expr) ||
        ts.isNonNullExpression(expr)
      ) {
        collectExpr(expr.expression, sf, rel);
        return;
      }
      if (ts.isConditionalExpression(expr)) {
        collectExpr(expr.whenTrue, sf, rel);
        collectExpr(expr.whenFalse, sf, rel);
        return;
      }
      if (ts.isBinaryExpression(expr)) {
        const op = expr.operatorToken.kind;
        if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
          collectExpr(expr.left, sf, rel);
          collectExpr(expr.right, sf, rel);
          return;
        }
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
          collectExpr(expr.right, sf, rel);
          return;
        }
      }
      if (ts.isCallExpression(expr)) {
        const fn = ts.isIdentifier(expr.expression)
          ? expr.expression.text
          : ts.isPropertyAccessExpression(expr.expression)
            ? expr.expression.name.text
            : "";
        if (PASS_THROUGH_WRAPPERS.has(fn) && expr.arguments[0]) {
          collectExpr(expr.arguments[0], sf, rel);
          return;
        }
      }
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        const t = expr.text.trim();
        if (t && CJK_RE.test(t) && !NON_UI_DATA_RE.test(t)) statics.add(t);
        return;
      }
      if (ts.isTemplateExpression(expr)) {
        const raw = expr.getText(sf);
        if (CJK_RE.test(raw)) {
          let skeleton = expr.head.text;
          expr.templateSpans.forEach((span, idx) => {
            skeleton += `{${idx}}${span.literal.text}`;
          });
          skeleton = skeleton.trim();
          if (skeleton && !NON_UI_DATA_RE.test(skeleton) && CJK_RE.test(skeleton.replace(/\{\d+\}/gu, ""))) {
            const optIdx = findOptionalSpanIndices(expr);
            const prev = templates.get(skeleton);
            if (!prev) templates.set(skeleton, { rel, optIdx });
            else if (optIdx.length > prev.optIdx.length) prev.optIdx = optIdx;
          }
        }
      }
    };

    for (const file of files) {
      const code = fs.readFileSync(file, "utf8");
      const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const rel = path.relative(DESKTOP_ROOT, file).replace(/\\/gu, "/");
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && USER_FACING_PROPS.has(node.name.text)) {
          collectExpr(node.initializer, sf, rel);
        } else if (ts.isCallExpression(node)) {
          const fn = ts.isIdentifier(node.expression)
            ? node.expression.text
            : ts.isPropertyAccessExpression(node.expression)
              ? node.expression.name.text
              : "";
          if (ERROR_HELPER_CALLS.has(fn)) {
            for (const arg of node.arguments) collectExpr(arg, sf, rel);
          }
        } else if (ts.isNewExpression(node)) {
          const cls = node.expression.getText(sf);
          if (cls.endsWith("Error") && node.arguments) {
            for (const arg of node.arguments) collectExpr(arg, sf, rel);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    const leaks: string[] = [];
    for (const text of statics) {
      for (const loc of TARGET_LOCALES) {
        const out = translateUiText(text, loc);
        const stripped = out.replace(ALLOWED_CJK_LITERALS, "");
        if (loc === "ja" || loc === "zh-TW") {
          const catalog = loc === "ja" ? JA_CATALOG : ZH_TW_CATALOG;
          const inCatalog = Object.prototype.hasOwnProperty.call(catalog, text);
          const matchedPattern = SHARED_PATTERN_RULES.some((rule) => rule.pattern.test(text));
          if ((!inCatalog && !matchedPattern && out === text) || SIMP_ONLY_RE.test(stripped)) {
            leaks.push(`[${loc}:svc-static] ${text} -> ${out}`);
          }
        } else if (out === text || CJK_RE.test(stripped)) {
          leaks.push(`[${loc}:svc-static] ${text} -> ${out}`);
        }
      }
    }
    for (const [skeleton, { rel, optIdx }] of templates.entries()) {
      const variants: Array<{ kind: string; sample: string }> = [
        { kind: "full", sample: fillTemplateSample(skeleton) },
      ];
      if (optIdx.length > 0) {
        const emptySample = fillTemplateSample(skeleton, optIdx);
        if (emptySample && CJK_RE.test(emptySample) && emptySample !== variants[0]!.sample) {
          variants.push({ kind: "empty", sample: emptySample });
        }
      }
      for (const variant of variants) {
        for (const loc of TARGET_LOCALES) {
          const out = translateUiText(variant.sample, loc);
          const stripped = out.replace(ALLOWED_CJK_LITERALS, "");
          if ((loc === "en" || loc === "fr" || loc === "es") && CJK_RE.test(stripped)) {
            leaks.push(`[${loc}:svc-tmpl:${variant.kind}] ${skeleton} (${rel}) -> ${out}`);
          } else if ((loc === "ja" || loc === "zh-TW") && SIMP_ONLY_RE.test(stripped)) {
            leaks.push(`[${loc}:svc-tmpl:${variant.kind}] ${skeleton} (${rel}) -> ${out}`);
          }
        }
      }
    }

    expect(leaks).toEqual([]);
  });

  it("U-174: deduplicates boundary whitespace, removes glued placeholders in patterns-data.json, and avoids redundant catalog leading spaces", () => {
    expect(translateUiText(" 个文件、", "en")).toBe(" file(s), ");
    expect(translateUiText("原文： ", "en")).toBe("Before: ");
    expect(translateUiText("原文：", "en")).toBe("Before: ");
    expect(translateUiText(" （缺失）", "en")).toBe(" (Missing)");
    expect(translateUiText("（缺失）", "en")).toBe(" (Missing)");

    for (const key of [
      "个文件、",
      "处改动。将替换该范围内已有选择，范围外保留。",
      "处未应用，如需采用请另起提案",
    ]) {
      for (const loc of ["en", "ja", "fr", "es"] as const) {
        expect(LOCALE_CATALOGS[loc][key], `${loc}:${key}`).not.toMatch(/^\s/u);
      }
    }

    const glueRight = /[A-Za-zÀ-ÿ]{2,}\{\d+\}/u;
    const glueLeft = /\{\d+\}(?!(?:ms|px|fps|KB|MB|GB|TB|th|st|nd|rd|er|re|ème|e|s|h|m|x)\b)[A-Za-zÀ-ÿ]{2,}/u;
    const glued: string[] = [];
    (patternsData as unknown as readonly (readonly unknown[])[]).forEach((tuple, idx) => {
      const entries: ReadonlyArray<readonly [string, string]> = [
        ["en", String(tuple[3] ?? "")],
        ["fr", String(tuple[5] ?? "")],
        ["es", String(tuple[6] ?? "")],
      ];
      for (const [loc, tpl] of entries) {
        if (glueRight.test(tpl) || glueLeft.test(tpl)) {
          glued.push(`pat-${String(idx + 1).padStart(3, "0")}[${loc}]: ${tpl}`);
        }
      }
    });
    expect(glued).toEqual([]);

    expect(
      translateUiText("导出目标文件或播放器正在占用资源（/tmp/a.mp4）。请先关闭正在播放或打开该目录的程序后再试。", "en"),
    ).toContain("another app (/tmp/a.mp4).");
    expect(translateUiText("已安装 · v1.2.0", "en")).toBe("Installed · v1.2.0");
    expect(translateUiText("已安装（v1.2）", "en")).toBe("Installed (v1.2)");
    expect(translateUiText("已导入 3 个素材至暗房，重复 1 个", "en")).toBe("Imported 3 assets to Darkroom, 1 duplicate");
    expect(translateUiText("第 3 步（v2）分镜时长已修改", "en")).toBe("Step 3 (v2) Storyboard duration modified");
  });

  it("U-175: zero shadowing across ALL SHARED_PATTERN_RULES (CORE + patterns-data + FALLBACK) and unified hyphenated Shot IDs", () => {
    const synthFull = (id: string, source: string): string => {
      const explicitSamples: Record<string, string> = {
        "core-errors-warnings-stale": "错误 2 · 提醒 3 · 过期 1",
        "core-shot-duration-progress": "镜头时长 8 / 12 秒（1 段未填）",
        "core-next-step-advice": "TOK1（下一步：TOK2）",
        "core-keyframes-approved-ratio": "2 / 4 关键帧已审",
        "core-videos-generated-ratio": "2 / 4 视频已生成",
        "core-step-n-with-rest": "第 2 步 · 世界设定",
        "core-candidates-waiting-review": "3 张候选图等你看",
        "core-step-n": "第 2 步",
        "fallback-max-shot-seconds": "单镜上限 15s",
        "fallback-scene-n": "第 3 场",
        "fallback-group-n": "第 2 组",
        "fallback-shot-n": "第 01a 镜",
        "fallback-shot-key": "镜头-01A",
        "fallback-scene-key": "场-01",
        "fallback-count-scenes": "3 场",
        "fallback-count-shots": "3 镜",
        "fallback-count-beats": "3 段",
        "fallback-count-images": "3 张",
        "fallback-count-items": "3 项",
        "fallback-count-units": "3 个",
        "fallback-count-entries": "3 条",
        "fallback-count-ratio-shots": "3 / 5 镜",
        "fallback-total-items": "共 3 项",
        "fallback-total-shots": "共 3 镜",
        "fallback-total-scenes": "共 3 场",
        "fallback-new-prefix": "新建角色",
        "fallback-close-prefix": "关闭弹窗",
        "fallback-delete-prefix": "删除角色",
      };
      if (explicitSamples[id] !== undefined) return explicitSamples[id]!;
      let inner = source.replace(/^\^\(\?!\.\*\(\?:：\| · \)\)/u, "").replace(/^\^/u, "").replace(/\$$/u, "");
      let n = 0;
      inner = inner.replace(/\(\?:\\d\+\(\?:\\\.\\d\+\)\?\)|\(\\d\+\(\?:\\\.\\d\+\)\?\)|\(\\d\+\)/gu, "3");
      inner = inner.replace(/\(\\d\+\[a-z\]\*\)/gu, "001a");
      inner = inner.replace(/\(\[\^\\s×）\]\+\)|\(\\S\+\)/gu, "3");
      inner = inner.replace(/\(\(\?:\(\?!：\| · \)\.\)\+\??\)/gu, () => `TOK${++n}`);
      inner = inner.replace(/\(\?:([^()]*)\)\?/gu, "$1");
      inner = inner.replace(/\(\.\+\??\)/gu, () => `TOK${++n}`);
      inner = inner.replace(/\\s\*/gu, " ").replace(/\\s\+/gu, " ");
      inner = inner.replace(/\\n/gu, "\n");
      inner = inner.replace(/\\([.+*?^${}()|[\]\\/])/gu, "$1");
      return inner;
    };

    const shadowed: string[] = [];
    for (let i = 0; i < SHARED_PATTERN_RULES.length; i += 1) {
      const rule = SHARED_PATTERN_RULES[i]!;
      const sample = synthFull(rule.id, rule.pattern.source);
      expect(rule.pattern.test(sample), `sample ${JSON.stringify(sample)} must match ${rule.id}`).toBe(true);
      const winner = SHARED_PATTERN_RULES.find((candidate) => candidate.pattern.test(sample));
      if (winner?.id !== rule.id) {
        shadowed.push(`${rule.id} (${rule.pattern.source}) shadowed by ${winner?.id ?? "none"} (${winner?.pattern.source ?? ""})`);
      }
    }
    expect(shadowed).toEqual([]);

    expect(translateUiText("镜头-01a", "en")).toBe("Shot-01a");
    expect(translateUiText("镜头-01A", "en")).toBe("Shot-01A");
    expect(translateUiText("镜头-01A", "zh-TW")).toBe("鏡頭-01A");
    expect(translateUiText("镜头-01A", "ja")).toBe("カット-01A");
    expect(translateUiText("镜头-01A", "fr")).toBe("Plan-01A");
    expect(translateUiText("镜头-01A", "es")).toBe("Plano-01A");
    expect(translateUiText("3 项", "zh-TW")).toBe("3 項");
    expect(translateUiText("3 个", "zh-TW")).toBe("3 個");
    expect(translateUiText("3 条", "zh-TW")).toBe("3 則");
  });

  it("U-176: cleans Japanese particle spaces in patterns-data.json, eliminates fr/es English leftovers, and keeps short UI buttons concise", () => {
    const jaParticleSpaceRe = /\{\d+\} [のがをにでへとはもやからまで]/u;
    const jaViolations: string[] = [];
    (patternsData as unknown as readonly (readonly unknown[])[]).forEach((tuple, idx) => {
      const jaTpl = String(tuple[4] ?? "");
      if (jaParticleSpaceRe.test(jaTpl)) {
        jaViolations.push(`pat-${String(idx + 1).padStart(3, "0")}: ${jaTpl}`);
      }
    });
    expect(jaViolations).toEqual([]);

    expect(FR_CATALOG["段）"]).toBe("segments)");
    expect(ES_CATALOG["段）"]).toBe("segmentos)");
    expect(FR_CATALOG["标签"]).toBe("Étiquettes");
    expect(FR_CATALOG["标签（逗号分隔）"]).not.toMatch(/\bTags\b/u);
    expect(FR_CATALOG["已清空瑕疵标记"]).not.toMatch(/\bTags\b/u);
    expect(FR_CATALOG["主话题"]).not.toMatch(/\bTag\b/u);

    const descriptivePlaceholders = new Set(["雨夜斗笠", "老街茶馆"]);
    const pureHanLe4 = /^[\u4e00-\u9fff]{1,4}$/u;
    const tooLong: string[] = [];
    for (const [loc, dict] of [["fr", FR_CATALOG], ["es", ES_CATALOG]] as const) {
      for (const [key, val] of Object.entries(dict)) {
        if (!pureHanLe4.test(key) || descriptivePlaceholders.has(key)) continue;
        if (val.length > 22) {
          tooLong.push(`${loc}:${key} (${val.length}) => ${val}`);
        }
      }
    }
    expect(tooLong).toEqual([]);
  });

  it("U-216: standardizes '剪映' to Jianying across en/ja/fr/es catalogs and patterns, enforces mid-sentence lowercase nouns, and covers Stage 4 strings", () => {
    const capCutViolations: string[] = [];
    const missingJianying: string[] = [];
    for (const loc of ["en", "ja", "fr", "es"] as const) {
      const dict = LOCALE_CATALOGS[loc];
      for (const [key, val] of Object.entries(dict)) {
        if (/capcut/iu.test(val)) {
          capCutViolations.push(`${loc}:${key} => ${val}`);
        }
        if (key.includes("剪映") && !/\bJianying\b/u.test(val)) {
          missingJianying.push(`${loc}:${key} => ${val}`);
        }
      }
    }
    (patternsData as unknown as readonly (readonly unknown[])[]).forEach((tuple, idx) => {
      const source = String(tuple[0] ?? "");
      const joined = tuple.slice(3).map(String).join(" | ");
      if (/capcut/iu.test(joined)) {
        capCutViolations.push(`pat-${String(idx + 1).padStart(3, "0")}: ${joined}`);
      }
      if (source.includes("剪映")) {
        for (const [locIdx, loc] of [[3, "en"], [4, "ja"], [5, "fr"], [6, "es"]] as const) {
          const tpl = String(tuple[locIdx] ?? "");
          if (!/\bJianying\b/u.test(tpl)) {
            missingJianying.push(`pat-${String(idx + 1).padStart(3, "0")}[${loc}]: ${tpl}`);
          }
        }
      }
    });
    expect(capCutViolations).toEqual([]);
    expect(missingJianying).toEqual([]);
    expect(EN_CATALOG["剪映草稿"]).toBe("Jianying Draft");
    expect(EN_CATALOG["剪映后期剪辑清单"]).toBe("Jianying Post-Production Edit Checklist");

    // Mid-sentence ordinary-noun lowercase invariants in en.json
    expect(EN_CATALOG["通过修改 03_分镜与镜头/ 对应镜头的关键帧段落优化图片提示词，再组装刷新第 4 步发片总单。"]).toContain(
      "Refine image prompts by editing each shot's keyframe section",
    );
    expect(EN_CATALOG["通过修改 03_分镜与镜头/ 对应镜头的视频提示词段落优化运镜、动作与声画约束，再组装刷新第 5 步发片总单。"]).toContain(
      "each shot's video prompt section",
    );
    expect(EN_CATALOG["在 03_分镜与镜头/ 内容树中维护场、镜头组、镜头汇总与逐分镜的画面、关键帧和视频提示词。"]).toContain(
      "Maintain scenes, shot groups, shot summaries, and per-shot visual, keyframe, and video prompts",
    );
    expect(EN_CATALOG["对照暗房选片结果定位画面/动态偏差，回到 03_分镜与镜头/ 或 02_世界设定/ 精准修订提示词。"]).toContain(
      "to refine prompts accurately.",
    );
    expect(EN_CATALOG["当前正在查看/编辑此场内容，修改将直接影响对应分镜与设定。"]).toContain(
      "this scene. Changes will directly affect linked shots and world settings.",
    );
    expect(EN_CATALOG["磁盘暂未找到该场次（可能已被移除或尚未整理入内容树）。"]).toMatch(/^This scene was not found/u);
    expect(EN_CATALOG["磁盘暂未找到该镜头组（可能已被移除或尚未整理入内容树）。"]).toMatch(/^This shot group was not found/u);
    expect(EN_CATALOG["磁盘暂未找到该镜头（可能已被移除或尚未整理入内容树）。"]).toMatch(/^This shot was not found/u);
    expect(EN_CATALOG["参考文档不支持直接指派为定妆、关键帧或镜头视觉参考。"]).toContain(
      "as master look, keyframe, or shot visual references.",
    );
    expect(EN_CATALOG["核对全片步骤完成度、开放返修工单、未审改稿与锁定镜头状态，推进当前阻塞环节。"]).toContain(
      "open revision tickets, unreviewed proposals, and locked shot statuses",
    );

    // Stage 4 net-new keys synced across all 5 catalogs
    for (const key of ["当前已有多个大文件正在上传处理，请稍后再试。", "当前暂无未登记文件"]) {
      for (const loc of TARGET_LOCALES) {
        expect(LOCALE_CATALOGS[loc][key]?.trim().length, `${loc}:${key}`).toBeGreaterThan(0);
      }
    }
  });
});
