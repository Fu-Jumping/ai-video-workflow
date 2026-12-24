import { useLayoutEffect, useRef, type ReactNode } from "react";

import { translateUiText } from "../../shared/i18n/engine.js";
import { useLocale } from "../lib/i18n.js";

const TRANSLATABLE_ATTRS = ["placeholder", "title", "aria-label", "data-tip", "alt"] as const;
const CJK_RE = /[\u4e00-\u9fff]/u;

const SKIP_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "CODE", "PRE"]);
const SKIP_ATTR_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "CODE", "PRE"]);

function hasSkippedAncestor(el: Element | null, tagSet: ReadonlySet<string>): boolean {
  let cur: Element | null = el;
  while (cur !== null) {
    if (tagSet.has(cur.tagName)) return true;
    if (cur.getAttribute("data-i18n-skip") === "true") return true;
    const ce = cur.getAttribute("contenteditable")?.toLowerCase();
    if (ce === "" || ce === "true" || ce === "plaintext-only") return true;
    if (cur.classList.contains("markdown-view")) return true;
    cur = cur.parentElement;
  }
  return false;
}

function isSkippedTextNode(parent: Element | null): boolean {
  return hasSkippedAncestor(parent, SKIP_TEXT_TAGS);
}

function isSkippedAttrElement(el: Element | null): boolean {
  return hasSkippedAncestor(el, SKIP_ATTR_TAGS);
}

/**
 * Multilingual DOM localization bridge for CraneFilm Desktop (zh-CN / en / ja / fr / es).
 * - Zero overhead in Simplified Chinese ("zh-CN") mode; restores original strings cleanly on switch back.
 * - Restores canonical Chinese sources before re-translating on ANY locale switch (e.g. en -> ja -> fr -> es),
 *   preventing stale cross-locale remnants.
 * - Strictly preserves user-authored scripts, textarea content, code blocks, markdown views, and
 *   [data-i18n-skip="true"] nodes (such as native language autonyms).
 */
export function LocaleBridge({ children }: { children: ReactNode }) {
  const locale = useLocale();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const originalTextsRef = useRef(new WeakMap<Text, { raw: string; translated: string; locale: string }>());
  const originalAttrsRef = useRef(
    new WeakMap<Element, Map<string, { raw: string; translated: string; locale: string }>>(),
  );

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const origTexts = originalTextsRef.current;
    const origAttrs = originalAttrsRef.current;

    const restoreElement = (el: Element): void => {
      const attrMap = origAttrs.get(el);
      if (attrMap) {
        for (const [attr, entry] of attrMap.entries()) {
          if (el.getAttribute(attr) === entry.translated) {
            el.setAttribute(attr, entry.raw);
          }
        }
        origAttrs.delete(el);
      }
    };

    const restoreTree = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        const textNode = node as Text;
        const entry = origTexts.get(textNode);
        if (entry && textNode.nodeValue === entry.translated) {
          textNode.nodeValue = entry.raw;
        }
        origTexts.delete(textNode);
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        restoreElement(node as Element);
      }
      for (let child = node.firstChild; child !== null; child = child.nextSibling) {
        restoreTree(child);
      }
    };

    // Always restore canonical source text first so switching directly between
    // two non-Chinese locales (e.g. en -> ja -> fr -> es) starts from clean Chinese source strings.
    restoreTree(root);

    if (locale === "zh-CN") {
      return;
    }

    const translateTextNode = (textNode: Text): void => {
      const parent = textNode.parentElement;
      if (isSkippedTextNode(parent)) return;
      const value = textNode.nodeValue;
      if (!value || !CJK_RE.test(value)) return;
      const existing = origTexts.get(textNode);
      if (existing && existing.locale === locale && existing.translated === value) return;
      const rawSource = existing && existing.translated === value ? existing.raw : value;
      let precedingCount: number | undefined;
      const prevText = textNode.previousSibling?.textContent?.trim();
      if (prevText && /^\d+$/u.test(prevText)) {
        precedingCount = Number(prevText);
      }
      const translated = translateUiText(rawSource, locale, precedingCount);
      if (translated !== rawSource) {
        origTexts.set(textNode, { raw: rawSource, translated, locale });
        textNode.nodeValue = translated;
      }
    };

    const translateElementAttrs = (el: Element): void => {
      if (isSkippedAttrElement(el)) return;
      for (const attr of TRANSLATABLE_ATTRS) {
        const value = el.getAttribute(attr);
        if (!value || !CJK_RE.test(value)) continue;
        let attrMap = origAttrs.get(el);
        const existing = attrMap?.get(attr);
        if (existing && existing.locale === locale && existing.translated === value) continue;
        const rawSource = existing && existing.translated === value ? existing.raw : value;
        const translated = translateUiText(rawSource, locale);
        if (translated !== rawSource) {
          if (!attrMap) {
            attrMap = new Map();
            origAttrs.set(el, attrMap);
          }
          attrMap.set(attr, { raw: rawSource, translated, locale });
          el.setAttribute(attr, translated);
        }
      }
    };

    const translateTree = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        translateTextNode(node as Text);
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as Element;
        if (isSkippedAttrElement(el)) return;
        translateElementAttrs(el);
        if (isSkippedTextNode(el)) return;
      }
      for (let child = node.firstChild; child !== null; child = child.nextSibling) {
        translateTree(child);
      }
    };

    let applying = false;
    const runSafely = (fn: () => void): void => {
      if (applying) return;
      applying = true;
      try {
        fn();
      } finally {
        applying = false;
      }
    };

    runSafely(() => translateTree(root));

    if (typeof MutationObserver === "undefined") {
      return;
    }
    const refreshAdjacentSuffix = (node: Node | null): void => {
      if (!node || node.nodeType !== Node.TEXT_NODE) return;
      const sibling = node as Text;
      if (isSkippedTextNode(sibling.parentElement)) return;
      const entry = origTexts.get(sibling);
      if (entry && /^\s+/u.test(entry.raw) && sibling.nodeValue === entry.translated) {
        sibling.nodeValue = entry.raw;
        origTexts.delete(sibling);
      }
      translateTextNode(sibling);
    };

    const observer = new MutationObserver((records) => {
      runSafely(() => {
        for (const rec of records) {
          if (rec.type === "characterData" && rec.target.nodeType === Node.TEXT_NODE) {
            const target = rec.target as Text;
            translateTextNode(target);
            if (!isSkippedTextNode(target.parentElement)) {
              refreshAdjacentSuffix(target.nextSibling);
              if (!target.nextSibling && target.parentElement && target.parentElement !== root) {
                refreshAdjacentSuffix(target.parentElement.nextSibling);
              }
            }
          } else if (rec.type === "attributes" && rec.target.nodeType === Node.ELEMENT_NODE) {
            translateElementAttrs(rec.target as Element);
          } else if (rec.type === "childList") {
            for (const added of rec.addedNodes) {
              translateTree(added);
              refreshAdjacentSuffix(added.nextSibling);
            }
            if (rec.removedNodes.length > 0) {
              refreshAdjacentSuffix(rec.nextSibling);
            }
          }
        }
      });
    });

    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...TRANSLATABLE_ATTRS],
    });

    return () => {
      observer.disconnect();
    };
  }, [locale]);

  return (
    <div ref={rootRef} className="contents" data-locale-root={locale}>
      {children}
    </div>
  );
}
