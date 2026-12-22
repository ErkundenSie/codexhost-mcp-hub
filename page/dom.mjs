/**
 * Shared DOM builder and formatting helpers for MCP Hub page modules.
 */

import { setOwnValue } from "../shared/models.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

/** RPC responses can arrive out of order, even when backend mutations are serialized. */
export function acceptOverview(state, overview) {
  if (!overview || (overview.revisionEpoch === state.overview?.revisionEpoch &&
      overview.revision < state.overview?.revision)) return false;
  state.overview = overview;
  state.gatewayRuntime = overview.gateway?.runtime || null;
  return true;
}

export function svgEl(tag, attrs = {}, children = []) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child) node.appendChild(child);
  }
  return node;
}

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  let deferredValue;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "className") node.className = v;
    else if (k === "text") node.textContent = String(v);
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === "value") {
      deferredValue = v;
    } else if (k === "checked" || k === "disabled") {
      node[k] = v;
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  if (deferredValue !== undefined) {
    node.value = deferredValue;
  }
  return node;
}

export function parseKvLines(text, sep) {
  const out = {};
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(sep);
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + sep.length).trim();
    if (k) setOwnValue(out, k, v);
  }
  return out;
}

export function formatKvLines(obj, sep) {
  if (!obj || typeof obj !== "object") return "";
  return Object.entries(obj)
    .map(([k, v]) => `${k}${sep}${v}`)
    .join("\n");
}

export function formatTransportPreview(transport) {
  if (!transport) return "";
  if (transport.type === "stdio") {
    return [transport.command, ...(transport.args ?? [])].join(" ");
  }
  return transport.url || "";
}

export function formatDate(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

/** Soft directory-boundary breaks preserve the literal path and text selection. */
export function pathText(value) {
  const parts = String(value ?? "").split(/([/\\])/);
  const nodes = [];
  for (const part of parts) {
    if (!part) continue;
    nodes.push(document.createTextNode(part));
    if (part === "/" || part === "\\") nodes.push(el("wbr"));
  }
  return nodes;
}

/** Small inline SVG set; no icon font, network request or runtime dependency. */
export function icon(name, size = 14) {
  const paths = {
    code: ["m8 5-7 7 7 7", "m16 5 7 7-7 7", "m14 3-4 18"],
    search: ["m21 21-5-5", "M19 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0"],
    shield: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z", "m8 12 3 3 5-6"],
    copy: ["M9 9h12v12H9z", "M5 15H3V3h12v2"],
    plus: ["M12 4v16", "M4 12h16"],
    key: ["M15 7a5 5 0 1 1-10 0 5 5 0 0 1 10 0", "m12 11 9 9", "m16 15 3-3", "m19 18 3-3"],
    trash: ["M3 6h18", "M9 6V3h6v3", "m5 6 1 15h12l1-15", "M10 10v7", "M14 10v7"],
    chevron: ["m9 5 7 7-7 7"],
    chevronLeft: ["m15 5-7 7 7 7"],
    chevronDown: ["m6 9 6 6 6-6"],
    test: ["M2 12h4l2.5-7 5 14 2.5-7h6"],
    edit: ["m4 16 12-12a2.8 2.8 0 0 1 4 4L8 20l-5 1Z", "m14 6 4 4"],
    clock: ["M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20", "M12 6v6l4 2"],
    arrowsBidirectional: ["M4 8h16", "m16 4 4 4-4 4", "M20 16H4", "m8 12-4 4 4 4"],
    package: ["m12 3 9 5v8l-9 5-9-5V8Z", "m3 8 9 5 9-5", "M12 13v8", "m7.5 5.5 9 5"],
    layers: ["m12 3 9 5-9 5-9-5Z", "m3 12 9 5 9-5", "m3 16 9 5 9-5"],
    sync: ["M20 10a8 8 0 0 0-13.5-4L4 8", "M4 3v5h5", "M4 14a8 8 0 0 0 13.5 4l2.5-2", "M20 21v-5h-5"],
    database: ["M21 6c0 2-4 3-9 3S3 8 3 6s4-3 9-3 9 1 9 3Z", "M3 6v12c0 2 4 3 9 3s9-1 9-3V6", "M3 12c0 2 4 3 9 3s9-1 9-3"],
    fileCheck: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6", "m9 15 2 2 4-4"],
    folderSearch: ["M10 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v3", "M21 16a4 4 0 1 1-8 0 4 4 0 0 1 8 0", "m20 19 2 3"],
    refresh: ["M21 3v6h-6", "M21 9a9 9 0 1 0 .4 5"],
    restore: ["M3 4v7h7", "M3 11a9 9 0 1 1 2.6 6.4", "M12 7v5l3 2"],
    close: ["M18 6 6 18", "m6 6 12 12"],
    info: ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0", "M12 11v6", "M12 7h.01"],
    helpCircle: ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0", "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 17h.01"],
    server: ["M2 5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5Z", "M2 15a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4Z", "M6 7h.01", "M6 17h.01"],
    moon: ["M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"],
    eye: ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"],
    eyeOff: ["M10.7 5.1A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a18 18 0 0 1-3.2 4.3", "M6.6 6.6A17.7 17.7 0 0 0 2 12s3.5 7 10 7a10.4 10.4 0 0 0 5.4-1.6", "M14.1 14.1a3 3 0 0 1-4.2-4.2", "M2 2l20 20"],
    cpu: ["M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z", "M9 9h6v6H9Z", "M15 2v2", "M15 20v2", "M2 15h2", "M2 9h2", "M20 15h2", "M20 9h2", "M9 2v2", "M9 20v2"],
    gauge: ["m12 14 4-4", "M3.34 19a10 10 0 1 1 17.32 0"],
    radio: ["M4.9 19.1C1 15.2 1 8.8 4.9 4.9", "M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5", "M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4", "M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5", "M19.1 4.9C23 8.8 23 15.1 19.1 19"],
    sliders: ["M21 4h-7", "M10 4H3", "M21 12h-9", "M8 12H3", "M21 20h-5", "M12 20H3", "M14 2v4", "M8 10v4", "M16 18v4"],
    terminal: ["m4 17 6-6-6-6", "M12 19h8"],
    folder: ["M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"],
    checkCircle: ["M22 11.08V12a10 10 0 1 1-5.93-9.14", "M22 4 12 14.01l-3-3"],
    power: ["M18.36 6.64a9 9 0 1 1-12.73 0", "M12 2v10"],
    check: ["M20 6 9 17l-5-5"],
    alertTriangle: ["m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z", "M12 9v4", "M12 17h.01"],
    loader: ["M21 12a9 9 0 1 1-6.219-8.56"],
  };
  return svgEl("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none",
    stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round",
    "stroke-linejoin": "round", "aria-hidden": "true" },
    (paths[name] || paths.code).map(d => svgEl("path", { d })));
}

