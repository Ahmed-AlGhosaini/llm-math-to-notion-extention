/*
 * MAIN-world script on supported LLM chat sites.
 *
 * The sites' own "Copy" buttons call navigator.clipboard.writeText()/write() with their
 * Markdown source, which often uses \( \) / \[ \] or multi-line $$ blocks that Notion does
 * not recognise. We wrap those two methods and fix the math delimiters on the way through.
 * For write(), only a text/plain item is kept, so Notion pastes the Markdown, not the HTML.
 */
(function () {
  "use strict";
  const N = globalThis.LLM2Notion;
  if (!N || !window.Clipboard || window.__llm2notionHooked) return;
  window.__llm2notionHooked = true;

  function settings() {
    try {
      return JSON.parse(document.documentElement.getAttribute("data-llm2notion") || "{}");
    } catch {
      return {};
    }
  }
  function active(s) {
    return s.enabled !== false && s.patchCopyButtons !== false;
  }
  function fix(text, s) {
    return N.normalizeMarkdownMath(text, { inlineDelimiter: s.inlineDelimiter || "$$", strictDollar: true });
  }

  const proto = Clipboard.prototype;
  const origWriteText = proto.writeText;
  const origWrite = proto.write;

  if (origWriteText) {
    proto.writeText = function (text) {
      const s = settings();
      if (active(s) && typeof text === "string") {
        try {
          text = fix(text, s);
        } catch (e) {
          console.warn("[LLM → Notion]", e);
        }
      }
      return origWriteText.call(this, text);
    };
  }

  if (origWrite && window.ClipboardItem) {
    proto.write = function (items) {
      const s = settings();
      try {
        if (active(s) && Array.isArray(items) && items.length === 1) {
          const item = items[0];
          const types = item.types || [];
          let plain = null;
          if (types.includes("text/plain")) {
            plain = item
              .getType("text/plain")
              .then((b) => b.text())
              .then((t) => fix(t, s));
          } else if (types.includes("text/html")) {
            plain = item
              .getType("text/html")
              .then((b) => b.text())
              .then((h) => N.htmlToMarkdown(h, { inlineDelimiter: s.inlineDelimiter || "$$" }));
          }
          if (plain) {
            // Call write() synchronously with a promised blob so user activation is kept.
            const blob = plain.then((t) => new Blob([t], { type: "text/plain" }));
            return origWrite.call(this, [new ClipboardItem({ "text/plain": blob })]);
          }
        }
      } catch (e) {
        console.warn("[LLM → Notion]", e);
      }
      return origWrite.call(this, items);
    };
  }
})();
