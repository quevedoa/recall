/*
 * Navigation log, for debugging history and back-swipe behaviour on phones, where there is no console.
 *
 * Every page load (with its build stamp, navigation type and whether it runs as a home-screen web app),
 * history call, popstate/hashchange, page show/hide, visibility change and link click is appended to a
 * small ring buffer in localStorage. Nothing is shown in the app. To read it, open `<app>/#/debug`:
 * a plain page with Copy and Clear. A home-screen web app keeps its own storage, separate from the
 * browser's, so its log can only be read from inside it (e.g. via a link to `#/debug` in a note).
 *
 * Stacks point into the minified bundle; map them with public/app.js.map.
 */
declare const __BUILD__: string; // set by scripts/build-web.mjs

const BUILD = typeof __BUILD__ === "string" ? __BUILD__ : "dev";
const KEY = "recall-debug-log";
const MAX = 300;
const t0 = Date.now();

function read(): string[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]");
  } catch {
    return [];
  }
}

/** Append a line to the log; `withStack` adds the caller chain. */
export function dlog(msg: string, withStack = false) {
  const stack = withStack ? " @ " + (new Error().stack ?? "").split("\n").slice(2, 6).map((l) => l.trim()).join(" < ") : "";
  const line = `${new Date().toISOString().slice(11, 23)} +${Date.now() - t0}ms [${location.hash}] len=${history.length} state=${JSON.stringify(history.state)} :: ${msg}${stack}`;
  try {
    localStorage.setItem(KEY, JSON.stringify([...read(), line].slice(-MAX)));
  } catch {
    // Storage full or blocked: the log is best-effort.
  }
}

const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
const standalone = matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
dlog(`SCRIPT START build=${BUILD} nav=${nav?.type} mode=${standalone ? "web-app" : "browser-tab"} ua=${navigator.userAgent}`);

const push = history.pushState.bind(history);
const replace = history.replaceState.bind(history);
const back = history.back.bind(history);
const go = history.go.bind(history);
history.pushState = (data, unused, url) => {
  dlog(`pushState -> ${url}`, true);
  push(data, unused, url);
};
history.replaceState = (data, unused, url) => {
  dlog(`replaceState -> ${url}`, true);
  replace(data, unused, url);
};
history.back = () => {
  dlog("history.back()", true);
  back();
};
history.go = (delta?: number) => {
  dlog(`history.go(${delta})`, true);
  go(delta);
};

addEventListener("popstate", (e) => dlog(`popstate state=${JSON.stringify(e.state)}`));
addEventListener("hashchange", (e) => {
  dlog(`hashchange ${new URL(e.oldURL).hash} -> ${new URL(e.newURL).hash}`);
  // The log page replaces the app, so reaching it from inside the app needs a fresh load.
  if (location.hash === "#/debug") location.reload();
});
addEventListener("pageshow", (e) => dlog(`pageshow persisted=${e.persisted}`));
addEventListener("pagehide", (e) => dlog(`pagehide persisted=${e.persisted}`));
addEventListener("focus", () => dlog("window focus"));
addEventListener("blur", () => dlog("window blur"));
document.addEventListener("visibilitychange", () => dlog(`visibility ${document.visibilityState}`));
document.addEventListener(
  "click",
  (e) => {
    const a = (e.target as Element).closest?.("a[href]");
    if (a) dlog(`click link ${a.getAttribute("href")}`);
  },
  true,
);

/** At `#/debug`, replace the app with the log so it can be read and copied on a phone. */
export function renderDebug(): boolean {
  if (location.hash !== "#/debug") return false;
  const text = read().join("\n");
  document.body.innerHTML = "";
  const bar = document.createElement("div");
  bar.style.cssText = "position:sticky;top:0;display:flex;gap:8px;align-items:center;padding:8px;background:#ddd";
  const copy = document.createElement("button");
  copy.textContent = "Copy log";
  copy.onclick = () => navigator.clipboard.writeText(text).then(() => (copy.textContent = "Copied"), (err) => (copy.textContent = String(err)));
  const clear = document.createElement("button");
  clear.textContent = "Clear log";
  clear.onclick = () => {
    localStorage.removeItem(KEY);
    pre.textContent = "";
  };
  const home = document.createElement("a");
  home.textContent = "Back to app";
  home.href = "/";
  const build = document.createElement("small");
  build.textContent = `build ${BUILD}`;
  bar.append(copy, clear, home, build);
  const pre = document.createElement("pre");
  pre.style.cssText = "white-space:pre-wrap;word-break:break-all;font-size:11px;padding:8px;user-select:text;-webkit-user-select:text";
  pre.textContent = text;
  document.body.append(bar, pre);
  document.body.style.overflow = "auto";
  return true;
}
