import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import {
  createEmptyGatewayStats,
  formatLocalDateKey,
  normalizeGatewayStats,
  recordGatewayStats,
  summarizeGatewayStats,
} from "../backend/gateway-stats.mjs";
import { GatewayDaemonClient } from "../backend/gateway-client.mjs";
import { LocalMcpGateway } from "../backend/gateway-core.mjs";
import { createDefaultGateway, HubStore } from "../backend/store.mjs";
import { createTranslator } from "../shared/i18n.mjs";
import { renderGatewayTab } from "../page/tabs/gateway.mjs";
import { installFixtureDom } from "./dom-fixture.mjs";

function localDateOffset(baseDate, offsetDays) {
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + offsetDays, 12, 0, 0);
  return d;
}

test("gateway-stats aggregates today, rolling 7d, rolling 30d, and all-time totals while pruning >90d daily buckets", () => {
  const base = new Date(2026, 11, 26, 10, 0, 0); // 2026-12-26 local
  const stats = createEmptyGatewayStats();

  // 100 days ago: kept in lifetime totals, pruned from daily buckets when recorded/normalized at `base`
  recordGatewayStats(stats, { codeSavedChars: 4000, upstreamChars: 10000, callCount: 5 }, localDateOffset(base, -100));
  // 45 days ago: in daily (90d retention) & all-time, outside 30d
  recordGatewayStats(stats, { savedChars: 8000, compressedCallCount: 1, callCount: 4 }, localDateOffset(base, -45));
  // 20 days ago: in 30d & all-time, outside 7d
  recordGatewayStats(stats, { codeSavedChars: 12000, upstreamChars: 20000, callCount: 10 }, localDateOffset(base, -20));
  // 3 days ago: in 7d, 30d, all-time, outside today
  recordGatewayStats(stats, { savedChars: 4000, compressedCallCount: 2, callCount: 6 }, localDateOffset(base, -3));
  // Today: in today, 7d, 30d, all-time
  recordGatewayStats(stats, { codeSavedChars: 1600, upstreamChars: 4000, savedChars: 800, compressedCallCount: 1, codeExecutionsCount: 2, callCount: 3 }, base);

  const summary = summarizeGatewayStats(stats, base);
  assert.equal(summary.since, formatLocalDateKey(localDateOffset(base, -100)));
  assert.equal(Object.hasOwn(stats.daily, formatLocalDateKey(localDateOffset(base, -100))), false);
  assert.equal(Object.hasOwn(stats.daily, formatLocalDateKey(localDateOffset(base, -45))), true);

  assert.equal(summary.today.codeSavedChars, 1600);
  assert.equal(summary.today.savedChars, 800);
  assert.equal(summary.today.callCount, 3);

  assert.equal(summary.last7d.codeSavedChars, 1600);
  assert.equal(summary.last7d.savedChars, 4800);
  assert.equal(summary.last7d.callCount, 9);

  assert.equal(summary.last30d.codeSavedChars, 13600);
  assert.equal(summary.last30d.savedChars, 4800);
  assert.equal(summary.last30d.callCount, 19);

  assert.equal(summary.all.codeSavedChars, 17600);
  assert.equal(summary.all.savedChars, 12800);
  assert.equal(summary.all.callCount, 28);
  assert.equal(summary.all.compressedCallCount, 4);
  assert.equal(summary.all.codeExecutionsCount, 2);

  // Normalization recovers cleanly from malformed data
  const normalized = normalizeGatewayStats({
    since: "invalid",
    totals: { codeSavedChars: -5, callCount: "abc" },
    daily: { "2026-12-26": { codeSavedChars: 120, callCount: 2 }, "not-a-date": { callCount: 99 } },
  }, base);
  assert.equal(normalized.since, "2026-12-26");
  assert.equal(normalized.totals.codeSavedChars, 120);
  assert.equal(normalized.totals.callCount, 2);
});

