"use client";

import { DEFAULT_LOCALE } from "./config";
import { getPreferredLocale } from "./preference";

let translationMap = {};
let currentLocale = DEFAULT_LOCALE;
let reloadCallbacks = [];
const translationCache = new Map();
const translationLoads = new Map();
let observer = null;

// Load translation map once per locale
async function loadTranslations(locale) {
  if (locale === "en") {
    translationMap = {};
    return;
  }
  if (translationCache.has(locale)) {
    translationMap = translationCache.get(locale);
    return;
  }

  let pending = translationLoads.get(locale);
  if (!pending) {
    pending = fetch(`/i18n/literals/${locale}.json`)
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then((data) => {
        translationCache.set(locale, data);
        return data;
      })
      .finally(() => {
        translationLoads.delete(locale);
      });
    translationLoads.set(locale, pending);
  }

  try {
    translationMap = await pending;
  } catch (err) {
    console.error("Failed to load translations:", err);
    translationMap = {};
  }
}

// Attributes translated in place; text nodes alone miss tooltips, placeholders
// and accessible labels.
export const TRANSLATABLE_ATTRIBUTES = ["placeholder", "title", "aria-label", "alt"];

// Source values live on the element itself (a symbol prop React leaves alone),
// so a locale switch can restore them before translating again.
const ATTRIBUTE_STATE = Symbol("i18nAttributeOriginals");

// Translate text - exported for use in components
export function translate(text) {
  if (!text || typeof text !== "string") return text;
  const core = text.trim();
  if (!core) return text;
  if (currentLocale === "en") return text;
  const hit = translationMap[core];
  if (!hit) return text;
  const start = text.indexOf(core);
  return text.slice(0, start) + hit + text.slice(start + core.length);
}

// Translate one attribute, remembering its source value so locale switches and
// React re-renders stay idempotent.
function processAttribute(element, name) {
  if (!element || typeof element.hasAttribute !== "function" || !element.hasAttribute(name)) return;

  for (let el = element; el; el = el.parentElement) {
    if (el.hasAttribute && el.hasAttribute("data-i18n-skip")) return;
  }

  const current = element.getAttribute(name);
  if (!current || !current.trim()) return;

  const state = element[ATTRIBUTE_STATE] || (element[ATTRIBUTE_STATE] = {});

  const original = state[name];
  const isOurTranslation = original != null && current === translate(original);
  if (original == null || (current !== original && !isOurTranslation)) {
    state[name] = current;
  }

  const translated = translate(state[name]);
  if (translated !== current) element.setAttribute(name, translated);
}

// Put every translated attribute back to its source text before reloading.
function restoreAttributes() {
  const selector = TRANSLATABLE_ATTRIBUTES.map((attr) => `[${attr}]`).join(",");
  document.querySelectorAll(selector).forEach((el) => {
    const state = el[ATTRIBUTE_STATE];
    if (!state) return;
    TRANSLATABLE_ATTRIBUTES.forEach((attr) => {
      if (state[attr] != null) el.setAttribute(attr, state[attr]);
    });
  });
}

// Get current locale - exported for use in components
export function getCurrentLocale() {
  return currentLocale;
}

// Register callback for locale changes
export function onLocaleChange(callback) {
  reloadCallbacks.push(callback);
  return () => {
    reloadCallbacks = reloadCallbacks.filter(cb => cb !== callback);
  };
}

// Process text node
function processTextNode(node) {
  const current = node.nodeValue;
  if (!current || !current.trim()) return;

  // Skip if parent is script, style, code, or structural elements
  const parent = node.parentElement;
  if (!parent) return;

  // Skip if parent or any ancestor has data-i18n-skip attribute
  let element = parent;
  while (element) {
    if (element.hasAttribute && element.hasAttribute('data-i18n-skip')) {
      return;
    }
    element = element.parentElement;
  }

  // Icon font ligatures carry their glyph name as text; never translate those.
  if (parent.classList && parent.classList.contains("material-symbols-outlined")) return;

  const tagName = parent.tagName?.toLowerCase();

  // Skip elements that don't allow text nodes
  const skipTags = [
    "script", "style", "code", "pre",
    "colgroup", "table", "thead", "tbody", "tfoot", "tr",
    "select", "datalist", "optgroup"
  ];

  if (skipTags.includes(tagName)) return;

  // React reuses text nodes and rewrites their value on re-render (a
  // characterData mutation, no childList event). When the current value is
  // neither our last translation nor the recorded original, it is fresh
  // source text — re-capture it as the new original before translating.
  const isOurTranslation = node._translated != null && current === node._translated;
  const isSameAsOriginal = current === node._originalText;
  if (!isOurTranslation && !isSameAsOriginal) {
    node._originalText = current;
  }
  if (node._originalText == null) node._originalText = current;

  // Translate from the recorded original so locale switches stay idempotent
  const translated = translate(node._originalText);
  node._translated = translated;

  // Only update if different to avoid unnecessary DOM mutations
  if (translated !== node.nodeValue) {
    node.nodeValue = translated;
  }
}

// Process all text nodes in element
function processElement(element) {
  if (!element) return;
  
  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_TEXT,
    null,
    false
  );
  
  let node;
  const nodesToProcess = [];
  
  // Collect all nodes first to avoid live collection issues
  while ((node = walker.nextNode())) {
    nodesToProcess.push(node);
  }
  
  // Process collected nodes
  nodesToProcess.forEach(processTextNode);

  // Attributes on the root and every descendant
  TRANSLATABLE_ATTRIBUTES.forEach((attr) => processAttribute(element, attr));
  if (element.querySelectorAll) {
    const selector = TRANSLATABLE_ATTRIBUTES.map((attr) => `[${attr}]`).join(",");
    element.querySelectorAll(selector).forEach((el) => {
      TRANSLATABLE_ATTRIBUTES.forEach((attr) => processAttribute(el, attr));
    });
  }
}

function startObserver() {
  if (!observer) {
    // Watch for new nodes AND in-place text rewrites. React reuses text nodes on
    // re-render (only nodeValue changes → a characterData mutation with no
    // childList event), so observing childList alone leaves later-updated labels
    // untranslated.
    observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (mutation.type === "characterData") {
          processTextNode(mutation.target);
          return;
        }
        if (mutation.type === "attributes") {
          processAttribute(mutation.target, mutation.attributeName);
          return;
        }
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            processElement(node);
          } else if (node.nodeType === Node.TEXT_NODE) {
            processTextNode(node);
          }
        });
      });
    });
  }

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: TRANSLATABLE_ATTRIBUTES,
  });
}

function stopObserver() {
  if (observer) observer.disconnect();
}

// Initialize runtime i18n
export async function initRuntimeI18n() {
  if (typeof window === "undefined") return;

  currentLocale = getPreferredLocale();
  await loadTranslations(currentLocale);
  reloadCallbacks.forEach(callback => callback());
  if (currentLocale === "en") return;

  processElement(document.body);
  startObserver();
}

// Reload translations when locale changes
export async function reloadTranslations() {
  currentLocale = getPreferredLocale();
  await loadTranslations(currentLocale);

  // Notify all registered callbacks
  reloadCallbacks.forEach(callback => callback());

  // Restore attributes to their source text, then translate from scratch
  stopObserver();
  restoreAttributes();
  processElement(document.body);
  if (currentLocale !== "en") startObserver();
}
