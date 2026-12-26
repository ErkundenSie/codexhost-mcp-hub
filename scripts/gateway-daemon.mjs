#!/usr/bin/env node
/**
 * Standalone CLI daemon for MCP Sync Hub's Local HTTP MCP Gateway.
 *
 * Reads `hub-state.json` & `gateway-catalog.json` from the MCP Sync Hub data directory
 * (default: `~/.codexhost/host-extension-data/mcp-sync-hub`), watches for config changes,
 * and serves the single-instance Streamable HTTP gateway on `127.0.0.1:<port>`.
 *
 * Usage:
 *   node scripts/gateway-daemon.mjs [--data-dir <path>] [--port <port>]
 */

import { watch } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalMcpGateway } from "../backend/gateway-core.mjs";
import { hasExplicitAuthHeader, OAuthManager } from "../backend/oauth.mjs";
import { HubStore, normalizeGatewayConfig } from "../backend/store.mjs";
import { isValidGatewayPort } from "../shared/models.mjs";

function parseArgs(argv) {
  const out = { dataDir: "", port: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--data-dir" || arg === "-d") && argv[i + 1]) {
      out.dataDir = path.resolve(argv[++i]);
    } else if ((arg === "--port" || arg === "-p") && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (!isValidGatewayPort(p)) {
        throw new Error("Invalid gateway port");
      }
      out.port = p;
    } else {
      throw new Error(`Invalid gateway argument: ${arg}`);
    }
  }
  if (!out.dataDir) {
    const codexhostData = process.env.CODEXHOST_DATA_DIR || path.join(os.homedir(), ".codexhost");
    out.dataDir = path.join(codexhostData, "host-extension-data", "mcp-sync-hub");
  }
  return out;
}

const { dataDir, port: portOverride } = parseArgs(process.argv.slice(2));
const statePath = path.join(dataDir, "hub-state.json");
const store = new HubStore(dataDir);
const oauth = new OAuthManager({ dataDir });
let shuttingDown = false;
let diskQueue = Promise.resolve();
let lastStateText = null;
let lastStatus = null;

const gateway = new LocalMcpGateway({
  home: os.homedir(),
  runtimeKind: "daemon",
  overflowDir: path.join(dataDir, "gateway-overflow"),
  loadCatalog: () => store.loadGatewayCatalog(),
  saveCatalog: (catalog) => store.saveGatewayCatalog(catalog),
  loadStats: () => store.loadGatewayStats(),
  saveStats: (stats) => store.saveGatewayStats(stats),
  resolveAuthHeaders: async (server) => {
    if (!server?.transport?.url || (server.transport.type !== "http" && server.transport.type !== "sse")) {
      return null;
    }
    if (!server.oauthHeaderManaged && hasExplicitAuthHeader(server.transport?.headers)) {
      return null;
    }
    const token = await oauth.getValidAccessToken(server.transport.url, 5000, server.id || null);
    if (!token?.accessToken) return null;
    return { Authorization: `${token.tokenType || "Bearer"} ${token.accessToken}` };
  },
  onReloadRequest: () => syncFromDisk(true),
});

function syncFromDisk(force = false) {
  const next = diskQueue.then(async () => {
    if (shuttingDown) return;
    const raw = await readFile(statePath, "utf8").catch((err) => {
      if (err.code === "ENOENT") return "";
      throw err;
    });
    if (!force && raw === lastStateText && !gateway.listenError) return;
    const state = raw ? JSON.parse(raw) : {};
    const cfg = normalizeGatewayConfig(state?.gateway);
    const portMatches = portOverride === null || cfg.port === portOverride;
    const active = cfg.enabled && cfg.featureEnabled && cfg.runtimeMode === "daemon" && portMatches;
    await gateway.reconcile({
      gatewayConfig: { ...cfg, appliedMembersByTarget: state?.gatewayMembersByTarget },
      servers: Array.isArray(state?.servers) ? state.servers : [],
      featureEnabled: active,
    });
    lastStateText = raw;
    const status = gateway.listening
      ? `Listening on http://127.0.0.1:${gateway.boundPort}/mcp`
      : gateway.listenError || (portMatches ? "Standby: enable daemon mode in Hub" : "--port does not match Hub configuration");
    if (status !== lastStatus) console.log(`[mcp-sync-hub-gateway] ${status}`);
    lastStatus = status;
  });
  diskQueue = next.catch((err) => {
    const status = `Reload failed: ${err?.message || err}`;
    if (status !== lastStatus) console.error(`[mcp-sync-hub-gateway] ${status}`);
    lastStatus = status;
  });
  return next;
}

console.log(`[mcp-sync-hub-gateway] Watching state: ${statePath}`);

let reloadTimer = null;
let fsWatcher = null;
// Fall back to disk polling after missed rename events, sleep, or watcher failure.
const poll = setInterval(() => void syncFromDisk().catch(() => {}), 1500);
try {
  await mkdir(dataDir, { recursive: true });
  fsWatcher = watch(dataDir, (_eventType, filename) => {
    if (filename && filename !== "hub-state.json") return;
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      void syncFromDisk().catch(() => {});
    }, 150);
  });
  fsWatcher.on("error", () => fsWatcher.close());
} catch {
  // Polling / admin reload still works even if fs.watch is unavailable
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[mcp-sync-hub-gateway] Received ${signal}, sleeping all upstreams...`);
  if (reloadTimer) clearTimeout(reloadTimer);
  clearInterval(poll);
  try { fsWatcher?.close(); } catch { /* ignore */ }
  await diskQueue;
  oauth.dispose();
  await gateway.dispose();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
await syncFromDisk().catch(() => {});
