import { shiftText } from "./lists";

/*
 * Indenting outside the CodeMirror keymap: Tab / Shift-Tab in plain text boxes that hold markdown
 * (the Inbox capture box), so sub-tasks work there too.
 */

/** Plain text boxes whose text is markdown. */
const MARKDOWN_FIELDS = "textarea#capture";

function shift(el: HTMLTextAreaElement, dir: 1 | -1) {
  const r = shiftText(el.value, el.selectionStart, el.selectionEnd, dir);
  if (r.text === el.value) return;
  // Replace through the editing pipeline so the browser's undo still works; fall back to setting the value.
  el.setSelectionRange(0, el.value.length);
  if (!document.execCommand("insertText", false, r.text)) {
    el.value = r.text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
  el.setSelectionRange(r.from, r.to);
}

export function setupIndenting() {
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    const el = e.target;
    if (!(el instanceof HTMLTextAreaElement && el.matches(MARKDOWN_FIELDS))) return;
    e.preventDefault();
    shift(el, e.shiftKey ? -1 : 1);
  });
}
