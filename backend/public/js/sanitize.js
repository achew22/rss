import DOMPurify from "./vendor/purify.es.mjs";

// Feed HTML is untrusted. Everything rendered from it goes through this
// module; nothing else in the app turns a string into markup.
const CONFIG = {
  USE_PROFILES: { html: true }, // no SVG or MathML
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option", "dialog", "nav"],
  FORBID_ATTR: ["style", "class", "id", "name", "srcset"],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i,
  ALLOW_DATA_ATTR: false,
  RETURN_DOM_FRAGMENT: true,
};

let baseUrl = null;

// Relative URLs are resolved against the article's URL before the sanitizer
// checks them, since it keeps only absolute http(s) and mailto URLs.
DOMPurify.addHook("uponSanitizeAttribute", (_node, data) => {
  if (data.attrName !== "href" && data.attrName !== "src") return;
  try {
    data.attrValue = new URL(data.attrValue, baseUrl ?? undefined).href;
  } catch {
    data.keepAttr = false;
  }
});

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeName === "A" && node.hasAttribute("href")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
  if (node.nodeName === "IMG") {
    node.setAttribute("loading", "lazy");
    node.setAttribute("referrerpolicy", "no-referrer");
    node.removeAttribute("width");
    node.removeAttribute("height");
  }
});

/** Sanitizes article HTML and returns a DocumentFragment ready to insert. */
export function sanitizeArticleHtml(html, articleUrl) {
  baseUrl = articleUrl || null;
  try {
    return DOMPurify.sanitize(html ?? "", CONFIG);
  } finally {
    baseUrl = null;
  }
}
