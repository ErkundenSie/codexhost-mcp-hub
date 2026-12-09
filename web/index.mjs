/**
 * CH Web entry (`web`): registers "MCP Sync Hub" in the CodexHost left sidebar as a main panel
 * and mounts the shared MCP Sync Hub UI directly with live theme/locale synchronization.
 */

import { mount } from "../page/index.mjs";

function hasTruthyAttr(el, name) {
  if (!el?.hasAttribute?.(name)) return false;
  const v = el.getAttribute?.(name);
  return v === null || v === undefined || String(v).trim().toLowerCase() !== "false";
}

export function detectColorScheme(doc) {
  const html = doc?.documentElement;
  const body = doc?.body;
  if (
    hasTruthyAttr(body, "data-ds-dark-theme") ||
    hasTruthyAttr(html, "data-ds-dark-theme") ||
    html?.getAttribute?.("data-theme") === "dark" ||
    body?.getAttribute?.("data-theme") === "dark" ||
    html?.classList?.contains?.("dark") ||
    body?.classList?.contains?.("dark")
  ) {
    return "dark";
  }
  if (
    body?.getAttribute?.("data-ds-dark-theme") === "false" ||
    html?.getAttribute?.("data-ds-dark-theme") === "false" ||
    html?.getAttribute?.("data-theme") === "light" ||
    body?.getAttribute?.("data-theme") === "light" ||
    html?.classList?.contains?.("light") ||
    body?.classList?.contains?.("light")
  ) {
    return "light";
  }
  const win = doc?.defaultView;
  const scheme = String(
    (html && win?.getComputedStyle ? win.getComputedStyle(html).colorScheme : "") || "",
  ).toLowerCase();
  const tokens = scheme.split(/\s+/).filter(Boolean);
  if (tokens.includes("dark") && !tokens.includes("light")) return "dark";
  if (tokens.includes("light") && !tokens.includes("dark")) return "light";
  return win?.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
}

