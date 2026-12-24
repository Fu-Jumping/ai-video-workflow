import { useLayoutEffect, useRef, type ReactNode } from "react";

import { useLocale } from "../lib/i18n.js";
import { translateUiTextToEn } from "../lib/i18n-catalog-en.js";

const TRANSLATABLE_ATTRS = ["placeholder", "title", "aria-label", "data-tip", "alt"] as const;
const CJK_RE = /[\u4e00-\u9fff]/u;

const SKIP_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "CODE", "PRE"]);
const SKIP_ATTR_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "CODE", "PRE"]);

function hasSkippedAncestor(el: Element | null, tagSet: ReadonlySet<string>): boolean {
  let cur: Element | null = el;
  while (cur !== null) {
    if (tagSet.has(cur.tagName)) return true;
    if (cur.getAttribute("data-i18n-skip") === "true") return true;
    if (cur.getAttribute("contenteditable") === "true") return true;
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
 * Bilingual DOM localization bridge for deep workspace views.
 * - Zero overhead in Simplified Chinese ("zh-CN") mode; restores original strings cleanly on switch back.
 * - In English ("en") mode, synchronously translates UI chrome text nodes and accessible attributes
 *   before browser paint while strictly preserving user-authored project scripts, inputs, and code blocks.
 */
export function LocaleBridge({ children }: { children: ReactNode }) {
  const locale = useLocale();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const originalTextsRef = useRef(new WeakMap<Text, { raw: string; translated: string }>());
  const originalAttrsRef = useRef(new WeakMap<Element, Map<string, { raw: string; translated: string }>>());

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

    if (locale === "zh-CN") {
      restoreTree(root);
      return;
    }

    const translateTextNode = (textNode: Text): void => {
      const parent = textNode.parentElement;
      if (isSkippedTextNode(parent)) return;
      const value = textNode.nodeValue;
      if (!value || !CJK_RE.test(value)) return;
      const existing = origTexts.get(textNode);
      if (existing && existing.translated === value) return;
      const translated = translateUiTextToEn(value);
      if (translated !== value) {
        origTexts.set(textNode, { raw: value, translated });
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
        if (existing && existing.translated === value) continue;
        const translated = translateUiTextToEn(value);
        if (translated !== value) {
          if (!attrMap) {
            attrMap = new Map();
            origAttrs.set(el, attrMap);
          }
          attrMap.set(attr, { raw: value, translated });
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
    const observer = new MutationObserver((records) => {
      runSafely(() => {
        for (const rec of records) {
          if (rec.type === "characterData" && rec.target.nodeType === Node.TEXT_NODE) {
            translateTextNode(rec.target as Text);
          } else if (rec.type === "attributes" && rec.target.nodeType === Node.ELEMENT_NODE) {
            translateElementAttrs(rec.target as Element);
          } else if (rec.type === "childList") {
            for (const added of rec.addedNodes) {
              translateTree(added);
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
