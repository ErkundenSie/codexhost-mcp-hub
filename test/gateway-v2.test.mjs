import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { createDefaultGateway, normalizeGatewayConfig } from "../backend/store.mjs";
import { GatewayDaemonClient } from "../backend/gateway-client.mjs";
import { LocalMcpGateway } from "../backend/gateway-core.mjs";
import { transportSignature } from "../shared/models.mjs";
import { buildDaemonLaunchCommand } from "../shared/gateway-command.mjs";
import { createTranslator } from "../shared/i18n.mjs";
import { renderGatewayTab } from "../page/tabs/gateway.mjs";
import { renderServersTab } from "../page/tabs/servers.mjs";
import { mount } from "../page/index.mjs";
import { createHeaderTextAligner, inkCenterOffset } from "../page/text-alignment.mjs";
import { FixtureElement, installFixtureDom, findButton, installTrackedUiTimeouts } from "./dom-fixture.mjs";

const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(t, invoke) {
  installFixtureDom(t);
  const upstream = { serverId: "s", slug: "echo", status: "running", cachedToolCount: 2,
    cachedTools: [{ name: "Echo", description: "Find NEEDLE" }, { name: "empty", description: "" }] };
  const overview = { revision: 1, revisionEpoch: "test", platform: "win32", dataDir: "C:/data/$home",
    features: { gatewayEnabled: true }, targets: [], servers: [{ id: "s", name: "echo", enabled: true,
      transport: { type: "stdio", command: "node" } }],
    gateway: { ...createDefaultGateway(), enabled: true, token: "test-token", hostedServerIds: ["s"],
      runtime: { listening: true, port: 18766, upstreams: [upstream] } } };
  const state = { overview }; const calls = [], toasts = [];
  const ctx = { state, t: createTranslator("en"), render() {}, showToast: (...args) => toasts.push(args),
    api: { backend: { invoke: async (method, params) => {
      calls.push({ method, params }); return invoke ? invoke(method, params, overview) : structuredClone(overview);
    } } } };
  const render = () => renderGatewayTab(ctx);
  const open = async () => { await render().querySelector(".mh-gw-open-config-btn").fire("click"); return render(); };
  return { state, overview, upstream, calls, toasts, ctx, render, open };
}

test("gateway hero explains shared access without a trailing full stop in either locale", t => {
  const h = setup(t);
  const descriptions = {
    "zh-CN": "为多个 AI 提供统一的 MCP 入口，共用本地服务进程，减少重复启动和工具调用的上下文占用",
    en: "Provide one MCP entry point for multiple AIs, share local service processes, and reduce duplicate starts and tool-call context usage",
  };
  for (const [locale, expected] of Object.entries(descriptions)) {
    h.ctx.t = createTranslator(locale);
    const text = h.render().querySelector(".mh-gw-hero-desc").textContent;
    assert.equal(text, expected);
    assert.doesNotMatch(text, /[。.]$/);
  }
  assert.equal(h.calls.length, 0, "rendering the description must not change gateway state");
});

test("routing descriptions match approved copy and preserve the unified description in both locales", async t => {
  const h = setup(t);
  await h.open();
  const descriptions = {
    "zh-CN": {
      "per-server": "每个 MCP 使用独立入口，保留原服务名和工具名，沿用原有调用方式，兼容性最好。",
      code: "仅暴露 search + execute 两个元工具，AI 在受限 Node 执行器中（非 OS 安全沙箱）用短 JS 编排多个 MCP 并在本地过滤结果，大幅节省上下文 Token，如调用不稳定时建议切换「分服务」。",
      unified: "把多个服务合并成一个 AI 配置项。工具名会加上服务前缀，适合希望减少配置项的用户。",
    },
    en: {
      "per-server": "Each MCP uses a separate endpoint, preserving the original service and tool names and existing calling conventions for the best compatibility.",
      code: "Expose only search + execute meta-tools. The AI runs short JS in a restricted Node runner (not an OS security sandbox) to orchestrate multiple MCPs and filter results locally, greatly reducing context tokens. If calls are unreliable, switch to Per-server.",
      unified: "Combine hosted services into one AI configuration entry. Tool names gain a service prefix.",
    },
  };
  for (const [locale, modes] of Object.entries(descriptions)) {
    h.ctx.t = createTranslator(locale);
    for (const [mode, expected] of Object.entries(modes)) {
      await h.render().querySelector(`[data-keep-focus="gateway-routing-${mode}"]`).fire("click");
      assert.equal(h.state.gatewayDrawerDraft.routingMode, mode);
      assert.ok(h.render().querySelectorAll(".mh-gw-field-desc").some(node => node.textContent === expected));
    }
  }
  assert.equal(h.calls.length, 0, "previewing copy must not save configuration");
});

test("config drawer spacing is scoped and preserves the tools drawer rhythm", async t => {
  const h = setup(t);
  const config = (await h.open()).querySelector(".mh-gw-config-body");
  assert.equal(config.getAttribute("data-scroll-region"), "gateway-drawer");
  assert.equal(config.querySelectorAll(".mh-gw-dr-divider").length, 2);
  assert.equal(config.querySelectorAll(".mh-gw-form-row-2").length, 2);
  const pageCss = await readFile(new URL("../page/style.css", import.meta.url), "utf8");
  const webCss = await readFile(new URL("../web/style.css", import.meta.url), "utf8");
  assert.equal(webCss, pageCss);
  assert.match(pageCss, /\.mh-gw-config-body\s*\{\s*gap:16px\s*\}/);
  assert.match(pageCss, /\.mh-gw-config-body>\.mh-gw-dr-divider\s*\{\s*margin-block:-4px\s*\}/);
  assert.match(pageCss, /\.mh-gw-config-body \.mh-gw-field\s*\{\s*gap:8px\s*\}/);
  assert.match(pageCss, /\.mh-gw-config-body \.mh-gw-field-desc\+\.mh-gw-coexist-row\s*\{\s*margin-top:4px\s*\}/);
  assert.match(pageCss, /\.mh-gw-dr-body\s*\{[^}]*padding:20px 24px;[^}]*gap:20px/);
  assert.match(pageCss, /\.mh-gw-tools-list\s*\{\s*padding:16px 24px;\s*gap:10px\s*\}/);
  await findButton(h.render(), "Cancel").fire("click");
  h.state.gatewayToolsServerId = "s";
  const tools = h.render().querySelector(".mh-gw-tools-list");
  assert.ok(tools);
  assert.equal(tools.className.includes("mh-gw-config-body"), false);
  assert.equal(h.calls.length, 0);
});

test("mounted drawers animate on entry but not dropdown, draft or search re-renders", async t => {
  const h = setup(t);
  const root = new FixtureElement("root");
  const abort = new AbortController();
  const unmount = await mount(root, {
    locale: "en", signal: abort.signal,
    onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke: async method => method === "gateway/runtime" ? h.overview.gateway.runtime : h.overview },
  });
  t.after(() => { abort.abort(); unmount(); });
  assert.deepEqual(root.querySelectorAll(".mh-header-label").map(node => node.textContent), ["Quick Config", "Add MCP"]);
  for (const marker of root.querySelectorAll(".mh-text-baseline")) {
    assert.equal(marker.getAttribute("aria-hidden"), "true");
    assert.equal(marker.textContent, "");
  }
  const entering = () => root.querySelector(".mh-gw-drawer-backdrop")?.classList.contains("is-entering");
  await findButton(root, "Local Gateway").fire("click");
  await root.querySelector(".mh-gw-open-config-btn").fire("click");
  assert.equal(entering(), true);
  const idle = root.querySelector('[id="mh-gw-idle-select"]');
  idle.focus(); await idle.fire("click");
  assert.equal(entering(), false);
  assert.ok(root.querySelector(".mh-dd-menu"));
  await root.querySelector(".mh-dd-menu").querySelector('[data-value="300"]').fire("click");
  assert.equal(root.querySelector(".mh-dd-menu"), null);
  assert.equal(root.querySelector('[id="mh-gw-idle-select"]').getAttribute("data-value"), "300");
  assert.equal(entering(), false);
  await root.querySelector('[data-keep-focus="gateway-routing-code"]').fire("click");
  assert.equal(entering(), false);
  const port = root.querySelector('[id="mh-gw-port-input"]');
  port.value = "19000"; await port.fire("input");
  assert.equal(entering(), false);
  await findButton(root, "Cancel").fire("click");
  assert.equal(entering(), undefined);
  await root.querySelector(".mh-gw-open-config-btn").fire("click");
  assert.equal(entering(), true, "reopening should retain the entrance animation");
  await findButton(root, "Cancel").fire("click");
  await root.querySelector(".mh-gw-tools-btn").fire("click");
  assert.equal(entering(), true);
  const search = root.querySelector(".mh-gw-tools-search-input");
  search.value = "Echo"; await search.fire("input");
  assert.equal(entering(), false, "tool searches must not replay drawer entry either");
  const css = await readFile(new URL("../page/style.css", import.meta.url), "utf8");
  assert.doesNotMatch(css.match(/\.mh-gw-scrim\s*\{[^}]*\}/)[0], /animation:/);
  assert.doesNotMatch(css.match(/\.mh-gw-drawer\s*\{[^}]*\}/)[0], /animation:/);
  assert.match(css, /\.mh-gw-drawer-backdrop\.is-entering>\.mh-gw-scrim\s*\{\s*animation:mh-gw-fade/);
  assert.match(css, /\.mh-gw-drawer-backdrop\.is-entering>\.mh-gw-drawer\s*\{\s*animation:mh-gw-slide/);
});

