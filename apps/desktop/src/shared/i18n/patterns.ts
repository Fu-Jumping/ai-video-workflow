// Shared structured dynamic sentence pattern rules for CraneFilm Desktop.
// Single regex parser per pattern; all 5 target locales (zh-TW, en, ja, fr, es) supply native word-order & ICU plural templates.
import type { SharedPatternRule } from "./catalogs/types.js";
import type { TargetLocale } from "./locales.js";
import patternsData from "./patterns-data.json" with { type: "json" };

type CompactPatternTuple = readonly [
  source: string,
  argIndices: readonly number[],
  zhTW: string,
  en: string,
  ja: string,
  fr: string,
  es: string,
];

const CORE_HANDCRAFTED_RULES: readonly SharedPatternRule[] = [
  {
    id: "core-errors-warnings-stale",
    pattern: /^错误\s+(\d+)\s*·\s*提醒\s+(\d+)\s*·\s*过期\s+(\d+)$/u,
    params: (m) => ({ e: Number(m[1]), w: Number(m[2]), s: Number(m[3]) }),
    templates: {
      "zh-TW": "錯誤 {e} · 提醒 {w} · 過期 {s}",
      en: "Errors {e} · Warnings {w} · Stale {s}",
      ja: "エラー {e} · 警告 {w} · 要同期 {s}",
      fr: "Erreurs {e} · Avertissements {w} · Obsolètes {s}",
      es: "Errores {e} · Avisos {w} · Desactualizados {s}",
    },
  },
  {
    id: "core-shot-duration-progress",
    pattern: /^镜头时长\s*([\d.]+)\s*\/\s*([\d.]+)\s*秒(?:（(\d+)\s*段未填）)?$/u,
    params: (m) => ({ cur: m[1]!, lim: m[2]!, miss: m[3] ? Number(m[3]) : -1 }),
    templates: {
      "zh-TW": "鏡頭時長 {cur} / {lim} 秒{miss, plural, =-1 {} other {（尚有 {miss} 段未填）}}",
      en: "Duration {cur} / {lim}s{miss, plural, =-1 {} one { (# missing)} other { (# missing)}}",
      ja: "カット尺 {cur} / {lim}秒{miss, plural, =-1 {} other {（未入力 {miss}件）}}",
      fr: "Durée {cur} / {lim} s{miss, plural, =-1 {} one { (# manquant)} other { (# manquants)}}",
      es: "Duración {cur} / {lim} s{miss, plural, =-1 {} one { (# sin completar)} other { (# sin completar)}}",
    },
  },
  {
    id: "core-next-step-advice",
    pattern: /^(.+)（下一步：(.+)）$/u,
    params: (m, tr) => ({ head: tr(m[1]!), advice: tr(m[2]!) }),
    templates: {
      "zh-TW": "{head}（下一步：{advice}）",
      en: "{head} (Next: {advice})",
      ja: "{head}（次の手順：{advice}）",
      fr: "{head} (Étape suivante : {advice})",
      es: "{head} (Siguiente paso: {advice})",
    },
  },
  {
    id: "core-keyframes-approved-ratio",
    pattern: /^(\d+)\s*\/\s*(\d+)\s*关键帧已审$/u,
    params: (m) => ({ a: Number(m[1]), b: Number(m[2]) }),
    templates: {
      "zh-TW": "{a} / {b} 張關鍵影格已審核",
      en: "{a}/{b} keyframes approved",
      ja: "キーフレーム承認済み {a}/{b}",
      fr: "{a}/{b} images clés approuvées",
      es: "{a}/{b} fotogramas clave aprobados",
    },
  },
  {
    id: "core-videos-generated-ratio",
    pattern: /^(\d+)\s*\/\s*(\d+)\s*视频已生成$/u,
    params: (m) => ({ a: Number(m[1]), b: Number(m[2]) }),
    templates: {
      "zh-TW": "{a} / {b} 段影片已產生",
      en: "{a}/{b} videos generated",
      ja: "動画生成済み {a}/{b}",
      fr: "{a}/{b} vidéos générées",
      es: "{a}/{b} videos generados",
    },
  },
  {
    id: "core-step-n-with-rest",
    pattern: /^第\s*(\d+)\s*步\s*[·•]\s*(.+)$/u,
    params: (m, tr) => ({ n: m[1]!, rest: tr(m[2]!) }),
    templates: {
      "zh-TW": "第 {n} 步 · {rest}",
      en: "Step {n} · {rest}",
      ja: "ステップ {n} · {rest}",
      fr: "Étape {n} · {rest}",
      es: "Paso {n} · {rest}",
    },
  },
  {
    id: "core-candidates-waiting-review",
    pattern: /^(\d+)\s*张候选图等你看$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "{n} 張候選圖片等待檢視",
      en: "{n, plural, one {# candidate image awaiting review} other {# candidate images awaiting review}}",
      ja: "候補画像 {n}枚が確認待ちです",
      fr: "{n, plural, one {# image candidate à examiner} other {# images candidates à examiner}}",
      es: "{n, plural, one {# imagen candidata por revisar} other {# imágenes candidatas por revisar}}",
    },
  },
  {
    id: "core-step-n",
    pattern: /^第\s*(\d+)\s*步$/u,
    params: (m) => ({ n: m[1]! }),
    templates: {
      "zh-TW": "第 {n} 步",
      en: "Step {n}",
      ja: "ステップ {n}",
      fr: "Étape {n}",
      es: "Paso {n}",
    },
  },
];