let brandSvgSeq = 0;

/** Vector match for `assets/icon.png` so the in-page brand icon stays consistent with the host plugin icon. */
export function brandIcon(size = 46) {
  const seq = ++brandSvgSeq;
  const bgId = `mh-brand-bg-${seq}`;
  const glowId = `mh-brand-glow-${seq}`;
  const nodes = [
    [76, 76],
    [180, 76],
    [76, 180],
    [180, 180],
  ];
  return svgEl(
    "svg",
    { width: size, height: size, viewBox: "0 0 256 256", fill: "none", "aria-hidden": "true" },
    [
      svgEl("defs", {}, [
        svgEl("linearGradient", { id: bgId, x1: "16", y1: "0", x2: "240", y2: "256", gradientUnits: "userSpaceOnUse" }, [
          svgEl("stop", { offset: "0%", "stop-color": "#2563eb" }),
          svgEl("stop", { offset: "100%", "stop-color": "#1e3a8a" }),
        ]),
        svgEl("radialGradient", {
          id: glowId,
          cx: "0",
          cy: "0",
          r: "1",
          gradientUnits: "userSpaceOnUse",
          gradientTransform: "translate(76 42) rotate(50) scale(170)",
        }, [
          svgEl("stop", { offset: "0%", "stop-color": "#93c5fd", "stop-opacity": "0.34" }),
          svgEl("stop", { offset: "100%", "stop-color": "#93c5fd", "stop-opacity": "0" }),
        ]),
      ]),
      svgEl("rect", { x: 0, y: 0, width: 256, height: 256, rx: 58, fill: `url(#${bgId})` }),
      svgEl("rect", { x: 0, y: 0, width: 256, height: 256, rx: 58, fill: `url(#${glowId})` }),
      svgEl("rect", { x: 2, y: 2, width: 252, height: 252, rx: 56, stroke: "#ffffff", "stroke-opacity": "0.18", "stroke-width": 4 }),
      svgEl("circle", { cx: 128, cy: 128, r: 74, stroke: "#ffffff", "stroke-opacity": "0.26", "stroke-width": 10 }),
      ...nodes.map(([nx, ny]) =>
        svgEl("line", { x1: 128, y1: 128, x2: nx, y2: ny, stroke: "#ffffff", "stroke-opacity": "0.72", "stroke-width": 11, "stroke-linecap": "round" }),
      ),
      ...nodes.map(([cx, cy]) => svgEl("circle", { cx, cy, r: 18, fill: "#ffffff" })),
      svgEl("circle", { cx: 128, cy: 128, r: 32, fill: "#ffffff" }),
      svgEl("circle", { cx: 128, cy: 128, r: 13, fill: "#2563eb" }),
    ],
  );
}