test("LocalMcpGateway persists saved tokens and call counts across restarts, toggles, offline snapshots, and supports reset", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-stats-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const store = new HubStore(dir);

  // Mock HTTP MCP upstream returning a large payload that triggers compression
  const largeText = "payload-line-".repeat(2500);
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (msg.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json", "MCP-Session-Id": "up-1" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "big", version: "1.0" } },
      }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: [{ name: "dump", description: "Return large text", inputSchema: { type: "object" } }] },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: largeText }] },
      }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.close(); upstream.closeAllConnections?.(); });
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/mcp`;

  const servers = [{
    id: "srv-big",
    name: "big",
    enabled: true,
    transport: { type: "http", url: upstreamUrl },
  }];
  const token = "msh_stats_test_token";
  const gwCfg = {
    ...createDefaultGateway(),
    enabled: true,
    port: 0,
    token,
    routingMode: "per-server",
    outputMaxChars: 4000,
    hostedServerIds: ["srv-big"],
  };

  // 1. First gateway lifecycle: perform a compressed tool call and dispose
  const gw1 = new LocalMcpGateway({
    overflowDir: path.join(dir, "overflow"),
    loadCatalog: () => store.loadGatewayCatalog(),
    saveCatalog: (c) => store.saveGatewayCatalog(c),
    loadStats: () => store.loadGatewayStats(),
    saveStats: (s) => store.saveGatewayStats(s),
    statsFlushDelayMs: 60_000,
  });
  t.after(() => gw1.dispose());
  await gw1.reconcile({ gatewayConfig: gwCfg, servers, featureEnabled: true });
  const rpcUrl = `http://127.0.0.1:${gw1.boundPort}/mcp/big`;
  const callRes = await fetch(rpcUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "dump", arguments: {} },
    }),
  });
  assert.equal(callRes.status, 200);
  const snap1 = await gw1.getRuntimeSnapshot();
  assert.ok(snap1.savedCharsTotal > 20_000, `Expected savedCharsTotal > 20000, got ${snap1.savedCharsTotal}`);
  assert.equal(snap1.stats.today.callCount, 1);
  assert.equal(snap1.stats.last30d.savedChars, snap1.savedCharsTotal);

  // Dispose flushes pending stats immediately even with a long debounce timer
  await gw1.dispose();

  // 2. Offline GatewayDaemonClient with loadStats still surfaces persisted stats
  const offlineClient = new GatewayDaemonClient({
    loadCatalog: () => store.loadGatewayCatalog(),
    loadStats: () => store.loadGatewayStats(),
  });
  const offlineSnap = await offlineClient.getRuntimeSnapshot({
    cfg: gwCfg,
    servers,
    hostedSlugById: new Map([["srv-big", "big"]]),
    probeDaemon: false,
  });
  assert.equal(offlineSnap.listening, false);
  assert.equal(offlineSnap.savedCharsTotal, snap1.savedCharsTotal);
  assert.equal(offlineSnap.stats.last30d.savedChars, snap1.savedCharsTotal);
  assert.equal(offlineSnap.stats.last30d.callCount, 1);

  // 3. Second gateway lifecycle (simulating restart/update) reloads and accumulates on top
  const gw2 = new LocalMcpGateway({
    overflowDir: path.join(dir, "overflow"),
    loadCatalog: () => store.loadGatewayCatalog(),
    saveCatalog: (c) => store.saveGatewayCatalog(c),
    loadStats: () => store.loadGatewayStats(),
    saveStats: (s) => store.saveGatewayStats(s),
    statsFlushDelayMs: 60_000,
  });
  t.after(() => gw2.dispose());
  await gw2.reconcile({ gatewayConfig: gwCfg, servers, featureEnabled: true });
  const snap2Before = await gw2.getRuntimeSnapshot();
  assert.equal(snap2Before.savedCharsTotal, snap1.savedCharsTotal);
  assert.equal(snap2Before.stats.all.callCount, 1);

  // Perform a second call and verify accumulation
  const callRes2 = await fetch(`http://127.0.0.1:${gw2.boundPort}/mcp/big`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "dump", arguments: {} },
    }),
  });
  assert.equal(callRes2.status, 200);
  const snap2After = await gw2.getRuntimeSnapshot();
  assert.equal(snap2After.stats.all.callCount, 2);
  assert.equal(snap2After.savedCharsTotal, snap1.savedCharsTotal * 2);

  // 4. Reset via /admin/reset-stats clears memory and disk
  const resetResp = await fetch(`http://127.0.0.1:${gw2.boundPort}/admin/reset-stats`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(resetResp.status, 200);
  const resetBody = await resetResp.json();
  assert.equal(resetBody.ok, true);
  assert.equal(resetBody.runtime.savedCharsTotal, 0);
  assert.equal(resetBody.runtime.stats.all.callCount, 0);
  const diskAfterReset = await store.loadGatewayStats();
  assert.equal(diskAfterReset.totals.savedChars, 0);
  assert.equal(diskAfterReset.totals.callCount, 0);
});