test("header and gateway badge labels use full text metrics without shifting their containers", async t => {
  const h = setup(t);
  for (const locale of ["zh-CN", "en"]) {
    h.ctx.t = createTranslator(locale);
    const view = h.render();
    for (const pill of view.querySelectorAll(".mh-gw-status-pill")) {
      assert.ok(pill.querySelector(".mh-gw-status-label")?.textContent);
      assert.ok(pill.querySelector(".mh-gw-dot"));
    }
    const proto = view.querySelector(".mh-gw-proto-tag");
    assert.equal(proto.querySelector(".mh-gw-proto-label").textContent, "stdio");
    assert.equal(proto.textContent, "stdio");
  }
  const css = await readFile(new URL("../page/style.css", import.meta.url), "utf8");
  assert.match(css, /\.mh-header-actions \.mh-btn>span\s*\{\s*line-height:1\.4;\s*text-box:normal;\s*position:relative;\s*top:var\(--mh-ink-offset,0px\)\s*\}/);
  assert.match(css, /\.mh-gw-status-label,\.mh-gw-proto-label\s*\{\s*line-height:1\.4;\s*text-box:trim-both text\s*\}/);
  assert.match(css, /\.mh-gw-status-pill\s*\{[^}]*height:22px/);
  assert.match(css, /\.mh-gw-proto-tag\s*\{[^}]*height:18px/);
  assert.equal(await readFile(new URL("../web/style.css", import.meta.url), "utf8"), css);
});

test("header ink measurement ignores transparency and snaps shifts to physical pixels", () => {
  const image = { width: 2, height: 10, data: new Uint8ClampedArray(80) };
  assert.equal(inkCenterOffset(image, 5, 1.25), 0);
  image.data[(1 * 2 + 0) * 4 + 3] = 127;
  for (const y of [4, 5, 6, 7]) image.data[(y * 2 + 1) * 4 + 3] = 128;
  assert.equal(inkCenterOffset(image, 5, 1.25), -0.8);
  assert.equal(inkCenterOffset(image, 8, 2), 1);
  assert.equal(inkCenterOffset(image, 6, 1), 0);
});

function headerAlignmentFixture() {
  const frames = new Map(), queries = [], events = new EventTarget(), fonts = new EventTarget();
  let nextFrame = 0, scans = 0, ready;
  fonts.ready = new Promise(resolve => { ready = resolve; });
  const context = {
    font: "", letterSpacing: "0px", measureText: () => ({ width: 52 }),
    setTransform() {}, fillText() {},
    getImageData: () => {
      scans++;
      const image = { width: 1, height: 80, data: new Uint8ClampedArray(320) };
      const top = Math.round(20 * view.devicePixelRatio + 5);
      for (let y = top; y < top + 12; y++) image.data[y * 4 + 3] = 255;
      return image;
    },
  };
  const view = {
    devicePixelRatio: 1,
    getComputedStyle: () => ({ font: "13px sans-serif", fontSize: "13px", letterSpacing: "normal", direction: "ltr" }),
    requestAnimationFrame(fn) { const id = ++nextFrame; frames.set(id, fn); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    addEventListener: (...args) => events.addEventListener(...args),
    removeEventListener: (...args) => events.removeEventListener(...args),
    matchMedia(query) {
      const changes = new Set();
      const entry = { query, changes, addEventListener: (_, fn) => changes.add(fn), removeEventListener: (_, fn) => changes.delete(fn) };
      queries.push(entry); return entry;
    },
  };
  const values = new Map();
  const label = { textContent: "快速配置", style: { setProperty: (key, value) => values.set(key, value) },
    parentElement: { getBoundingClientRect: () => ({ top: 10, bottom: 46, width: 100, height: 36 }) },
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 34 + parseFloat(values.get("--mh-ink-offset") || "0") }) }),
  };
  const root = { isConnected: true, getAttribute: () => "zh-CN", querySelectorAll: () => [label],
    ownerDocument: { defaultView: view, fonts, createElement: () => ({ getContext: () => context }) },
  };
  const flush = () => { const pending = [...frames.values()]; frames.clear(); for (const fn of pending) fn(); };
  return { root, view, frames, queries, values, fonts, ready, flush, context, scans: () => scans,
    resize: () => events.dispatchEvent(new Event("resize")),
    changeDpr(dpr) { view.devicePixelRatio = dpr; for (const fn of [...queries.at(-1).changes]) fn(); },
  };
}

test("header alignment recalibrates on monitor changes without accumulating offsets", async () => {
  const h = headerAlignmentFixture(), controller = new AbortController();
  const aligner = createHeaderTextAligner(h.root, controller.signal);
  try {
    aligner.schedule(); aligner.schedule(); h.resize();
    assert.equal(h.frames.size, 1, "renders and resizes should share one animation frame");
    h.flush();
    assert.equal(h.values.get("--mh-ink-offset"), "0px");
    assert.equal(h.scans(), 1);
    aligner.schedule(); h.flush(); assert.equal(h.scans(), 1, "unchanged labels use the bounded cache");
    const originalQuery = h.queries.at(-1);
    h.changeDpr(1.25); h.flush();
    assert.equal(originalQuery.changes.size, 0);
    assert.match(h.queries.at(-1).query, /1\.25dppx/);
    assert.equal(h.values.get("--mh-ink-offset"), "3.2px");
    aligner.schedule(); h.flush();
    assert.equal(h.values.get("--mh-ink-offset"), "3.2px", "measure unshifted baselines, not previous offsets");
    assert.equal(h.scans(), 2);
    h.changeDpr(1); h.flush();
    assert.equal(h.values.get("--mh-ink-offset"), "0px");
    assert.equal(h.scans(), 3);
    h.fonts.dispatchEvent(new Event("loadingdone")); h.flush(); assert.equal(h.scans(), 4);
    aligner.schedule(); controller.abort();
    assert.equal(h.frames.size, 0);
    assert.equal(h.queries.at(-1).changes.size, 0);
    h.resize(); h.fonts.dispatchEvent(new Event("loadingdone")); h.ready(); await Promise.resolve();
    aligner.schedule(); assert.equal(h.frames.size, 0, "late font and resize callbacks stay stopped after abort");
  } finally { aligner.dispose(); }
});

test("header alignment disposes cleanly and retains flex fallback when canvas is blocked", () => {
  const h = headerAlignmentFixture(), aligner = createHeaderTextAligner(h.root);
  aligner.schedule(); aligner.dispose(); aligner.dispose();
  h.resize(); assert.equal(h.frames.size, 0);
  assert.equal(h.queries.at(-1).changes.size, 0);
  h.context.getImageData = () => { throw new Error("Canvas blocked"); };
  const fallback = createHeaderTextAligner(h.root);
  try {
    fallback.schedule(); assert.doesNotThrow(h.flush);
    assert.equal(h.values.get("--mh-ink-offset"), "0px");
  } finally { fallback.dispose(); }
  h.root.ownerDocument.createElement = () => ({ getContext() { throw new Error("Canvas disabled"); } });
  assert.doesNotThrow(() => { const noop = createHeaderTextAligner(h.root); noop.schedule(); noop.dispose(); });
  assert.doesNotThrow(() => { const noop = createHeaderTextAligner({}); noop.schedule(); noop.dispose(); });
});

