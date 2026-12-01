/*
 * Isolated-world content script on supported LLM chat sites.
 *
 * Intercepts Ctrl+C / Copy on selected, rendered chat text and puts ONLY text/plain
 * Markdown on the clipboard (no text/html), so Notion runs its Markdown importer and
 * turns $$…$$ into native equations.
 *
 * Also publishes the settings on <html data-llm2notion="…"> so the MAIN-world hook
 * (page-hook.js), which cannot read extension storage, can see them.
 */
(function () {
  "use strict";
  const N = globalThis.LLM2Notion;
  const DEFAULTS = { enabled: true, inlineDelimiter: "$$", patchCopyButtons: true };
  let settings = Object.assign({}, DEFAULTS);

  function publish() {
    if (document.documentElement) {
      document.documentElement.setAttribute("data-llm2notion", JSON.stringify(settings));
    }
  }

  browser.storage.local.get(DEFAULTS).then((s) => {
    settings = Object.assign({}, DEFAULTS, s);
    publish();
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    for (const [k, { newValue }] of Object.entries(changes)) settings[k] = newValue;
    publish();
  });
  publish();

  function isTextField(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA") return true;
    return el.tagName === "INPUT" && /^(text|search|url|)$/i.test(el.type || "");
  }

  let toastEl = null;
  function toast(message) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("data-llm2notion-skip", "");
      Object.assign(toastEl.style, {
        position: "fixed", right: "16px", bottom: "16px", zIndex: "2147483647", maxWidth: "340px",
        padding: "10px 14px", borderRadius: "8px", background: "#1f2328", color: "#fff",
        font: "13px/1.4 system-ui, sans-serif", boxShadow: "0 4px 16px rgba(0,0,0,.3)",
        transition: "opacity .2s", pointerEvents: "none",
      });
    }
    toastEl.textContent = "LLM → Notion: " + message;
    toastEl.style.opacity = "1";
    document.body.appendChild(toastEl);
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => {
      toastEl.style.opacity = "0";
      setTimeout(() => toastEl.remove(), 250);
    }, 6000);
  }

  function setPlain(e, text) {
    e.clipboardData.clearData();
    e.clipboardData.setData("text/plain", text);
    e.preventDefault();
  }

  window.addEventListener(
    "copy",
    (e) => {
      if (!settings.enabled || !e.clipboardData) return;
      const opts = { inlineDelimiter: settings.inlineDelimiter };
      const active = document.activeElement;

      // 1) Copy from a textarea/input — includes the hidden-textarea trick some sites use for
      //    their own Copy buttons. The text is already Markdown: just fix the math delimiters.
      if (isTextField(active)) {
        const { selectionStart: a, selectionEnd: b, value } = active;
        if (a == null || a === b) return;
        const text = value.slice(a, b);
        const fixed = N.normalizeMarkdownMath(text, Object.assign({ strictDollar: true }, opts));
        if (fixed !== text) {
          setPlain(e, fixed);
          e.stopImmediatePropagation();
        }
        return;
      }

      const sel = window.getSelection();
      const inEditor = active && active.isContentEditable;

      // 2) A selection of rendered chat content: convert the DOM to Markdown ourselves.
      if (sel && !sel.isCollapsed && !inEditor) {
        try {
          const stats = {};
          const md = N.selectionToMarkdown(sel, Object.assign({ stats }, opts));
          if (md) {
            setPlain(e, md);
            e.stopImmediatePropagation(); // keep the site from re-adding text/html
            if (stats.missingImages) {
              toast(
                stats.missingImages === 1
                  ? "1 image has no public link, so it can't be pasted as text. Right-click it → Copy Image and paste it into Notion separately."
                  : stats.missingImages + " images have no public link, so they can't be pasted as text. Copy them separately (right-click → Copy Image)."
              );
            }
          }
        } catch (err) {
          console.warn("[LLM → Notion] conversion failed, using default copy", err);
        }
        return;
      }

      // 3) Nothing selected: a site handler may be filling the clipboard itself (custom Copy
      //    button via execCommand). Run after every other listener and fix what it set.
      const after = (ev) => {
        if (ev !== e) return;
        const text = ev.clipboardData.getData("text/plain");
        if (!ev.defaultPrevented || !text) return;
        const fixed = N.normalizeMarkdownMath(text, Object.assign({ strictDollar: true }, opts));
        if (fixed !== text) setPlain(ev, fixed);
      };
      window.addEventListener("copy", after);
      setTimeout(() => window.removeEventListener("copy", after), 0);
    },
    true
  );
})();
