/**
 * Pure-HTTP client for communicating with MCP Sync Hub's standalone local gateway daemon
 * (`scripts/gateway-daemon.mjs`).
 *
 * Does not start or stop the standalone process.
 */

import { randomBytes } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDaemonLaunchCommand as formatDaemonLaunchCommand } from "../shared/gateway-command.mjs";
import { expandVscodeUserHome, gatewaySlugForServer, isGatewayHostableServer, transportSignature } from "../shared/models.mjs";
import { summarizeGatewayStats } from "./gateway-stats.mjs";

const EXTENSION_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function generateGatewayToken() {
  return `msh_${randomBytes(24).toString("hex")}`;
}

async function fileExistsCanonical(candidate) {
  if (!candidate) return null;
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return null;
    try {
      return await realpath(candidate);
    } catch {
      return path.resolve(candidate);
    }
  } catch {
    return null;
  }
}

async function collectRepoHintsFromLocalConfigs(home, hostDataDir) {
  const dirs = new Set();
  const addDir = (raw) => {
    const s = String(raw ?? "").trim();
    if (!s) return;
    if (/mcp[-_]?hub/i.test(s) || /gateway-daemon/i.test(s)) {
      dirs.add(s);
    }
  };

  // 1. Codex trusted project paths (`[projects.'...']` or `[projects."..."]`)
  try {
    const toml = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
    for (const m of toml.matchAll(/^\s*\[projects\.(?:'([^']+)'|"([^"]+)")\]/gm)) {
      const p = m[1] || (m[2] ? m[2].replace(/\\\\/g, "\\") : "");
      addDir(p);
    }
  } catch {
    // Ignore when Codex config does not exist
  }

  // 2. Antigravity CLI trustedWorkspaces
  try {
    const agySettings = JSON.parse(
      await readFile(path.join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"),
    );
    if (Array.isArray(agySettings?.trustedWorkspaces)) {
      for (const p of agySettings.trustedWorkspaces) addDir(p);
    }
  } catch {
    // Ignore
  }

  // 3. CodexHost web workspaces
  if (hostDataDir) {
    try {
      const ws = JSON.parse(await readFile(path.join(hostDataDir, "web", "workspaces.json"), "utf8"));
      if (Array.isArray(ws?.items)) {
        for (const item of ws.items) addDir(item?.path || item?.rootPath);
      }
    } catch {
      // Ignore
    }
  }

  return [...dirs];
}

/**
 * Resolve the absolute path to `gateway-daemon.mjs`:
 *  1. Explicit user override (`customPath`), if non-empty.
 *  2. Auto-detect from extension checkout, extension dataDir, local AI workspace configs, or common home paths.
 *  3. Fallback to relative `scripts/gateway-daemon.mjs` with `exists: false`.
 */
export async function resolveDaemonScriptPath({
  customPath = "",
  dataDir = "",
  home = os.homedir(),
  hostDataDir = "",
} = {}) {
  const expand = (p) => {
    let val = expandVscodeUserHome(String(p ?? "").trim(), home);
    if (val.startsWith("~/") || val.startsWith("~\\")) {
      val = path.join(home, val.slice(2));
    }
    return val;
  };

  const trimmedCustom = expand(customPath);
  if (trimmedCustom) {
    const asFile = await fileExistsCanonical(trimmedCustom);
    if (asFile) {
      return { path: asFile, source: "custom", exists: true };
    }
    // If user pasted the repo directory instead of the script file, check `<dir>/scripts/gateway-daemon.mjs`.
    const nested = await fileExistsCanonical(path.join(trimmedCustom, "scripts", "gateway-daemon.mjs"));
    if (nested) {
      return { path: nested, source: "custom", exists: true };
    }
    return { path: trimmedCustom, source: "custom", exists: false };
  }

  const candidates = [];
  candidates.push(path.join(EXTENSION_ROOT, "scripts", "gateway-daemon.mjs"));
  if (dataDir) {
    candidates.push(path.join(dataDir, "gateway-daemon.mjs"));
    candidates.push(path.join(dataDir, "scripts", "gateway-daemon.mjs"));
  }
  const hintedDirs = await collectRepoHintsFromLocalConfigs(home, hostDataDir);
  for (const dir of hintedDirs) {
    if (dir.toLowerCase().endsWith("gateway-daemon.mjs")) {
      candidates.push(dir);
    } else {
      candidates.push(path.join(dir, "scripts", "gateway-daemon.mjs"));
    }
  }
  candidates.push(path.join(home, "Documents", "MyCode", "codexhost-mcp-hub", "scripts", "gateway-daemon.mjs"));
  candidates.push(path.join(home, "codexhost-mcp-hub", "scripts", "gateway-daemon.mjs"));

  const seen = new Set();
  for (const c of candidates) {
    const key = process.platform === "win32" ? c.toLowerCase() : c;
    if (seen.has(key)) continue;
    seen.add(key);
    const found = await fileExistsCanonical(c);
    if (found) {
      return { path: found, source: "auto", exists: true };
    }
  }

  return { path: "scripts/gateway-daemon.mjs", source: "fallback", exists: false };
}

export function buildDaemonLaunchCommand(scriptPath, dataDir) {
  return formatDaemonLaunchCommand(scriptPath, dataDir, process.platform);
}

async function fetchJson(url, { method = "GET", token = "", body = undefined, timeoutMs = 1500 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const headers = {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    };
    const resp = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      redirect: "error",
    });
    const text = await resp.text();
    const json = text ? JSON.parse(text) : null;
    return { ok: resp.ok, status: resp.status, json };
  } finally {
    clearTimeout(timer);
  }
}