/** One scroll owner and identical metrics keep gutter and unwrapped text baselines aligned. */
export function codeEditor(attrs = {}) {
  const { onInput, ...rest } = attrs;
  const gutter = el("pre", { className: "mh-code-gutter", "aria-hidden": "true" });
  const update = value => { gutter.textContent = Array.from({ length: String(value || "").split("\n").length }, (_, i) => i + 1).join("\n"); };
  update(attrs.value);
  const input = el("textarea", { ...rest, className: "mh-code-input", spellcheck: "false", wrap: "off",
    onInput: e => { update(e.target.value); onInput?.(e); },
    onScroll: e => { gutter.scrollTop = e.target.scrollTop; },
  });
  return el("div", { className: "mh-code-editor" }, [gutter, input]);
}

/** Custom dropdown menu replacing native OS select popups with consistent light/dark UI. */
export function selectDropdown({
  id,
  state,
  render,
  value,
  options,
  onChange,
  disabled = false,
  ariaLabel,
  keepFocus,
  triggerId,
  wrapClassName = "",
  triggerClassName = "",
  align = "left",
  minMenuWidth = 0,
}) {
  const strVal = String(value ?? "");
  const isOpen = !disabled && state.openDropdownId === id;
  const activeOption = options.find((opt) => String(opt.value) === strVal) || options[0] || { value: "", label: "" };
  const close = () => {
    if (state.openDropdownId === id) {
      state.openDropdownId = null;
      render();
    }
  };
  const selectValue = (nextVal) => {
    state.openDropdownId = null;
    if (String(nextVal) !== strVal) {
      onChange?.(nextVal);
    } else {
      render();
    }
  };

  const trigger = el(
    "button",
    {
      type: "button",
      id: triggerId || undefined,
      className: `mh-dd-trigger ${triggerClassName} ${isOpen ? "is-open" : ""}`.trim(),
      role: "combobox",
      "aria-haspopup": "listbox",
      "aria-expanded": String(isOpen),
      "aria-label": ariaLabel || undefined,
      "data-value": strVal,
      "data-keep-focus": keepFocus || undefined,
      disabled,
      onClick: (e) => {
        e.stopPropagation();
        if (disabled) return;
        state.openMoreId = null;
        state.openDropdownId = isOpen ? null : id;
        render();
      },
      onKeydown: (e) => {
        if (disabled) return;
        if (e.key === "Escape" && isOpen) {
          e.preventDefault();
          e.stopPropagation();
          close();
          return;
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          if (!isOpen) {
            state.openMoreId = null;
            state.openDropdownId = id;
            render();
            return;
          }
          const idx = options.findIndex((opt) => String(opt.value) === strVal);
          const delta = e.key === "ArrowDown" ? 1 : -1;
          const nextIdx = (idx + delta + options.length) % options.length;
          if (options[nextIdx]) onChange?.(options[nextIdx].value);
        }
      },
    },
    [
      el("span", { className: "mh-dd-value", text: activeOption.label }),
      el("span", { className: "mh-dd-chevron", "aria-hidden": "true" }, [icon("chevronDown", 12)]),
    ],
  );

  const menu = isOpen
    ? el(
        "div",
        {
          className: `mh-dd-menu ${align === "right" ? "is-right" : ""}`.trim(),
          role: "listbox",
          "aria-label": ariaLabel || undefined,
          style: minMenuWidth ? `min-width:max(100%,${minMenuWidth}px)` : undefined,
          onClick: (e) => e.stopPropagation(),
        },
        options.map((opt) => {
          const selected = String(opt.value) === strVal;
          return el(
            "button",
            {
              type: "button",
              className: `mh-dd-option ${selected ? "is-selected" : ""}`.trim(),
              role: "option",
              "aria-selected": String(selected),
              "data-value": String(opt.value),
              onClick: () => selectValue(opt.value),
            },
            [
              el("span", { className: "mh-dd-option-label", text: opt.label }),
              selected
                ? el("span", { className: "mh-dd-option-check", "aria-hidden": "true" }, [icon("check", 13)])
                : null,
            ],
          );
        }),
      )
    : null;

  if (menu && typeof window !== "undefined") {
    window.requestAnimationFrame?.(() => {
      if (!menu.isConnected || !trigger.isConnected) return;
      const rect = trigger.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const scrollHost = trigger.closest?.(".mh-gw-dr-body, .mh-modal-body");
      const bounds = scrollHost ? scrollHost.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const spaceBelow = Math.min(window.innerHeight, bounds.bottom) - rect.bottom - 10;
      const spaceAbove = rect.top - Math.max(0, bounds.top) - 10;
      const menuHeight = Math.min(menuRect.height || 180, 260);
      if (spaceBelow < menuHeight && spaceAbove > spaceBelow) {
        menu.classList.add("is-up");
      } else {
        menu.classList.remove("is-up");
      }
    });
  }

  return el("div", { className: `mh-dd-wrap ${wrapClassName} ${isOpen ? "is-open" : ""}`.trim() }, [trigger, menu]);
}
