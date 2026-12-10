/* Small DOM helpers shared by the app's views. */

export type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "html") el.innerHTML = String(v);
    else if (k === "value") (el as HTMLInputElement).value = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const SVG = "http://www.w3.org/2000/svg";

/** An icon from the sprite in index.html. */
export function icon(name: string, cls = ""): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", `ic ${cls}`.trim());
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", `#g-${name}`);
  svg.append(use);
  return svg;
}

export const $ = (id: string) => document.getElementById(id)!;

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function act(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    notice(errorText(e), { tone: "err" });
  }
}

let noticeTimer: number | undefined;

/** A non-blocking message at the bottom of the screen, optionally with action buttons. Used instead of browser dialogs. */
export function notice(
  message: string,
  opts: { tone?: "err" | "info"; actions?: [label: string, fn: () => unknown, cls?: string][]; /** Fade after this many ms even with actions (e.g. Undo). */ timeout?: number } = {},
) {
  const el = $("notice");
  window.clearTimeout(noticeTimer);
  const close = () => {
    window.clearTimeout(noticeTimer);
    el.hidden = true;
    el.replaceChildren();
  };
  el.dataset.tone = opts.tone ?? "info";
  el.replaceChildren(
    h("span", { class: "notice-msg" }, message),
    ...(opts.actions ?? []).map(([label, fn, cls]) =>
      h(
        "button",
        {
          class: cls ?? "link",
          onclick: () => {
            close();
            fn();
          },
        },
        label,
      ),
    ),
    h("button", { class: "icon notice-x", title: "Dismiss", "aria-label": "Dismiss", onclick: close }, icon("x")),
  );
  el.hidden = false;
  // Messages with choices stay until answered (unless given a timeout); plain ones fade on their own.
  if (opts.timeout) noticeTimer = window.setTimeout(close, opts.timeout);
  else if (!opts.actions?.length) noticeTimer = window.setTimeout(close, opts.tone === "err" ? 8000 : 4000);
}
