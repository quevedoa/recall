import { EditorView } from "@codemirror/view";
import { indentLines, outdentLines, shiftText } from "./lists";

/*
 * Indenting outside the CodeMirror keymap:
 * - Tab / Shift-Tab in plain text boxes that hold markdown (the Inbox capture box), so sub-tasks work there too.
 * - On touch screens, an Outdent / Indent bar that sits on top of the on-screen keyboard while writing.
 */

/** Plain text boxes whose text is markdown. */
const MARKDOWN_FIELDS = "textarea#capture";

type Target = { kind: "editor"; view: EditorView } | { kind: "field"; el: HTMLTextAreaElement };

function targetOf(el: Element | null): Target | null {
  if (el instanceof HTMLTextAreaElement && el.matches(MARKDOWN_FIELDS)) return { kind: "field", el };
  const host = el?.closest?.(".cm-editor");
  const view = host ? EditorView.findFromDOM(host as HTMLElement) : null;
  return view ? { kind: "editor", view } : null;
}

function shift(t: Target, dir: 1 | -1) {
  if (t.kind === "editor") {
    (dir === 1 ? indentLines : outdentLines)(t.view);
    return;
  }
  const el = t.el;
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

function setupFieldTab() {
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    const t = targetOf(e.target as Element);
    if (t?.kind !== "field") return;
    e.preventDefault();
    shift(t, e.shiftKey ? -1 : 1);
  });
}

function setupKeyboardBar() {
  const vv = window.visualViewport;
  if (!vv) return;
  const touch = matchMedia("(pointer: coarse)");
  const button = (label: string, title: string, dir: 1 | -1) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.setAttribute("aria-label", title);
    // Keep focus (and the keyboard) in the text while tapping.
    b.addEventListener("pointerdown", (e) => e.preventDefault());
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", () => {
      const t = targetOf(document.activeElement);
      if (t) shift(t, dir);
    });
    return b;
  };
  const bar = document.createElement("div");
  bar.className = "keybar";
  bar.hidden = true;
  bar.append(button("⇤ Outdent", "Outdent", -1), button("Indent ⇥", "Indent", 1));
  document.body.append(bar);

  // Pin the bar to the top of the keyboard: the bottom of the visual viewport. A fixed element sits on the layout
  // viewport, which iOS lets slide around behind the visual one while the keyboard is open, so the bar is placed
  // from the top of the layout viewport with a transform (no innerHeight, which goes stale there).
  const place = () => {
    if (bar.hidden) return;
    const y = Math.round(vv.offsetTop + vv.height - bar.offsetHeight);
    bar.style.transform = `translate3d(0, ${y}px, 0)`;
  };
  // Scroll and resize events arrive late and thinned out during a scroll (and not at all for some viewport pans),
  // so once anything moves, re-place the bar every frame until the viewport has been still for a moment.
  let raf = 0;
  let still = 0;
  let last = "";
  const tick = () => {
    const now = `${vv.offsetTop},${vv.height}`;
    still = now === last ? still + 1 : 0;
    last = now;
    place();
    raf = !bar.hidden && still < 30 ? requestAnimationFrame(tick) : 0;
  };
  const follow = () => {
    still = 0;
    if (!bar.hidden && !raf) raf = requestAnimationFrame(tick);
  };
  const update = () => {
    bar.hidden = !(touch.matches && targetOf(document.activeElement));
    document.body.classList.toggle("keybar-open", !bar.hidden);
    place();
    follow();
  };
  document.addEventListener("focusin", update);
  // On focusout the next element is not focused yet; check once focus has settled.
  document.addEventListener("focusout", () => setTimeout(update, 0));
  vv.addEventListener("resize", follow);
  vv.addEventListener("scroll", follow);
  window.addEventListener("scroll", follow, { passive: true });
  window.addEventListener("resize", follow);
  document.addEventListener("touchmove", follow, { passive: true });
  document.addEventListener("touchend", follow, { passive: true });
}

export function setupIndenting() {
  setupFieldTab();
  setupKeyboardBar();
}