test("idle policy defaults to 900 and preserves disabled, historical and custom policies", () => {
  assert.equal(createDefaultGateway().idleSleepSeconds, 900);
  for (const value of [undefined, null, "", -1, NaN, Infinity, 86401])
    assert.equal(normalizeGatewayConfig({ idleSleepSeconds: value }).idleSleepSeconds, 900);
  for (const value of [0, 60, 300, 900, 3600, 120, 86400])
    assert.equal(normalizeGatewayConfig({ idleSleepSeconds: value }).idleSleepSeconds, value);
});
for (const seconds of [60, 900, 3600, 120]) test(`drawer retains idle policy ${seconds} on save`, async t => {
  const h = setup(t); h.overview.gateway.idleSleepSeconds = seconds;
  await h.open(); const select = h.render().querySelector('[id="mh-gw-idle-select"]');
  assert.equal(select.getAttribute("data-value"), String(seconds));
  await select.fire("click");
  assert.ok(h.render().querySelectorAll(".mh-dd-option").some(n => n.getAttribute("data-value") === String(seconds)));
  h.state.openDropdownId = null;
  const port = h.render().querySelector('[id="mh-gw-port-input"]'); port.value = "19000"; await port.fire("input");
  await h.render().querySelector(".mh-gw-save-config-btn").fire("click"); await h.state._gwQueue;
  assert.equal(h.calls[0].params.idleSleepSeconds, seconds);
  assert.equal(h.calls[0].params.port, 19000);
  assert.equal(h.state.gatewayConfigOpen, false);
});
test("invalid ports never write; cancel discards drafts; failed save retains draft", async t => {
  const h = setup(t, () => { throw new Error("write failed"); }); await h.open();
  for (const value of ["", "1023", "65536", "18766.5", "NaN"]) {
    const input = h.render().querySelector('[id="mh-gw-port-input"]'); input.value = value; await input.fire("input");
    await h.render().querySelector(".mh-gw-save-config-btn").fire("click");
  }
  assert.equal(h.calls.length, 0); assert.equal(h.toasts.length, 5);
  await findButton(h.render(), "Cancel").fire("click");
  assert.equal(h.state.gatewayDrawerDraft, null); await h.open();
  assert.equal(h.state.gatewayDrawerDraft.port, "18766");
  h.state.gatewayDrawerDraft.port = "19000";
  await h.render().querySelector(".mh-gw-save-config-btn").fire("click"); await h.state._gwQueue;
  assert.equal(h.state.gatewayConfigOpen, true); assert.equal(h.state.gatewayDrawerDraft.port, "19000");
});
test("description budget uses progressive disclosure inside per-server Code card with localized presets", async t => {
  const h = setup(t);
  await h.open();
  assert.equal(h.render().querySelector('[id="mh-gw-desc-budget-select"]'), null, "hidden when per-server Code Mode is OFF");

  await h.render().querySelector('[data-keep-focus="gateway-per-server-code"]').fire("click");
  for (const locale of ["en", "zh-CN"]) {
    h.ctx.t = createTranslator(locale);
    const root = h.render();
    const card = root.querySelector(".is-stacked");
    assert.ok(card && card.classList.contains("mh-gw-coexist-row"), "per-server Code card should use stacked layout");
    assert.equal(card.querySelector(".mh-gw-coexist-main").querySelector(".mh-gw-help-tip").textContent, h.ctx.t("gatewayPerServerCodeTooltip"));
    const sub = card.querySelector(".mh-gw-coexist-sub");
    assert.ok(sub, "budget row should nest inside the per-server Code card");
    const trigger = sub.querySelector('[id="mh-gw-desc-budget-select"]');
    assert.equal(trigger.getAttribute("data-value"), "4000");
    assert.equal(trigger.disabled, false);
    assert.equal(trigger.querySelector(".mh-dd-value").textContent, h.ctx.t("gatewayPerServerDescBudget4k"));
    assert.equal(sub.querySelector('[for="mh-gw-desc-budget-select"]').textContent, h.ctx.t("gatewayPerServerDescBudgetLabel"));
    assert.equal(sub.querySelector(".mh-gw-coexist-sub-hint").textContent, h.ctx.t("gatewayPerServerDescBudgetShortHint"));
    assert.equal(sub.querySelector(".mh-gw-help-tip").textContent, h.ctx.t("gatewayPerServerDescBudgetTooltip"));
  }

  await h.render().querySelector('[id="mh-gw-desc-budget-select"]').fire("click");
  assert.deepEqual(
    h.render().querySelectorAll(".mh-dd-option").map(n => n.getAttribute("data-value")),
    ["2000", "4000", "8000", "16000"],
  );

  h.state.gatewayConfigBusy = true;
  assert.equal(h.render().querySelector('[id="mh-gw-desc-budget-select"]').disabled, true);
  h.state.gatewayConfigBusy = false;

  for (const mode of ["unified", "code"]) {
    h.state.openDropdownId = "gateway-desc-budget";
    await h.render().querySelector(`[data-keep-focus="gateway-routing-${mode}"]`).fire("click");
    assert.equal(h.render().querySelector('[id="mh-gw-desc-budget-select"]'), null);
    assert.equal(h.state.openDropdownId, null);
  }

  await h.render().querySelector('[data-keep-focus="gateway-routing-per-server"]').fire("click");
  h.state.openDropdownId = "gateway-desc-budget";
  await h.render().querySelector('[data-keep-focus="gateway-per-server-code"]').fire("click");
  assert.equal(h.render().querySelector('[id="mh-gw-desc-budget-select"]'), null);
  assert.equal(h.state.openDropdownId, null);

  await h.render().querySelector('[data-keep-focus="gateway-code-coexist"]').fire("click");
  assert.equal(h.render().querySelector('[id="mh-gw-desc-budget-select"]'), null);
  assert.equal(h.calls.length, 0);
});

test("description budget presets save, preserve custom config values, reopen, and cancel without writes", async t => {
  const h = setup(t, (_method, params, overview) => {
    Object.assign(overview.gateway, normalizeGatewayConfig({ ...overview.gateway, ...params }));
    return structuredClone(overview);
  });
  h.overview.gateway.perServerCodeMode = true;
  await h.open();

  const pick = async value => {
    await h.render().querySelector('[id="mh-gw-desc-budget-select"]').fire("click");
    await h.render().querySelector(".mh-dd-menu").querySelector(`[data-value="${value}"]`).fire("click");
  };

  for (const value of ["2000", "16000", "8000"]) {
    await pick(value);
    assert.equal(h.render().querySelector('[id="mh-gw-desc-budget-select"]').getAttribute("data-value"), value);
    await h.render().querySelector(".mh-gw-save-config-btn").fire("click");
    await h.state._gwQueue;
    assert.equal(h.calls.at(-1).method, "gateway/set-config");
    assert.equal(h.calls.at(-1).params.perServerDescBudgetChars, Number(value));
    assert.equal(h.state.gatewayConfigOpen, false);
    await h.open();
    assert.equal(h.render().querySelector('[id="mh-gw-desc-budget-select"]').getAttribute("data-value"), value);
  }

  await pick("2000");
  await findButton(h.render(), "Cancel").fire("click");
  assert.equal(h.calls.length, 3);
  await h.open();
  assert.equal(h.render().querySelector('[id="mh-gw-desc-budget-select"]').getAttribute("data-value"), "8000");
  await h.render().querySelector(".mh-gw-save-config-btn").fire("click");
  assert.equal(h.calls.length, 3, "unchanged budget must not write");

  // Custom persisted value stays visible and preserved across unrelated saves
  h.overview.gateway.perServerDescBudgetChars = 8192;
  h.state.overview.gateway.perServerDescBudgetChars = 8192;
  for (const [locale, expected] of [["en", "8,192 chars (custom)"], ["zh-CN", "8,192 字符（自定义）"]]) {
    h.ctx.t = createTranslator(locale);
    await h.open();
    const trigger = h.render().querySelector('[id="mh-gw-desc-budget-select"]');
    assert.equal(trigger.getAttribute("data-value"), "8192");
    assert.equal(trigger.querySelector(".mh-dd-value").textContent, expected);
    await trigger.fire("click");
    assert.deepEqual(
      h.render().querySelectorAll(".mh-dd-option").map(n => n.getAttribute("data-value")),
      ["8192", "2000", "4000", "8000", "16000"],
    );
    await findButton(h.render(), h.ctx.t("btnCancel")).fire("click");
  }
  h.ctx.t = createTranslator("en");
  await h.open();
  const port = h.render().querySelector('[id="mh-gw-port-input"]');
  port.value = "19000";
  await port.fire("input");
  await h.render().querySelector(".mh-gw-save-config-btn").fire("click");
  await h.state._gwQueue;
  assert.equal(h.calls.length, 4);
  assert.equal(Object.hasOwn(h.calls.at(-1).params, "perServerDescBudgetChars"), false);
  assert.equal(h.overview.gateway.perServerDescBudgetChars, 8192);
  assert.equal(h.state.overview.gateway.perServerDescBudgetChars, 8192);
});

