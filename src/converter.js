/*
 * LLM → Notion converter core.
 *
 * Two jobs:
 *  1. htmlToMarkdown(): turn rendered chat HTML (KaTeX / MathJax / Gemini data-math, lists,
 *     code, tables …) into plain Markdown, with math emitted the way Notion's paste
 *     handler recognises it:  inline  → $$tex$$  inside the sentence
 *                             display → $$tex$$  alone on its own line, on ONE line
 *  2. normalizeMarkdownMath(): fix Markdown text that already exists (e.g. produced by a
 *     site's own "Copy" button) — \( \), \[ \], $…$ and multi-line $$ blocks are rewritten
 *     to the Notion-friendly forms above. Code blocks and inline code are never touched.
 *
 * Loaded into the page's isolated world, the MAIN world, the popup and injected on demand,
 * so it must stay dependency-free and only rely on standard DOM APIs.
 */
(function (root) {
  "use strict";

  const DEFAULTS = { inlineDelimiter: "$$" };

  // ---------------------------------------------------------------- math detection

  // Any element that wraps one rendered formula. The OUTERMOST match is the formula root,
  // because e.g. Gemini wraps KaTeX output in <span class="math-inline" data-math="…">.
  const MATH_ROOT_SELECTOR = [
    ".katex-display",
    ".katex",
    "mjx-container",
    ".MathJax",
    ".MathJax_Display",
    ".MathJax_SVG",
    ".MathJax_SVG_Display",
    ".MathJax_CHTML",
    "[data-math]",
    "[data-latex]",
    "[data-tex]",
    ".math-inline",
    ".math-block",
    ".math-display",
    "math",
  ].join(",");

  const DISPLAY_SELECTOR = [
    ".katex-display",
    ".math-block",
    ".math-display",
    'mjx-container[display="true"]',
    'mjx-container[display="block"]',
    'math[display="block"]',
    ".MathJax_Display",
    ".MathJax_SVG_Display",
    '[data-display="true"]',
    '[data-math-display="true"]',
  ].join(",");

  function isElement(n) {
    return n && n.nodeType === 1;
  }

  function findMathRoot(node) {
    let el = isElement(node) ? node : node && node.parentElement;
    let found = null;
    while (el) {
      if (el.matches && el.matches(MATH_ROOT_SELECTOR)) found = el;
      el = el.parentElement;
    }
    return found;
  }

  function attr(el, names) {
    for (const n of names) {
      const v = el.getAttribute && el.getAttribute(n);
      if (v != null && v.trim() !== "") return v;
    }
    return null;
  }

  const TEX_ATTRS = ["data-math", "data-latex", "data-tex", "data-formula", "data-expr"];

  /** Pull the LaTeX source out of a rendered formula element. */
  function extractTex(el) {
    let tex = attr(el, TEX_ATTRS);
    if (tex == null) {
      const withAttr = el.querySelector(TEX_ATTRS.map((a) => `[${a}]`).join(","));
      if (withAttr) tex = attr(withAttr, TEX_ATTRS);
    }
    if (tex == null) {
      // KaTeX and MathML with TeX annotation
      const ann =
        (el.matches('annotation[encoding*="tex" i]') && el) ||
        el.querySelector('annotation[encoding*="tex" i]');
      if (ann) tex = ann.textContent;
    }
    if (tex == null) {
      const m = el.tagName && el.tagName.toLowerCase() === "math" ? el : el.querySelector("math");
      if (m) tex = attr(m, ["alttext"]);
    }
    if (tex == null) {
      // MathJax v2 keeps the source in a sibling <script type="math/tex">
      const s = el.nextElementSibling;
      if (s && s.tagName === "SCRIPT" && /^math\/tex/i.test(s.type || "")) tex = s.textContent;
    }
    if (tex == null) {
      const img = el.tagName === "IMG" ? el : el.querySelector("img[alt]");
      if (img) tex = attr(img, ["alt"]);
    }
    if (tex == null) {
      // Last resort: readable text (MathML / assistive text), better than nothing.
      const mathml = el.querySelector(".katex-mathml, mjx-assistive-mml, math");
      tex = (mathml || el).textContent;
    }
    return tex;
  }

  function isDisplayMath(el) {
    if (el.matches(DISPLAY_SELECTOR)) return true;
    if (el.querySelector(DISPLAY_SELECTOR)) return true;
    const cls = (el.getAttribute("class") || "").toLowerCase();
    if (/\b(display|block)\b/.test(cls) && /math|katex|tex|latex/.test(cls)) return true;
    return false;
  }

  /** TeX must be a single line for Notion to recognise $$…$$ on paste. */
  function tidyTex(tex) {
    return String(tex)
      .replace(/^\s*\$+|\$+\s*$/g, "") // some alt texts include their own delimiters
      .replace(/(^|[^\\])%[^\n]*/g, "$1") // TeX comments would swallow the rest of the line
      .replace(/\s*\n\s*/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  function inlineMath(tex, opts) {
    const d = opts.inlineDelimiter === "$" ? "$" : "$$";
    return d + tex + d;
  }

  // ---------------------------------------------------------------- HTML → Markdown

  // Internal markers, swapped for real text at the very end.
  const INDENT = "\u0001"; // list indentation (survives whitespace cleanup)
  const CODE_RE = /^([ >]*)\u0002(\d+)\u0002$/gm; // code block placeholder on its own line

  const SKIP_SELECTOR = [
    "button",
    "style",
    "noscript",
    "template",
    "select",
    "textarea",
    "svg",
    "canvas",
    "video",
    "audio",
    "iframe",
    // Screen-reader-only labels ("Gemini said", "You said:", "ChatGPT said:" …)
    ".sr-only",
    ".visually-hidden",
    ".cdk-visually-hidden",
    '[class*="visually-hidden"]',
    ".screen-reader-only",
    ".screen-reader-text",
    ".code-block-decoration", // Gemini code block header ("Python  [copy]")
    "[data-llm2notion-skip]",
  ].join(",");

  const BLOCK_TAGS = new Set([
    "P", "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "ASIDE", "NAV",
    "FIGURE", "FIGCAPTION", "DETAILS", "SUMMARY", "ADDRESS", "DL", "DT", "DD", "CENTER",
  ]);

  function cleanBlock(s) {
    return s
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function block(s) {
    s = cleanBlock(s);
    return s ? "\n\n" + s + "\n\n" : "";
  }

  function wrapInline(content, mark) {
    if (!content.trim()) return content;
    if (/\n\n/.test(content.trim())) return content; // block content inside <strong> etc.
    const lead = content.match(/^\s*/)[0];
    const trail = content.match(/\s*$/)[0];
    return lead + mark + content.trim() + mark + trail;
  }

  function inlineCode(text) {
    text = text.replace(/\s+/g, " ");
    if (!text.trim()) return text;
    const runs = text.match(/`+/g) || [];
    const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
    const fence = "`".repeat(longest + 1);
    const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
    return fence + pad + text + pad + fence;
  }

  function codeLanguage(pre, code) {
    for (const el of [code, pre]) {
      if (!el) continue;
      const data = attr(el, ["data-language", "data-lang", "lang"]);
      if (data) return data;
      const cls = el.getAttribute("class") || "";
      const m = cls.match(/(?:^|\s)(?:language|lang)-([\w#+.-]+)/);
      if (m) return m[1];
    }
    return "";
  }

  function codeBlock(pre, ctx) {
    const code = pre.querySelector("code");
    const src = code || pre;
    // Strip UI chrome (copy buttons, language labels) that some sites put inside <pre>.
    const clone = src.cloneNode(true);
    clone.querySelectorAll("button, .code-block-decoration, [data-llm2notion-skip]").forEach((n) => n.remove());
    let text = clone.textContent.replace(/ /g, " ").replace(/\n$/, "");
    const lang = codeLanguage(pre, code);
    const ticks = (text.match(/`{3,}/g) || []).reduce((m, r) => Math.max(m, r.length + 1), 3);
    const fence = "`".repeat(ticks);
    ctx.codes.push(fence + lang + "\n" + text + "\n" + fence);
    return "\n\n\u0002" + (ctx.codes.length - 1) + "\u0002\n\n";
  }

  function listBlock(list, ctx) {
    const ordered = list.tagName === "OL";
    let n = parseInt(list.getAttribute("start") || "1", 10);
    if (isNaN(n)) n = 1;
    const items = [];
    for (const child of list.childNodes) {
      if (isElement(child) && child.tagName === "LI") {
        // keep "item text" + nested list tight (no blank line in between)
        let body = cleanBlock(children(child, ctx)).replace(/\n\n(?=(?:[-*] |\d+\. ))/g, "\n");
        const checkbox = child.querySelector(':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]');
        const marker = ordered ? n++ + ". " : "- ";
        const lines = body.split("\n");
        const first = (checkbox ? (checkbox.checked ? "[x] " : "[ ] ") : "") + lines.shift();
        const rest = lines.map((l) => (l ? INDENT.repeat(4) + l : l));
        items.push([marker + first, ...rest].join("\n"));
      } else if (isElement(child) && (child.tagName === "UL" || child.tagName === "OL")) {
        // invalid-but-common nesting: <ul><li/><ul>…</ul></ul>
        const nested = cleanBlock(listBlock(child, ctx));
        items.push(nested.split("\n").map((l) => (l ? INDENT.repeat(4) + l : l)).join("\n"));
      }
    }
    return "\n\n" + items.join("\n") + "\n\n";
  }

  function cellText(cell, ctx) {
    return cleanBlock(children(cell, ctx))
      .replace(/\u0002(\d+)\u0002/g, (_, i) => ctx.codes[+i].replace(/\n/g, " "))
      .replace(/\n+/g, " ")
      .replace(/\|/g, "\\|")
      .trim();
  }

  function tableBlock(table, ctx) {
    const rows = [];
    table.querySelectorAll("tr").forEach((tr) => {
      if (tr.closest("table") !== table) return; // ignore nested tables
      const cells = [];
      tr.querySelectorAll(":scope > th, :scope > td").forEach((c) => cells.push(cellText(c, ctx)));
      if (cells.length) rows.push(cells);
    });
    if (!rows.length) return "";
    const width = Math.max(...rows.map((r) => r.length));
    const line = (r) => "| " + Array.from({ length: width }, (_, i) => r[i] || "").join(" | ") + " |";
    const out = [line(rows[0]), "| " + Array(width).fill("---").join(" | ") + " |", ...rows.slice(1).map(line)];
    return "\n\n" + out.join("\n") + "\n\n";
  }

  function link(el, ctx) {
    const text = children(el, ctx);
    const href = el.getAttribute("href") || "";
    if (!text.trim()) return text;
    if (!/^(https?:|mailto:)/i.test(href) || /\n\n/.test(text)) return text;
    if (text.trim() === href) return href;
    return "[" + text.trim() + "](" + href.replace(/\)/g, "%29").replace(/ /g, "%20") + ")";
  }

  // ---------------------------------------------------------------- images

  function largestFromSrcset(srcset) {
    let best = null;
    let bestSize = -1;
    for (const part of String(srcset).split(/,\s+/)) {
      const [url, desc = "1x"] = part.trim().split(/\s+/);
      const size = parseFloat(desc) || 1;
      if (url && size > bestSize) {
        best = url;
        bestSize = size;
      }
    }
    return best;
  }

  /** First candidate that resolves to a public http(s) URL Notion can load. */
  function imageUrl(img) {
    const base = (img.ownerDocument && img.ownerDocument.baseURI) || undefined;
    const candidates = [
      img.currentSrc,
      img.getAttribute("src"),
      attr(img, ["data-src", "data-original", "data-lazy-src", "data-full-src"]),
    ];
    const srcset = img.getAttribute("srcset") || img.getAttribute("data-srcset");
    if (srcset) candidates.push(largestFromSrcset(srcset));
    const picture = img.parentElement && img.parentElement.tagName === "PICTURE" ? img.parentElement : null;
    if (picture) picture.querySelectorAll("source[srcset]").forEach((s) => candidates.push(largestFromSrcset(s.getAttribute("srcset"))));

    for (const c of candidates) {
      if (!c) continue;
      try {
        const u = new URL(c, base);
        if (u.protocol === "http:" || u.protocol === "https:") return u.href;
      } catch {
        /* ignore malformed */
      }
    }
    return null;
  }

  function isDecorative(img) {
    const w = parseInt(img.getAttribute("width") || "0", 10);
    const h = parseInt(img.getAttribute("height") || "0", 10);
    if ((w && w <= 32) || (h && h <= 32)) return true;
    return /emoji|icon|avatar|favicon|logo/i.test((img.getAttribute("class") || "") + " " + (img.getAttribute("alt") || ""));
  }

  function image(img, ctx) {
    const alt = (img.getAttribute("alt") || "").replace(/[\[\]\n]/g, " ").replace(/\s+/g, " ").trim();
    if (isDecorative(img)) return alt; // emoji, favicons in citations, avatars → just their text
    const url = imageUrl(img);
    if (!url) {
      // blob:/data: images cannot travel inside plain text; the caller tells the user.
      ctx.stats.missingImages++;
      return alt ? "\n\n*[image: " + alt + "]*\n\n" : "";
    }
    if (ctx.seenImages.has(url)) return ""; // same picture rendered twice (thumbnail + full size)
    ctx.seenImages.add(url);
    ctx.stats.images++;
    // Own paragraph: Notion only creates an image block for a standalone ![](…) line.
    return "\n\n![" + alt + "](" + url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20") + ")\n\n";
  }

  function children(node, ctx) {
    let out = "";
    for (const c of node.childNodes) out += convert(c, ctx);
    return out;
  }

  function convert(node, ctx) {
    if (node.nodeType === 3) {
      return node.nodeValue.replace(/[\s ]+/g, " ");
    }
    if (node.nodeType === 11) return children(node, ctx); // DocumentFragment
    if (!isElement(node)) return "";

    const el = node;
    const tag = el.tagName.toUpperCase();

    // Math first: it may be inside elements we would otherwise skip or unwrap.
    if (tag === "SCRIPT") {
      if (/^math\/tex/i.test(el.type || "")) {
        const tex = tidyTex(el.textContent);
        return /mode\s*=\s*display/i.test(el.type) ? "\n\n$$" + tex + "$$\n\n" : inlineMath(tex, ctx.opts);
      }
      return "";
    }
    if (el.classList && el.classList.contains("MathJax_Preview")) return "";
    if (el.matches(MATH_ROOT_SELECTOR)) {
      // MathJax v2: the sibling <script> carries the source and will be emitted on its own.
      const next = el.nextElementSibling;
      if (/MathJax/.test(el.getAttribute("class") || "") && next && next.tagName === "SCRIPT" && /^math\/tex/i.test(next.type || "")) {
        return "";
      }
      const tex = tidyTex(extractTex(el));
      if (!tex) return "";
      return isDisplayMath(el) ? "\n\n$$" + tex + "$$\n\n" : inlineMath(tex, ctx.opts);
    }

    // Chat UIs wrap images in a <button> (click to enlarge): drop the button's text, keep its images.
    if (tag === "BUTTON") {
      let out = "";
      el.querySelectorAll("img").forEach((img) => (out += image(img, ctx)));
      return out;
    }
    if (el.matches(SKIP_SELECTOR)) return "";
    if (el.getAttribute("hidden") != null) return "";

    switch (tag) {
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": {
        const text = cleanBlock(children(el, ctx)).replace(/\n+/g, " ");
        return text ? "\n\n" + "#".repeat(+tag[1]) + " " + text + "\n\n" : "";
      }
      case "BR":
        return "\n";
      case "HR":
        return "\n\n---\n\n";
      case "STRONG": case "B":
        return wrapInline(children(el, ctx), "**");
      case "EM": case "I": case "CITE": case "DFN":
        return wrapInline(children(el, ctx), "*");
      case "DEL": case "S": case "STRIKE":
        return wrapInline(children(el, ctx), "~~");
      case "CODE": case "KBD": case "SAMP": case "TT":
        return el.closest("pre") ? el.textContent : inlineCode(el.textContent);
      case "PRE":
        return codeBlock(el, ctx);
      case "UL": case "OL":
        return listBlock(el, ctx);
      case "LI":
        // <li> without its list (partial selection) – treat as a bullet
        return "\n\n- " + cleanBlock(children(el, ctx)) + "\n\n";
      case "BLOCKQUOTE": {
        const inner = cleanBlock(children(el, ctx));
        if (!inner) return "";
        return "\n\n" + inner.split("\n").map((l) => (l ? "> " + l : ">")).join("\n") + "\n\n";
      }
      case "TABLE":
        return tableBlock(el, ctx);
      case "A":
        return link(el, ctx);
      case "IMG":
        return image(el, ctx);
      case "INPUT":
        return "";
      default:
        if (BLOCK_TAGS.has(tag)) return block(children(el, ctx));
        return children(el, ctx); // span, custom elements (<message-content>, …) etc.
    }
  }

  function finish(md, ctx) {
    md = cleanBlock(md).split(INDENT).join(" ");
    md = md.replace(CODE_RE, (_, prefix, i) =>
      ctx.codes[+i].split("\n").map((l) => (prefix + l).replace(/^(>+) $/, "$1")).join("\n")
    );
    // inline (non-line-start) placeholders, e.g. a <pre> inside a paragraph-ish span
    md = md.replace(/\u0002(\d+)\u0002/g, (_, i) => "\n" + ctx.codes[+i] + "\n");
    return md.replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  function newStats() {
    return { images: 0, missingImages: 0 };
  }

  /**
   * Convert a Node / DocumentFragment / HTML string to Notion-friendly Markdown.
   * Pass options.stats (an object) to receive { images, missingImages } counts.
   */
  function htmlToMarkdown(input, options) {
    const opts = Object.assign({}, DEFAULTS, options);
    let node = input;
    if (typeof input === "string") {
      const doc = new DOMParser().parseFromString(input, "text/html");
      node = doc.body;
    }
    const stats = opts.stats || newStats();
    if (stats.images == null) Object.assign(stats, newStats());
    const ctx = { opts, codes: [], stats, seenImages: new Set() };
    return finish(convert(node, ctx), ctx);
  }

  // ---------------------------------------------------------------- selection helpers

  function expandRangeToMath(range) {
    const r = range.cloneRange();
    const start = findMathRoot(r.startContainer);
    if (start) r.setStartBefore(start);
    const end = findMathRoot(r.endContainer);
    if (end) r.setEndAfter(end);
    return r;
  }

  const SKIP_ATTR = "data-llm2notion-skip";

  /** Is this live element invisible (display/visibility, or the "visually hidden" clip trick)? */
  function isHiddenLive(el, win) {
    const cs = win.getComputedStyle(el);
    if (!cs) return false;
    if (cs.display === "none" || cs.visibility === "hidden") return true;
    if (cs.position === "absolute" || cs.position === "fixed") {
      const clipped =
        cs.overflow === "hidden" ||
        /rect\(\s*0(px)?[\s,]+0(px)?/.test(cs.clip || "") ||
        /inset\(\s*50%/.test(cs.clipPath || "");
      const rect = el.getBoundingClientRect();
      if (clipped && rect.width <= 1 && rect.height <= 1) return true;
    }
    return false;
  }

  /**
   * Cloned nodes lose their CSS, so before cloning, tag the live elements in the range that the
   * user cannot see. Returns the tagged elements so the caller can untag them right after.
   */
  function markHidden(range) {
    const anc = range.commonAncestorContainer;
    const rootEl = isElement(anc) ? anc : anc.parentElement;
    const doc = rootEl && rootEl.ownerDocument;
    const win = doc && doc.defaultView;
    const marked = [];
    if (!rootEl || !win || !win.getComputedStyle) return marked;
    const walker = doc.createTreeWalker(rootEl, 1 /* SHOW_ELEMENT */, {
      acceptNode(el) {
        if (!range.intersectsNode(el)) return 2; // FILTER_REJECT (skip subtree)
        if (el.matches(MATH_ROOT_SELECTOR)) return 2; // math markup is hidden on purpose, handled separately
        if (!el.hasAttribute(SKIP_ATTR) && isHiddenLive(el, win)) {
          el.setAttribute(SKIP_ATTR, "");
          marked.push(el);
          return 2;
        }
        return 1; // FILTER_ACCEPT
      },
    });
    while (walker.nextNode()) {
      /* marking happens in acceptNode */
    }
    return marked;
  }

  /** Markdown for the current selection, or null when nothing is selected. */
  function selectionToMarkdown(selection, options) {
    const sel = selection || window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    options = Object.assign({}, options);
    if (!options.stats) options.stats = newStats();
    else if (options.stats.images == null) Object.assign(options.stats, newStats());
    const parts = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = expandRangeToMath(sel.getRangeAt(i));
      const anc = range.commonAncestorContainer;
      const ancEl = isElement(anc) ? anc : anc.parentElement;
      if (ancEl && ancEl.closest("pre") && !findMathRoot(ancEl)) {
        parts.push(range.toString()); // selection inside a code block: keep it verbatim
        continue;
      }
      const marked = markHidden(range);
      let fragment;
      try {
        fragment = range.cloneContents(); // clones carry the skip marker
      } finally {
        marked.forEach((el) => el.removeAttribute(SKIP_ATTR));
      }
      const md = htmlToMarkdown(fragment, options).trim();
      if (md) parts.push(md);
    }
    return parts.length ? parts.join("\n\n") + "\n" : null;
  }

  // ---------------------------------------------------------------- Markdown text normalisation

  /**
   * Rewrite math delimiters in existing Markdown text so Notion converts them on paste.
   * @param {string} text
   * @param {{inlineDelimiter?: string, strictDollar?: boolean}} options
   *   strictDollar: only treat $…$ as math when it looks like TeX (used for site copy
   *   buttons, where the text may be a code snippet with shell variables).
   */
  function normalizeMarkdownMath(text, options) {
    const opts = Object.assign({}, DEFAULTS, options);
    if (typeof text !== "string" || !/[$\\]/.test(text)) return text;

    // Split into fenced-code and prose segments, line by line.
    const lines = text.split("\n");
    const segments = [];
    let buf = [];
    let fence = null;
    const flush = (isCode) => {
      if (buf.length) segments.push({ code: isCode, text: buf.join("\n") });
      buf = [];
    };
    for (const line of lines) {
      const m = line.match(/^\s*(`{3,}|~{3,})/);
      if (!fence && m) {
        flush(false);
        fence = m[1];
        buf.push(line);
      } else if (fence && m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) {
        buf.push(line);
        flush(true);
        fence = null;
      } else {
        buf.push(line);
      }
    }
    flush(!!fence);

    return segments.map((s) => (s.code ? s.text : normalizeProse(s.text, opts))).join("\n");
  }

  function normalizeProse(text, opts) {
    const store = [];
    const hold = (s) => "\u0003" + (store.push(s) - 1) + "\u0003";

    // protect inline code spans
    text = text.replace(/(`+)[^`][\s\S]*?\1/g, (m) => hold(m));

    const displayBlock = (tex, src, offset, whole) => {
      tex = tidyTex(tex);
      if (!tex) return src;
      const lineStart = whole.lastIndexOf("\n", offset - 1) + 1;
      const before = whole.slice(lineStart, offset);
      const lineEnd = whole.indexOf("\n", offset + src.length);
      const after = whole.slice(offset + src.length, lineEnd === -1 ? undefined : lineEnd);
      const pre = before.trim() ? "\n\n" : "";
      const post = after.trim() ? "\n\n" : "";
      return pre + hold("$$" + tex + "$$") + post;
    };

    // \[ … \]   (not the \\[2pt] row-spacing form)
    text = text.replace(/(?<!\\)\\\[([\s\S]+?)(?<!\\)\\\]/g, (m, tex, off, whole) => displayBlock(tex, m, off, whole));

    // $$ … $$ — block if alone on its line(s) or spanning lines, inline otherwise
    text = text.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (m, tex, off, whole) => {
      const lineStart = whole.lastIndexOf("\n", off - 1) + 1;
      const lineEnd = whole.indexOf("\n", off + m.length);
      const before = whole.slice(lineStart, off);
      const after = whole.slice(off + m.length, lineEnd === -1 ? undefined : lineEnd);
      const own = !before.trim() && !after.trim();
      if (own || /\n/.test(tex)) return displayBlock(tex, m, off, whole);
      return hold(inlineMath(tidyTex(tex), opts));
    });

    // \( … \)
    text = text.replace(/(?<!\\)\\\(([\s\S]+?)(?<!\\)\\\)/g, (m, tex) => hold(inlineMath(tidyTex(tex), opts)));

    // $ … $ (Pandoc rules: no space just inside the delimiters, closing $ not followed by a digit)
    text = text.replace(/(?<![\\$\w])\$(?![\s$])((?:[^$\n\\]|\\[^\n])+?)(?<![\s\\])\$(?![$\d])/g, (m, tex, off, whole) => {
      if (opts.strictDollar) {
        // Site copy buttons may hand us code (shell "$a$b", PHP …): require TeX-looking content
        // and no word character glued to the closing $.
        if (/\w/.test(whole.charAt(off + m.length))) return m;
        if (!/[\\^_{}=+<>]|^[A-Za-z0-9]$/.test(tex)) return m;
      }
      return hold(inlineMath(tidyTex(tex), opts));
    });

    // restore (placeholders may nest: code span inside display math is unlikely but cheap to handle)
    let prev;
    do {
      prev = text;
      text = text.replace(/\u0003(\d+)\u0003/g, (_, i) => store[+i]);
    } while (text !== prev);

    // A display equation must be its own paragraph: blank line before and after.
    const startsWithNewline = /^\n/.test(text);
    text = text
      .replace(/^[ \t>]*\$\$[^\n]+\$\$[ \t]*$/gm, (m) => "\n" + m + "\n")
      .replace(/\n{3,}/g, "\n\n");
    if (!startsWithNewline) text = text.replace(/^\n+/, "");
    return text;
  }

  root.LLM2Notion = {
    htmlToMarkdown,
    selectionToMarkdown,
    normalizeMarkdownMath,
    findMathRoot,
    DEFAULTS,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