export function detectLocale(doc) {
  const lang = doc?.documentElement?.lang || doc?.defaultView?.navigator?.language || "en";
  return String(lang).toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

// 16x16 airy hollow plug line icon matching CodexHost's 1.25px native sidebar icons.
// Uses CSS mask + currentColor so light, dark, hover, and active sidebar states adapt natively.
const SIDEBAR_ICON =
  "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 fill=%22none%22 stroke=%22%23000%22 stroke-width=%221.25%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E" +
  "%3Cpath d=%22M9.5 3.5L11.5 1.5%22/%3E" +
  "%3Cpath d=%22M12.5 6.5L14.5 4.5%22/%3E" +
  "%3Cpath d=%22M6.3 5.7L8.2 3.8a1.4 1.4 0 0 1 2 0l2 2a1.4 1.4 0 0 1 0 2l-1.9 1.9a3.2 3.2 0 0 1-4.5 0l-.5-.5a3.2 3.2 0 0 1 0-4.5Z%22/%3E" +
  "%3Cpath d=%22M5.2 10.8L2.2 13.8%22/%3E" +
  "%3C/svg%3E";

const TITLES = new Set(["MCP 中心", "MCP Hub", "MCP 统一中心", "MCP Sync Hub"]);
const MARK = "data-mcp-sync-hub-icon";

export function decorateSidebar(doc) {
  if (!doc?.head || !doc?.body) return () => {};
  const style = doc.createElement("style");
  style.textContent =
    `svg[${MARK}]{background:currentColor;-webkit-mask:url("${SIDEBAR_ICON}") center/contain no-repeat;mask:url("${SIDEBAR_ICON}") center/contain no-repeat}` +
    `svg[${MARK}]>*{visibility:hidden}`;
  doc.head.append(style);

  const isDefaultGrid = (svg) =>
    svg.getAttribute("viewBox") === "0 0 16 16" &&
    svg.children.length === 4 &&
    [...svg.children].every((c) => c.tagName.toLowerCase() === "rect");

  const isOurNavItem = (svg) => {
    for (let el = svg.parentElement, i = 0; el && i < 4; el = el.parentElement, i++) {
      const label =
        (el.getAttribute?.("aria-label") || "").trim() ||
        (el.getAttribute?.("title") || "").trim() ||
        (el.textContent || "").trim();
      if (label && TITLES.has(label)) return true;
      if (el.tagName === "NAV") break;
    }
    return false;
  };

  let frame = 0;
  const win = doc.defaultView;
  let observer = null;
  let observedTarget = null;

  const attachObserver = () => {
    if (!observer) return;
    const desiredTarget = doc.querySelector?.("nav") || doc.body;
    if (!desiredTarget || observedTarget === desiredTarget) return;
    observer.disconnect();
    observer.observe(desiredTarget, { childList: true, subtree: true });
    observedTarget = desiredTarget;
  };

  const scan = () => {
    frame = 0;
    attachObserver();
    for (const svg of doc.querySelectorAll('nav svg[viewBox="0 0 16 16"]')) {
      if (isDefaultGrid(svg) && isOurNavItem(svg)) {
        if (!svg.hasAttribute?.(MARK)) svg.setAttribute(MARK, "");
      } else if (svg.hasAttribute?.(MARK)) {
        svg.removeAttribute(MARK);
      }
    }
  };

  const ObserverCtor = win?.MutationObserver ?? globalThis.MutationObserver;
  if (ObserverCtor) {
    observer = new ObserverCtor(() => {
      if (frame) return;
      if (typeof win?.requestAnimationFrame === "function") {
        frame = win.requestAnimationFrame(scan);
      } else {
        scan();
      }
    });
    attachObserver();
  }
  scan();

  return () => {
    observer?.disconnect();
    if (frame && typeof win?.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(frame);
    }
    style.remove?.();
    for (const svg of doc.querySelectorAll(`svg[${MARK}]`)) {
      svg.removeAttribute(MARK);
    }
  };
}

export async function activate(api) {
  const disposePanel = api.panels.register({
    id: "mcp-sync-hub",
    title: { en: "MCP Hub", "zh-CN": "MCP 中心" },
    placement: "main",
    render(container, panelSignal) {
      if (panelSignal?.aborted) return () => {};
      const doc = container.ownerDocument ?? globalThis.document;
      const win = doc?.defaultView ?? globalThis.window;
      const schemeListeners = new Set();
      const localeListeners = new Set();
      let scheme = detectColorScheme(doc);
      let locale = detectLocale(doc);

      const sync = () => {
        const nextScheme = detectColorScheme(doc);
        if (nextScheme !== scheme) {
          scheme = nextScheme;
          for (const fn of schemeListeners) fn(scheme);
        }
        const nextLocale = detectLocale(doc);
        if (nextLocale !== locale) {
          locale = nextLocale;
          for (const fn of localeListeners) fn(locale);
        }
      };

      const panelAbort = new AbortController();
      const ObserverCtor = win?.MutationObserver ?? globalThis.MutationObserver;
      let observer = null;
      if (ObserverCtor) {
        observer = new ObserverCtor(sync);
        for (const target of [doc?.documentElement, doc?.body]) {
          if (target) {
            observer.observe(target, {
              attributes: true,
              attributeFilter: ["data-ds-dark-theme", "data-theme", "class", "lang", "style"],
            });
          }
        }
      }
      win?.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", sync, {
        signal: panelAbort.signal,
      });

      if (container.style) {
        container.style.height = "100%";
      }

      let disposed = false;
      let unmountFn = null;
      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        panelAbort.abort();
        panelSignal?.removeEventListener?.("abort", cleanup);
        observer?.disconnect();
        observer = null;
        schemeListeners.clear();
        localeListeners.clear();
        unmountFn?.();
        unmountFn = null;
      };
      panelSignal?.addEventListener?.("abort", cleanup, { once: true });

      mount(container, {
        locale,
        colorScheme: scheme,
        isWebPanel: true,
        signal: panelAbort.signal,
        backend: api.backend,
        storage: api.storage,
        onLocaleChange: (cb) => {
          localeListeners.add(cb);
          return () => localeListeners.delete(cb);
        },
        onColorSchemeChange: (cb) => {
          schemeListeners.add(cb);
          return () => schemeListeners.delete(cb);
        },
      })
        .then((fn) => {
          if (disposed || panelAbort.signal.aborted) {
            fn?.();
          } else {
            unmountFn = fn;
          }
        })
        .catch(() => {
          // Ignore errors after panel unmount/abort
        });

      return cleanup;
    },
  });

  api.track?.(disposePanel);
  if (typeof document !== "undefined" && document.body) {
    api.track?.(decorateSidebar(document));
  }
}