// Strict UI chrome noun allowlist for fallback action prefixes so user-authored titles
// (e.g. "新建茶馆分镜", "新建雨夜茶馆") are never machine-translated.
const FALLBACK_UI_ACTION_NOUNS =
  "项目|设定|角色|场景|道具|风格|角度|状态|镜头|分镜|场次|镜头组|文档|文稿|目录|文件|画布|草稿|批次|任务|弹窗|窗口|面板|预览|视图|标签|标签页|分组|素材|片段|音轨|字幕|封面|导出|提案|批注|工单|评论|版本|快照|模板|规则|配置|凭据|扩展|放大|故事内核|剧本段落|分镜原文|图片提示词|自定义目录|自定义";

const FALLBACK_COUNT_RULES: readonly SharedPatternRule[] = [
  {
    id: "fallback-max-shot-seconds",
    pattern: /^(?:·\s*)?单镜上限\s*(\d+(?:\.\d+)?)s$/u,
    params: (m) => ({ s: m[1]!, dot: m[0]!.startsWith("·") ? "· " : "" }),
    templates: {
      "zh-TW": "{dot}單鏡上限 {s} 秒",
      en: "{dot}Max {s}s",
      ja: "{dot}1カット上限 {s}秒",
      fr: "{dot}Max {s} s",
      es: "{dot}Máx. {s} s",
    },
  },
  {
    id: "fallback-scene-n",
    pattern: /^第\s*(\d+[a-zA-Z]*)\s*场$/u,
    params: (m) => ({ n: m[1]! }),
    templates: { "zh-TW": "第 {n} 場", en: "Scene {n}", ja: "シーン {n}", fr: "Scène {n}", es: "Escena {n}" },
  },
  {
    id: "fallback-group-n",
    pattern: /^第\s*(\d+[a-zA-Z]*)\s*组$/u,
    params: (m) => ({ n: m[1]! }),
    templates: { "zh-TW": "第 {n} 組", en: "Group {n}", ja: "グループ {n}", fr: "Groupe {n}", es: "Grupo {n}" },
  },
  {
    id: "fallback-shot-n",
    pattern: /^第\s*(\d+[a-zA-Z]*)\s*镜$/u,
    params: (m) => ({ n: m[1]! }),
    templates: { "zh-TW": "第 {n} 鏡", en: "Shot {n}", ja: "カット {n}", fr: "Plan {n}", es: "Plano {n}" },
  },
  {
    id: "fallback-shot-key",
    pattern: /^镜头-(\d+[a-zA-Z]*)$/u,
    params: (m) => ({ n: m[1]! }),
    templates: { "zh-TW": "鏡頭-{n}", en: "Shot-{n}", ja: "カット-{n}", fr: "Plan-{n}", es: "Plano-{n}" },
  },
  {
    id: "fallback-scene-key",
    pattern: /^场-(\d+[a-zA-Z]*)$/u,
    params: (m) => ({ n: m[1]! }),
    templates: { "zh-TW": "場-{n}", en: "Scene-{n}", ja: "シーン-{n}", fr: "Scène-{n}", es: "Escena-{n}" },
  },
  {
    id: "fallback-count-scenes",
    pattern: /^(\d+(?:\.\d+)?)\s*场$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "{n} 場",
      en: "{n, plural, one {# scene} other {# scenes}}",
      ja: "{n}シーン",
      fr: "{n, plural, one {# scène} other {# scènes}}",
      es: "{n, plural, one {# escena} other {# escenas}}",
    },
  },
  {
    id: "fallback-count-shots",
    pattern: /^(\d+(?:\.\d+)?)\s*(?:镜|镜头)$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "{n} 個鏡頭",
      en: "{n, plural, one {# shot} other {# shots}}",
      ja: "{n}カット",
      fr: "{n, plural, one {# plan} other {# plans}}",
      es: "{n, plural, one {# plano} other {# planos}}",
    },
  },
  {
    id: "fallback-count-beats",
    pattern: /^(\d+(?:\.\d+)?)\s*段$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "{n} 段",
      en: "{n, plural, one {# beat} other {# beats}}",
      ja: "{n}パート",
      fr: "{n, plural, one {# segment} other {# segments}}",
      es: "{n, plural, one {# segmento} other {# segmentos}}",
    },
  },
  {
    id: "fallback-count-images",
    pattern: /^(\d+(?:\.\d+)?)\s*张$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "{n} 張",
      en: "{n, plural, one {# image} other {# images}}",
      ja: "{n}枚",
      fr: "{n, plural, one {# image} other {# images}}",
      es: "{n, plural, one {# imagen} other {# imágenes}}",
    },
  },
  {
    id: "fallback-count-items",
    pattern: /^(\d+(?:\.\d+)?)\s*项$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "{n} 項",
      en: "{n, plural, one {# item} other {# items}}",
      ja: "{n}件",
      fr: "{n, plural, one {# élément} other {# éléments}}",
      es: "{n, plural, one {# elemento} other {# elementos}}",
    },
  },
  {
    id: "fallback-count-units",
    pattern: /^(\d+(?:\.\d+)?)\s*个$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "{n} 個",
      en: "{n, plural, one {# item} other {# items}}",
      ja: "{n}件",
      fr: "{n, plural, one {# élément} other {# éléments}}",
      es: "{n, plural, one {# elemento} other {# elementos}}",
    },
  },
  {
    id: "fallback-count-entries",
    pattern: /^(\d+(?:\.\d+)?)\s*条$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "{n} 則",
      en: "{n, plural, one {# item} other {# items}}",
      ja: "{n}件",
      fr: "{n, plural, one {# élément} other {# éléments}}",
      es: "{n, plural, one {# elemento} other {# elementos}}",
    },
  },
  {
    id: "fallback-count-ratio-shots",
    pattern: /^(\d+)\s*\/\s*(\d+)\s*镜$/u,
    params: (m) => ({ a: m[1]!, b: m[2]! }),
    templates: { "zh-TW": "{a} / {b} 鏡", en: "{a} / {b} shots", ja: "{a} / {b} カット", fr: "{a} / {b} plans", es: "{a} / {b} planos" },
  },
  {
    id: "fallback-total-items",
    pattern: /^共\s*(\d+)\s*(?:项|个)$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: { "zh-TW": "共 {n} 項", en: "{n} total", ja: "計 {n}件", fr: "{n} au total", es: "{n} en total" },
  },
  {
    id: "fallback-total-shots",
    pattern: /^共\s*(\d+)\s*镜$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "共 {n} 個鏡頭",
      en: "{n, plural, one {# shot} other {# shots}}",
      ja: "計 {n}カット",
      fr: "{n, plural, one {# plan} other {# plans}}",
      es: "{n, plural, one {# plano} other {# planos}}",
    },
  },
  {
    id: "fallback-total-scenes",
    pattern: /^共\s*(\d+)\s*场$/u,
    params: (m) => ({ n: Number(m[1]) }),
    templates: {
      "zh-TW": "共 {n} 場",
      en: "{n, plural, one {# scene} other {# scenes}}",
      ja: "計 {n}シーン",
      fr: "{n, plural, one {# scène} other {# scènes}}",
      es: "{n, plural, one {# escena} other {# escenas}}",
    },
  },
  {
    id: "fallback-new-prefix",
    pattern: new RegExp(`^新建(${FALLBACK_UI_ACTION_NOUNS})$`, "u"),
    params: (m, tr) => ({ what: tr(m[1]!) }),
    templates: { "zh-TW": "新增{what}", en: "New {what}", ja: "新規{what}", fr: "Nouveau : {what}", es: "Nuevo: {what}" },
  },
  {
    id: "fallback-close-prefix",
    pattern: new RegExp(`^关闭(${FALLBACK_UI_ACTION_NOUNS})$`, "u"),
    params: (m, tr) => ({ what: tr(m[1]!) }),
    templates: { "zh-TW": "關閉{what}", en: "Close {what}", ja: "{what}を閉じる", fr: "Fermer {what}", es: "Cerrar {what}" },
  },
  {
    id: "fallback-delete-prefix",
    pattern: new RegExp(`^删除(${FALLBACK_UI_ACTION_NOUNS})$`, "u"),
    params: (m, tr) => ({ what: tr(m[1]!) }),
    templates: { "zh-TW": "刪除{what}", en: "Delete {what}", ja: "{what}を削除", fr: "Supprimer {what}", es: "Eliminar {what}" },
  },
];