test("failed description budget save retains the selected draft", async t => {
  const h = setup(t, () => { throw new Error("write failed"); });
  h.overview.gateway.perServerCodeMode = true;
  await h.open();
  await h.render().querySelector('[id="mh-gw-desc-budget-select"]').fire("click");
  await h.render().querySelector(".mh-dd-menu").querySelector('[data-value="8000"]').fire("click");
  await h.render().querySelector(".mh-gw-save-config-btn").fire("click");
  await h.state._gwQueue;
  assert.equal(h.state.gatewayConfigOpen, true);
  assert.equal(h.render().querySelector('[id="mh-gw-desc-budget-select"]').getAttribute("data-value"), "8000");
  assert.equal(h.calls.length, 1);
});

test("token rotation blocks save and scrim dismissal until response settles", async t => {
  let resolve; const h = setup(t, () => new Promise(r => { resolve = r; })); await h.open();
  await h.render().querySelector(".mh-gw-token-row").querySelector('[aria-expanded="false"]').fire("click");
  assert.equal(h.calls.length, 0);
  const confirm = h.render().querySelector(".mh-gw-token-confirm");
  await confirm.querySelector(".mh-gw-btn-danger-solid").fire("click");
  h.state.gatewayDrawerDraft.port = "19000";
  assert.equal(h.render().querySelector(".mh-gw-save-config-btn").disabled, true);
  await h.render().querySelector(".mh-gw-scrim").fire("click");
  assert.equal(h.state.gatewayConfigOpen, true); assert.equal(h.calls.length, 1);
  resolve(structuredClone(h.overview)); await tick(); assert.equal(h.state.gatewayBusy, false);
});
test("tools search matches descriptions case insensitively, renders empty states and serializes reprobes", async t => {
  let resolve; const h = setup(t, () => new Promise(r => { resolve = r; }));
  await h.render().querySelector(".mh-gw-tools-btn").fire("click");
  const search = h.render().querySelector(".mh-gw-tools-search-input");
  assert.ok(search.getAttribute("aria-label")); search.value = " needle "; await search.fire("input");
  assert.equal(h.render().querySelectorAll(".mh-gw-tool-card").length, 1);
  search.value = "missing"; await search.fire("input"); assert.ok(h.render().querySelector(".mh-gw-empty"));
  h.state.gatewayToolsQuery = "";
  const button = h.render().querySelector(".mh-gw-dr-foot-actions").children[0];
  await button.fire("click"); await button.fire("click");
  assert.equal(h.calls.length, 1); assert.deepEqual(h.calls[0].params, { id: "s", force: true, sleepAfterProbe: true });
  assert.equal(h.render().querySelector(".mh-gw-dr-foot-actions").children[0].disabled, true);
  h.upstream.cachedTools = []; h.upstream.cachedToolCount = 0;
  resolve({ overview: structuredClone(h.overview), toolCount: 0 }); await tick();
  assert.ok(h.render().querySelector(".mh-gw-empty")); assert.equal(h.state.gatewayBusyIds.size, 0);
});
test("tools drawer excludes reprobing during sleep or configuration writes", async t => {
  const h = setup(t); h.state.gatewayToolsServerId = "s";
  for (const patch of [{ gatewayBusy: true }, { gatewayConfigBusy: true }, { gatewayBusyIds: new Set(["s"]) }]) {
    Object.assign(h.state, { gatewayBusy: false, gatewayConfigBusy: false, gatewayBusyIds: new Set() }, patch);
    assert.equal(h.render().querySelector(".mh-gw-dr-foot-actions").children[0].disabled, true);
  }
});
test("unmanaged, disabled and offline services have safe action states and consistent filters", async t => {
  const h = setup(t);
  for (const change of [() => h.overview.gateway.hostedServerIds = [], () => { h.overview.gateway.hostedServerIds = ["s"]; h.overview.servers[0].enabled = false; }]) {
    change();
    const row = h.render().querySelector(".mh-gw-tr");
    assert.equal(row.querySelector(".mh-gw-col-tools").textContent, "—");
    assert.ok(row.querySelectorAll("button").filter(b => b.className.includes("mh-gw-btn")).every(b => b.disabled));
  }
  h.overview.servers[0].enabled = true; h.overview.gateway.runtime.listening = false;
  h.state.gatewayFilter = "running"; assert.equal(h.render().querySelectorAll(".mh-gw-tr").length, 0);
});
test("draft launch commands quote shell expansions as literals for both hosts", async t => {
  const h = setup(t); await h.open(); h.state.gatewayDrawerDraft.runtimeMode = "daemon";
  h.state.gatewayDrawerDraft.daemonScriptPath = "C:/scripts/$(whoami)'x.mjs";
  const expected = buildDaemonLaunchCommand(h.state.gatewayDrawerDraft.daemonScriptPath, h.overview.dataDir, "win32");
  assert.equal(h.render().querySelector(".mh-gw-daemon-cmd").textContent, expected);
  assert.ok(expected.includes("''"));
  assert.ok(buildDaemonLaunchCommand("/tmp/$(whoami)'x", "/tmp/$HOME", "linux").includes("'\\''"));
});

test("daemon online/offline snapshots retain only matching cached tool metadata", async t => {
  const server = { id: "s", name: "echo", enabled: true, transport: { type: "stdio", command: "node" } };
  const tools = [{ name: "echo", description: "text", inputSchema: { secret: true } }];
  let catalog = { s: { transportSig: transportSignature(server.transport), tools } };
  const client = new GatewayDaemonClient({ loadCatalog: async () => catalog });
  const cfg = { port: 18766, hostedServerIds: ["s"], token: "token" };
  let snapshot = await client.getRuntimeSnapshot({ cfg, servers: [server], probeDaemon: false });
  assert.deepEqual(snapshot.upstreams[0].cachedTools, [{ name: "echo", description: "text" }]);
  catalog.s.transportSig = "stale";
  snapshot = await client.getRuntimeSnapshot({ cfg, servers: [server], probeDaemon: false });
  assert.deepEqual(snapshot.upstreams[0].cachedTools, []); assert.equal(snapshot.upstreams[0].cachedToolCount, null);
  const gateway = new LocalMcpGateway({ loadCatalog: async () => catalog }); t.after(() => gateway.dispose());
  await gateway.reconcile({ gatewayConfig: { enabled: false, hostedServerIds: ["s"] }, servers: [server] });
  assert.equal(gateway.config.idleSleepSeconds, 900);
  assert.deepEqual((await gateway.getRuntimeSnapshot()).upstreams[0].cachedTools, []);
  const listener = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url === "/health" ? { service: "mcp-sync-hub-gateway", runtimeKind: "daemon" }
      : { listening: true, port: cfg.port, upstreams: [{ serverId: "s", cachedTools: tools.map(({ name, description }) => ({ name, description })) }] }));
  });
  listener.listen(0, "127.0.0.1"); await once(listener, "listening"); cfg.port = listener.address().port;
  t.after(async () => {
    listener.closeAllConnections();
    await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  });
  snapshot = await client.getRuntimeSnapshot({ cfg, servers: [server] });
  assert.equal(snapshot.daemonOnline, true); assert.equal(snapshot.upstreams[0].cachedTools[0].description, "text");
});

