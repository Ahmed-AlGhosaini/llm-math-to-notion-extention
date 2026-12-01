/*
 * Context-menu entry "Copy as Markdown for Notion" — works on any website, not just the
 * built-in list, by injecting the converter into the clicked frame on demand.
 */
const MENU_ID = "llm2notion-copy";

function createMenu() {
  browser.contextMenus.removeAll().then(() => {
    browser.contextMenus.create({
      id: MENU_ID,
      title: "Copy as Markdown for Notion",
      contexts: ["selection"],
    });
  });
}
browser.runtime.onInstalled.addListener(createMenu);
browser.runtime.onStartup.addListener(createMenu);

browser.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID || !tab) return;
  const target = { tabId: tab.id, frameIds: [info.frameId || 0] };
  const { inlineDelimiter = "$$" } = await browser.storage.local.get("inlineDelimiter");
  try {
    await browser.scripting.executeScript({ target, files: ["src/converter.js"] });
    await browser.scripting.executeScript({
      target,
      args: [inlineDelimiter],
      func: async (inlineDelimiter) => {
        const md = globalThis.LLM2Notion.selectionToMarkdown(window.getSelection(), { inlineDelimiter });
        if (!md) return;
        try {
          await navigator.clipboard.writeText(md);
        } catch {
          // Fallback: execCommand with our own copy handler (allowed by clipboardWrite).
          const onCopy = (e) => {
            e.clipboardData.clearData();
            e.clipboardData.setData("text/plain", md);
            e.preventDefault();
            e.stopImmediatePropagation();
          };
          window.addEventListener("copy", onCopy, true);
          document.execCommand("copy");
          window.removeEventListener("copy", onCopy, true);
        }
      },
    });
  } catch (err) {
    console.error("[LLM → Notion] could not copy selection:", err);
  }
});
