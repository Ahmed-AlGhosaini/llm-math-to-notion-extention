# LLM → Notion Markdown (Firefox extension)

When you copy rendered text from a chat page, Firefox puts the rendered HTML on the clipboard. Notion then imports the KaTeX/MathJax markup and the equations break.
This extension replaces what gets copied with **plain-text Markdown only**. Math is written in the form Notion's paste handler converts into native equations:

| Source | Copied as |
| --- | --- |
| inline formula | `… where $$W_0 x$$ is …` |
| display formula | `$$h = W_0 x + BA x$$` on its own line, joined into one line |
| `\( … \)`, `$ … $` | `$$ … $$` inline |
| `\[ … \]`, multi-line `$$ … $$` | single-line `$$ … $$` block |

Headings, bold/italic, lists (including nested ones), code blocks with their language, tables, quotes and links are converted too.

## Install

**Temporary (for development):** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and select `manifest.json`.
Firefox removes it when you restart the browser.

**Permanent:** run `npx web-ext sign --channel=unlisted` (this needs free AMO API keys) and install the `.xpi` that it signs.
In Firefox Developer Edition or Nightly you can also set `xpinstall.signatures.required = false` and install an unsigned zip.

Requires Firefox 142 or later. If Firefox asks for site access during install, allow it.

## Use

1. **Select and press Ctrl+C** on ChatGPT, Claude, Gemini, AI Studio, DeepSeek, Perplexity, Grok, Mistral, Copilot, Poe, HuggingChat, Qwen or Kimi. Then paste into Notion.
2. **The site's own Copy button** also works. The extension fixes `\( \)` and `\[ \]` in the Markdown the button puts on the clipboard.
3. **Any other website:** select text, right-click, and choose **Copy as Markdown for Notion**.
4. **Text you already copied:** click the toolbar icon, then **Convert clipboard**. This rewrites the rich text or Markdown currently on the clipboard.

The popup has three settings. You can switch the conversion off, stop the extension from changing what the sites' Copy buttons copy, or write inline math as `$x$` instead of `$$x$$`.

## Images

An image is copied as `![alt](https://…)` on a line of its own, which Notion turns into an image block.
This only works when the image has a public `http(s)` address.
Plain text can't carry an image whose address is `blob:` or `data:` (for example, some freshly generated images). When that happens, a notice appears in the corner of the page; right-click the image, choose **Copy Image**, and paste it into Notion separately.

Notion shows a copied image by linking to its original address; it doesn't keep its own copy. Some chat sites use addresses that expire, so an image can disappear from Notion later. For those, use Copy Image, or upload the image to Notion yourself.

## How it works

- `src/converter.js` turns HTML into Markdown. It reads the TeX source from KaTeX `<annotation encoding="application/x-tex">`, Gemini's `data-math` attributes, MathML `alttext`, MathJax v2 `<script type="math/tex">` and image `alt` text. It also rewrites math delimiters in existing Markdown, and it never changes text inside code blocks or inline code.
- `src/content.js` (isolated world) handles the `copy` event. If a selection starts or ends partway through a formula, it is widened to cover the whole formula. A selection inside a code block is copied unchanged.
- `src/page-hook.js` (main world) wraps `navigator.clipboard.writeText` and `navigator.clipboard.write` so the sites' Copy buttons produce Notion-ready text. When the text comes from a Copy button, `$…$` is only converted if it looks like TeX, so shell variables such as `$a$b` stay as they are.
- `src/background.js` adds the right-click menu entry.

To add a site, add its URL pattern to `host_permissions` and to both `content_scripts` entries in `manifest.json`.