test("Gateway UI defaults to 30d window, switches 7d/30d/all, preserves offline stats, and resets via config drawer", async (t) => {
  installFixtureDom(t);
  const calls = [];
  const toasts = [];
  const makeStats = () => ({
    since: "2026-10-01",
    updatedAt: "2026-12-26T10:00:00.000Z",
    today: { codeSavedChars: 400, upstreamChars: 1000, savedChars: 0, compressedCallCount: 0, codeExecutionsCount: 1, callCount: 2 },
    last7d: { codeSavedChars: 4000, upstreamChars: 10000, savedChars: 0, compressedCallCount: 0, codeExecutionsCount: 4, callCount: 12 },
    last30d: { codeSavedChars: 16000, upstreamChars: 40000, savedChars: 8000, compressedCallCount: 2, codeExecutionsCount: 10, callCount: 45 },
    all: { codeSavedChars: 40000, upstreamChars: 80000, savedChars: 20000, compressedCallCount: 5, codeExecutionsCount: 25, callCount: 120 },
  });
  const overview = {
    revision: 1,
    revisionEpoch: "test",
    platform: "win32",
    dataDir: "C:/data",
    features: { gatewayEnabled: true },
    targets: [{ id: "codex", name: "Codex", enabled: true }],
    servers: [{
      id: "s1",
      name: "demo",
      enabled: true,
      targets: ["codex"],
      targetStatuses: { codex: "synced" },
      transport: { type: "stdio", command: "node" },
    }],
    gateway: {
      ...createDefaultGateway(),
      enabled: true,
      token: "msh_ui_token",
      hostedServerIds: ["s1"],
      runtime: {
        listening: true,
        activeRuntime: "builtin",
        port: 18766,
        codeSavedCharsTotal: 40000,
        upstreamCharsTotal: 80000,
        savedCharsTotal: 20000,
        compressedCallCount: 5,
        codeExecutionsCount: 25,
        stats: makeStats(),
        upstreams: [{ serverId: "s1", slug: "demo", transportType: "stdio", isRemote: false, status: "sleeping", cachedToolCount: 5, cachedTools: [], callCount: 0 }],
      },
    },
  };
  const state = { overview };
  const ctx = {
    state,
    t: createTranslator("zh-CN"),
    render() {},
    showToast: (...args) => toasts.push(args),
    api: {
      backend: {
        invoke: async (method, params) => {
          calls.push({ method, params });
          if (method === "gateway/reset-stats") {
            const empty = { codeSavedChars: 0, upstreamChars: 0, savedChars: 0, compressedCallCount: 0, codeExecutionsCount: 0, callCount: 0 };
            const next = structuredClone(overview);
            next.revision = 2;
            Object.assign(next.gateway.runtime, {
              codeSavedCharsTotal: 0,
              upstreamCharsTotal: 0,
              savedCharsTotal: 0,
              compressedCallCount: 0,
              codeExecutionsCount: 0,
              stats: { since: null, updatedAt: null, today: empty, last7d: empty, last30d: empty, all: empty },
            });
            return { ok: true, overview: next };
          }
          return structuredClone(overview);
        },
      },
    },
  };
  const render = () => renderGatewayTab(ctx);

  // Default 30d window: (16000 + 8000) / 4 = 6000 (~6K tokens), 45 calls
  const view30d = render();
  assert.ok(view30d.textContent.includes("~6Ktokens"));
  assert.ok(view30d.textContent.includes("近 30 天调用 45 次 · 5 工具"));
  const tipText = view30d.querySelector(".mh-gw-metric-saved").querySelector(".mh-gw-help-tip").textContent;
  assert.ok(tipText.includes("今日：~100 tokens（2 次调用）"));
  assert.ok(tipText.includes("近 7 天：~1K tokens（12 次调用）"));
  assert.ok(tipText.includes("近 30 天：~6K tokens（45 次调用）"));
  assert.ok(tipText.includes("历史累计：~15K tokens（120 次调用 · 自 2026-10-01 起）"));

  // Switch to 7d: 4000 / 4 = 1000 (~1K tokens), 12 calls
  await view30d.querySelector('[data-keep-focus="gateway-stats-period-7d"]').fire("click");
  const view7d = render();
  assert.ok(view7d.textContent.includes("~1Ktokens"));
  assert.ok(view7d.textContent.includes("Code Mode 过滤省 4K 字符（-40%）"));
  assert.ok(view7d.textContent.includes("近 7 天调用 12 次 · 5 工具"));

  // Switch to all: (40000 + 20000) / 4 = 15000 (~15K tokens), 120 calls
  await view7d.querySelector('[data-keep-focus="gateway-stats-period-all"]').fire("click");
  const viewAll = render();
  assert.ok(viewAll.textContent.includes("~15Ktokens"));
  assert.ok(viewAll.textContent.includes("累计调用 120 次 · 5 工具"));

  // Disabling gateway keeps persisted stats visible
  overview.gateway.enabled = false;
  overview.gateway.runtime.listening = false;
  const viewOff = render();
  assert.ok(viewOff.textContent.includes("~15Ktokens"));

  // Reset via config drawer inline confirm
  await viewOff.querySelector(".mh-gw-open-config-btn").fire("click");
  const drawer = render();
  assert.ok(drawer.textContent.includes("自 2026-10-01 起累计节省 ~15K tokens · 120 次调用"));
  await drawer.querySelector('[data-keep-focus="gateway-reset-stats"]').fire("click");
  const confirmDrawer = render();
  await confirmDrawer.querySelector('[data-keep-focus="gateway-reset-stats-confirm"]').fire("click");
  assert.equal(calls.at(-1).method, "gateway/reset-stats");
  assert.equal(toasts.at(-1)[0], "已清空网关统计数据");
  const afterReset = render();
  assert.ok(afterReset.textContent.includes("0tokens"));
});