test("mounted drawers focus, trap Tab, restore opener on Escape and scrim, and clear copy timers on unmount", async t => {
  const h = setup(t); const controller = new AbortController();
  const root = new FixtureElement("root");
  const timers = installTrackedUiTimeouts(t);
  t.mock.method(globalThis, "setInterval", () => ({})); t.mock.method(globalThis, "clearInterval", () => {});
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async () => {} } }, configurable: true });
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  const unmount = await mount(root, { signal: controller.signal, locale: "en",
    onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke: async method => method === "gateway/runtime" ? h.overview.gateway.runtime : h.overview } });
  t.after(() => { controller.abort(); unmount(); });
  await findButton(root, "Local Gateway").fire("click"); await tick();
  let opener = root.querySelector(".mh-gw-open-config-btn"); opener.focus(); await opener.fire("click");
  let dialog = root.querySelector('[role="dialog"]'); assert.equal(document.activeElement, dialog);
  assert.equal(root.querySelector(".mh-gw-main").getAttribute("inert"), "");
  const tab = new Event("keydown", { cancelable: true }); Object.defineProperty(tab, "key", { value: "Tab" });
  dialog.querySelectorAll("button:not(:disabled), input:not(:disabled), select:not(:disabled)").at(-1).focus();
  window.dispatchEvent(tab); assert.equal(tab.defaultPrevented, true); assert.ok(dialog.contains(document.activeElement));
  const mode = root.querySelector('[data-keep-focus="gateway-runtime-daemon"]');
  mode.focus(); await mode.fire("click");
  assert.equal(document.activeElement === root.querySelector('[data-keep-focus="gateway-runtime-daemon"]'), true);
  const escape = () => { const event = new Event("keydown"); Object.defineProperty(event, "key", { value: "Escape" }); window.dispatchEvent(event); };
  escape(); assert.equal(root.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, root.querySelector(".mh-gw-open-config-btn"));
  root.querySelector(".mh-gw-tools-btn").focus();
  await root.querySelector(".mh-gw-tools-btn").fire("click"); assert.equal(document.activeElement, root.querySelector('[role="dialog"]'));
  escape(); assert.equal(document.activeElement, root.querySelector(".mh-gw-tools-btn"));
  root.querySelector(".mh-gw-open-config-btn").focus();
  await root.querySelector(".mh-gw-open-config-btn").fire("click"); await root.querySelector(".mh-gw-scrim").fire("click");
  assert.equal(document.activeElement, root.querySelector(".mh-gw-open-config-btn"));
  await root.querySelector(".mh-gw-endpoint-chip").fire("click"); await tick();
  // A previous HTTP test may still schedule a native background timeout here.
  const backgroundTimeout = setTimeout(() => {}, 30_000);
  t.after(() => clearTimeout(backgroundTimeout));
  backgroundTimeout.unref();
  assert.equal(timers.size, 2, "Copy feedback and toast must both be tracked");
  unmount(); assert.equal(timers.size, 0);
});

test("runtime refresh cannot overwrite an in-flight upstream sleep", async t => {
  const pending = new Map();
  const h = setup(t, method => new Promise(resolve => pending.set(method, resolve)));
  await findButton(h.render(), createTranslator("en")("gatewayRefreshMem")).fire("click");
  await h.render().querySelector(".mh-gw-row-actions").children[0].fire("click");
  pending.get("gateway/runtime")({ listening: true, upstreams: [{ serverId: "s", status: "running" }] });
  await tick(); assert.equal(h.state.gatewayRuntime, undefined);
  const overview = structuredClone(h.overview); overview.revision++;
  overview.gateway.runtime.upstreams[0].status = "sleeping";
  pending.get("gateway/sleep")({ overview }); await tick();
  assert.equal(h.state.gatewayRuntime.upstreams[0].status, "sleeping");
});
test("copy feedback never creates a timer after disposal; missing drawer service releases state", async t => {
  const h = setup(t); let resolve;
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: () => new Promise(r => { resolve = r; }) } }, configurable: true });
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  await h.render().querySelector(".mh-gw-endpoint-chip").fire("click");
  h.state._gwDisposed = true; resolve(); await tick();
  assert.equal(h.state._gwCopiedTimer, undefined);
  h.state.gatewayToolsServerId = "deleted"; h.state.gatewayToolsQuery = "old";
  assert.equal(h.render().querySelector('[role="dialog"]'), null);
  assert.equal(h.state.gatewayToolsServerId, null); assert.equal(h.state.gatewayToolsQuery, "");
});

test("tools search respects IME composition, uses Clear search label, and prefixes names in unified mode", async t => {
  let renders = 0;
  const h = setup(t);
  const origRender = h.render;
  h.overview.gateway.routingMode = "unified";
  const tab = () => renderGatewayTab({
    state: h.state, t: createTranslator("en"),
    render: () => { renders++; }, showToast: () => {},
    refreshOverview: async () => {}, api: { backend: { invoke: async () => h.overview } },
  });
  await tab().querySelector(".mh-gw-tools-btn").fire("click");
  const drawer = tab().querySelector(".mh-gw-tools-drawer");
  assert.ok(drawer.textContent.includes("/mcp (echo__*)"));
  assert.ok(drawer.textContent.includes("echo__Echo"));
  const input = drawer.querySelector(".mh-gw-tools-search-input");
  renders = 0;
  await input.fire("compositionstart");
  input.value = "cha";
  await input.fire("input");
  assert.equal(renders, 0, "IME composition must not trigger destructive re-render mid-input");
  input.value = "查询";
  await input.fire("compositionend");
  assert.equal(renders, 1);
  assert.equal(h.state.gatewayToolsQuery, "查询");
  const clearBtn = tab().querySelector('[aria-label="Clear search"]');
  assert.ok(clearBtn, "Clear search button must use distinct accessible label instead of Close");
  await clearBtn.fire("click");
  assert.equal(h.state.gatewayToolsQuery, "");
  assert.equal(h.state.pendingFocusKey, "gateway-tools-search");
  void origRender;
});


test("service header separates summary from filters and bulk actions in both locales", async t => {
  const h = setup(t);
  for (const locale of ["zh-CN", "en"]) {
    h.ctx.t = createTranslator(locale);
    const header = h.render().querySelector(".mh-gw-sec-bar");
    assert.equal(header.children.length, 2);
    const [heading, toolbar] = header.children;
    assert.equal(heading.querySelector(".mh-gw-filter-pills"), null);
    assert.equal(heading.querySelector(".mh-gw-count-badge"), null);
    assert.equal(heading.querySelector(".mh-gw-hosted-summary").textContent,
      locale === "zh-CN" ? "已托管 1 / 1" : "Hosted 1 / 1");
    assert.equal(toolbar.className, "mh-gw-sec-toolbar");
    assert.equal(toolbar.querySelectorAll(".mh-gw-fp").length, 4);
    assert.equal(toolbar.querySelector(".mh-gw-sec-actions").querySelectorAll("button").length, 3);
  }
});
test("unhosted filter selects effective unhosted services without misclassifying offline/error hosted services", async t => {
  const h = setup(t);
  h.overview.servers.push(
    { id: "direct", name: "direct", enabled: true, transport: { type: "stdio", command: "node" } },
    { id: "disabled", name: "disabled", enabled: false, transport: { type: "stdio", command: "node" } },
    { id: "http", name: "http", enabled: true, transport: { type: "http", url: "https://example.invalid" } },
    { id: "builtin", name: "node_repl", enabled: true, isBuiltin: true, transport: { type: "stdio", command: "node_repl" } });
  h.overview.gateway.hostedServerIds.push("disabled");
  const unhosted = () => h.render().querySelector('[data-keep-focus="gateway-filter-unhosted"]');
  assert.equal(unhosted().textContent, "Unhosted3");
  await unhosted().fire("click");
  assert.equal(unhosted().getAttribute("aria-pressed"), "true");
  assert.deepEqual(h.render().querySelectorAll(".mh-gw-srv-name").map(n => n.textContent), ["direct", "disabled", "http"]);
  h.upstream.status = "error";
  assert.equal(h.render().querySelectorAll(".mh-gw-tr").length, 3);
  h.overview.gateway.runtime.listening = false;
  assert.equal(h.render().querySelectorAll(".mh-gw-tr").length, 3);
  h.overview.gateway.enabled = false;
  assert.equal(unhosted().textContent, "Unhosted4");
  assert.equal(h.render().querySelectorAll(".mh-gw-tr").length, 4);
  h.overview.gateway.enabled = true; h.overview.gateway.hostedServerIds = ["s", "direct", "http"];
  h.overview.servers.find(s => s.id === "disabled").enabled = true;
  h.overview.gateway.hostedServerIds.push("disabled");
  assert.ok(h.render().querySelector(".mh-gw-empty-filter"));
  await findButton(h.render(), "Show all").fire("click");
  assert.equal(h.state.gatewayFilter, "all");
  assert.equal(h.render().querySelectorAll(".mh-gw-tr").length, 4);
});
test("empty service list keeps summary and refresh without redundant filter or bulk controls", t => {
  const h = setup(t); h.overview.servers = [];
  const header = h.render().querySelector(".mh-gw-sec-bar");
  assert.equal(header.querySelector(".mh-gw-hosted-summary").textContent, "Hosted 0 / 0");
  assert.equal(header.querySelector(".mh-gw-filter-pills"), null);
  assert.equal(header.querySelector(".mh-gw-sec-actions").querySelectorAll("button").length, 1);
});


test("service header keeps 12px row spacing and trims only bottom padding in both stylesheet entries", async () => {
  const css = await readFile(new URL("../page/style.css", import.meta.url));
  const webCss = await readFile(new URL("../web/style.css", import.meta.url));
  assert.ok(css.equals(webCss), "Page and web styles must remain byte-identical");
  const source = css.toString("utf8");
  const header = /^\.mh-gw-sec-bar\s*\{([^}]+)\}/m.exec(source)?.[1];
  assert.ok(header, "Header spacing must be scoped to the service card");
  assert.match(header, /\bpadding:\s*18px\s+20px\s+12px\s*;/);
  assert.match(header, /\bgap:\s*12px(?:\s*;|\s*$)/);
  const dark = /^\.mh-root\.is-dark \.mh-gw-sec-bar\s*\{([^}]+)\}/m.exec(source)?.[1] || "";
  assert.doesNotMatch(dark, /\b(?:padding|gap)\s*:/, "Dark mode must share the same spacing");
});


