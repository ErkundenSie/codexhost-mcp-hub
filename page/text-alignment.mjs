/**
 * Align visible header glyphs, not their CSS line boxes: Windows font hinting
 * changes the ink bounds when a window moves between differently scaled screens.
 * Canvas measures only; the accessible HTML labels and button geometry stay intact.
 */
export function inkCenterOffset(image, targetCenter, dpr) {
  let top = -1, bottom = -1;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      if (image.data[(y * image.width + x) * 4 + 3] >= 128) {
        if (top < 0) top = y;
        bottom = y + 1;
        break;
      }
    }
  }
  if (top < 0) return 0;
  return Math.round(targetCenter - (top + bottom) / 2) / dpr || 0;
}

export function createHeaderTextAligner(root, signal) {
  const noop = { schedule() {}, dispose() {} };
  const doc = root.ownerDocument || globalThis.document;
  const view = doc?.defaultView || globalThis.window;
  if (signal?.aborted || !view?.getComputedStyle || !view.requestAnimationFrame) return noop;
  const canvas = doc.createElement("canvas");
  let context;
  try { context = canvas.getContext?.("2d", { willReadFrequently: true }); } catch { return noop; }
  if (!context?.getImageData) return noop;

  const cache = new Map();
  let disposed = false, frame = null, resolutionQuery = null;
  const ratio = () => {
    const value = Number(view.devicePixelRatio);
    return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : 1;
  };
  let lastRatio = ratio();

  function align() {
    frame = null;
    if (disposed || root.isConnected === false) return;
    const dpr = ratio();
    for (const label of root.querySelectorAll(".mh-header-label")) {
      // Always measure the unshifted baseline; never accumulate the last screen's offset.
      label.style.setProperty("--mh-ink-offset", "0px");
      const baseline = label.querySelector(".mh-text-baseline");
      if (!baseline) continue;
      const button = label.parentElement.getBoundingClientRect();
      if (!button.width || !button.height) continue;
      const style = view.getComputedStyle(label);
      const fontSize = parseFloat(style.fontSize);
      if (!Number.isFinite(fontSize) || fontSize <= 0) continue;
      const text = label.textContent;
      const origin = Math.floor(button.top * dpr);
      const baselinePx = baseline.getBoundingClientRect().top * dpr - origin;
      const centerPx = (button.top + button.height / 2) * dpr - origin;
      const lang = root.getAttribute("lang") || doc.documentElement?.lang || "";
      const key = JSON.stringify([text, style.font, style.letterSpacing, lang, dpr, baselinePx, centerPx]);
      let offset = cache.get(key);
      if (offset === undefined) {
        try {
          canvas.lang = lang;
          context.font = style.font;
          if ("letterSpacing" in context) context.letterSpacing = style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
          const width = context.measureText(text).width;
          const padding = Math.ceil(fontSize * dpr);
          canvas.width = Math.ceil(width * dpr) + padding * 2;
          canvas.height = Math.ceil(button.bottom * dpr) - origin + padding * 2;
          // Resizing clears canvas state. Draw at the actual device-pixel scale.
          context.font = style.font;
          context.fillStyle = "#000";
          context.textBaseline = "alphabetic";
          context.direction = style.direction || "ltr";
          if ("letterSpacing" in context) context.letterSpacing = style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
          context.setTransform(dpr, 0, 0, dpr, 0, 0);
          context.fillText(text, padding / dpr, (baselinePx + padding) / dpr);
          offset = inkCenterOffset(context.getImageData(0, 0, canvas.width, canvas.height), centerPx + padding, dpr);
          if (cache.size >= 64) cache.clear();
          cache.set(key, offset);
        } catch {
          // Canvas can be disabled by browser privacy settings; retain normal flex alignment.
          continue;
        }
      }
      label.style.setProperty("--mh-ink-offset", `${offset}px`);
    }
  }

  function schedule() {
    if (!disposed && frame === null) frame = view.requestAnimationFrame(align);
  }
  function removeResolutionListener() {
    if (resolutionQuery?.removeEventListener) resolutionQuery.removeEventListener("change", resize);
    else resolutionQuery?.removeListener?.(resize);
  }
  function watchResolution() {
    removeResolutionListener();
    resolutionQuery = view.matchMedia?.(`(resolution: ${view.devicePixelRatio || 1}dppx)`) || null;
    if (resolutionQuery?.addEventListener) resolutionQuery.addEventListener("change", resize);
    else resolutionQuery?.addListener?.(resize);
  }
  function resize() {
    const next = ratio();
    if (next !== lastRatio) {
      lastRatio = next;
      cache.clear();
      watchResolution();
    }
    schedule();
  }
  function fontsChanged() { cache.clear(); schedule(); }
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (frame !== null) view.cancelAnimationFrame?.(frame);
    frame = null;
    removeResolutionListener();
    view.removeEventListener("resize", resize);
    doc.fonts?.removeEventListener?.("loadingdone", fontsChanged);
    signal?.removeEventListener("abort", dispose);
    cache.clear();
  }
  view.addEventListener("resize", resize);
  doc.fonts?.addEventListener?.("loadingdone", fontsChanged);
  doc.fonts?.ready?.then(fontsChanged, () => {});
  signal?.addEventListener("abort", dispose, { once: true });
  watchResolution();
  return { schedule, dispose };
}
