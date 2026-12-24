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
import { SHARED_PATTERN_RULES } from "../src/shared/i18n/patterns.js";

const CJK_RE = /[\u4e00-\u9fff]/u;
const ALLOWED_CJK_LITERALS =
  /简体中文|繁體中文|日本語|00_研究总览\.md|01_资料索引\.md|02_摘录卡片\.md|03_主题归纳\.md|04_创作简报\.md|0[0-7]_[概念策划世界设定分镜与镜头关键帧生成视频生成成片制作导出发布物料前期研究]+|文档\/|导出\/|待返修批注\.md/gu;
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
          expr.endsWith(".replace") ||
          expr.endsWith(".match")) &&
        cur.arguments.some((a) => a === node || (a.pos <= node.pos && node.end <= a.end))
      ) {
        return false;
      }
    }
    if (
      ts.isBinaryExpression(cur) &&
      (cur.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        cur.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
    ) {
      return false;
    }
    if (ts.isCaseClause(cur)) return false;
    cur = cur.parent;
  }
  return true;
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

  it("AST dynamic template zero-leak gate: all UI template literals translate cleanly across zh-TW / en / ja / fr / es", () => {
    const files = walkSourceFiles(UI_ROOT).filter(
      (f) =>
        !f.endsWith("i18n-catalog-en.ts") &&
        !f.endsWith("i18n.ts") &&
        !f.endsWith("demo.ts"),
    );

    const templates = new Map<string, string>();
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
              if (!templates.has(skeleton)) templates.set(skeleton, rel);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    const leaks: string[] = [];
    for (const [skeleton, rel] of templates.entries()) {
      const sample = skeleton.replace(/\{(\d+)\}/gu, (_, n: string) => (n === "0" ? "3" : n === "1" ? "5" : `V${n}`));
      for (const loc of TARGET_LOCALES) {
        const out = translateUiText(sample, loc);
        const stripped = out.replace(ALLOWED_CJK_LITERALS, "");
        if ((loc === "en" || loc === "fr" || loc === "es") && CJK_RE.test(stripped)) {
          leaks.push(`[${loc}] ${skeleton} (${rel}) -> ${out}`);
        } else if ((loc === "ja" || loc === "zh-TW") && SIMP_ONLY_RE.test(stripped)) {
          leaks.push(`[${loc}] ${skeleton} (${rel}) -> ${out}`);
        }
      }
    }

    expect(leaks).toEqual([]);
  });

  it("AST service user-facing messages zero-leak gate: user-facing service static & template messages translate across zh-TW / en / ja / fr / es", () => {
    const SERVICE_ROOT = path.join(DESKTOP_ROOT, "src", "service");
    const USER_FACING_PROPS = new Set([
      "message", "title", "label", "summary", "note", "detail", "reason",
      "warning", "advice", "hint", "description", "statusLabel", "nextStep",
      "actionLabel", "groupLabel", "categoryLabel", "stageLabel", "badge",
    ]);
    const files = walkSourceFiles(SERVICE_ROOT);
    const statics = new Set<string>();
    const templates = new Map<string, string>();

    for (const file of files) {
      const code = fs.readFileSync(file, "utf8");
      const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const rel = path.relative(DESKTOP_ROOT, file).replace(/\\/gu, "/");
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && USER_FACING_PROPS.has(node.name.text)) {
          const init = node.initializer;
          if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
            const t = init.text.trim();
            if (t && CJK_RE.test(t) && !NON_UI_DATA_RE.test(t)) statics.add(t);
          } else if (ts.isTemplateExpression(init)) {
            const raw = init.getText(sf);
            if (CJK_RE.test(raw)) {
              let skeleton = init.head.text;
              init.templateSpans.forEach((span, idx) => {
                skeleton += `{${idx}}${span.literal.text}`;
              });
              skeleton = skeleton.trim();
              if (skeleton && !NON_UI_DATA_RE.test(skeleton) && CJK_RE.test(skeleton.replace(/\{\d+\}/gu, ""))) {
                if (!templates.has(skeleton)) templates.set(skeleton, rel);
              }
            }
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
          if ((!inCatalog && out === text) || SIMP_ONLY_RE.test(stripped)) leaks.push(`[${loc}:svc-static] ${text} -> ${out}`);
        } else if (out === text || CJK_RE.test(stripped)) {
          leaks.push(`[${loc}:svc-static] ${text} -> ${out}`);
        }
      }
    }
    for (const [skeleton, rel] of templates.entries()) {
      const sample = skeleton.replace(/\{(\d+)\}/gu, (_, n: string) => (n === "0" ? "3" : n === "1" ? "5" : `V${n}`));
      for (const loc of TARGET_LOCALES) {
        const out = translateUiText(sample, loc);
        const stripped = out.replace(ALLOWED_CJK_LITERALS, "");
        if ((loc === "en" || loc === "fr" || loc === "es") && CJK_RE.test(stripped)) {
          leaks.push(`[${loc}:svc-tmpl] ${skeleton} (${rel}) -> ${out}`);
        } else if ((loc === "ja" || loc === "zh-TW") && SIMP_ONLY_RE.test(stripped)) {
          leaks.push(`[${loc}:svc-tmpl] ${skeleton} (${rel}) -> ${out}`);
        }
      }
    }

    expect(leaks).toEqual([]);
  });
});