export class GatewayDaemonClient {
  constructor({ loadCatalog, loadStats = null } = {}) {
    this.loadCatalog = loadCatalog || (async () => ({}));
    this.loadStats = typeof loadStats === "function" ? loadStats : null;
  }

  getBaseUrl(cfg) {
    const port = Number(cfg?.port) || 18766;
    return `http://127.0.0.1:${port}`;
  }

  getGatewayUrl(cfg, slug = null, targetId = null) {
    const base = this.getBaseUrl(cfg);
    if (slug === "code") {
      const qs = targetId ? `?target=${encodeURIComponent(targetId)}` : "";
      return `${base}/mcp/code${qs}`;
    }
    if (slug) return `${base}/mcp/${encodeURIComponent(slug)}`;
    const qs = targetId ? `?target=${encodeURIComponent(targetId)}` : "";
    return `${base}/mcp${qs}`;
  }

  async #requestDaemon(cfg, route, options = {}) {
    const base = this.getBaseUrl(cfg);
    // Do not send a bearer token to an unrelated listener on a conflicting port.
    const health = await fetchJson(`${base}/health`, { timeoutMs: 700 }).catch((err) => {
      if (err instanceof SyntaxError) throw Object.assign(new Error("Gateway port is occupied"), { code: "PORT_CONFLICT" });
      throw err;
    });
    if (!health.ok || health.json?.service !== "mcp-sync-hub-gateway" || health.json.runtimeKind !== "daemon") {
      throw Object.assign(new Error("Gateway port is occupied"), { code: "PORT_CONFLICT" });
    }
    return fetchJson(`${base}/admin/${route}`, { ...options, token: cfg?.token || "" });
  }

  async #buildOfflineSnapshot(cfg, servers, hostedSlugById, errorMessage = null) {
    let catalog = {};
    try {
      catalog = (await this.loadCatalog()) || {};
    } catch {
      catalog = {};
    }
    let statsSummary = summarizeGatewayStats(null);
    if (this.loadStats) {
      try {
        statsSummary = summarizeGatewayStats(await this.loadStats());
      } catch {
        statsSummary = summarizeGatewayStats(null);
      }
    }
    const hostedSet = new Set(cfg?.hostedServerIds ?? []);
    const upstreams = (servers ?? [])
      .filter((s) => s && s.enabled && hostedSet.has(s.id) && isGatewayHostableServer(s, cfg))
      .map((s) => {
        const sig = transportSignature(s.transport);
        const cached = catalog[s.id];
        const hasValidCache = Boolean(cached && cached.transportSig === sig && Array.isArray(cached.tools));
        const transportType = s.transport?.type || "stdio";
        const isRemote = transportType === "http" || transportType === "sse";
        return {
          serverId: s.id,
          name: s.name,
          slug: hostedSlugById?.get(s.id) || gatewaySlugForServer(s.name, s.id),
          transportType,
          isRemote,
          status: isRemote ? "ready" : "sleeping",
          pid: null,
          callCount: 0,
          inFlight: 0,
          idleRemainingSec: null,
          memoryBytes: 0,
          cachedToolCount: hasValidCache ? cached.tools.length : null,
          cachedTools: hasValidCache
            ? cached.tools.map((tool) => ({
                name: String(tool?.name || ""),
                description: String(tool?.description || ""),
              }))
            : [],
          probedAt: hasValidCache ? cached.probedAt : null,
          lastError: null,
          perServerCodeOverride: cfg?.perServerCodeOverrides?.[s.id] || null,
          perServerCodeActive: Boolean(
            cfg?.routingMode === "per-server" &&
            (cfg?.perServerCodeOverrides?.[s.id] === "code"
              ? !cfg?.codeModeCoexist
              : cfg?.perServerCodeOverrides?.[s.id] === "direct"
                ? false
                : cfg?.perServerCodeMode),
          ),
        };
      });
    const hostedStdioCount = upstreams.filter((u) => !u.isRemote).length;
    const hostedRemoteCount = upstreams.filter((u) => u.isRemote).length;
    return {
      listening: false,
      daemonOnline: false,
      port: Number(cfg?.port) || 18766,
      url: this.getGatewayUrl(cfg),
      codeUrl: this.getGatewayUrl(cfg, "code"),
      unifiedLazyLoad: Boolean(cfg?.unifiedLazyLoad),
      codeModeActive: Boolean(
        cfg?.routingMode === "code" ||
          cfg?.codeModeCoexist ||
          (cfg?.routingMode === "per-server" &&
            (cfg?.perServerCodeMode || upstreams.some((u) => u.perServerCodeActive))),
      ),
      listenError: errorMessage,
      activeProcesses: 0,
      hostedCount: upstreams.length,
      hostedStdioCount,
      hostedRemoteCount,
      codeSavedCharsTotal: statsSummary.all.codeSavedChars,
      upstreamCharsTotal: statsSummary.all.upstreamChars,
      savedCharsTotal: statsSummary.all.savedChars,
      compressedCallCount: statsSummary.all.compressedCallCount,
      codeExecutionsCount: statsSummary.all.codeExecutionsCount,
      stats: statsSummary,
      gatewayMemoryBytes: 0,
      upstreamsMemoryBytes: 0,
      upstreams,
    };
  }

  async getRuntimeSnapshot({ cfg, servers, hostedSlugById, includeMemory = false, probeDaemon = true } = {}) {
    if (!probeDaemon) {
      return this.#buildOfflineSnapshot(cfg, servers, hostedSlugById, null);
    }
    try {
      const res = await this.#requestDaemon(cfg, `runtime?memory=${includeMemory ? "1" : "0"}`, {
        timeoutMs: includeMemory ? 4500 : 1200,
      });
      if (res.ok && res.json?.listening === true && res.json.port === Number(cfg.port) && Array.isArray(res.json.upstreams)) {
        return { ...res.json, daemonOnline: Boolean(res.json.listening) };
      }
      if (res.status === 401) {
        return this.#buildOfflineSnapshot(cfg, servers, hostedSlugById, "Gateway token mismatch — restart daemon or sync token");
      }
      return this.#buildOfflineSnapshot(cfg, servers, hostedSlugById, res.json?.error || `HTTP ${res.status}`);
    } catch (err) {
      return this.#buildOfflineSnapshot(cfg, servers, hostedSlugById, err?.code === "PORT_CONFLICT" ? err.message : null);
    }
  }

  async sleepUpstream(cfg, serverId) {
    const res = await this.#requestDaemon(cfg, "sleep", {
      method: "POST",
      body: { serverId },
      timeoutMs: 10_000,
    });
    if (!res.ok) {
      throw new Error(res.json?.error || "Gateway daemon is not running");
    }
    return res.json;
  }

  async sleepAll(cfg) {
    const res = await this.#requestDaemon(cfg, "sleep-all", {
      method: "POST",
      timeoutMs: 10_000,
    });
    if (!res.ok) {
      throw new Error(res.json?.error || "Gateway daemon is not running");
    }
    return res.json;
  }

  async resetStats(cfg) {
    const res = await this.#requestDaemon(cfg, "reset-stats", {
      method: "POST",
      timeoutMs: 5_000,
    });
    if (!res.ok) {
      throw new Error(res.json?.error || "Gateway daemon is not running");
    }
    return res.json;
  }

  async probeUpstream(cfg, serverId, { force = true, sleepAfterProbe = true, timeoutMs = 55_000, deferSleep = false } = {}) {
    const rawTimeout = Number(timeoutMs);
    const effectiveTimeout = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(1000, Math.min(55_000, Math.round(rawTimeout)))
      : 55_000;
    const res = await this.#requestDaemon(cfg, "probe", {
      method: "POST",
      body: { serverId, force, sleepAfterProbe, timeoutMs: effectiveTimeout, deferSleep: Boolean(deferSleep) },
      timeoutMs: effectiveTimeout,
    });
    if (!res.ok) {
      throw new Error(res.json?.error || "Gateway daemon is not running");
    }
    return res.json;
  }
}