test("unified tools search accepts the full displayed name and service prefix", async t => {
  const h = setup(t); h.overview.gateway.routingMode = "unified";
  await h.render().querySelector(".mh-gw-tools-btn").fire("click");
  for (const [query, count] of [["echo__echo", 1], ["ECHO__", 2], ["needle", 1], ["empty", 1]]) {
    h.state.gatewayToolsQuery = query;
    assert.equal(h.render().querySelectorAll(".mh-gw-tool-card").length, count, query);
  }
});
for (const closeMode of ["scrim", "config", "removed"]) test(`IME state resets when tools drawer closes via ${closeMode}`, async t => {
  const h = setup(t); let renders = 0; h.ctx.render = () => renders++;
  await h.render().querySelector(".mh-gw-tools-btn").fire("click");
  await h.render().querySelector(".mh-gw-tools-search-input").fire("compositionstart");
  assert.equal(h.state.gatewayToolsComposing, true);
  if (closeMode === "scrim") await h.render().querySelector(".mh-gw-scrim").fire("click");
  else if (closeMode === "config") await h.render().querySelector(".mh-gw-open-config-btn").fire("click");
  else { h.state.gatewayToolsServerId = "missing"; h.render(); }
  assert.equal(h.state.gatewayToolsComposing, false);
  if (closeMode === "config") await h.render().querySelector(".mh-gw-scrim").fire("click");
  await h.render().querySelector(".mh-gw-tools-btn").fire("click");
  const input = h.render().querySelector(".mh-gw-tools-search-input");
  renders = 0; input.value = "empty"; await input.fire("input", { isComposing: false });
  assert.equal(renders, 1); assert.equal(h.render().querySelectorAll(".mh-gw-tool-card").length, 1);
});

for (const closeMode of ["scrim", "cancel", "builtin"]) test(`IME state resets when config drawer closes or hides script input via ${closeMode}`, async t => {
  const h = setup(t);
  await h.render().querySelector(".mh-gw-open-config-btn").fire("click");
  await h.render().querySelector('[data-keep-focus="gateway-runtime-daemon"]').fire("click");
  await h.render().querySelector('[data-keep-focus="gateway-script-path"]').fire("compositionstart");
  assert.equal(h.state.gatewayScriptComposing, true);
  if (closeMode === "scrim") await h.render().querySelector(".mh-gw-scrim").fire("click");
  else if (closeMode === "cancel") await findButton(h.render(), "Cancel").fire("click");
  else await h.render().querySelector('[data-keep-focus="gateway-runtime-builtin"]').fire("click");
  assert.equal(h.state.gatewayScriptComposing, false);
});

test("a late clipboard rejection after unmount cannot recreate toast timers", async t => {
  const h = setup(t); const controller = new AbortController(); const root = new FixtureElement("root");
  const timers = installTrackedUiTimeouts(t); let rejectCopy;
  t.mock.method(globalThis, "setInterval", () => ({})); t.mock.method(globalThis, "clearInterval", () => {});
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: () => new Promise((_, reject) => { rejectCopy = reject; }) } }, configurable: true });
  t.after(() => { controller.abort(); if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  const unmount = await mount(root, { signal: controller.signal, locale: "en", onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke: async method => method === "gateway/runtime" ? h.overview.gateway.runtime : h.overview } });
  t.after(unmount);
  await findButton(root, "Local Gateway").fire("click"); await tick();
  await root.querySelector(".mh-gw-endpoint-chip").fire("click");
  unmount(); assert.equal(timers.size, 0);
  rejectCopy(new Error("clipboard denied")); await tick(); assert.equal(timers.size, 0);
});

test("late overview response after unmount cannot restart OAuth polling or auth discovery", async t => {
  const h = setup(t); const controller = new AbortController(); const root = new FixtureElement("root");
  const intervals = new Set(); let resolveOverview; let overviewCalls = 0; let authProbes = 0;
  t.mock.method(globalThis, "setInterval", (fn, delay) => { const timer = { fn, delay }; intervals.add(timer); return timer; });
  t.mock.method(globalThis, "clearInterval", timer => intervals.delete(timer));
  const unmount = await mount(root, { signal: controller.signal, locale: "en", onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke: async method => {
      if (method === "overview/revision") return { revision: 2, revisionEpoch: "test" };
      if (method === "oauth/probe-auth-hints") { authProbes++; return {}; }
      if (method === "overview" && ++overviewCalls === 1) return h.overview;
      return new Promise(resolve => { resolveOverview = resolve; });
    } } });
  t.after(() => { controller.abort(); unmount(); });
  const pending = [...intervals].find(timer => timer.delay === 2500).fn(); await tick();
  assert.equal(typeof resolveOverview, "function"); unmount(); assert.equal(intervals.size, 0);
  const late = structuredClone(h.overview); late.revision = 2; late.features.oauthEnabled = true;
  late.servers[0].needsAuthCheck = true; late.servers[0].oauthPending = { status: "pending" };
  resolveOverview(late); await pending; await tick();
  assert.equal(intervals.size, 0); assert.equal(authProbes, 0);
});


test("UI timeout tracker preserves native handles and does not count HTTP background timers as UI leaks", t => {
  const timers = installTrackedUiTimeouts(t);
  const background = setTimeout(() => {}, 30_000);
  t.after(() => clearTimeout(background));
  background.refresh().unref();
  assert.equal(background.hasRef(), false);
  assert.equal(timers.size, 0);
  const copy = setTimeout(() => {}, 1800);
  const toast = setTimeout(() => {}, 3800);
  assert.equal(timers.size, 2);
  clearTimeout(copy);
  assert.equal(timers.size, 1, "An uncleared toast must still be detected");
  assert.ok(timers.has(toast));
  clearTimeout(toast);
  assert.equal(timers.size, 0);
});

test("drawer exposes Code Mode read-only guard switch when Code Mode is active and saves it cleanly", async t => {
  const h = setup(t);
  h.overview.gateway.routingMode = "per-server";
  h.overview.gateway.codeModeCoexist = false;
  h.overview.gateway.codeModeReadOnly = false;

  // Hidden when neither Code Mode nor Coexist is enabled
  await h.open();
  assert.equal(h.render().querySelector('[data-keep-focus="gateway-code-readonly"]'), null);

  // Appears once when Coexist is turned on; toggling read-only marks dirty and saves both flags
  await h.render().querySelector('[data-keep-focus="gateway-code-coexist"]').fire("click");
  const roToggles = h.render().querySelectorAll('[data-keep-focus="gateway-code-readonly"]');
  assert.equal(roToggles.length, 1, "read-only switch must render exactly once");
  const roToggle = roToggles[0];
  assert.equal(roToggle.getAttribute("aria-checked"), "false");
  await roToggle.fire("click");
  assert.equal(h.render().querySelector('[data-keep-focus="gateway-code-readonly"]').getAttribute("aria-checked"), "true");
  await h.render().querySelector(".mh-gw-save-config-btn").fire("click");
  await h.state._gwQueue;
  assert.equal(h.calls.at(-1).method, "gateway/set-config");
  assert.equal(h.calls.at(-1).params.codeModeCoexist, true);
  assert.equal(h.calls.at(-1).params.codeModeReadOnly, true);
});