export function normalizePatternOutput(
  formatted: string,
  hasEmptyCapture = false,
  locale?: TargetLocale,
): string {
  let out = formatted
    .replace(/ {2,}/gu, " ")
    .replace(/ ([.,）)])/gu, "$1")
    .replace(/([（(]) /gu, "$1");
  if (hasEmptyCapture && locale !== "fr") {
    out = out.replace(/ ([;!?])/gu, "$1");
  }
  return out.trim();
}

function compileTuple(tuple: CompactPatternTuple, idx: number): SharedPatternRule {
  const [source, argIndices, zhTW, en, ja, fr, es] = tuple;
  return {
    id: `pat-${String(idx + 1).padStart(3, "0")}`,
    pattern: new RegExp(source, "u"),
    params: (match, translate) => {
      const out: Record<string, string | number> = {};
      for (let i = 0; i < argIndices.length; i += 1) {
        const rawVal = match[i + 1] ?? "";
        const translated = translate(rawVal);
        const key = String(argIndices[i]!);
        out[key] = translated;
      }
      return out;
    },
    templates: { "zh-TW": zhTW, en, ja, fr, es },
  };
}

export const SHARED_PATTERN_RULES: readonly SharedPatternRule[] = [
  ...CORE_HANDCRAFTED_RULES,
  ...(patternsData as unknown as readonly CompactPatternTuple[]).map(compileTuple),
  ...FALLBACK_COUNT_RULES,
];
