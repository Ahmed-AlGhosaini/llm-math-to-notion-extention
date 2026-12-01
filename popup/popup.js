"use strict";
const DEFAULTS = { enabled: true, inlineDelimiter: "$$", patchCopyButtons: true };
const $ = (id) => document.getElementById(id);

browser.storage.local.get(DEFAULTS).then((s) => {
  $("enabled").checked = s.enabled;
  $("patchCopyButtons").checked = s.patchCopyButtons;
  $("inlineDelimiter").value = s.inlineDelimiter;
});

for (const id of ["enabled", "patchCopyButtons"]) {
  $(id).addEventListener("change", (e) => browser.storage.local.set({ [id]: e.target.checked }));
}
$("inlineDelimiter").addEventListener("change", (e) => browser.storage.local.set({ inlineDelimiter: e.target.value }));

function status(msg, isError) {
  $("status").textContent = msg;
  $("status").className = isError ? "error" : "";
}

/** Read the clipboard, preferring HTML (rich text holds the TeX annotations). */
async function readClipboard() {
  if (navigator.clipboard.read) {
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        if (item.types.includes("text/html")) {
          return { html: await (await item.getType("text/html")).text() };
        }
      }
      for (const item of items) {
        if (item.types.includes("text/plain")) {
          return { text: await (await item.getType("text/plain")).text() };
        }
      }
    } catch {
      /* fall through to readText */
    }
  }
  return { text: await navigator.clipboard.readText() };
}

$("convert").addEventListener("click", async () => {
  try {
    const inlineDelimiter = $("inlineDelimiter").value;
    const clip = await readClipboard();
    let md;
    if (clip.html) {
      md = LLM2Notion.htmlToMarkdown(clip.html, { inlineDelimiter });
    } else {
      md = LLM2Notion.normalizeMarkdownMath(clip.text || "", { inlineDelimiter });
    }
    if (!md.trim()) return status("Clipboard is empty.", true);
    await navigator.clipboard.writeText(md);
    $("preview").hidden = false;
    $("preview").value = md;
    status("Done — paste into Notion.");
  } catch (err) {
    status("Could not access the clipboard: " + err.message, true);
  }
});