test("mounted custom dropdown stays open through focus restoration and selects options cleanly", async t => {
  installFixtureDom(t);
  const overview = {
    revision: 1,
    revisionEpoch: "test",
    platform: "win32",
    features: { gatewayEnabled: true },
    targets: [],
    servers: [
      { id: "s1", name: "alpha", enabled: true, transport: { type: "stdio", command: "node" } },
      { id: "s2", name: "beta", enabled: true, transport: { type: "http", url: "https://beta.example/mcp" } },
    ],
    gateway: {
      ...createDefaultGateway(),
      enabled: true,
      hostedServerIds: ["s1", "s2"],
      runtime: {
        listening: true,
        port: 18766,
        upstreams: [
          { serverId: "s1", slug: "alpha", transportType: "stdio", isRemote: false, status: "sleeping", cachedToolCount: 1 },
          { serverId: "s2", slug: "beta", transportType: "http", isRemote: true, status: "ready", cachedToolCount: 1 },
        ],
      },
    },
  };
  const root = new FixtureElement("root");
  const abort = new AbortController();
  const unmount = await mount(root, {
    locale: "zh-CN",
    signal: abort.signal,
    onLocaleChange: () => () => {},
    onColorSchemeChange: () => () => {},
    backend: {
      invoke: async (method) => (method === "gateway/runtime" ? overview.gateway.runtime : overview),
    },
  });
  t.after(() => { abort.abort(); unmount(); });

  // 1. Servers tab dropdown stays open even when trigger holds focus during render()
  const srvTrigger = root.querySelector('[data-keep-focus="transport-filter"]');
  assert.ok(srvTrigger);
  srvTrigger.focus();
  await srvTrigger.fire("click");
  const srvMenu = root.querySelector(".mh-dd-menu");
  assert.ok(srvMenu, "Servers type dropdown must stay open after focus restoration");
  await srvMenu.querySelector('[data-value="http"]').fire("click");
  assert.equal(root.querySelector(".mh-dd-menu"), null);
  assert.equal(root.querySelector('[data-keep-focus="transport-filter"]').querySelector(".mh-dd-value").textContent, "HTTP");

  // 2. Gateway tab dropdown stays open and filters rows
  const gwTabBtn = findButton(root, "本地网关");
  await gwTabBtn.fire("click");
  const gwTrigger = root.querySelector('[data-keep-focus="gateway-protocol-filter"]');
  assert.ok(gwTrigger);
  gwTrigger.focus();
  await gwTrigger.fire("click");
  const gwMenu = root.querySelector(".mh-dd-menu");
  assert.ok(gwMenu, "Gateway protocol dropdown must stay open after focus restoration");
  await gwMenu.querySelector('[data-value="stdio"]').fire("click");
  assert.equal(root.querySelector(".mh-dd-menu"), null);
  assert.equal(root.querySelectorAll(".mh-gw-tr").length, 1);
  assert.ok(root.querySelector(".mh-gw-tr").textContent.includes("alpha"));
});

test("drawer exposes per-server Code Mode switch only under per-server mode, unlocks read-only/timeout, and updates telemetry label", async t => {
  const h = setup(t);
  h.overview.gateway.routingMode = "per-server";
  h.overview.gateway.perServerCodeMode = false;
  h.overview.gateway.codeModeCoexist = false;
  h.overview.gateway.codeModeReadOnly = false;

  // Per-server mode with both OFF shows BOTH switches, without read-only switch or /mcp/code URL
  await h.open();
  const toggle = h.render().querySelector('[data-keep-focus="gateway-per-server-code"]');
  assert.ok(toggle, "per-server Code Mode switch must render under per-server mode");
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.ok(
    h.render().querySelector('[data-keep-focus="gateway-code-coexist"]'),
    "coexist switch must also render when both are OFF",
  );
  assert.equal(h.render().querySelector('[data-keep-focus="gateway-code-readonly"]'), null);
  assert.equal(
    h.render().querySelectorAll(".mh-gw-script-summary").some((el) => el.textContent.includes("/mcp/code")),
    false,
    "shared /mcp/code endpoint preview must stay hidden when only per-server mode is active",
  );

  // Hidden when switching to unified or code mode
  await h.render().querySelector('[data-keep-focus="gateway-routing-unified"]').fire("click");
  assert.equal(h.render().querySelector('[data-keep-focus="gateway-per-server-code"]'), null);
  await h.render().querySelector('[data-keep-focus="gateway-routing-code"]').fire("click");
  assert.equal(h.render().querySelector('[data-keep-focus="gateway-per-server-code"]'), null);

  // Back to per-server -> mutual exclusion between perServerCodeMode and codeModeCoexist
  await h.render().querySelector('[data-keep-focus="gateway-routing-per-server"]').fire("click");
  await h.render().querySelector('[data-keep-focus="gateway-per-server-code"]').fire("click");
  let drawer = h.render().querySelector(".mh-gw-drawer");
  assert.equal(drawer.querySelector('[data-keep-focus="gateway-code-coexist"]'), null, "coexist must hide when per-server Code Mode is ON");
  assert.equal(drawer.querySelectorAll('[data-keep-focus="gateway-code-readonly"]').length, 1);
  assert.equal(drawer.querySelector('[data-keep-focus="gateway-code-timeout"]').disabled, false);
  assert.equal(
    drawer.querySelectorAll(".mh-gw-script-summary").some((el) => el.textContent.includes("/mcp/code")),
    false,
    "shared /mcp/code endpoint preview must stay hidden when only perServerCodeMode is enabled",
  );

  // Turn perServerCodeMode back OFF -> coexist reappears
  await h.render().querySelector('[data-keep-focus="gateway-per-server-code"]').fire("click");
  assert.ok(h.render().querySelector('[data-keep-focus="gateway-code-coexist"]'));

  // Turn coexist ON -> perServerCodeMode hides and /mcp/code preview appears
  await h.render().querySelector('[data-keep-focus="gateway-code-coexist"]').fire("click");
  drawer = h.render().querySelector(".mh-gw-drawer");
  assert.equal(drawer.querySelector('[data-keep-focus="gateway-per-server-code"]'), null, "per-server Code Mode must hide when coexist is ON");
  assert.equal(
    drawer.querySelectorAll(".mh-gw-script-summary").some((el) => el.textContent.includes("/mcp/code")),
    true,
    "shared /mcp/code endpoint preview must appear when coexist is enabled",
  );

  // Turn coexist OFF -> perServerCodeMode reappears; turn it back ON and save
  await h.render().querySelector('[data-keep-focus="gateway-code-coexist"]').fire("click");
  assert.ok(h.render().querySelector('[data-keep-focus="gateway-per-server-code"]'));
  await h.render().querySelector('[data-keep-focus="gateway-per-server-code"]').fire("click");
  drawer = h.render().querySelector(".mh-gw-drawer");

  await drawer.querySelector(".mh-gw-save-config-btn").fire("click");
  await h.state._gwQueue;
  assert.equal(h.calls.at(-1).method, "gateway/set-config");
  assert.equal(h.calls.at(-1).params.routingMode, "per-server");
  assert.equal(h.calls.at(-1).params.perServerCodeMode, true);
  assert.equal(h.calls.at(-1).params.codeModeCoexist, false);

  // Config normalization enforces mutual exclusion only under per-server mode
  const normPerServer = normalizeGatewayConfig({ routingMode: "per-server", perServerCodeMode: true, codeModeCoexist: true });
  assert.equal(normPerServer.perServerCodeMode, true);
  assert.equal(normPerServer.codeModeCoexist, false);
  const normUnified = normalizeGatewayConfig({ routingMode: "unified", perServerCodeMode: true, codeModeCoexist: true });
  assert.equal(normUnified.codeModeCoexist, true);

  // Telemetry shows "Per-server · Code" / "分服务 · Code" when active
  h.state.overview.gateway.perServerCodeMode = true;
  assert.ok(h.render().textContent.includes("Per-server · Code"));
  h.ctx.t = createTranslator("zh-CN");
  assert.ok(h.render().textContent.includes("分服务 · Code"));

  // Cached tools drawer shows plain names when perServerCodeMode is OFF, and Code `tools.*` format when ON (even for 2 tools)
  const up = h.state.overview.gateway.runtime.upstreams[0];
  up.cachedToolCount = 2;
  up.cachedTools = [
    { name: "Echo", description: "Find NEEDLE" },
    { name: "dashed-tool", description: "" },
  ];
  h.state.overview.gateway.perServerCodeMode = false;
  await h.render().querySelector(".mh-gw-tools-btn").fire("click");
  let toolsDrawer = h.render().querySelector(".mh-gw-tools-drawer");
  assert.ok(toolsDrawer.querySelector(".mh-gw-dr-sub").textContent.endsWith("/mcp/echo"));
  assert.deepEqual(
    toolsDrawer.querySelectorAll(".mh-gw-tool-name").map((n) => n.textContent),
    ["Echo", "dashed-tool"],
  );

  h.state.overview.gateway.perServerCodeMode = true;
  toolsDrawer = h.render().querySelector(".mh-gw-tools-drawer");
  assert.ok(toolsDrawer.querySelector(".mh-gw-dr-sub").textContent.includes("/mcp/echo (Code · tools.*)"));
  assert.deepEqual(
    toolsDrawer.querySelectorAll(".mh-gw-tool-name").map((n) => n.textContent),
    ["tools.Echo", 'tools["dashed-tool"]'],
  );

  // Servers tab route tooltip reflects Per-Server Code Mode ON vs OFF
  const srvState = {
    overview: {
      ...h.state.overview,
      servers: [{
        id: "s",
        name: "echo",
        enabled: true,
        isGatewayHosted: true,
        gatewaySlug: "echo",
        transport: { type: "stdio", command: "node" },
        targets: [],
        targetStatuses: {},
      }],
    },
    selectedServerIds: new Set(),
    probingIds: new Set(),
    applyingServerIds: new Set(),
    expandedGroups: new Set(),
    probes: {},
    oauthPendingById: {},
    search: "",
    transportFilter: "all",
    statusFilter: "all",
  };
  const srvCtx = {
    state: srvState,
    api: h.ctx.api,
    t: createTranslator("en"),
    render() {},
    showToast() {},
    managedTargets: () => [],
  };
  srvState.overview.gateway.perServerCodeMode = false;
  assert.equal(renderServersTab(srvCtx).querySelector(".mh-cell-transport").getAttribute("title"), "/mcp/echo");
  srvState.overview.gateway.perServerCodeMode = true;
  assert.equal(renderServersTab(srvCtx).querySelector(".mh-cell-transport").getAttribute("title"), "/mcp/echo (Code · tools.*)");
});

test("tools drawer exposes per-server Code Mode override switch under per-server routing and updates overrides cleanly", async t => {
  const h = setup(t, (_method, params, overview) => {
    overview.gateway = { ...overview.gateway, ...normalizeGatewayConfig({ ...overview.gateway, ...params }) };
    if (params.perServerCodeOverrides && Object.keys(params.perServerCodeOverrides).length === 0) {
      delete overview.gateway.perServerCodeOverrides;
    }
    return structuredClone(overview);
  });
  h.overview.gateway.routingMode = "per-server";
  h.overview.gateway.perServerCodeMode = true;
  h.overview.gateway.codeModeCoexist = false;

  await h.render().querySelector(".mh-gw-tools-btn").fire("click");
  const toggle = () => h.render().querySelector('[data-keep-focus="gateway-tool-server-code"]');
  assert.ok(toggle(), "per-server override switch should appear in tools drawer");
  assert.equal(toggle().getAttribute("aria-checked"), "true");

  // Toggle OFF -> saves per-server direct exemption
  await toggle().fire("click");
  await h.state._gwQueue;
  assert.deepEqual(h.calls.at(-1).params.perServerCodeOverrides, { s: "direct" });
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  assert.ok(h.render().querySelector(".mh-gw-tools-drawer").querySelector(".mh-gw-dr-sub").textContent.endsWith("/mcp/echo"));

  // Toggle back ON (matches global default) -> clears override entry
  await toggle().fire("click");
  await h.state._gwQueue;
  assert.deepEqual(h.calls.at(-1).params.perServerCodeOverrides, {});
  assert.equal(toggle().getAttribute("aria-checked"), "true");

  // Hidden when codeModeCoexist is active or routingMode is not per-server
  h.state.overview.gateway.perServerCodeMode = false;
  h.state.overview.gateway.codeModeCoexist = true;
  assert.equal(toggle(), null);
  h.state.overview.gateway.codeModeCoexist = false;
  h.state.overview.gateway.routingMode = "code";
  assert.equal(toggle(), null);
});

test("servers tab route tooltip syncs perServerCodeOverrides and runtime perServerCodeActive in both locales", t => {
  installFixtureDom(t);
  const makeServer = (id, name) => ({
    id,
    name,
    enabled: true,
    isGatewayHosted: true,
    gatewaySlug: name,
    transport: { type: "stdio", command: "node" },
    targets: [],
    targetStatuses: {},
  });

  const renderTitles = ({ perServerCodeMode, perServerCodeOverrides, codeModeCoexist = false, upstreams, locale }) => {
    const state = {
      overview: {
        revision: 1,
        revisionEpoch: "test",
        platform: "win32",
        features: { gatewayEnabled: true },
        targets: [],
        servers: [makeServer("s1", "figma"), makeServer("s2", "github")],
        gateway: {
          ...createDefaultGateway(),
          enabled: true,
          routingMode: "per-server",
          perServerCodeMode,
          codeModeCoexist,
          ...(perServerCodeOverrides ? { perServerCodeOverrides } : {}),
          hostedServerIds: ["s1", "s2"],
          runtime: {
            listening: true,
            port: 18766,
            upstreams,
          },
        },
      },
      selectedServerIds: new Set(),
      probingIds: new Set(),
      applyingServerIds: new Set(),
      expandedGroups: new Set(),
      probes: {},
      oauthPendingById: {},
      search: "",
      transportFilter: "all",
      statusFilter: "all",
    };
    const root = renderServersTab({
      state,
      api: { backend: { invoke: async () => state.overview } },
      t: createTranslator(locale),
      render() {},
      showToast() {},
      managedTargets: () => [],
    });
    const rows = root.querySelectorAll(".mh-server-row");
    return Object.fromEntries(rows.map((r) => [
      r.querySelector(".mh-service-name").textContent,
      r.querySelector(".mh-cell-transport").getAttribute("title"),
    ]));
  };

  for (const locale of ["en", "zh-CN"]) {
    // 1. Global perServerCodeMode ON + s1 exempted to direct (via config overrides without runtime boolean)
    assert.deepEqual(
      renderTitles({
        perServerCodeMode: true,
        perServerCodeOverrides: { s1: "direct" },
        upstreams: [
          { serverId: "s1", slug: "figma", status: "sleeping" },
          { serverId: "s2", slug: "github", status: "sleeping" },
        ],
        locale,
      }),
      { figma: "/mcp/figma", github: "/mcp/github (Code · tools.*)" },
    );

    // 2. Global perServerCodeMode OFF + s2 opted into code (via config overrides without runtime boolean)
    assert.deepEqual(
      renderTitles({
        perServerCodeMode: false,
        perServerCodeOverrides: { s2: "code" },
        upstreams: [
          { serverId: "s1", slug: "figma", status: "sleeping" },
          { serverId: "s2", slug: "github", status: "sleeping" },
        ],
        locale,
      }),
      { figma: "/mcp/figma", github: "/mcp/github (Code · tools.*)" },
    );

    // 3. Runtime perServerCodeActive boolean takes precedence when provided
    assert.deepEqual(
      renderTitles({
        perServerCodeMode: false,
        perServerCodeOverrides: undefined,
        upstreams: [
          { serverId: "s1", slug: "figma", status: "sleeping", perServerCodeActive: false },
          { serverId: "s2", slug: "github", status: "sleeping", perServerCodeActive: true },
        ],
        locale,
      }),
      { figma: "/mcp/figma", github: "/mcp/github (Code · tools.*)" },
    );

    // 4. codeModeCoexist prevents per-server "code" override fallback from showing per-server Code hint
    assert.deepEqual(
      renderTitles({
        perServerCodeMode: false,
        codeModeCoexist: true,
        perServerCodeOverrides: { s2: "code" },
        upstreams: [
          { serverId: "s1", slug: "figma", status: "sleeping" },
          { serverId: "s2", slug: "github", status: "sleeping" },
        ],
        locale,
      }),
      { figma: "/mcp/figma", github: "/mcp/github" },
    );
  }
});

test("code execution timeout defaults to 30s, exposes 300s preset in drawer, and persists cleanly", async t => {
  assert.equal(createDefaultGateway().codeModeTimeoutSec, 30);
  for (const preset of [15, 30, 60, 120, 300]) {
    assert.equal(normalizeGatewayConfig({ codeModeTimeoutSec: preset }).codeModeTimeoutSec, preset);
  }
  assert.equal(normalizeGatewayConfig({ codeModeTimeoutSec: 301 }).codeModeTimeoutSec, 30);
  assert.equal(normalizeGatewayConfig({ codeModeTimeoutSec: 4 }).codeModeTimeoutSec, 30);

  const h = setup(t);
  h.overview.gateway.routingMode = "code";
  await h.open();
  const select = h.render().querySelector('[id="mh-gw-code-timeout-select"]');
  assert.equal(select.getAttribute("data-value"), "30");
  await select.fire("click");
  const optionValues = h.render().querySelectorAll(".mh-dd-option").map(n => n.getAttribute("data-value"));
  assert.deepEqual(optionValues, ["15", "30", "60", "120", "300"]);
  await h.render().querySelector(".mh-dd-menu").querySelector('[data-value="300"]').fire("click");
  assert.equal(h.state.gatewayDrawerDraft.codeModeTimeoutSec, 300);
  await h.render().querySelector(".mh-gw-save-config-btn").fire("click");
  await h.state._gwQueue;
  assert.equal(h.calls[0].params.codeModeTimeoutSec, 300);
});
