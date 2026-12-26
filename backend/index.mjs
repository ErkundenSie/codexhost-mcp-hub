/**
 * CodexHost single-instance Node backend for MCP Hub (`manifestVersion: 2`).
 *
 * Exports `activate(ctx)` and registers all RPC methods invoked by `page` and `widget`.
 */

import { randomUUID } from "node:crypto";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { realpath, unlink } from "node:fs/promises";
import {
  detectBuiltinMcp,
  detectVscodeInputPlaceholders,
  gatewaySlugsById,
  isCodexhostLoopbackServer,
  isGatewayHostableServer,
  isHubGatewayServer,
  isValidGatewayPort,
  normalizeServerName,
  normalizeTransport,
  parseMcpJsonInput,
  resolveTargetServerName,
  resolveTransportForTarget,
  setOwnValue,
  transportSignature,
} from "../shared/models.mjs";
import {
  applyTargetMutations,
  atomicWriteText,
  getBuiltinTargets,
  getProjectTargetDescriptors,
  readTargetConfig,
  parseTargetConfigText,
  supportsNativeDisable,
} from "./adapters.mjs";
import { configEditError, configRevision, diffConfigServers, planConfigEditTarget, sameNativeServer } from "./config-edit.mjs";
import { createInstallationDetector } from "./detection.mjs";
import { createTargetPathResolver } from "./target-paths.mjs";
import { hasExplicitAuthHeader, normalizeOAuthServerKey, OAuthError, OAuthManager } from "./oauth.mjs";
import {
  buildDaemonLaunchCommand,
  GatewayDaemonClient,
  generateGatewayToken,
  resolveDaemonScriptPath,
} from "./gateway-client.mjs";
import { LocalMcpGateway } from "./gateway-core.mjs";
import { probeMcpServer } from "./probe.mjs";
import { HubStore, normalizeAutoSyncConfig, normalizeGatewayConfig } from "./store.mjs";
import { McpFileWatcher } from "./watcher.mjs";

const MAX_AUTOSYNC_LOGS = 40;
// Keep gateway-backed probes safely below CodexHost's 10s backend IPC hard timeout.
const GATEWAY_PROBE_DEFAULT_TIMEOUT_MS = 6500;
const GATEWAY_PROBE_MAX_TIMEOUT_MS = 7000;

function resolveGatewayProbeTimeoutMs(settings) {
  const configured = Number(settings?.httpProbeTimeoutMs);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.max(1000, Math.min(GATEWAY_PROBE_MAX_TIMEOUT_MS, Math.round(configured)));
  }
  return GATEWAY_PROBE_DEFAULT_TIMEOUT_MS;
}

// Match saveServer's alias normalization before checking collisions, including suffixes.
function normalizeServerAlias(alias) {
  return typeof alias === "string" ? alias.trim().slice(0, 64).trim() : "";
}

function uniqueServerAlias(base, siblings) {
  const normalizedBase = normalizeServerAlias(base) || "v1";
  const used = new Set();
  for (const s of siblings) {
    if (typeof s.alias === "string" && s.alias) {
      used.add(s.alias);
      used.add(normalizeServerAlias(s.alias));
    }
  }
  let value = normalizedBase;
  for (let n = 2; used.has(value); n++) {
    const suffix = ` (${n})`;
    const prefix = normalizedBase.slice(0, 64 - suffix.length).trimEnd();
    value = prefix ? `${prefix}${suffix}` : suffix.trim();
  }
  return value;
}

export function createHubController({
  dataDir,
  readSettings,
  home = os.homedir(),
  platform = process.platform,
  environment = process.env,
  detectInstallation = createInstallationDetector({ home, platform, environment,
    hostDataDir: path.basename(path.dirname(dataDir)) === "host-extension-data"
      ? path.dirname(path.dirname(dataDir)) : path.join(home, ".codexhost") }),
  resolveTargetPath = createTargetPathResolver({ home, platform, environment }),
  watchDebounceMs = 750,
  oauthRefreshIntervalMs = 60_000,
  oauthRefreshThresholdMs = 5 * 60_000,
}) {
  const store = new HubStore(dataDir);
  const resolvedTargetsById = new Map();
  let targetPathsChanged = false;
  const pathKey = (value) => platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  let mutex = Promise.resolve();
  const pendingConfigEdits = new Map();
  const serialize = (fn) => {
    const next = mutex.then(fn, fn);
    mutex = next.then(() => undefined, () => undefined);
    return next;
  };

  const revisionEpoch = randomUUID();
  let revision = 1;
  // Publish persistent mutations only after a successful atomic save. All state
  // writers share this entry so other mounted pages never miss a CRUD update.
  async function saveState(state) {
    await store.save(state);
    revision++;
  }
  /** @type {Map<string, Map<string, { sig: string, enabled: boolean, transport: object }>>} */
  const baselineByTarget = new Map();
  /** @type {Array<object>} */
  let autoSyncLogs = [];
  let autoSyncLogsLoaded = false;
  let logPersistChain = Promise.resolve();

  async function ensureAutoSyncLogsLoaded() {
    if (autoSyncLogsLoaded) return;
    autoSyncLogsLoaded = true;
    const saved = await store.loadAutoSyncLogs();
    if (saved.length > 0 && autoSyncLogs.length === 0) {
      autoSyncLogs = saved.slice(0, MAX_AUTOSYNC_LOGS);
    }
  }

  function queuePersistAutoSyncLogs() {
    const snapshot = [...autoSyncLogs];
    logPersistChain = logPersistChain
      .then(() => store.saveAutoSyncLogs(snapshot))
      .catch(() => {});
    return logPersistChain;
  }

  const watcher = new McpFileWatcher({
    debounceMs: watchDebounceMs,
    onTargetChanged: (targetId) => handleWatchedTargetChange(targetId),
  });

  const oauth = new OAuthManager({
    dataDir,
    onChange: () => {
      revision++;
    },
    onTokenRefreshed: (item) => propagateRefreshedOAuthToken(item),
  });

  const gatewayClient = new GatewayDaemonClient({
    loadCatalog: () => store.loadGatewayCatalog(),
    loadStats: () => store.loadGatewayStats(),
  });

  const builtinGateway = new LocalMcpGateway({
    home,
    overflowDir: path.join(dataDir, "gateway-overflow"),
    loadCatalog: () => store.loadGatewayCatalog(),
    saveCatalog: (catalog) => store.saveGatewayCatalog(catalog),
    loadStats: () => store.loadGatewayStats(),
    saveStats: (stats) => store.saveGatewayStats(stats),
    resolveAuthHeaders: async (server) => {
      if (!server?.transport?.url || (server.transport.type !== "http" && server.transport.type !== "sse")) {
        return null;
      }
      const { oauthEnabled, settings } = await readFeatureFlags();
      if (!oauthEnabled) return null;
      if (!server.oauthHeaderManaged && hasExplicitAuthHeader(server.transport?.headers)) {
        return null;
      }
      const token = await oauth.getValidAccessToken(
        server.transport.url,
        Math.max(4000, settings.httpProbeTimeoutMs ?? 4000),
        server.id || null,
      );
      if (!token?.accessToken) return null;
      return { Authorization: `${token.tokenType || "Bearer"} ${token.accessToken}` };
    },
    onChange: () => {
      revision++;
    },
  });

  let lastKnownFeatures = { autoSyncEnabled: null, oauthEnabled: null, gatewayEnabled: null };
  let lastKnownGatewayCfg = normalizeGatewayConfig(null);
  let lastPathSettingsSignature = null;
  let backgroundInitialized = false;
  let backgroundInitRequested = false;
  let backgroundInitPromise = null;
  let disposed = false;
  const sessionFailedAuthProbeUrls = new Set();
  let authHintCheckInFlight = null;

  async function readFeatureFlags() {
    const settings = (await readSettings()) ?? {};
    const pathSettingsSignature = JSON.stringify([settings.workbuddyConfigDir || "", settings.codebuddyConfigDir || ""]);
    if (lastPathSettingsSignature !== null && pathSettingsSignature !== lastPathSettingsSignature) {
      revision++;
      targetPathsChanged = true;
      baselineByTarget.delete("workbuddy");
      baselineByTarget.delete("codebuddy");
    }
    lastPathSettingsSignature = pathSettingsSignature;
    return {
      autoSyncEnabled: settings.enableAutoSync !== false,
      oauthEnabled: settings.enableBuiltinOAuth !== false,
      gatewayEnabled: settings.enableLocalGateway !== false,
      settings,
    };
  }

  function computeHostedSlugMap(state, gwCfg) {
    const hostedSet = new Set(gwCfg?.hostedServerIds ?? []);
    const slugById = gatewaySlugsById(state.servers, gwCfg);
    for (const s of state.servers ?? []) {
      if (!s?.enabled || !hostedSet.has(s.id) || !isGatewayHostableServer(s, gwCfg)) slugById.delete(s?.id);
    }
    return slugById;
  }

  function buildGatewayTransportForTarget(gwCfg, target, slug = null) {
    const port = gwCfg.port || 18766;
    const url = slug === "code"
      ? `http://127.0.0.1:${port}/mcp/code?target=${encodeURIComponent(target.id)}`
      : slug
        ? `http://127.0.0.1:${port}/mcp/${encodeURIComponent(slug)}`
        : `http://127.0.0.1:${port}/mcp?target=${encodeURIComponent(target.id)}`;
    const raw = {
      type: "http",
      url,
      ...(gwCfg.token ? { headers: { Authorization: `Bearer ${gwCfg.token}` } } : {}),
    };
    return resolveTransportForTarget(raw, target, home);
  }

  function resolveEffectiveGateway(state, gatewayFeatureEnabled) {
    const cfg = normalizeGatewayConfig(state.gateway);
    lastKnownGatewayCfg = cfg;
    const isActive = Boolean(gatewayFeatureEnabled && cfg.enabled);
    const hostedSlugById = isActive ? computeHostedSlugMap(state, cfg) : new Map();
    return { cfg, isActive, hostedSlugById };
  }

  async function syncGatewayRuntime(state, gatewayFeatureEnabled) {
    const cfg = normalizeGatewayConfig(state.gateway);
    const needsSave = cfg.featureEnabled !== gatewayFeatureEnabled || (cfg.enabled && !cfg.token);
    cfg.featureEnabled = gatewayFeatureEnabled;
    if (cfg.enabled && !cfg.token) cfg.token = generateGatewayToken();
    if (needsSave) {
      state.gateway = cfg;
      await saveState(state);
    }
    lastKnownGatewayCfg = cfg;
    await builtinGateway.reconcile({
      gatewayConfig: { ...cfg, appliedMembersByTarget: state.gatewayMembersByTarget },
      servers: state.servers,
      featureEnabled: gatewayFeatureEnabled && cfg.runtimeMode === "builtin",
    });
  }

  async function resolveGatewayRuntimeSnapshot({ state, gwCfg, hostedSlugById, gatewayEnabled, includeMemory = false }) {
    const active = Boolean(gatewayEnabled && gwCfg.enabled);
    if (!active) {
      const snap = await gatewayClient.getRuntimeSnapshot({
        cfg: gwCfg,
        servers: state.servers,
        hostedSlugById,
        includeMemory: false,
        probeDaemon: false,
      });
      return { ...snap, activeRuntime: null };
    }
    if (gwCfg.runtimeMode === "builtin") {
      if (builtinGateway.listening) {
        const snap = await builtinGateway.getRuntimeSnapshot({ includeMemory });
        return { ...snap, activeRuntime: "builtin" };
      }
      const snap = await builtinGateway.getRuntimeSnapshot({ includeMemory: false });
      return { ...snap, activeRuntime: null };
    }
    const daemonSnap = await gatewayClient.getRuntimeSnapshot({
      cfg: gwCfg,
      servers: state.servers,
      hostedSlugById,
      includeMemory,
      probeDaemon: true,
    });
    return { ...daemonSnap, activeRuntime: daemonSnap.daemonOnline ? "daemon" : null };
  }

  async function assertGatewayWriteReady(cfg) {
    if (cfg.runtimeMode === "builtin") {
      if (builtinGateway.listening && builtinGateway.boundPort === cfg.port) return;
      throw new Error(builtinGateway.listenError || "Local gateway is not listening");
    }
    const runtime = await gatewayClient.getRuntimeSnapshot({ cfg });
    if (!runtime.listening) throw new Error(runtime.listenError || "Local gateway is not listening");
  }

  function createGatewayWriteGuard(cfg) {
    let ready;
    return async (upserts) => {
      if (Object.entries(upserts).some(([name, srv]) => isHubGatewayServer(name, srv.transport, cfg))) {
        await (ready ??= assertGatewayWriteReady(cfg));
      }
    };
  }

  function reconcileAutoSyncWithSetting(state, autoSyncFeatureEnabled) {
    const cfg = normalizeAutoSyncConfig(state.autoSync);
    if (autoSyncFeatureEnabled && cfg.lastPluginSetting !== true) {
      state.autoSync = { ...cfg, enabled: true, lastPluginSetting: true };
      baselineByTarget.clear();
      return true;
    }
    if (!autoSyncFeatureEnabled && cfg.lastPluginSetting !== false) {
      state.autoSync = { ...cfg, lastPluginSetting: false };
      return true;
    }
    return false;
  }

  function pushAutoSyncLog(entry) {
    autoSyncLogs = [
      {
        id: randomUUID().slice(0, 8),
        at: new Date().toISOString(),
        ...entry,
      },
      ...autoSyncLogs,
    ].slice(0, MAX_AUTOSYNC_LOGS);
    queuePersistAutoSyncLogs();
  }

  function makeNativeSnapshot(serversMap) {
    const snap = new Map();
    for (const [name, srv] of Object.entries(serversMap ?? {})) {
      if (!srv || !srv.transport) continue;
      snap.set(name, {
        sig: transportSignature(srv.transport),
        enabled: srv.enabled !== false,
        transport: srv.transport,
        isBuiltin: detectBuiltinMcp(name, srv.transport).isBuiltin,
        isLoopback:
          isCodexhostLoopbackServer(name, srv.transport) ||
          isHubGatewayServer(name, srv.transport, lastKnownGatewayCfg),
      });
    }
    return snap;
  }

  function resolveAutoSyncView(state, scannedTargets, featureEnabled = true) {
    const cfg = normalizeAutoSyncConfig(state.autoSync);
    const activeIds = scannedTargets.filter((t) => t.enabled).map((t) => t.id);
    const activeSet = new Set(activeIds);
    const targetIds =
      cfg.targetIds === null
        ? activeIds
        : cfg.targetIds.filter((id) => activeSet.has(id));
    const primaryTargetId =
      cfg.primaryTargetId && activeSet.has(cfg.primaryTargetId)
        ? cfg.primaryTargetId
        : targetIds[0] || activeIds[0] || "";
    const effectiveEnabled = Boolean(featureEnabled && cfg.enabled);
    return {
      ...cfg,
      enabled: effectiveEnabled,
      featureEnabled: Boolean(featureEnabled),
      targetIds,
      primaryTargetId,
      watchingCount: effectiveEnabled ? watcher.dirWatchers.size : 0,
    };
  }

  async function refreshBaselineForTarget(target) {
    const fresh = await readTargetConfig(target);
    if (!fresh.error) {
      baselineByTarget.set(target.id, makeNativeSnapshot(fresh.servers));
    }
    return fresh;
  }

  async function writeTargetSafe(target, upserts, removals) {
    if (target.configPathError || target.requiresPathConfirmation) throw new Error(target.configPathError || "Confirm the changed configuration path before syncing");
    watcher.markSelfWrite(target.id, 1800);
    const res = await applyTargetMutations(target, upserts, removals);
    // Use what the Hub wrote, not a later read that may include an external edit.
    const written = parseTargetConfigText(target, res.nextText);
    if (!written.error) baselineByTarget.set(target.id, makeNativeSnapshot(written.servers));
    watcher.markSelfWrite(target.id, 1800, res.nextText);
    revision++;
    return res;
  }

  async function syncWatchers(state, scannedTargets, featureEnabledOverride = null) {
    if (disposed) {
      watcher.stopAll();
      return;
    }
    const featureEnabled =
      typeof featureEnabledOverride === "boolean"
        ? featureEnabledOverride
        : (await readFeatureFlags()).autoSyncEnabled;
    if (disposed) {
      watcher.stopAll();
      return;
    }
    const cfg = resolveAutoSyncView(state, scannedTargets, featureEnabled);
    if (!featureEnabled || !cfg.enabled) {
      watcher.stopAll();
      return;
    }
    const watchSet = new Set(cfg.targetIds);
    if (cfg.mode === "primary" && cfg.primaryTargetId) {
      watchSet.add(cfg.primaryTargetId);
    }
    const toWatch = scannedTargets.filter((t) => watchSet.has(t.id));
    for (const tg of toWatch) {
      if (!baselineByTarget.has(tg.id)) {
        const byName = Object.fromEntries((tg.nativeServers ?? []).map((ns) => [ns.name, ns]));
        baselineByTarget.set(tg.id, makeNativeSnapshot(byName));
      }
    }
    if (disposed) {
      watcher.stopAll();
      return;
    }
    watcher.setTargets(toWatch);
  }

  async function resolveTargets(state) {
    const settings = (await readSettings()) || {};
    const builtins = await Promise.all(getBuiltinTargets(home, platform).map(async (t) => {
      const descriptor = {
      ...t,
      custom: false,
      configPath: state.targetPathOverrides[t.id] || t.defaultPath,
      overridden: Boolean(state.targetPathOverrides[t.id]),
      };
      const resolved = await resolveTargetPath(descriptor, { settings, confirmedConfigPath: state.targetConfigPaths?.[t.id] });
      const previous = state.targetConfigPaths?.[t.id] || state.targetPathOverrides[t.id] || t.defaultPath;
      const hasClaims = (state.managedKeysByTarget[t.id] || []).length > 0 ||
        Object.keys(state.managedOwnersByTarget?.[t.id] || {}).length > 0 || state.servers.some((s) => s.targets?.includes(t.id));
      const bindingsPathChanged = Boolean(hasClaims && pathKey(previous) !== pathKey(resolved.configPath));
      return {
        ...resolved,
        bindingsPathChanged,
        requiresPathConfirmation: Boolean(resolved.configPathNeedsConfirmation || bindingsPathChanged),
        ...(resolved.format === "dsh-cordis-yaml"
          ? { dshToolLoadingOnDemand: state.targetToolLoadingOnDemand?.[t.id] !== false }
          : {}),
      };
    }));
    const customs = (state.customTargets ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      shortName: c.name,
      format: "standard-json",
      rootKey: c.rootKey || "mcpServers",
      defaultPath: c.configPath,
      configPath: c.configPath,
      custom: true,
      overridden: false,
      detectFiles: [c.configPath],
    }));
    const all = [...builtins, ...customs];
    for (const target of all) {
      const previous = resolvedTargetsById.get(target.id);
      if (previous && pathKey(previous.configPath) !== pathKey(target.configPath)) {
        baselineByTarget.delete(target.id);
        targetPathsChanged = true;
      }
      resolvedTargetsById.set(target.id, target);
    }
    return all;
  }

  function resolveEnabledTargetSet(state, scanned) {
    // Detected programs, discovered config files, custom targets, and path overrides
    // default to participating in sync; explicit per-target overrides always win.
    return new Set(
      scanned.filter((t) => typeof state.targetEnabledOverrides?.[t.id] === "boolean"
        ? state.targetEnabledOverrides[t.id] : t.installed || t.configDetected || t.custom || t.overridden).map((t) => t.id),
    );
  }

  async function backupTargetIfNeeded(target, autoBackup, targetNameOverride) {
    if (!autoBackup) return;
    const fresh = await readTargetConfig(target);
    if (fresh.exists && fresh.rawText) {
      await store.createBackup({
        targetId: target.id,
        targetName: targetNameOverride || target.name,
        configPath: target.configPath,
        content: fresh.rawText,
      });
    }
  }

  async function scanTargets(state) {
    const targets = await resolveTargets(state);
    const scanned = await Promise.all(
      targets.map(async (target) => {
        const [result, installation] = await Promise.all([
          readTargetConfig(target),
          Promise.resolve().then(() => target.custom ? { installed: false } : detectInstallation(target))
            .catch(() => ({ installed: false, status: "unknown" })),
        ]);
        const installed = installation?.installed === true;
        const manual = Boolean(target.custom || target.overridden || state.targetEnabledOverrides?.[target.id] === true);
        const managedKeys = state.managedKeysByTarget[target.id] ?? [];
        const nativeList = Object.values(result.servers).map((s) => {
          const builtin = detectBuiltinMcp(s.name, s.transport);
          const isGw = isHubGatewayServer(s.name, s.transport, state.gateway);
          return {
            ...s,
            managed: managedKeys.includes(s.name),
            isLoopback: isCodexhostLoopbackServer(s.name, s.transport) || isGw,
            isHubGateway: isGw,
            isBuiltin: builtin.isBuiltin,
            builtinVendor: builtin.vendor,
            builtinOwnerTargetId: builtin.ownerTargetId,
          };
        });
        return {
          id: target.id,
          name: target.name,
          shortName: target.shortName || target.name,
          format: target.format,
          namePolicy: target.namePolicy || "default",
          supportsSse: target.supportsSse !== false,
          rootKey: target.rootKey,
          defaultPath: target.defaultPath,
          configPath: target.configPath,
          supportsJsonc: target.supportsJsonc === true,
          configPathSource: target.configPathSource || (target.custom ? "user-path" : "default"),
          configPathVariable: target.configPathVariable || null,
          configProfile: target.configProfile || null,
          alternateConfigPaths: target.alternateConfigPaths || [],
          requiresPathConfirmation: target.requiresPathConfirmation === true,
          bindingsPathChanged: target.bindingsPathChanged === true,
          custom: target.custom,
          overridden: target.overridden,
          exists: result.exists,
          detected: installed,
          installed,
          configDetected: result.detected,
          manual,
          installationStatus: installed ? "installed" : manual ? "manual"
            : installation?.status === "unknown" ? "unknown" : result.detected ? "config-only" : "not-detected",
          detectionSource: installation?.source || "local",
          executablePath: installation?.executablePath || null,
          error: target.configPathError || result.error,
          nativeCount: nativeList.length,
          nativeServers: nativeList,
          managedKeys,
          ...(target.format === "dsh-cordis-yaml"
            ? { dshToolLoadingOnDemand: target.dshToolLoadingOnDemand !== false }
            : {}),
        };
      }),
    );
    const enabledSet = resolveEnabledTargetSet(state, scanned);
    const active = scanned.map((t) => ({
      ...t,
      managementEnabled: enabledSet.has(t.id),
      enabled: enabledSet.has(t.id) && !t.requiresPathConfirmation,
    }));
    const groups = new Map();
    for (const t of active) {
      let canonical = t.configPath;
      try { canonical = await realpath(t.configPath); }
      catch (err) { if (!["ENOENT", "ENOTDIR"].includes(err.code)) t.error ||= "Configuration path could not be resolved"; }
      const key = pathKey(canonical);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const conflict = group.filter((t) => t.enabled).length > 1;
      for (const t of group) {
        t.sharedConfigTargets = group.filter((other) => other.id !== t.id).map((other) => ({ id: other.id, name: other.name }));
        t.sharedConfigConflict = conflict;
        if (conflict) t.error ||= "Multiple enabled AI targets share this configuration file. Keep only one sync participant or choose separate paths.";
      }
    }
    return active;
  }

  function isProtectedBuiltinForTarget(native, targetId) {
    return Boolean(
      native?.isBuiltin &&
        (!native.builtinOwnerTargetId || native.builtinOwnerTargetId === targetId),
    );
  }

  function computeTargetDiff(state, targetScan, includeDisabled = false, gatewayFeatureEnabled = true) {
    const { cfg: gwCfg, isActive: isGatewayActive, hostedSlugById } = resolveEffectiveGateway(
      state,
      gatewayFeatureEnabled,
    );
    const desired = Object.create(null);
    const hostedUnifiedRemoveNames = new Set();
    const unifiedMembers = [];
    const hostedMembers = [];
    let targetHasUnifiedHosted = false;
    let targetHasAnyHosted = false;

    if (targetScan.enabled || includeDisabled) {
      for (const server of state.servers) {
        if (!server.enabled) continue;
        if (Array.isArray(server.targets) && server.targets.includes(targetScan.id)) {
          const nativeName = resolveTargetServerName(server.name, targetScan);
          if (isGatewayActive && hostedSlugById.has(server.id)) {
            targetHasAnyHosted = true;
            hostedMembers.push(server.id);
            if (gwCfg.routingMode === "per-server") {
              const gwTransport = buildGatewayTransportForTarget(gwCfg, targetScan, hostedSlugById.get(server.id));
              desired[nativeName] = {
                ...server,
                transport: gwTransport,
              };
            } else {
              targetHasUnifiedHosted = true;
              unifiedMembers.push(server.id);
              hostedUnifiedRemoveNames.add(nativeName);
            }
            continue;
          }
          const effectiveTransport = resolveTransportForTarget(server.transport, targetScan, home);
          desired[nativeName] = {
            ...server,
            transport: effectiveTransport,
          };
        }
      }

      if (isGatewayActive && (gwCfg.routingMode === "unified" || gwCfg.routingMode === "code") && targetHasUnifiedHosted) {
        const isCodeMode = gwCfg.routingMode === "code";
        const gwKey = resolveTargetServerName(
          isCodeMode ? (gwCfg.codeModeEndpointName || "mcp-code") : (gwCfg.endpointName || "mcp-sync-hub"),
          targetScan,
        );
        const existing = targetScan.nativeServers.find((entry) => entry.name === gwKey);
        if (desired[gwKey] || hostedUnifiedRemoveNames.has(gwKey) ||
          (existing && !existing.isHubGateway && getManagedOwnerId(state, targetScan.id, gwKey) !== "__gateway__")) {
          return {
            targetId: targetScan.id, targetName: targetScan.name, error: `Gateway endpoint name conflicts with "${gwKey}"`,
            gatewayConflict: true,
            desired: Object.create(null), adds: [], updates: [], removes: [], unchanged: [],
            preservedUnmanaged: [], hasChanges: false,
          };
        }
        desired[gwKey] = {
          id: "__gateway__",
          name: gwKey,
          enabled: true,
          unifiedMembers,
          transport: buildGatewayTransportForTarget(gwCfg, targetScan, isCodeMode ? "code" : null),
        };
      }

      if (isGatewayActive && gwCfg.routingMode !== "code" && gwCfg.codeModeCoexist && targetHasAnyHosted) {
        const codeKey = resolveTargetServerName(gwCfg.codeModeEndpointName || "mcp-code", targetScan);
        const existing = targetScan.nativeServers.find((entry) => entry.name === codeKey);
        if (desired[codeKey] || hostedUnifiedRemoveNames.has(codeKey) ||
          (existing && !existing.isHubGateway && getManagedOwnerId(state, targetScan.id, codeKey) !== "__gateway_code__")) {
          return {
            targetId: targetScan.id, targetName: targetScan.name, error: `Code Mode endpoint name conflicts with "${codeKey}"`,
            gatewayConflict: true,
            desired: Object.create(null), adds: [], updates: [], removes: [], unchanged: [],
            preservedUnmanaged: [], hasChanges: false,
          };
        }
        desired[codeKey] = {
          id: "__gateway_code__",
          name: codeKey,
          enabled: true,
          unifiedMembers: hostedMembers,
          transport: buildGatewayTransportForTarget(gwCfg, targetScan, "code"),
        };
      }
    }

    const nativeByName = new Map(targetScan.nativeServers.map((s) => [s.name, s]));
    const previouslyManaged = new Set(state.managedKeysByTarget[targetScan.id] ?? []);

    const adds = [];
    const updates = [];
    const removes = [];
    const unchanged = [];
    const preservedUnmanaged = [];

    if (targetScan.enabled || includeDisabled) {
      for (const [name, server] of Object.entries(desired)) {
        const existing = nativeByName.get(name);
        if (existing && isProtectedBuiltinForTarget(existing, targetScan.id)) {
          delete desired[name];
          preservedUnmanaged.push(name);
          continue;
        }
        if (!existing) {
          adds.push(name);
        } else if (
          transportSignature(existing.transport) !== transportSignature(server.transport) ||
          existing.enabled === false
        ) {
          updates.push(name);
        } else {
          unchanged.push(name);
        }
      }

      const removeCandidates = new Set(previouslyManaged);
      for (const managedName of removeCandidates) {
        if (!desired[managedName] && nativeByName.has(managedName)) {
          const native = nativeByName.get(managedName);
          // Never delete a vendor built-in MCP (e.g. Codex node_repl) from its native owner AI
          if (
            native?.isBuiltin &&
            (!native.builtinOwnerTargetId || native.builtinOwnerTargetId === targetScan.id)
          ) {
            preservedUnmanaged.push(managedName);
            continue;
          }
          removes.push(managedName);
        }
      }
    }

    for (const native of targetScan.nativeServers) {
      if (!desired[native.name] && !previouslyManaged.has(native.name)) {
        preservedUnmanaged.push(native.name);
      }
    }

    const appliedMembers = state.gatewayMembersByTarget[targetScan.id];
    const usesSharedMembers =
      targetHasUnifiedHosted ||
      Boolean(isGatewayActive && gwCfg.routingMode !== "code" && gwCfg.codeModeCoexist && targetHasAnyHosted);
    const membershipChanged = Boolean(usesSharedMembers && appliedMembers &&
      (appliedMembers.length !== hostedMembers.length || hostedMembers.some((id) => !appliedMembers.includes(id))));
    const hasChanges = Boolean(adds.length || updates.length || removes.length || membershipChanged);
    return {
      targetId: targetScan.id,
      targetName: targetScan.name,
      configPath: targetScan.configPath,
      format: targetScan.format,
      exists: targetScan.exists,
      detected: targetScan.detected,
      enabled: targetScan.enabled,
      error: targetScan.error,
      adds,
      updates,
      removes,
      unchanged,
      preservedUnmanaged,
      hasChanges,
      membershipChanged,
      desired,
    };
  }

  function getManagedOwnerId(state, targetId, serverName) {
    const owners = state.managedOwnersByTarget?.[targetId];
    const explicit = owners && Object.hasOwn(owners, serverName) ? owners[serverName] : null;
    if (typeof explicit === "string" && explicit) return explicit;
    if ((state.managedKeysByTarget?.[targetId] ?? []).includes(serverName)) {
      const matching = state.servers.filter((s) => s.name === serverName);
      if (matching.length === 1) return matching[0].id;
    }
    return null;
  }

  function getNativeOwnerId(state, target, native) {
    if (!native) return null;
    const ownerId = getManagedOwnerId(state, target.id, native.name);
    if (ownerId && state.servers.some((server) => server.id === ownerId)) return ownerId;
    // Older state may contain overlapping claims without an explicit owner.
    // Keep one stable matching owner until the user applies a different variant.
    return state.servers.find((server) =>
      server.enabled && server.targets?.includes(target.id) &&
      resolveTargetServerName(server.name, target) === native.name &&
      transportSignature(resolveTransportForTarget(server.transport, target, home)) ===
        transportSignature(native.transport),
    )?.id ?? null;
  }

  function setManagedOwner(state, targetId, serverName, serverId) {
    const target = resolvedTargetsById.get(targetId);
    if (target?.requiresPathConfirmation) throw new Error("Confirm the changed configuration path before managing this target");
    if (target) {
      state.targetConfigPaths ??= {};
      state.targetConfigPaths[targetId] = target.configPath;
    }
    state.managedOwnersByTarget ??= {};
    state.managedOwnersByTarget[targetId] ??= {};
    setOwnValue(state.managedOwnersByTarget[targetId], serverName, serverId);
    const set = new Set(state.managedKeysByTarget[targetId] ?? []);
    set.add(serverName);
    state.managedKeysByTarget[targetId] = [...set];
  }

  function acceptTargetConfigPath(state, target) {
    // Ownership belongs to a file, not merely an AI name. Never carry removal
    // authority or account claims from the old file into a newly resolved one.
    if (target.bindingsPathChanged) {
      delete state.managedKeysByTarget[target.id];
      delete state.managedOwnersByTarget[target.id];
      delete state.gatewayMembersByTarget[target.id];
      for (const server of state.servers) server.targets = (server.targets || []).filter((id) => id !== target.id);
      baselineByTarget.delete(target.id);
    }
    state.targetConfigPaths ??= {};
    state.targetConfigPaths[target.id] = target.configPath;
    target.requiresPathConfirmation = false;
  }

  function clearManagedOwner(state, targetId, serverName) {
    const prevOwner = getManagedOwnerId(state, targetId, serverName);
    if (state.managedOwnersByTarget?.[targetId]) {
      delete state.managedOwnersByTarget[targetId][serverName];
    }
    if (prevOwner === "__gateway__" || prevOwner === "__gateway_code__") {
      const owners = state.managedOwnersByTarget?.[targetId];
      const stillHasGatewayOwner = Boolean(
        owners && Object.values(owners).some((id) => id === "__gateway__" || id === "__gateway_code__"),
      );
      if (!stillHasGatewayOwner) {
        delete state.gatewayMembersByTarget[targetId];
      }
    }
    const set = new Set(state.managedKeysByTarget[targetId] ?? []);
    set.delete(serverName);
    state.managedKeysByTarget[targetId] = [...set];
  }

  function normalizeSingleVariantAlias(state, serverName) {
    const remaining = state.servers.filter((s) => s.name === serverName);
    if (remaining.length === 1 && remaining[0].alias && remaining[0].autoAlias !== false) {
      remaining[0].alias = "";
      remaining[0].autoAlias = false;
    }
  }

  function releaseSiblingTargetClaims(state, winnerServer, targetId) {
    const removedIds = new Set();
    for (const other of state.servers) {
      if (other.id === winnerServer.id || other.name !== winnerServer.name) continue;
      if (Array.isArray(other.targets) && other.targets.includes(targetId)) {
        other.targets = other.targets.filter((id) => id !== targetId);
        // If this same-name variant is no longer used by any AI after being overwritten, remove it
        if (other.targets.length === 0) {
          removedIds.add(other.id);
        }
      }
    }
    if (removedIds.size > 0) {
      state.servers = state.servers.filter((s) => !removedIds.has(s.id));
      normalizeSingleVariantAlias(state, winnerServer.name);
    }
    return [...removedIds];
  }

  async function cleanupRemovedServerOAuth(removedIds) {
    for (const id of removedIds) {
      oauth.cancelLogin(id);
      await oauth.deleteCardToken(id);
    }
  }

  async function confirmTargetOwner(state, targetScan, nativeName, server, wroteConfig) {
    if (server?.id === "__gateway__" || server?.id === "__gateway_code__") {
      setManagedOwner(state, targetScan.id, nativeName, server.id);
      if (Array.isArray(server.unifiedMembers)) {
        state.gatewayMembersByTarget[targetScan.id] = [...server.unifiedMembers];
      }
      return;
    }
    const native = targetScan.nativeServers.find((s) => s.name === nativeName);
    if (wroteConfig || getNativeOwnerId(state, targetScan, native) !== server.id) {
      await cleanupRemovedServerOAuth(releaseSiblingTargetClaims(state, server, targetScan.id));
    }
    setManagedOwner(state, targetScan.id, nativeName, server.id);
  }

  function buildImportCandidates(state, targets) {
    const hubVariantKeys = new Set(
      state.servers.map((s) => `${s.name}\u0000${transportSignature(s.transport)}`),
    );
    const isRepresentedInHub = (target, nativeName, sig) => {
      if (hubVariantKeys.has(`${nativeName}\u0000${sig}`)) return true;
      const ownerId = getManagedOwnerId(state, target.id, nativeName);
      if (ownerId) {
        const owner = state.servers.find((s) => s.id === ownerId);
        if (owner) {
          const effSig = transportSignature(resolveTransportForTarget(owner.transport, target, home));
          if (effSig === sig) return true;
        }
      }
      return state.servers.some(
        (s) =>
          resolveTargetServerName(s.name, target) === nativeName &&
          transportSignature(resolveTransportForTarget(s.transport, target, home)) === sig,
      );
    };
    const byVariant = new Map();
    const countByName = new Map();
    const excludedBuiltins = [];

    for (const tg of targets) {
      for (const ns of tg.nativeServers) {
        if (ns.isHubGateway || isHubGatewayServer(ns.name, ns.transport, state.gateway)) {
          continue;
        }
        if (ns.isBuiltin) {
          excludedBuiltins.push({
            name: ns.name,
            vendor: ns.builtinVendor || tg.name,
            targetId: tg.id,
            targetName: tg.shortName || tg.name,
          });
          continue;
        }
        const sig = transportSignature(ns.transport);
        const variantKey = `${ns.name}\u0000${sig}`;
        const existing = byVariant.get(variantKey);
        const inHub = isRepresentedInHub(tg, ns.name, sig);
        if (existing) {
          if (inHub) existing.alreadyInHub = true;
          if (!existing.presentIn.some((p) => p.targetId === tg.id)) {
            existing.presentIn.push({ targetId: tg.id, targetName: tg.shortName || tg.name });
          }
        } else {
          byVariant.set(variantKey, {
            variantKey,
            name: ns.name,
            transport: ns.transport,
            enabled: ns.enabled,
            isLoopback: ns.isLoopback,
            alreadyInHub: inHub,
            presentIn: [{ targetId: tg.id, targetName: tg.shortName || tg.name }],
          });
          countByName.set(ns.name, (countByName.get(ns.name) ?? 0) + 1);
        }
      }
    }

    const candidates = [...byVariant.values()].map((c) => {
      const hasVariants = (countByName.get(c.name) ?? 1) > 1;
      const suggestedAlias = hasVariants
        ? c.presentIn
            .slice(0, 2)
            .map((p) => p.targetName)
            .join("/")
        : "";
      return { ...c, hasVariants, suggestedAlias };
    });

    candidates.sort((a, b) => {
      if (a.alreadyInHub !== b.alreadyInHub) return a.alreadyInHub ? 1 : -1;
      const nameCmp = a.name.localeCompare(b.name);
      if (nameCmp !== 0) return nameCmp;
      return a.suggestedAlias.localeCompare(b.suggestedAlias);
    });
    return { candidates, excludedBuiltins };
  }

  async function buildOverview({ locked = false } = {}) {
    // Keep the state, target snapshots, and revision on the same side of a mutation.
    if (!locked) return serialize(() => buildOverview({ locked: true }));
    if (backgroundInitRequested && !backgroundInitialized && !disposed && !backgroundInitPromise) {
      void startBackgroundInit();
    }
    await ensureAutoSyncLogsLoaded();
    const { autoSyncEnabled, oauthEnabled, gatewayEnabled } = await readFeatureFlags();
    const state = await store.load();
    if (oauthEnabled) {
      await oauth.migrateLegacyTokens(state.servers);
    }
    if (backgroundInitialized && reconcileAutoSyncWithSetting(state, autoSyncEnabled)) {
      await saveState(state);
    }
    await syncGatewayRuntime(state, gatewayEnabled);
    const targets = await scanTargets(state);
    if (backgroundInitialized && targetPathsChanged) {
      await syncWatchers(state, targets, autoSyncEnabled);
      targetPathsChanged = false;
    }
    if (backgroundInitialized) {
      if (lastKnownFeatures.autoSyncEnabled !== autoSyncEnabled) {
        await syncWatchers(state, targets, autoSyncEnabled);
      }
      if (lastKnownFeatures.oauthEnabled !== oauthEnabled) {
        syncOAuthAutoRefresh(oauthEnabled);
      }
    }
    lastKnownFeatures = { autoSyncEnabled, oauthEnabled, gatewayEnabled };
    const { cfg: gwCfg, isActive: isGatewayActive, hostedSlugById } = resolveEffectiveGateway(
      state,
      gatewayEnabled,
    );
    const diffs = targets.map((t) => {
      const d = computeTargetDiff(state, t, false, gatewayEnabled);
      const { desired: _omit, ...publicDiff } = d;
      return publicDiff;
    });

    const nativeLookupByTarget = new Map(
      targets.map((t) => [t.id, new Map(t.nativeServers.map((s) => [s.name, s]))]),
    );

    // Track URLs where at least one card is already OAuth-authenticated so sibling accounts always know login is supported
    const oauthAuthedUrlKeys = new Set();
    const oauthStatusesByServerId = new Map();
    if (oauthEnabled) {
      for (const s of state.servers) {
        if (!s?.transport?.url || (s.transport.type !== "http" && s.transport.type !== "sse")) continue;
        const st = await oauth.getPublicStatus(s.transport.url, s.id);
        oauthStatusesByServerId.set(s.id, st);
        if (st?.authenticated) {
          try {
            oauthAuthedUrlKeys.add(normalizeOAuthServerKey(s.transport.url));
          } catch {
            // ignore
          }
        }
      }
    }

    const enrichedServers = state.servers.map((s) => {
      const builtin = detectBuiltinMcp(s.name, s.transport);
      const targetStatuses = {};
      const targetNativeNames = {};
      for (const tg of targets) {
        const nativeName = resolveTargetServerName(s.name, tg);
        if (nativeName !== s.name) {
          targetNativeNames[tg.id] = nativeName;
        }
        const effectiveTransport = resolveTransportForTarget(s.transport, tg, home);
        const native = nativeLookupByTarget.get(tg.id)?.get(nativeName);
        const legacyInvalidNative =
          nativeName !== s.name ? nativeLookupByTarget.get(tg.id)?.get(s.name) : null;
        const legacyOwnedByMe = Boolean(
          legacyInvalidNative && getManagedOwnerId(state, tg.id, s.name) === s.id,
        );
        const ownerId = getManagedOwnerId(state, tg.id, nativeName);
        const selected = s.enabled && Array.isArray(s.targets) && s.targets.includes(tg.id);
        const siblingWantsTarget = state.servers.some(
          (other) =>
            other.id !== s.id &&
            resolveTargetServerName(other.name, tg) === nativeName &&
            other.enabled &&
            Array.isArray(other.targets) &&
            other.targets.includes(tg.id),
        );
        if (selected) {
          if (isGatewayActive && hostedSlugById.has(s.id)) {
            if (gwCfg.routingMode === "per-server") {
              const gwTransport = buildGatewayTransportForTarget(gwCfg, tg, hostedSlugById.get(s.id));
              if (!native) {
                targetStatuses[tg.id] = "pending-add";
              } else if (
                transportSignature(native.transport) !== transportSignature(gwTransport) ||
                native.enabled === false
              ) {
                targetStatuses[tg.id] = "pending-update";
              } else {
                targetStatuses[tg.id] = "synced";
              }
            } else {
              const isCodeMode = gwCfg.routingMode === "code";
              const gwKey = resolveTargetServerName(
                isCodeMode ? (gwCfg.codeModeEndpointName || "mcp-code") : (gwCfg.endpointName || "mcp-sync-hub"),
                tg,
              );
              const gwNative = nativeLookupByTarget.get(tg.id)?.get(gwKey);
              const gwTransport = buildGatewayTransportForTarget(gwCfg, tg, isCodeMode ? "code" : null);
              const hasRawOriginalStill = Boolean(native && !isHubGatewayServer(native.name, native.transport, gwCfg));
              if (
                gwNative &&
                gwNative.enabled !== false &&
                transportSignature(gwNative.transport) === transportSignature(gwTransport) &&
                (state.gatewayMembersByTarget[tg.id]?.includes(s.id) ?? true) &&
                !hasRawOriginalStill
              ) {
                targetStatuses[tg.id] = "synced";
              } else {
                targetStatuses[tg.id] = gwNative || native ? "pending-update" : "pending-add";
              }
            }
          } else if (!native) {
            targetStatuses[tg.id] = legacyOwnedByMe ? "pending-update" : "pending-add";
          } else if (
            transportSignature(native.transport) !== transportSignature(effectiveTransport) ||
            native.enabled === false ||
            getNativeOwnerId(state, tg, native) !== s.id ||
            legacyOwnedByMe
          ) {
            targetStatuses[tg.id] = "pending-update";
          } else {
            targetStatuses[tg.id] = "synced";
          }
        } else if (
          isGatewayActive && (gwCfg.routingMode === "unified" || gwCfg.routingMode === "code") &&
          state.gatewayMembersByTarget[tg.id]?.includes(s.id)
        ) {
          targetStatuses[tg.id] = "pending-remove";
        } else if (
          (ownerId === s.id || legacyOwnedByMe) &&
          !siblingWantsTarget &&
          (native || legacyInvalidNative) &&
          tg.enabled &&
          !(
            (native || legacyInvalidNative)?.isBuiltin &&
            (!(native || legacyInvalidNative).builtinOwnerTargetId ||
              (native || legacyInvalidNative).builtinOwnerTargetId === tg.id)
          )
        ) {
          targetStatuses[tg.id] = "pending-remove";
        } else {
          targetStatuses[tg.id] = "off";
        }
      }
      const isUrlTransport = s.transport?.type === "http" || s.transport?.type === "sse";
      const isLoopback = isCodexhostLoopbackServer(s.name, s.transport);
      const oauthStatus = oauthStatusesByServerId.get(s.id) ?? null;
      const oauthPending =
        oauthEnabled && isUrlTransport ? oauth.getPendingStatus(s.id) : null;
      let oauthAuthHint = null;
      let needsAuthCheck = false;
      if (oauthEnabled && isUrlTransport && s.transport?.url && !isLoopback) {
        try {
          const urlKey = normalizeOAuthServerKey(s.transport.url);
          const cached = state.authHintsByUrl?.[urlKey];
          if (oauthAuthedUrlKeys.has(urlKey)) {
            oauthAuthHint = {
              needsAuth: true,
              status: Number(cached?.status) || 401,
            };
          } else if (cached && typeof cached === "object") {
            oauthAuthHint = {
              needsAuth: Boolean(cached.needsAuth),
              status: Number(cached.status) || (cached.needsAuth ? 401 : 200),
            };
          } else if (!oauthStatus?.authenticated && !sessionFailedAuthProbeUrls.has(urlKey)) {
            needsAuthCheck = true;
          }
        } catch {
          // Ignore malformed URLs
        }
      }
      return {
        ...s,
        alias: typeof s.alias === "string" ? s.alias : "",
        isLoopback,
        isBuiltin: builtin.isBuiltin,
        builtinVendor: builtin.vendor,
        isGatewayHosted: Boolean(isGatewayActive && hostedSlugById.has(s.id)),
        gatewaySlug: hostedSlugById.get(s.id) || null,
        targetStatuses,
        targetNativeNames,
        vscodeInputVars: detectVscodeInputPlaceholders(s.transport),
        oauth: oauthStatus,
        oauthPending: oauthPending && oauthPending.status !== "idle" ? oauthPending : null,
        oauthAuthHint,
        needsAuthCheck,
      };
    });

    const syncedCountOf = (srv) =>
      Object.values(srv.targetStatuses ?? {}).filter((st) => st === "synced").length;
    enrichedServers.sort((a, b) => {
      const nameCmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      if (nameCmp !== 0) return nameCmp;
      const syncDiff = syncedCountOf(b) - syncedCountOf(a);
      if (syncDiff !== 0) return syncDiff;
      if (!a.alias !== !b.alias) return !a.alias ? -1 : 1;
      return (a.alias || "").localeCompare(b.alias || "");
    });

    const pendingTargets = diffs.filter((d) => d.hasChanges).length;
    const pendingChanges = diffs.reduce(
      (sum, d) => sum + d.adds.length + d.updates.length + d.removes.length + Number(Boolean(d.membershipChanged)),
      0,
    );
    const { candidates: importCandidates, excludedBuiltins } = buildImportCandidates(state, targets);
    const autoSync = resolveAutoSyncView(state, targets, autoSyncEnabled);
    const hostDataDir =
      path.basename(path.dirname(dataDir)) === "host-extension-data"
        ? path.dirname(path.dirname(dataDir))
        : path.join(home, ".codexhost");
    const [gatewayRuntimeSnapshot, daemonScript] = await Promise.all([
      resolveGatewayRuntimeSnapshot({
        state,
        gwCfg,
        hostedSlugById,
        gatewayEnabled,
        includeMemory: false,
      }),
      resolveDaemonScriptPath({
        customPath: gwCfg.daemonScriptPath,
        dataDir,
        home,
        hostDataDir,
      }),
    ]);
    const launchCommand = buildDaemonLaunchCommand(daemonScript.path, dataDir);

    return {
      homeDir: home,
      platform,
      dataDir,
      revision,
      revisionEpoch,
      features: {
        autoSyncEnabled,
        oauthEnabled,
        gatewayEnabled,
      },
      servers: enrichedServers,
      targets,
      diffs,
      importCandidates,
      excludedBuiltins,
      autoSync,
      autoSyncLogs,
      gateway: {
        ...gwCfg,
        featureEnabled: Boolean(gatewayEnabled),
        daemonScript,
        launchCommand,
        runtime: gatewayRuntimeSnapshot,
      },
      summary: {
        totalServers: state.servers.length,
        enabledServers: state.servers.filter((s) => s.enabled).length,
        detectedTargets: targets.filter((t) => t.detected).length,
        managedTargets: targets.filter((t) => t.enabled).length,
        pendingTargets,
        pendingChanges,
        newImportableCount: importCandidates.filter((c) => !c.alreadyInHub).length,
        lastSyncedAt: state.lastSyncedAt,
      },
    };
  }

  async function hostNewServers(state, ids) {
    if (!state.gateway.enabled || !(await readFeatureFlags()).gatewayEnabled) return;
    const hosted = new Set(state.gateway.hostedServerIds);
    for (const server of state.servers) {
      if (ids.has(server.id) && isGatewayHostableServer(server, state.gateway)) hosted.add(server.id);
    }
    state.gateway.hostedServerIds = [...hosted];
  }

  async function saveServer(input) {
    return serialize(async () => {
      const state = await store.load();
      const name = normalizeServerName(input?.name);
      const alias = normalizeServerAlias(input?.alias);
      const transport = normalizeTransport(input?.transport ?? input);
      const targets = Array.isArray(input?.targets)
        ? [...new Set(input.targets.map((x) => String(x).trim()).filter(Boolean))]
        : [];
      const description = typeof input?.description === "string" ? input.description.trim() : "";
      const enabled = input?.enabled !== false;
      const now = new Date().toISOString();

      const existingIdx = input?.id
        ? state.servers.findIndex((s) => s.id === input.id)
        : input?.allowOverwrite === false
          ? -1
          : state.servers.findIndex((s) => s.name === name && (s.alias || "") === alias);

      const duplicateIdx = state.servers.findIndex(
        (s, idx) => s.name === name && (s.alias || "") === alias && idx !== existingIdx,
      );
      if (duplicateIdx !== -1) {
        throw new Error(
          alias
            ? `An MCP server named "${name}" (${alias}) already exists`
            : `An MCP server named "${name}" already exists (set an Alias to keep multiple configs for the same name)`,
        );
      }

      if (existingIdx >= 0) {
        const prev = state.servers[existingIdx];
        const aliasChanged = alias !== (prev.alias ?? "");
        const prevAuth = getAuthHeaderValue(prev.transport?.headers);
        const nextAuth = getAuthHeaderValue(transport?.headers);
        const keepOAuthManaged = Boolean(prev.oauthHeaderManaged && nextAuth && nextAuth === prevAuth);
        state.servers[existingIdx] = {
          ...prev,
          name,
          alias,
          autoAlias: aliasChanged ? false : Boolean(prev.autoAlias),
          description,
          enabled,
          transport,
          targets,
          oauthHeaderManaged: keepOAuthManaged,
          isLoopback: isCodexhostLoopbackServer(name, transport),
          updatedAt: now,
        };
      } else {
        state.servers.push({
          id: randomUUID(),
          name,
          alias,
          autoAlias: false,
          description,
          enabled,
          transport,
          targets,
          isLoopback: isCodexhostLoopbackServer(name, transport),
          createdAt: now,
          updatedAt: now,
        });
      }

      if (input.hostInGateway === true && existingIdx < 0) {
        await hostNewServers(state, new Set([state.servers.at(-1).id]));
      }
      await saveState(state);
      return buildOverview({ locked: true });
    });
  }

  async function deleteServer({ id, removeFromTargets = false }) {
    return serialize(async () => {
      const state = await store.load();
      const target = state.servers.find((s) => s.id === id);
      if (!target) {
        throw new Error("Server not found");
      }
      if (removeFromTargets === true) {
        const targetIds = new Set(target.targets);
        for (const [tid, owners] of Object.entries(state.managedOwnersByTarget ?? {})) {
          if (Object.values(owners).includes(id)) targetIds.add(tid);
        }
        for (const [tid, members] of Object.entries(state.gatewayMembersByTarget ?? {})) {
          if (members.includes(id)) targetIds.add(tid);
        }
        target.targets = [];
        await applySingleLocked({ id, targetIds: [...targetIds] }, state);
      }
      state.servers = state.servers.filter((s) => s.id !== id);
      state.gateway.hostedServerIds = state.gateway.hostedServerIds.filter((serverId) => serverId !== id);
      if (state.gateway.perServerCodeOverrides && Object.hasOwn(state.gateway.perServerCodeOverrides, id)) {
        delete state.gateway.perServerCodeOverrides[id];
        if (Object.keys(state.gateway.perServerCodeOverrides).length === 0) {
          delete state.gateway.perServerCodeOverrides;
        }
      }
      for (const [tid, members] of Object.entries(state.gatewayMembersByTarget ?? {})) {
        if (Array.isArray(members) && members.includes(id)) {
          state.gatewayMembersByTarget[tid] = members.filter((serverId) => serverId !== id);
        }
      }
      normalizeSingleVariantAlias(state, target.name);
      await saveState(state);
      await syncGatewayRuntime(state, (await readFeatureFlags()).gatewayEnabled);
      await builtinGateway.removeCatalogEntry(id);
      oauth.cancelLogin(id);
      await oauth.deleteCardToken(id);
      return buildOverview({ locked: true });
    });
  }

  async function toggleServer({ id, enabled }) {
    return serialize(async () => {
      const state = await store.load();
      const server = state.servers.find((s) => s.id === id);
      if (!server) throw new Error("Server not found");
      server.enabled = typeof enabled === "boolean" ? enabled : !server.enabled;
      server.updatedAt = new Date().toISOString();
      await saveState(state);
      return buildOverview({ locked: true });
    });
  }

  async function setServerTargets({ id, targets, autoEnable = true, enabled }) {
    return serialize(async () => {
      const state = await store.load();
      const server = state.servers.find((s) => s.id === id);
      if (!server) throw new Error("Server not found");
      const nextTargets = Array.isArray(targets)
        ? [...new Set(targets.map((x) => String(x).trim()).filter(Boolean))]
        : [];
      server.targets = nextTargets;
      if (typeof enabled === "boolean") {
        server.enabled = enabled && nextTargets.length > 0;
      } else if (nextTargets.length === 0) {
        server.enabled = false;
      } else if (autoEnable && !server.enabled) {
        server.enabled = true;
      }
      server.updatedAt = new Date().toISOString();
      await saveState(state);
      return buildOverview({ locked: true });
    });
  }

  async function applySingleServer(params = {}) {
    return serialize(() => applySingleLocked(params));
  }

  async function applySingleLocked({ id, targetIds }, deletingState) {
    const { gatewayEnabled, settings } = await readFeatureFlags();
    const state = deletingState ?? await store.load();
    const server = state.servers.find((s) => s.id === id);
    if (!server) throw new Error("Server not found");
    const targetIdSet = Array.isArray(targetIds)
      ? new Set(targetIds.map((x) => String(x).trim()).filter(Boolean))
      : null;
    const autoBackup = settings.autoBackup !== false;
    const { cfg: gwCfg, isActive: isGatewayActive, hostedSlugById } = resolveEffectiveGateway(
      state,
      gatewayEnabled,
    );
    const isHostedInGateway = Boolean(
      isGatewayActive &&
        (hostedSlugById.has(server.id) || (gwCfg.hostedServerIds ?? []).includes(server.id)),
    );
    const targets = await resolveTargets(state);
    const scanned = await scanTargets(state);
    const scanById = new Map(scanned.map((s) => [s.id, s]));

    const results = [];
    let updatedCount = 0;
    const checkGatewayWrites = createGatewayWriteGuard(gwCfg);

    // In unified/code gateway mode (or when codeModeCoexist adds a shared code entry),
    // reconcile affected targets using computeTargetDiff directly.
    const usesSharedGatewayEntry =
      gwCfg.routingMode === "unified" || gwCfg.routingMode === "code" || gwCfg.codeModeCoexist;
    const renamed = targets.some((target) => Object.entries(state.managedOwnersByTarget?.[target.id] ?? {})
      .some(([key, owner]) => owner === id && key !== resolveTargetServerName(server.name, target) && key !== server.name));
    const shared = isHostedInGateway && usesSharedGatewayEntry;
    if (shared || renamed) {
      for (const target of targets) {
        if (targetIdSet && !targetIdSet.has(target.id)) continue;
        const targetScan = scanById.get(target.id);
        if (!targetScan || !targetScan.enabled) continue;
        if (targetScan.error) {
          results.push({ targetId: target.id, targetName: target.name, status: "error", error: targetScan.error });
          continue;
        }
        const diff = scopedGatewayDiff(state, targetScan, [server], gatewayEnabled, shared);
        if (diff.error) {
          results.push({ targetId: target.id, targetName: target.name, status: "error", error: diff.error });
          continue;
        }
        const upserts = Object.create(null);
        for (const name of [...diff.adds, ...diff.updates]) upserts[name] = diff.desired[name];
        try {
          if (diff.hasChanges) {
            await checkGatewayWrites(upserts);
            if (diff.adds.length || diff.updates.length || diff.removes.length) {
              if (targetScan.exists) await backupTargetIfNeeded(target, autoBackup);
              await writeTargetSafe(target, upserts, diff.removes);
            }
            for (const name of diff.removes) clearManagedOwner(state, target.id, name);
            updatedCount++;
            results.push({ targetId: target.id, targetName: target.name, status: "updated", action: "update" });
          }
          for (const [name, srv] of Object.entries(diff.desired)) {
            await confirmTargetOwner(state, targetScan, name, srv, Object.hasOwn(upserts, name));
          }
        } catch (err) {
          results.push({
            targetId: target.id,
            targetName: target.name,
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } else {
      for (const target of targets) {
        if (targetIdSet && !targetIdSet.has(target.id)) continue;
        const targetScan = scanById.get(target.id);
        if (!targetScan || !targetScan.enabled) continue;

        const nativeName = resolveTargetServerName(server.name, target);
        const effectiveTransport =
          isGatewayActive && hostedSlugById.has(server.id) && gwCfg.routingMode === "per-server"
            ? buildGatewayTransportForTarget(gwCfg, target, hostedSlugById.get(server.id))
            : resolveTransportForTarget(server.transport, target, home);
        const effectiveServer = { ...server, transport: effectiveTransport };
        const native = targetScan.nativeServers.find((ns) => ns.name === nativeName);
        const legacyNative =
          nativeName !== server.name
            ? targetScan.nativeServers.find((ns) => ns.name === server.name)
            : null;
        const legacyOwnerId = nativeName !== server.name ? getManagedOwnerId(state, target.id, server.name) : null;
        const legacyOwned = Boolean(legacyNative && legacyOwnerId === server.id);
        const ownerId = getManagedOwnerId(state, target.id, nativeName);
        const desired = server.enabled && Array.isArray(server.targets) && server.targets.includes(target.id);
        const siblingWantsTarget = state.servers.some(
          (other) =>
            other.id !== server.id &&
            resolveTargetServerName(other.name, target) === nativeName &&
            other.enabled &&
            Array.isArray(other.targets) &&
            other.targets.includes(target.id),
        );

        if (targetScan.error) {
          if (desired || (!siblingWantsTarget && (ownerId === server.id || legacyOwnerId === server.id))) {
            results.push({ targetId: target.id, targetName: target.name, status: "error", error: targetScan.error });
          }
          continue;
        }

        let action = "unchanged";
        if (desired) {
          if (native && isProtectedBuiltinForTarget(native, target.id)) {
            results.push({
              targetId: target.id,
              targetName: target.name,
              status: "error",
              error: `Built-in MCP "${nativeName}" is protected on ${target.name}`,
            });
            continue;
          }
          if (!native) action = legacyOwned ? "update" : "add";
          else if (
            transportSignature(native.transport) !== transportSignature(effectiveTransport) ||
            native.enabled === false ||
            legacyOwned
          ) {
            action = "update";
          }
        } else if (
          (ownerId === server.id || legacyOwned) &&
          !siblingWantsTarget &&
          (native || legacyNative) &&
          !isProtectedBuiltinForTarget(native || legacyNative, target.id)
        ) {
          action = "remove";
        }

        if (action === "unchanged" && !desired) continue;

        try {
          if (action === "unchanged") {
            await confirmTargetOwner(state, targetScan, nativeName, server, false);
            continue;
          }
          if (targetScan.exists) {
            await backupTargetIfNeeded(target, autoBackup);
          }

          if (action === "remove") {
            const removals = [];
            if (native && ownerId === server.id) removals.push(nativeName);
            if (legacyOwned) removals.push(server.name);
            if (removals.length === 0) removals.push(nativeName);
            await writeTargetSafe(target, {}, removals);
            clearManagedOwner(state, target.id, nativeName);
            if (legacyOwned) clearManagedOwner(state, target.id, server.name);
          } else {
            await checkGatewayWrites({ [nativeName]: effectiveServer });
            const removals = legacyOwned ? [server.name] : [];
            await writeTargetSafe(target, { [nativeName]: effectiveServer }, removals);
            await confirmTargetOwner(state, targetScan, nativeName, server, true);
            if (legacyOwned) clearManagedOwner(state, target.id, server.name);
          }
          updatedCount++;
          results.push({ targetId: target.id, targetName: target.name, status: "updated", action });
        } catch (err) {
          results.push({
            targetId: target.id,
            targetName: target.name,
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

    }

    if (updatedCount > 0) state.lastSyncedAt = new Date().toISOString();
    if (deletingState) {
      const failure = results.find((r) => r.status === "error");
      if (failure) throw new Error(failure.error);
      return;
    }
    await saveState(state);
    if (isGatewayActive) await syncGatewayRuntime(state, gatewayEnabled);
    return {
      updatedCount,
      errorCount: results.filter((r) => r.status === "error").length,
      results,
      overview: await buildOverview({ locked: true }),
    };
  }

  async function revertSingleServer({ id }) {
    return serialize(async () => {
      const { gatewayEnabled } = await readFeatureFlags();
      const state = await store.load();
      const server = state.servers.find((s) => s.id === id);
      if (!server) throw new Error("Server not found");
      const scanned = await scanTargets(state);
      const { cfg, isActive } = resolveEffectiveGateway(state, gatewayEnabled);
      // The shared URL encodes only the AI ID. Recover the last synced
      // membership, falling back to current membership for legacy state.
      const isHosted = isActive && cfg.hostedServerIds.includes(id) && isGatewayHostableServer(server, cfg);
      const syncedIds = [];
      for (const tg of scanned) {
        if (!tg.enabled) continue;
        const nativeName = resolveTargetServerName(server.name, tg);
        if (tg.error) {
          if (server.targets.includes(tg.id)) syncedIds.push(tg.id);
          continue;
        }
        const effectiveTransport = resolveTransportForTarget(server.transport, tg, home);
        const native = tg.nativeServers.find((ns) => ns.name === nativeName);
        if (isHosted) {
          const collapsed = cfg.routingMode === "unified" || cfg.routingMode === "code";
          const gwEntryName = cfg.routingMode === "code"
            ? (cfg.codeModeEndpointName || "mcp-code")
            : (cfg.endpointName || "mcp-sync-hub");
          const gatewayNative = collapsed
            ? tg.nativeServers.find((ns) => ns.name === resolveTargetServerName(gwEntryName, tg))
            : native;
          const slug = gatewaySlugsById(state.servers, cfg).get(id);
          if (gatewayNative?.enabled !== false && gatewayNative?.isHubGateway &&
              (collapsed ? (state.gatewayMembersByTarget[tg.id] ?? (server.targets.includes(tg.id) ? [id] : [])).includes(id) : slug &&
                new URL(gatewayNative.transport.url).pathname === `/mcp/${encodeURIComponent(slug)}`)) {
            syncedIds.push(tg.id);
            continue;
          }
        }
        const nativeOwnerId = getNativeOwnerId(state, tg, native);
        if (
          native &&
          (!nativeOwnerId || nativeOwnerId === server.id) &&
          native.enabled !== false &&
          transportSignature(native.transport) === transportSignature(effectiveTransport)
        ) {
          syncedIds.push(tg.id);
        }
      }
      server.targets = syncedIds;
      if (syncedIds.length > 0) server.enabled = true;
      server.updatedAt = new Date().toISOString();
      await saveState(state);
      return buildOverview({ locked: true });
    });
  }

  function scopedGatewayDiff(state, target, servers, gatewayEnabled, shared = true) {
    const cfg = normalizeGatewayConfig(state.gateway);
    const selected = new Set(servers.map((server) => server.id));
    const applied = state.gatewayMembersByTarget[target.id];
    const previous = new Set(applied || []);
    const scope = !applied ? state : { ...state, servers: state.servers.map((server) => {
      if (selected.has(server.id) || !cfg.hostedServerIds.includes(server.id)) return server;
      const targets = (server.targets || []).filter((id) => id !== target.id);
      if (previous.has(server.id)) targets.push(target.id);
      return { ...server, targets };
    }) };
    const diff = computeTargetDiff(scope, target, false, gatewayEnabled);
    if (diff.error) return diff;
    const names = new Set(servers.flatMap((server) => [server.name, resolveTargetServerName(server.name, target)]));
    if (shared) {
      names.add(resolveTargetServerName(cfg.endpointName || "mcp-sync-hub", target));
      names.add(resolveTargetServerName(cfg.codeModeEndpointName || "mcp-code", target));
    } else {
      diff.membershipChanged = false;
    }
    for (const [name, owner] of Object.entries(state.managedOwnersByTarget?.[target.id] ?? {})) {
      if (selected.has(owner) && diff.removes.includes(name)) names.add(name);
    }
    for (const key of ["adds", "updates", "removes", "unchanged"]) {
      diff[key] = diff[key].filter((name) => names.has(name));
    }
    diff.desired = Object.fromEntries(Object.entries(diff.desired).filter(([name]) => names.has(name)));
    diff.hasChanges = Boolean(diff.adds.length || diff.updates.length || diff.removes.length || diff.membershipChanged);
    return diff;
  }

  async function batchApplyTargets({ ids, targetIds, mode = "add", skipExisting = true }) {
    return serialize(async () => {
      if (mode !== "add" && mode !== "remove") throw new Error("Invalid batch sync mode");
      const state = await store.load();
      const idSet = new Set(Array.isArray(ids) ? ids.map(String) : []);
      const cleanTargets = Array.isArray(targetIds)
        ? [...new Set(targetIds.map((x) => String(x).trim()).filter(Boolean))]
        : [];
      if (idSet.size === 0) throw new Error("No MCP servers selected");
      if (cleanTargets.length === 0) throw new Error("No target AIs selected");

      const selectedServers = state.servers.filter((s) => idSet.has(s.id));
      const { gatewayEnabled, settings } = await readFeatureFlags();
      const autoBackup = settings.autoBackup !== false;
      const { cfg: gwCfg, isActive: isGatewayActive, hostedSlugById } = resolveEffectiveGateway(
        state,
        gatewayEnabled,
      );
      const targets = await resolveTargets(state);
      const scanned = await scanTargets(state);
      const scanById = new Map(scanned.map((s) => [s.id, s]));
      const targetIdSet = new Set(cleanTargets);

      const now = new Date().toISOString();
      const results = [];
      let updatedCount = 0;
      let skippedCount = 0;
      const ownerTransfers = [];
      const checkGatewayWrites = createGatewayWriteGuard(gwCfg);

      // If any selected server is hosted in unified/code gateway mode (or coexisting code mode),
      // update targets cleanly via computeTargetDiff.
      const touchesUnifiedHosted =
        isGatewayActive &&
        (gwCfg.routingMode === "unified" || gwCfg.routingMode === "code" || gwCfg.codeModeCoexist) &&
        selectedServers.some((s) => hostedSlugById.has(s.id) || (gwCfg.hostedServerIds ?? []).includes(s.id));
      if (touchesUnifiedHosted) {
        for (const target of targets) {
          if (!targetIdSet.has(target.id)) continue;
          const targetScan = scanById.get(target.id);
          if (!targetScan || !targetScan.enabled) continue;
          if (targetScan.error) {
            results.push({ targetId: target.id, targetName: target.name, status: "error", error: targetScan.error });
            continue;
          }
          const affected = [];
          const before = new Map();
          for (const server of selectedServers) {
            const name = resolveTargetServerName(server.name, target);
            const native = targetScan.nativeServers.find((entry) => entry.name === name);
            if (mode === "add" && native && (isProtectedBuiltinForTarget(native, target.id) ||
                (skipExisting && getManagedOwnerId(state, target.id, name) !== server.id &&
                  transportSignature(native.transport) !== transportSignature(resolveTransportForTarget(server.transport, target, home))))) {
              skippedCount++;
              continue;
            }
            before.set(server, { targets: server.targets, enabled: server.enabled, updatedAt: server.updatedAt });
            affected.push(server);
            const current = new Set(server.targets ?? []);
            if (mode === "add") current.add(target.id);
            else current.delete(target.id);
            server.targets = [...current];
            server.enabled = mode === "add" || (server.enabled && server.targets.length > 0);
            server.updatedAt = now;
          }
          if (!affected.length) continue;
          try {
            const diff = scopedGatewayDiff(state, targetScan, affected, gatewayEnabled);
            if (diff.error) throw new Error(diff.error);
            const upserts = Object.create(null);
            for (const name of [...diff.adds, ...diff.updates]) upserts[name] = diff.desired[name];
            if (diff.hasChanges) {
              await checkGatewayWrites(upserts);
              if (diff.adds.length || diff.updates.length || diff.removes.length) {
                if (targetScan.exists) await backupTargetIfNeeded(target, autoBackup);
                await writeTargetSafe(target, upserts, diff.removes);
              }
              for (const name of diff.removes) clearManagedOwner(state, target.id, name);
              updatedCount++;
              results.push({ targetId: target.id, targetName: target.name, status: "updated", added: diff.adds.length, removed: diff.removes.length });
            } else {
              results.push({ targetId: target.id, targetName: target.name, status: "unchanged" });
            }
            for (const [name, srv] of Object.entries(diff.desired)) {
              await confirmTargetOwner(state, targetScan, name, srv, Object.hasOwn(upserts, name));
            }
          } catch (err) {
            for (const [server, snapshot] of before) Object.assign(server, snapshot);
            results.push({ targetId: target.id, targetName: target.name, status: "error", error: err instanceof Error ? err.message : String(err) });
          }
        }
        if (updatedCount > 0) state.lastSyncedAt = now;
        await saveState(state);
        await syncGatewayRuntime(state, gatewayEnabled);
        return {
          updatedCount,
          skippedCount,
          errorCount: results.filter((r) => r.status === "error").length,
          results,
          overview: await buildOverview({ locked: true }),
        };
      }

      for (const target of targets) {
        if (!targetIdSet.has(target.id)) continue;
        const targetScan = scanById.get(target.id);
        if (!targetScan || !targetScan.enabled) continue;

        const nativeByName = new Map(targetScan.nativeServers.map((ns) => [ns.name, ns]));
        const upserts = Object.create(null);
        const removals = [];
        const upsertOwners = new Map();
        const plannedMutations = [];

        if (targetScan.error) {
          results.push({ targetId: target.id, targetName: target.name, status: "error", error: targetScan.error });
          continue;
        }

        for (const server of selectedServers) {
          const nativeName = resolveTargetServerName(server.name, target);
          const slug = (mode === "add" && gwCfg.hostedServerIds.includes(server.id))
            ? gatewaySlugsById(state.servers, gwCfg).get(server.id)
            : hostedSlugById.get(server.id);
          const effectiveTransport =
            isGatewayActive && slug && gwCfg.routingMode === "per-server"
              ? buildGatewayTransportForTarget(gwCfg, target, slug)
              : resolveTransportForTarget(server.transport, target, home);
          const effectiveServer = { ...server, transport: effectiveTransport };
          const native = nativeByName.get(nativeName);
          const legacyNative = nativeName !== server.name ? nativeByName.get(server.name) : null;
          const legacyOwned = Boolean(
            legacyNative && getManagedOwnerId(state, target.id, server.name) === server.id,
          );
          const currentTargets = new Set(Array.isArray(server.targets) ? server.targets : []);

          if (mode === "add") {
            if (native && isProtectedBuiltinForTarget(native, target.id)) {
              skippedCount++;
              continue;
            }
            if (native) {
              const sameConfig =
                native.enabled !== false &&
                transportSignature(native.transport) === transportSignature(effectiveTransport);
              if (sameConfig && !legacyOwned) {
                currentTargets.add(target.id);
                plannedMutations.push(() => {
                  server.targets = [...currentTargets];
                  server.enabled = true;
                  server.updatedAt = now;
                });
                delete upserts[nativeName];
                upsertOwners.set(nativeName, server);
                continue;
              }
              if (skipExisting && !sameConfig) {
                skippedCount++;
                continue;
              }
            }
            upserts[nativeName] = effectiveServer;
            upsertOwners.set(nativeName, server);
            if (legacyOwned && !removals.includes(server.name)) {
              removals.push(server.name);
            }
            currentTargets.add(target.id);
            plannedMutations.push(() => {
              server.targets = [...currentTargets];
              server.enabled = true;
              server.updatedAt = now;
            });
          } else if (mode === "remove") {
            currentTargets.delete(target.id);
            plannedMutations.push(() => {
              server.targets = [...currentTargets];
              if (!server.targets.some((tid) => scanById.get(tid)?.enabled)) {
                server.enabled = false;
              }
              server.updatedAt = now;
            });
            if (native && !isProtectedBuiltinForTarget(native, target.id)) {
              const nativeOwnerId = getNativeOwnerId(state, targetScan, native);
              const ownsNative = nativeOwnerId
                ? nativeOwnerId === server.id
                : transportSignature(native.transport) === transportSignature(effectiveTransport);
              if (ownsNative && !removals.includes(nativeName)) {
                removals.push(nativeName);
              }
            }
            if (legacyOwned && !removals.includes(server.name)) {
              removals.push(server.name);
            }
          }
        }

        try {
          if (Object.keys(upserts).length === 0 && removals.length === 0) {
            for (const commit of plannedMutations) commit();
            ownerTransfers.push({ target: targetScan, owners: upsertOwners, upserts });
            results.push({ targetId: target.id, targetName: target.name, status: "unchanged" });
            continue;
          }
          await checkGatewayWrites(upserts);
          if (targetScan.exists) await backupTargetIfNeeded(target, autoBackup);
          await writeTargetSafe(target, upserts, removals);
          for (const commit of plannedMutations) commit();
          for (const name of removals) clearManagedOwner(state, target.id, name);
          ownerTransfers.push({ target: targetScan, owners: upsertOwners, upserts });

          updatedCount++;
          results.push({
            targetId: target.id,
            targetName: target.name,
            status: "updated",
            added: Object.keys(upserts).length,
            removed: removals.length,
          });
        } catch (err) {
          results.push({
            targetId: target.id,
            targetName: target.name,
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Release claims after all targets are planned so later targets cannot use
      // a variant that was prematurely removed while handling an earlier AI.
      for (const { target, owners, upserts } of ownerTransfers) {
        for (const [nativeName, server] of owners) {
          await confirmTargetOwner(state, target, nativeName, server, Object.hasOwn(upserts, nativeName));
        }
      }
      if (updatedCount > 0) state.lastSyncedAt = now;
      await saveState(state);
      return {
        updatedCount,
        skippedCount,
        errorCount: results.filter((r) => r.status === "error").length,
        results,
        overview: await buildOverview({ locked: true }),
      };
    });
  }

  async function batchUpdateTargets({ ids, targetIds, mode = "add" }) {
    return serialize(async () => {
      const state = await store.load();
      const idSet = new Set(Array.isArray(ids) ? ids.map(String) : []);
      const cleanTargets = Array.isArray(targetIds)
        ? [...new Set(targetIds.map((x) => String(x).trim()).filter(Boolean))]
        : [];
      if (idSet.size === 0) throw new Error("No MCP servers selected");
      if (mode !== "replace" && cleanTargets.length === 0) {
        throw new Error("No target AIs selected");
      }

      const now = new Date().toISOString();
      let affected = 0;
      for (const server of state.servers) {
        if (!idSet.has(server.id)) continue;
        const current = new Set(Array.isArray(server.targets) ? server.targets : []);
        if (mode === "add") {
          for (const tid of cleanTargets) current.add(tid);
          server.targets = [...current];
          if (server.targets.length > 0) server.enabled = true;
        } else if (mode === "remove") {
          for (const tid of cleanTargets) current.delete(tid);
          server.targets = [...current];
        } else if (mode === "replace") {
          server.targets = [...cleanTargets];
          if (server.targets.length > 0) server.enabled = true;
        }
        server.updatedAt = now;
        affected++;
      }

      await saveState(state);
      return { affected, overview: await buildOverview({ locked: true }) };
    });
  }

  async function importJson({ jsonText, targets, overwrite = false, hostInGateway = false }) {
    return serialize(async () => {
      const state = await store.load();
      const settings = await readSettings();
      const skipLoopback = settings.skipLoopbackCodexhost !== false;
      const parsedList = parseMcpJsonInput(jsonText);
      const selectedTargets = Array.isArray(targets)
        ? [...new Set(targets.map((x) => String(x).trim()).filter(Boolean))]
        : [];
      const now = new Date().toISOString();
      let added = 0;
      let updated = 0;
      const affectedIds = [];

      for (const item of parsedList) {
        const isLoopback = isCodexhostLoopbackServer(item.name, item.transport);
        const itemTargets = isLoopback && skipLoopback ? [] : selectedTargets;
        const idx = state.servers.findIndex((s) => s.name === item.name);
        if (idx >= 0) {
          if (overwrite) {
            state.servers[idx] = {
              ...state.servers[idx],
              description: item.description || state.servers[idx].description,
              enabled: item.enabled,
              transport: item.transport,
              oauthHeaderManaged: false,
              targets: [...new Set([...state.servers[idx].targets, ...itemTargets])],
              isLoopback,
              updatedAt: now,
            };
            affectedIds.push(state.servers[idx].id);
            updated++;
          }
        } else {
          const newId = randomUUID();
          state.servers.push({
            id: newId,
            name: item.name,
            description: item.description,
            enabled: item.enabled,
            transport: item.transport,
            targets: itemTargets,
            isLoopback,
            createdAt: now,
            updatedAt: now,
          });
          affectedIds.push(newId);
          added++;
        }
      }

      if (hostInGateway === true) await hostNewServers(state, new Set(affectedIds));
      await saveState(state);
      return { added, updated, affectedIds, overview: await buildOverview({ locked: true }) };
    });
  }

  /**
   * Import existing MCPs from local AI configs.
   * Groups by (name + transportSignature) so same-name MCPs with DIFFERENT configs across AIs
   * can ALL be imported as separate cards with automatic source aliases without overwriting each other!
   */
  async function importFromTarget({
    sourceTargetId = "all",
    assignTargets,
    overwrite = false,
    selectedNames,
    selectedVariants,
  } = {}) {
    return serialize(async () => {
      const state = await store.load();
      const settings = await readSettings();
      const skipLoopback = settings.skipLoopbackCodexhost !== false;
      const excludeBuiltin = settings.excludeBuiltinMcp !== false;
      const scanned = await scanTargets(state);

      // Build map of where each (server name + transport signature) actually exists across ALL scanned AIs.
      const actualPresence = new Map();
      const targetShortById = new Map(scanned.map((t) => [t.id, t.shortName || t.name]));
      const variantCountByName = new Map();
      const seenVariantForCount = new Set();

      for (const tg of scanned) {
        for (const ns of tg.nativeServers) {
          if (excludeBuiltin && detectBuiltinMcp(ns.name, ns.transport).isBuiltin) continue;
          const key = `${ns.name}\u0000${transportSignature(ns.transport)}`;
          const list = actualPresence.get(key) ?? [];
          if (!list.includes(tg.id)) list.push(tg.id);
          actualPresence.set(key, list);
          if (!seenVariantForCount.has(key)) {
            seenVariantForCount.add(key);
            variantCountByName.set(ns.name, (variantCountByName.get(ns.name) ?? 0) + 1);
          }
        }
      }

      const sources =
        sourceTargetId === "all"
          ? scanned.filter((t) => t.exists && t.nativeServers.length > 0)
          : scanned.filter((t) => t.id === sourceTargetId);

      const explicitAssign = Array.isArray(assignTargets) ? assignTargets : null;
      const filterVariants =
        Array.isArray(selectedVariants) && selectedVariants.length > 0 ? new Set(selectedVariants) : null;
      const filterNames =
        !filterVariants && Array.isArray(selectedNames) && selectedNames.length > 0
          ? new Set(selectedNames)
          : null;

      const now = new Date().toISOString();
      let added = 0;
      let updated = 0;
      let skippedBuiltin = 0;
      const seenBuiltin = new Set();
      const processedVariants = new Set();

      for (const src of sources) {
        for (const native of src.nativeServers) {
          if (native.isHubGateway) continue;
          const builtin = detectBuiltinMcp(native.name, native.transport);
          if (excludeBuiltin && builtin.isBuiltin) {
            if (!seenBuiltin.has(`${src.id}:${native.name}`)) {
              seenBuiltin.add(`${src.id}:${native.name}`);
              skippedBuiltin++;
            }
            continue;
          }

          const sig = transportSignature(native.transport);
          const sigKey = `${native.name}\u0000${sig}`;
          if (filterVariants && !filterVariants.has(sigKey)) continue;
          if (filterNames && !filterNames.has(native.name)) continue;
          if (processedVariants.has(sigKey)) continue;
          if (src.requiresPathConfirmation && src.configPathSource !== "candidate-file") {
            acceptTargetConfigPath(state, resolvedTargetsById.get(src.id));
            src.requiresPathConfirmation = false;
          }
          processedVariants.add(sigKey);

          const isLoopback = isCodexhostLoopbackServer(native.name, native.transport);
          const presentIds = (actualPresence.get(sigKey) ?? [src.id])
            .filter((id) => !scanned.find((t) => t.id === id)?.requiresPathConfirmation);
          const effectiveTargets =
            isLoopback && skipLoopback
              ? presentIds
              : explicitAssign
                ? [...new Set([...explicitAssign, ...presentIds])]
                : [...new Set(presentIds)];

          // 1. Check if this exact (name + transportSignature) — or sanitized/expanded equivalent — is already in the hub
          const exactIdx = state.servers.findIndex(
            (s) =>
              (s.name === native.name && transportSignature(s.transport) === sig) ||
              (resolveTargetServerName(s.name, src) === native.name &&
                transportSignature(resolveTransportForTarget(s.transport, src, home)) === sig),
          );
          if (exactIdx >= 0) {
            const existing = state.servers[exactIdx];
            existing.targets = [...new Set([...(existing.targets ?? []), ...presentIds])];
            existing.updatedAt = now;
            for (const pid of presentIds) {
              const pTarget = scanned.find((t) => t.id === pid);
              const mappedKey = pTarget ? resolveTargetServerName(existing.name, pTarget) : native.name;
              setManagedOwner(state, pid, mappedKey, existing.id);
            }
            continue;
          }

          // 2. Check if another server with the same name (different config) already exists in hub
          const sameNameServers = state.servers.filter((s) => s.name === native.name);
          if (sameNameServers.length > 0 && overwrite) {
            const targetSrv = sameNameServers[0];
            targetSrv.enabled = native.enabled;
            targetSrv.transport = native.transport;
            targetSrv.oauthHeaderManaged = false;
            targetSrv.targets = [...new Set([...(targetSrv.targets ?? []), ...effectiveTargets])];
            targetSrv.isLoopback = isLoopback;
            targetSrv.updatedAt = now;
            for (const pid of presentIds) setManagedOwner(state, pid, native.name, targetSrv.id);
            updated++;
            continue;
          }

          // 3. Auto-assign alias if multiple variants exist for this name
          const needsAlias = sameNameServers.length > 0 || (variantCountByName.get(native.name) ?? 1) > 1;
          const makeAlias = (ids) =>
            ids
              .slice(0, 2)
              .map((id) => targetShortById.get(id) || id)
              .join("/");

          // Backfill alias on existing unlabeled same-name card so both cards are clearly distinguished
          if (needsAlias) {
            for (const existing of sameNameServers) {
              if (!existing.alias) {
                existing.alias = uniqueServerAlias(
                  makeAlias(existing.targets?.length ? existing.targets : []) ||
                  existing.transport?.type ||
                  "v1", sameNameServers);
                existing.autoAlias = true;
              }
            }
          }

          const alias = needsAlias
            ? uniqueServerAlias(makeAlias(presentIds) || native.transport?.type || "v1", sameNameServers) : "";

          const newServer = {
            id: randomUUID(),
            name: native.name,
            alias,
            autoAlias: Boolean(alias),
            description: "",
            enabled: native.enabled,
            transport: native.transport,
            targets: effectiveTargets,
            isLoopback,
            createdAt: now,
            updatedAt: now,
          };
          state.servers.push(newServer);
          for (const pid of presentIds) setManagedOwner(state, pid, native.name, newServer.id);
          added++;
        }
      }

      await saveState(state);
      return { added, updated, skippedBuiltin, overview: await buildOverview({ locked: true }) };
    });
  }

  async function previewSync({ targetIds } = {}) {
    const { gatewayEnabled } = await readFeatureFlags();
    const state = await store.load();
    const scanned = await scanTargets(state);
    const idFilter = Array.isArray(targetIds) && targetIds.length > 0 ? new Set(targetIds) : null;
    const diffs = scanned
      .filter((t) => t.enabled && (!idFilter || idFilter.has(t.id)))
      .map((t) => {
        const { desired: _omit, ...publicDiff } = computeTargetDiff(state, t, Boolean(idFilter), gatewayEnabled);
        return publicDiff;
      });
    return { diffs };
  }

  async function applySync({ targetIds } = {}) {
    return serialize(async () => {
      const { gatewayEnabled, settings } = await readFeatureFlags();
      const state = await store.load();
      await syncGatewayRuntime(state, gatewayEnabled);
      const autoBackup = settings.autoBackup !== false;
      const targets = await resolveTargets(state);
      const scanned = await scanTargets(state);
      const scanById = new Map(scanned.map((s) => [s.id, s]));
      const idFilter = Array.isArray(targetIds) && targetIds.length > 0 ? new Set(targetIds) : null;

      const results = [];
      let updatedCount = 0;
      const { cfg: gwCfg } = resolveEffectiveGateway(state, gatewayEnabled);
      const checkGatewayWrites = createGatewayWriteGuard(gwCfg);

      for (const target of targets) {
        const targetScan = scanById.get(target.id);
        if (!targetScan) continue;
        if (!targetScan.enabled || (idFilter && !idFilter.has(target.id))) continue;

        const diff = computeTargetDiff(state, targetScan, Boolean(idFilter), gatewayEnabled);
        if (targetScan.error || diff.error) {
          results.push({
            targetId: target.id,
            targetName: target.name,
            status: "error",
            error: targetScan.error || diff.error,
          });
          continue;
        }

        const upserts = Object.create(null);
        for (const name of [...diff.adds, ...diff.updates]) {
          upserts[name] = diff.desired[name];
        }

        try {
          await checkGatewayWrites(upserts);
          if (diff.adds.length || diff.updates.length || diff.removes.length) {
            if (targetScan.exists) {
              await backupTargetIfNeeded(target, autoBackup);
            }
            await writeTargetSafe(target, upserts, diff.removes);
            for (const name of diff.removes) clearManagedOwner(state, target.id, name);
          }
          for (const [name, srv] of Object.entries(diff.desired)) {
            await confirmTargetOwner(state, targetScan, name, srv, Object.hasOwn(upserts, name));
          }
          if (!diff.hasChanges) {
            results.push({ targetId: target.id, targetName: target.name, status: "unchanged" });
            continue;
          }

          updatedCount++;
          results.push({
            targetId: target.id,
            targetName: target.name,
            status: "updated",
            added: diff.adds.length,
            updated: diff.updates.length,
            removed: diff.removes.length,
          });
        } catch (err) {
          results.push({
            targetId: target.id,
            targetName: target.name,
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (updatedCount > 0) {
        state.lastSyncedAt = new Date().toISOString();
      }
      await saveState(state);
      return {
        updatedCount,
        errorCount: results.filter((r) => r.status === "error").length,
        results,
        overview: await buildOverview({ locked: true }),
      };
    });
  }

  async function setTargetEnabled({ targetId, enabled, targetIds, configPath }) {
    return serialize(async () => {
      const state = await store.load();
      const descriptors = await resolveTargets(state);
      const knownIds = new Set(descriptors.map((t) => t.id));
      state.targetEnabledOverrides ??= {};
      if (Array.isArray(targetIds)) {
        const selected = new Set(targetIds);
        if (targetIds.some((id) => !knownIds.has(id))) throw new Error("Target not found");
        if (descriptors.some((t) => selected.has(t.id) && (t.requiresPathConfirmation || t.configPathError))) throw new Error("Confirm the changed configuration path for each AI before enabling sync");
        for (const id of knownIds) state.targetEnabledOverrides[id] = selected.has(id);
      } else if (targetId) {
        if (!knownIds.has(targetId)) throw new Error("Target not found");
        if (typeof enabled !== "boolean") throw new Error("Expected a boolean enabled value");
        const target = descriptors.find((t) => t.id === targetId);
        if (enabled && target.configPathError) throw new Error(target.configPathError);
        if (enabled && target.requiresPathConfirmation) {
          if (typeof configPath !== "string" || pathKey(configPath) !== pathKey(target.configPath)) throw new Error("Configuration path changed; review it before enabling sync");
          acceptTargetConfigPath(state, target);
        }
        state.targetEnabledOverrides[targetId] = enabled;
      }
      await saveState(state);
      await syncWatchers(state, await scanTargets(state));
      return buildOverview({ locked: true });
    });
  }

  async function setTargetToolLoading({ targetId, onDemand }) {
    return serialize(async () => {
      const state = await store.load();
      const target = (await resolveTargets(state)).find((t) => t.id === targetId);
      if (!target) throw new Error("Target not found");
      if (target.format !== "dsh-cordis-yaml") {
        throw new Error("On-demand MCP tool loading is only supported for DeepSeek Harness targets");
      }
      if (typeof onDemand !== "boolean") throw new Error("Expected a boolean onDemand value");
      state.targetToolLoadingOnDemand ??= {};
      state.targetToolLoadingOnDemand[targetId] = onDemand;
      await saveState(state);
      return buildOverview({ locked: true });
    });
  }

  async function refreshDetection() {
    return serialize(async () => {
      detectInstallation.invalidate?.();
      revision++;
      return buildOverview({ locked: true });
    });
  }

  async function setTargetPath({ targetId, configPath }) {
    return serialize(async () => {
      const state = await store.load();
      const before = (await resolveTargets(state)).find((t) => t.id === targetId);
      if (!before) throw new Error("Target not found");
      const trimmed = String(configPath ?? "").trim();
      if (trimmed && !path.isAbsolute(trimmed)) throw new Error("Expected an absolute configuration path");
      const custom = state.customTargets.find((t) => t.id === targetId);
      if (custom) {
        if (!trimmed) throw new Error("Custom target requires an absolute configuration path");
        custom.configPath = trimmed;
        delete state.targetPathOverrides[targetId];
      } else if (!trimmed) {
        delete state.targetPathOverrides[targetId];
      } else {
        state.targetPathOverrides[targetId] = trimmed;
      }
      const target = (await resolveTargets(state)).find((t) => t.id === targetId);
      if (target.configPathError) throw new Error(target.configPathError);
      target.bindingsPathChanged ||= pathKey(before.configPath) !== pathKey(target.configPath);
      target.requiresPathConfirmation ||= pathKey(before.configPath) !== pathKey(target.configPath);
      acceptTargetConfigPath(state, target);
      await saveState(state);
      baselineByTarget.delete(targetId);
      const scanned = await scanTargets(state);
      await syncWatchers(state, scanned);
      return buildOverview({ locked: true });
    });
  }

  async function addCustomTarget({ name, configPath, rootKey = "mcpServers" }) {
    return serialize(async () => {
      const cleanName = String(name ?? "").trim();
      const cleanPath = String(configPath ?? "").trim();
      const cleanKey = String(rootKey ?? "mcpServers").trim() || "mcpServers";
      if (!cleanName || !cleanPath || !path.isAbsolute(cleanPath)) {
        throw new Error("Custom target requires both name and absolute configPath");
      }
      const state = await store.load();
      const id = `custom-${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || randomUUID().slice(0, 6)}`;
      if ((await resolveTargets(state)).some((t) => t.id === id)) {
        throw new Error(`Target ID "${id}" already exists`);
      }
      state.customTargets.push({ id, name: cleanName, configPath: cleanPath, rootKey: cleanKey });
      if (Array.isArray(state.enabledTargets) && !state.enabledTargets.includes(id)) {
        state.enabledTargets.push(id);
      }
      await saveState(state);
      const scanned = await scanTargets(state);
      await syncWatchers(state, scanned);
      return buildOverview({ locked: true });
    });
  }

  async function removeCustomTarget({ targetId }) {
    return serialize(async () => {
      const state = await store.load();
      state.customTargets = state.customTargets.filter((t) => t.id !== targetId);
      if (Array.isArray(state.enabledTargets)) {
        state.enabledTargets = state.enabledTargets.filter((id) => id !== targetId);
      }
      delete state.managedKeysByTarget[targetId];
      delete state.managedOwnersByTarget[targetId];
      delete state.gatewayMembersByTarget?.[targetId];
      delete state.targetPathOverrides[targetId];
      delete state.targetEnabledOverrides?.[targetId];
      delete state.targetConfigPaths?.[targetId];
      baselineByTarget.delete(targetId);
      for (const s of state.servers) {
        s.targets = (s.targets ?? []).filter((id) => id !== targetId);
      }
      await saveState(state);
      const scanned = await scanTargets(state);
      await syncWatchers(state, scanned);
      return buildOverview({ locked: true });
    });
  }

  async function scanProject({ projectDir }) {
    const dir = String(projectDir ?? "").trim();
    if (!dir) throw new Error("Project directory is required");
    const descriptors = getProjectTargetDescriptors(dir);
    const items = await Promise.all(
      descriptors.map(async (desc) => {
        const res = await readTargetConfig(desc);
        return {
          ...desc,
          exists: res.exists,
          error: res.error,
          servers: Object.values(res.servers),
        };
      }),
    );
    return { projectDir: path.resolve(dir), items };
  }

  async function syncProject({ projectDir, formatIds }) {
    return serialize(async () => {
      const dir = String(projectDir ?? "").trim();
      if (!dir) throw new Error("Project directory is required");
      const state = await store.load();
      const settings = await readSettings();
      const autoBackup = settings.autoBackup !== false;
      // Project files are portable: write the source transport, never loopback gateway credentials.
      const enabledServers = state.servers.filter(
        (s) => s.enabled && !s.isLoopback && !isHubGatewayServer(s.name, s.transport, state.gateway) &&
          !detectBuiltinMcp(s.name, s.transport).isBuiltin,
      );
      const upserts = Object.create(null);
      const duplicateNames = [];
      for (const srv of enabledServers) {
        if (!upserts[srv.name]) {
          upserts[srv.name] = srv;
        } else {
          if (!duplicateNames.includes(srv.name)) duplicateNames.push(srv.name);
          // Prefer unaliased primary entry over aliased variants when exporting to a single project file
          if (upserts[srv.name].alias && !srv.alias) {
            upserts[srv.name] = srv;
          }
        }
      }
      const descriptors = getProjectTargetDescriptors(dir);
      const selected = new Set(Array.isArray(formatIds) ? formatIds : ["project-mcp-json"]);
      const results = [];

      for (const desc of descriptors) {
        if (!selected.has(desc.id)) continue;
        try {
          const descUpserts = Object.create(null);
          for (const srv of Object.values(upserts)) {
            const nativeName = resolveTargetServerName(srv.name, desc);
            descUpserts[nativeName] = {
              ...srv,
              transport: resolveTransportForTarget(srv.transport, desc, home),
            };
          }
          await backupTargetIfNeeded(desc, autoBackup, `${desc.name} (${path.basename(dir)})`);
          await applyTargetMutations(desc, descUpserts, []);
          results.push({
            id: desc.id,
            configPath: desc.configPath,
            status: "updated",
            count: Object.keys(descUpserts).length,
          });
        } catch (err) {
          results.push({
            id: desc.id,
            configPath: desc.configPath,
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return { results, duplicateNames, scan: await scanProject({ projectDir: dir }) };
    });
  }

  async function probeServer({ id, server }) {
    const { oauthEnabled, gatewayEnabled, settings } = await readFeatureFlags();
    const state = await store.load();
    let target = server;
    if (!target && id) {
      target = state.servers.find((s) => s.id === id);
    }
    if (!target) throw new Error("Server not found");
    const timeoutMs = settings.httpProbeTimeoutMs ?? 4000;

    // When this server is hosted by the active local gateway, force-probe the real
    // upstream through the gateway so "Test" verifies live connectivity AND refreshes
    // the gateway's cached tool catalog (returning stdio workers to sleep afterward).
    const { cfg: gwCfg, isActive: isGatewayActive, hostedSlugById } = resolveEffectiveGateway(
      state,
      gatewayEnabled,
    );
    if (isGatewayActive && target.id && hostedSlugById.has(target.id)) {
      const slug = hostedSlugById.get(target.id);
      const kind = target.transport?.type || "stdio";
      const gatewayProbeTimeoutMs = resolveGatewayProbeTimeoutMs(settings);
      try {
        let entryTools = [];
        let probedAt = null;
        if (gwCfg.runtimeMode === "builtin" && builtinGateway.listening) {
          const entry = await builtinGateway.probeUpstreamTools(target.id, {
            force: true,
            sleepAfterProbe: true,
            timeoutMs: gatewayProbeTimeoutMs,
            deferSleep: true,
          });
          entryTools = Array.isArray(entry?.tools) ? entry.tools : [];
          probedAt = entry?.probedAt || null;
        } else if (gwCfg.runtimeMode === "daemon") {
          const res = await gatewayClient.probeUpstream(gwCfg, target.id, {
            force: true,
            sleepAfterProbe: true,
            timeoutMs: gatewayProbeTimeoutMs,
            deferSleep: true,
          });
          entryTools = Array.isArray(res?.tools) ? res.tools : [];
          probedAt = res?.probedAt || null;
          if (entryTools.length === 0 && Number(res?.toolCount) > 0 && Array.isArray(res?.runtime?.upstreams)) {
            const up = res.runtime.upstreams.find((u) => u.serverId === target.id);
            if (Array.isArray(up?.cachedTools)) entryTools = up.cachedTools;
          }
        } else {
          return {
            ok: false,
            kind,
            viaGateway: true,
            gatewaySlug: slug,
            error: `Local gateway (127.0.0.1:${gwCfg.port}) unreachable: daemon offline`,
          };
        }
        return {
          ok: true,
          kind,
          viaGateway: true,
          gatewaySlug: slug,
          toolCount: entryTools.length,
          tools: entryTools.map((tool) => ({
            name: String(tool?.name || ""),
            description: String(tool?.description || ""),
          })),
          probedAt,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const needsAuth = /\b(?:401|403|unauthorized)\b/i.test(msg);
        return {
          ok: false,
          kind,
          viaGateway: true,
          gatewaySlug: slug,
          needsAuth,
          error: msg,
        };
      }
    }

    const isUrl = target.transport?.type === "http" || target.transport?.type === "sse";
    let extraHeaders = null;
    let usedOAuth = false;
    if (oauthEnabled && isUrl && target.transport?.url &&
      (target.oauthHeaderManaged || !hasExplicitAuthHeader(target.transport?.headers))) {
      const token = await oauth.getValidAccessToken(target.transport.url, timeoutMs, target.id || null);
      if (token?.accessToken) {
        if (target.oauthHeaderManaged) {
          // Managed headers can lag behind the token store after a refresh or native config import.
          // Drop every casing of the old header so fetch cannot override/combine it with the current token.
          const headers = Object.fromEntries(Object.entries(target.transport.headers ?? {})
            .filter(([key]) => key.toLowerCase() !== "authorization"));
          target = { ...target, transport: { ...target.transport, headers } };
        }
        extraHeaders = { Authorization: `${token.tokenType || "Bearer"} ${token.accessToken}` };
        usedOAuth = true;
      }
    }
    const res = await probeMcpServer(target, timeoutMs, extraHeaders);
    // Keep persistent auth hint cache calibrated on manual probes:
    // - 401/403 (needsAuth: true) ALWAYS records needsAuth = true.
    // - 200 OK ONLY records needsAuth = false when NO Authorization header was sent (neither OAuth nor explicit header),
    //   so an authenticated card getting 200 OK never erases the login hint for sibling unauthenticated cards.
    const sentAuthHeader = usedOAuth || hasExplicitAuthHeader(target.transport?.headers);
    if (
      isUrl &&
      target.transport?.url &&
      !isCodexhostLoopbackServer(target.name, target.transport) &&
      res.ok &&
      (res.needsAuth || !sentAuthHeader)
    ) {
      try {
        const urlKey = normalizeOAuthServerKey(target.transport.url);
        sessionFailedAuthProbeUrls.delete(urlKey);
        await serialize(async () => {
          const st = await store.load();
          st.authHintsByUrl ??= {};
          const prev = st.authHintsByUrl[urlKey];
          const nextNeeds = Boolean(res.needsAuth);
          const nextStatus = Number(res.status) || (nextNeeds ? 401 : 200);
          if (!prev || prev.needsAuth !== nextNeeds || prev.status !== nextStatus) {
            st.authHintsByUrl[urlKey] = {
              needsAuth: nextNeeds,
              status: nextStatus,
              checkedAt: new Date().toISOString(),
            };
            await saveState(st);
          }
        });
      } catch {
        // Ignore cache write errors
      }
    }
    return usedOAuth ? { ...res, usedOAuth: true } : res;
  }

  async function probeUncheckedAuthHints() {
    if (authHintCheckInFlight) return authHintCheckInFlight;
    const work = (async () => {
      const { oauthEnabled, settings } = await readFeatureFlags();
      if (!oauthEnabled) return { checked: 0, needsAuthCount: 0 };

      const state = await store.load();
      const candidatesByUrlKey = new Map();
      for (const s of state.servers) {
        if (!s?.transport?.url || (s.transport.type !== "http" && s.transport.type !== "sse")) continue;
        if (isCodexhostLoopbackServer(s.name, s.transport)) continue;
        let urlKey;
        try {
          urlKey = normalizeOAuthServerKey(s.transport.url);
        } catch {
          continue;
        }
        if (state.authHintsByUrl?.[urlKey] || sessionFailedAuthProbeUrls.has(urlKey)) continue;
        const oauthSt = await oauth.getPublicStatus(s.transport.url, s.id);
        if (oauthSt?.authenticated) continue;
        if (!candidatesByUrlKey.has(urlKey)) {
          candidatesByUrlKey.set(urlKey, s);
        }
      }

      if (candidatesByUrlKey.size === 0) {
        return { checked: 0, needsAuthCount: 0 };
      }

      const entries = [...candidatesByUrlKey.entries()];
      const probeTimeout = Math.min(settings.httpProbeTimeoutMs ?? 4000, 3500);
      const discovered = new Map();
      const concurrency = 3;
      let cursor = 0;

      const worker = async () => {
        while (cursor < entries.length) {
          const [urlKey, srv] = entries[cursor++];
          try {
            const res = await probeMcpServer(srv, probeTimeout);
            if (res.ok) {
              const sentExplicitAuth = hasExplicitAuthHeader(srv.transport?.headers);
              if (res.needsAuth || !sentExplicitAuth) {
                discovered.set(urlKey, {
                  needsAuth: Boolean(res.needsAuth),
                  status: Number(res.status) || (res.needsAuth ? 401 : 200),
                  checkedAt: new Date().toISOString(),
                });
              } else {
                sessionFailedAuthProbeUrls.add(urlKey);
              }
            } else {
              sessionFailedAuthProbeUrls.add(urlKey);
            }
          } catch {
            sessionFailedAuthProbeUrls.add(urlKey);
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, () => worker()));

      let needsAuthCount = 0;
      if (discovered.size > 0) {
        await serialize(async () => {
          const freshState = await store.load();
          freshState.authHintsByUrl ??= {};
          for (const [urlKey, hint] of discovered.entries()) {
            freshState.authHintsByUrl[urlKey] = hint;
            if (hint.needsAuth) needsAuthCount++;
          }
          await saveState(freshState);
        });
      }

      return {
        checked: entries.length,
        needsAuthCount,
        overview: discovered.size > 0 ? await buildOverview() : null,
      };
    })();

    authHintCheckInFlight = work;
    try {
      return await work;
    } finally {
      authHintCheckInFlight = null;
    }
  }

  async function listBackups() {
    return { backups: await store.listBackups() };
  }

  async function restoreBackup({ backupId }) {
    return serialize(async () => {
      const state = await store.load();
      const targets = await resolveTargets(state);
      const meta = await store.restoreBackup(backupId, {
        beforeRestore: ({ targetId }) => {
          if (targets.some((t) => t.id === targetId)) {
            watcher.markSelfWrite(targetId, 1800);
          }
        },
      });
      const restoredTarget = targets.find((t) => t.id === meta.targetId);
      if (restoredTarget) {
        const restoredFresh = await refreshBaselineForTarget(restoredTarget);
        watcher.markSelfWrite(restoredTarget.id, 1800, restoredFresh?.rawText);
      }
      revision++;
      return { restored: meta, backups: await store.listBackups(), overview: await buildOverview({ locked: true }) };
    });
  }

  async function handleWatchedTargetChange(sourceTargetId) {
    return serialize(async () => {
      await ensureAutoSyncLogsLoaded();
      const { autoSyncEnabled, gatewayEnabled } = await readFeatureFlags();
      if (!autoSyncEnabled) return { propagated: 0 };
      const state = await store.load();
      const { hostedSlugById } = resolveEffectiveGateway(state, gatewayEnabled);
      const scanned = await scanTargets(state);
      const cfg = resolveAutoSyncView(state, scanned, autoSyncEnabled);
      if (!cfg.enabled) return { propagated: 0 };

      const targets = await resolveTargets(state);
      const targetById = new Map(targets.map((t) => [t.id, t]));
      const scanById = new Map(scanned.map((t) => [t.id, t]));
      const sourceTarget = targetById.get(sourceTargetId);
      if (!sourceTarget) return { propagated: 0 };
      if (!scanById.get(sourceTargetId)?.enabled || scanById.get(sourceTargetId)?.sharedConfigConflict) return { propagated: 0, blocked: "target-unavailable" };

      const fresh = await readTargetConfig(sourceTarget);
      if (fresh.error) {
        pushAutoSyncLog({
          action: "blocked",
          mcpName: "*",
          sourceTargetId,
          sourceName: sourceTarget.shortName || sourceTarget.name,
          destNames: [],
          status: "blocked",
          detail: fresh.error,
        });
        revision++;
        await logPersistChain;
        return { propagated: 0, blocked: "parse-error" };
      }

      const invalidSet = new Set(fresh.invalidEntries ?? []);
      const nextSnap = makeNativeSnapshot(fresh.servers);
      const prevSnap = baselineByTarget.get(sourceTargetId);
      if (!prevSnap) {
        baselineByTarget.set(sourceTargetId, nextSnap);
        return { propagated: 0 };
      }

      const added = [];
      const updated = [];
      const removed = [];
      const skippedProtected = [];
      const blockedInvalid = [];
      const isHostedOwner = (name) => hostedSlugById.has(getManagedOwnerId(state, sourceTargetId, name));

      for (const [name, cur] of nextSnap.entries()) {
        const prev = prevSnap.get(name);
        if (!prev) {
          if (cur.isBuiltin || cur.isLoopback || isHostedOwner(name)) {
            skippedProtected.push({ name, reason: cur.isBuiltin ? "builtin" : "loopback" });
          } else {
            added.push({ name, entry: cur });
          }
        } else if (cur.sig !== prev.sig || cur.enabled !== prev.enabled) {
          if (cur.isBuiltin || cur.isLoopback || prev.isLoopback || isHostedOwner(name)) {
            skippedProtected.push({ name, reason: cur.isBuiltin ? "builtin" : "loopback" });
          } else {
            updated.push({ name, entry: cur, prev });
          }
        }
      }

      for (const [name, prev] of prevSnap.entries()) {
        if (!nextSnap.has(name) && !prev.isBuiltin && !prev.isLoopback && !isHostedOwner(name)) {
          if (invalidSet.has(name)) {
            blockedInvalid.push(name);
            // Keep previous valid entry in baseline so repairing it later triggers update instead of delete
            nextSnap.set(name, prev);
          } else {
            removed.push({ name, prev });
          }
        }
      }

      for (const name of invalidSet) {
        if (!blockedInvalid.includes(name)) blockedInvalid.push(name);
      }

      const totalChanges = added.length + updated.length + removed.length + skippedProtected.length;
      if (totalChanges === 0) {
        if (blockedInvalid.length > 0) {
          for (const name of blockedInvalid) {
            pushAutoSyncLog({
              action: "blocked",
              mcpName: name,
              sourceTargetId,
              sourceName: sourceTarget.shortName || sourceTarget.name,
              destNames: [],
              status: "blocked",
              detail: "invalid-entry",
            });
          }
          revision++;
          await logPersistChain;
          return { propagated: 0, blocked: "invalid-entry" };
        }
        return { propagated: 0 };
      }

      // Mass-wipe circuit breaker: refuse to broadcast if >=2 managed MCPs vanished all at once.
      // Must run BEFORE updating baselineByTarget so recovery doesn't treat restored MCPs as brand-new additions.
      const prevNonBuiltinCount = [...prevSnap.values()].filter((x) => !x.isBuiltin && !x.isLoopback).length;
      const nextNonBuiltinCount = [...nextSnap.values()].filter((x) => !x.isBuiltin && !x.isLoopback).length;
      if (prevNonBuiltinCount >= 2 && nextNonBuiltinCount === 0 && removed.length >= 2) {
        revision++;
        pushAutoSyncLog({
          action: "blocked",
          mcpName: "*",
          sourceTargetId,
          sourceName: sourceTarget.shortName || sourceTarget.name,
          destNames: [],
          status: "blocked",
          detail: "mass-wipe-guard",
        });
        await logPersistChain;
        return { propagated: 0, blocked: "mass-wipe-guard" };
      }

      // Update baseline immediately so late OS events won't re-trigger
      baselineByTarget.set(sourceTargetId, nextSnap);
      revision++;

      for (const name of blockedInvalid) {
        pushAutoSyncLog({
          action: "blocked",
          mcpName: name,
          sourceTargetId,
          sourceName: sourceTarget.shortName || sourceTarget.name,
          destNames: [],
          status: "blocked",
          detail: "invalid-entry",
        });
      }

      for (const sk of skippedProtected) {
        pushAutoSyncLog({
          action: "skip",
          mcpName: sk.name,
          sourceTargetId,
          sourceName: sourceTarget.shortName || sourceTarget.name,
          destNames: [],
          status: "protected",
          detail: sk.reason,
        });
      }

      // Check whether this source is allowed to trigger propagation
      const allowedSource =
        cfg.mode === "primary"
          ? sourceTargetId === cfg.primaryTargetId
          : cfg.targetIds.includes(sourceTargetId);
      if (!allowedSource) {
        return { propagated: 0 };
      }

      const settings = await readSettings();
      const autoBackup = settings.autoBackup !== false;
      const now = new Date().toISOString();
      const mcpAllowSet = cfg.mcpScope === "selected" ? new Set(cfg.selectedMcpNames) : null;
      const plansByDestId = new Map();
      for (const destId of cfg.targetIds) {
        if (destId === sourceTargetId) continue;
        const target = targetById.get(destId);
        const scan = scanById.get(destId);
        if (!target || !scan || scan.error) continue;
        plansByDestId.set(destId, {
          target,
          exists: scan.exists,
          nativeByName: new Map(scan.nativeServers.map((ns) => [ns.name, ns])),
          upserts: Object.create(null),
          removals: [],
          changes: [],
        });
      }

      const logs = [];
      const planLog = (action, mcpName, detail = "") => {
        const log = {
          action,
          mcpName,
          sourceTargetId,
          sourceName: sourceTarget.shortName || sourceTarget.name,
          destNames: [],
          status: "synced",
          detail,
        };
        logs.push(log);
        return log;
      };

      let propagated = 0;
      let stateDirty = false;

      const findOrCreateHubServer = (name, entry, prevSig) => {
        const sameName = state.servers.filter(
          (s) => resolveTargetServerName(s.name, sourceTarget) === name,
        );
        const ownerId = getManagedOwnerId(state, sourceTargetId, name);
        let srv = ownerId ? state.servers.find((s) => s.id === ownerId) : null;
        if (!srv) {
          // A name is not an account identity. Reuse only the previous exact
          // configuration (updates), or an identical new configuration (adds).
          srv = sameName.find(
            (s) => transportSignature(resolveTransportForTarget(s.transport, sourceTarget, home)) === (prevSig ?? entry.sig),
          );
        }
        if (srv) {
          const prevAuth = Object.entries(srv.transport?.headers ?? {}).find(
            ([k]) => k.toLowerCase() === "authorization",
          )?.[1];
          const nextAuth = Object.entries(entry.transport?.headers ?? {}).find(
            ([k]) => k.toLowerCase() === "authorization",
          )?.[1];
          if (srv.oauthHeaderManaged && prevAuth !== nextAuth) {
            srv.oauthHeaderManaged = false;
          }
          srv.transport = entry.transport;
          srv.enabled = entry.enabled !== false;
          srv.targets = [...new Set([...(srv.targets ?? []), sourceTargetId])];
          srv.isLoopback = isCodexhostLoopbackServer(srv.name, entry.transport);
          srv.updatedAt = now;
        } else {
          const canonicalNames = new Set(sameName.map((s) => s.name));
          const hubName = canonicalNames.size === 1 ? sameName[0].name : name;
          const siblings = state.servers.filter((s) => s.name === hubName);
          const label = (ids) => ids.slice(0, 2)
            .map((id) => scanById.get(id)?.shortName || scanById.get(id)?.name || id).join("/");
          const uniqueAlias = (base) => uniqueServerAlias(base, siblings);
          for (const sibling of siblings) {
            if (sibling.alias) continue;
            sibling.alias = uniqueAlias(label(sibling.targets || []) || sibling.transport.type || "v1");
            sibling.autoAlias = true;
          }
          const alias = siblings.length ? uniqueAlias(label([sourceTargetId])) : "";
          srv = {
            id: randomUUID(),
            name: hubName,
            alias,
            autoAlias: Boolean(alias),
            description: "",
            enabled: entry.enabled !== false,
            transport: entry.transport,
            targets: [sourceTargetId],
            isLoopback: isCodexhostLoopbackServer(name, entry.transport),
            createdAt: now,
            updatedAt: now,
          };
          state.servers.push(srv);
        }
        setManagedOwner(state, sourceTargetId, name, srv.id);
        stateDirty = true;
        return srv;
      };

      // 1. Propagate additions
      if (cfg.syncAdditions) {
        for (const { name, entry } of added) {
          const preOwnerId = getManagedOwnerId(state, sourceTargetId, name);
          const preOwner = preOwnerId ? state.servers.find((s) => s.id === preOwnerId) : null;
          if (mcpAllowSet && !mcpAllowSet.has(name) && !(preOwner && mcpAllowSet.has(preOwner.name))) continue;
          const hubSrv = findOrCreateHubServer(name, entry, null);
          const log = planLog("add", hubSrv.name);
          for (const plan of plansByDestId.values()) {
            const destName = resolveTargetServerName(hubSrv.name, plan.target);
            // Do not clobber an existing differently-configured same-name MCP on add
            if (plan.nativeByName.has(destName)) continue;
            if (hubSrv.enabled === false && !supportsNativeDisable(plan.target.format)) continue;
            plan.upserts[destName] = {
              ...hubSrv,
              transport: resolveTransportForTarget(hubSrv.transport, plan.target, home),
            };
            plan.changes.push({ hubSrv, destName, log });
          }
        }
      }

      // 2. Propagate updates
      if (cfg.syncUpdates) {
        for (const { name, entry, prev } of updated) {
          const preOwnerId = getManagedOwnerId(state, sourceTargetId, name);
          const preOwner = preOwnerId ? state.servers.find((s) => s.id === preOwnerId) : null;
          if (mcpAllowSet && !mcpAllowSet.has(name) && !(preOwner && mcpAllowSet.has(preOwner.name))) continue;
          const hubSrv = findOrCreateHubServer(name, entry, prev.sig);
          const log = planLog("update", hubSrv.name, cfg.updateScope);
          for (const [destId, plan] of plansByDestId) {
            const destName = resolveTargetServerName(hubSrv.name, plan.target);
            const destTransport = resolveTransportForTarget(hubSrv.transport, plan.target, home);
            const destSig = transportSignature(destTransport);
            const destNative = plan.nativeByName.get(destName);
            if (destNative?.isHubGateway || (destNative && isProtectedBuiltinForTarget(destNative, destId))) continue;
            if (hubSrv.enabled === false && !supportsNativeDisable(plan.target.format)) continue;
            const destOwnerId = getManagedOwnerId(state, destId, destName);
            // Respect intentional same-name variant isolation
            if (destOwnerId && destOwnerId !== hubSrv.id) continue;
            if (destNative && !destOwnerId &&
              transportSignature(destNative.transport) !== transportSignature(resolveTransportForTarget(prev.transport, plan.target, home))) continue;
            if (cfg.updateScope === "existing-only") {
              const hasExisting = Boolean(destNative) || (hubSrv.targets ?? []).includes(destId);
              if (!hasExisting) continue;
            }
            if (
              destNative &&
              (destNative.enabled !== false) === (entry.enabled !== false) &&
              transportSignature(destNative.transport) === destSig
            ) {
              continue;
            }
            plan.upserts[destName] = { ...hubSrv, transport: destTransport };
            plan.changes.push({ hubSrv, destName, log });
          }
        }
      }

      // 3. Propagate removals (only when explicitly enabled by user)
      if (cfg.syncRemovals) {
        for (const { name, prev } of removed) {
          const ownerId = getManagedOwnerId(state, sourceTargetId, name);
          const hubSrv =
            (ownerId ? state.servers.find((s) => s.id === ownerId) : null) ||
            state.servers.find(
              (s) =>
                resolveTargetServerName(s.name, sourceTarget) === name &&
                transportSignature(resolveTransportForTarget(s.transport, sourceTarget, home)) === prev.sig,
            ) ||
            null;
          if (mcpAllowSet && !mcpAllowSet.has(name) && !(hubSrv && mcpAllowSet.has(hubSrv.name))) continue;
          clearManagedOwner(state, sourceTargetId, name);
          if (hubSrv) {
            hubSrv.targets = (hubSrv.targets ?? []).filter((id) => id !== sourceTargetId);
            stateDirty = true;
          }
          const log = planLog("remove", hubSrv?.name || name);
          for (const [destId, plan] of plansByDestId) {
            const destName = resolveTargetServerName(hubSrv?.name || name, plan.target);
            const destNative = plan.nativeByName.get(destName);
            if (!destNative || destNative.isHubGateway) continue;
            if (
              destNative.isBuiltin &&
              (!destNative.builtinOwnerTargetId || destNative.builtinOwnerTargetId === destId)
            ) {
              continue;
            }
            const destOwnerId = getManagedOwnerId(state, destId, destName);
            if (destOwnerId && (!hubSrv || destOwnerId !== hubSrv.id)) continue;
            if (!destOwnerId && transportSignature(destNative.transport) !==
              transportSignature(resolveTransportForTarget(prev.transport, plan.target, home))) continue;
            plan.removals.push(destName);
            plan.changes.push({ hubSrv, destName, log });
          }
        }
      }

      for (const [destId, { target, exists, upserts, removals, changes }] of plansByDestId) {
        if (changes.length === 0) continue;
        try {
          if (exists) await backupTargetIfNeeded(target, autoBackup);
          await writeTargetSafe(target, upserts, removals);
        } catch {
          // Skip failing target without stopping other targets
          continue;
        }
        for (const { hubSrv, destName, log } of changes) {
          if (log.action === "remove") {
            clearManagedOwner(state, destId, destName);
            if (hubSrv) {
              hubSrv.targets = (hubSrv.targets ?? []).filter((id) => id !== destId);
            }
          } else {
            setManagedOwner(state, destId, destName, hubSrv.id);
            hubSrv.targets = [...new Set([...(hubSrv.targets ?? []), destId])];
          }
          log.destNames.push(target.shortName || target.name);
          propagated++;
        }
        stateDirty = true;
      }

      for (const log of logs) {
        if (log.destNames.length > 0) {
          pushAutoSyncLog(log);
        }
      }

      if (stateDirty) {
        if (propagated > 0) state.lastSyncedAt = now;
        await saveState(state);
      }
      await logPersistChain;
      return { propagated };
    });
  }

  async function readTargetRaw({ targetId }) {
    const state = await store.load();
    const target = (await resolveTargets(state)).find((t) => t.id === targetId);
    if (!target) throw new Error("Target not found");
    const res = await readTargetConfig(target);
    return {
      targetId: target.id,
      targetName: target.name,
      configPath: target.configPath,
      format: target.format,
      supportsJsonc: target.supportsJsonc === true,
      exists: res.exists,
      error: res.error,
      rawText: res.rawText,
      configRevision: configRevision(target, res),
    };
  }

  async function saveTargetRaw({ targetId, rawText, expectedRevision }) {
    return serialize(async () => {
      if (typeof rawText !== "string" || !rawText.trim() || Buffer.byteLength(rawText) > 2 * 1024 * 1024) {
        throw configEditError("CONFIG_INVALID", "Enter a non-empty configuration (maximum 2 MiB)");
      }
      const state = await store.load();
      const targets = await resolveTargets(state);
      const target = targets.find((t) => t.id === targetId);
      if (!target) throw configEditError("CONFIG_TARGET_MISSING", "Target not found");
      const original = await readTargetConfig(target);
      if (target.requiresPathConfirmation || target.configPathError) throw configEditError("CONFIG_PATH_CHANGED", target.configPathError || "Review and confirm the changed configuration path first");
      if (!expectedRevision || expectedRevision !== configRevision(target, original)) {
        throw configEditError("CONFIG_CONFLICT", "The configuration changed. Reopen the editor before saving.");
      }
      const draft = parseTargetConfigText(target, rawText, { strict: true });
      if (draft.error) throw configEditError("CONFIG_INVALID", draft.error);
      if (rawText === original.rawText) {
        return { saved: false, changes: [], targets: [], syncToken: null, overview: await buildOverview({ locked: true }) };
      }
      const changes = diffConfigServers(original.servers, draft.servers);
      for (const change of changes) {
        if ([change.before, change.after].some((entry) => isHubGatewayServer(change.nativeName, entry?.transport, state.gateway))) {
          throw configEditError("CONFIG_PROTECTED", `Manage generated MCP endpoint "${change.nativeName}" in the Local Gateway tab`);
        }
        if (change.after) {
          normalizeServerName(change.nativeName);
          if (resolveTargetServerName(change.nativeName, target) !== change.nativeName) {
            throw configEditError("CONFIG_INVALID", `Invalid MCP name for ${target.name}: ${change.nativeName}`);
          }
        }
        const previous = state.servers.find((s) => s.id === getManagedOwnerId(state, targetId, change.nativeName)) ||
          state.servers.find((s) => change.before && resolveTargetServerName(s.name, target) === change.nativeName &&
            sameNativeServer({ ...s, transport: resolveTransportForTarget(s.transport, target, home) }, change.before));
        change.name = previous?.name || change.nativeName;
        change.previousOwnerId = previous?.id ?? null;
        change.serverId = previous?.id ?? null;
      }

      // This explicit save must never race the automatic watcher into broadcasting before confirmation.
      watcher.markSelfWrite(targetId, 1800);
      await backupTargetIfNeeded(target, true);
      const latest = await readTargetConfig(target);
      if (configRevision(target, latest) !== expectedRevision) {
        throw configEditError("CONFIG_CONFLICT", "The configuration changed. Reopen the editor before saving.");
      }
      await atomicWriteText(target.configPath, rawText);
      baselineByTarget.set(targetId, makeNativeSnapshot(draft.servers));
      watcher.markSelfWrite(targetId, 1800, rawText);
      const now = new Date().toISOString();
      for (const change of changes) {
        const previous = state.servers.find((s) => s.id === change.previousOwnerId);
        if (!change.after) {
          clearManagedOwner(state, targetId, change.nativeName);
          if (previous) previous.targets = (previous.targets ?? []).filter((id) => id !== targetId);
          continue;
        }
        // Keep every unconfirmed AI on its previous configuration/account.
        let server = state.servers.find((s) => s.name === change.name &&
          sameNativeServer({ ...s, transport: resolveTransportForTarget(s.transport, target, home) }, change.after));
        if (!server && previous && (previous.targets ?? []).every((id) => id === targetId)) server = previous;
        if (!server) {
          const siblings = state.servers.filter((s) => s.name === change.name);
          const targetLabel = (ids) => ids.slice(0, 2)
            .map((id) => targets.find((t) => t.id === id)?.shortName || targets.find((t) => t.id === id)?.name || id)
            .join("/");
          const uniqueAlias = (base) => uniqueServerAlias(base, siblings);
          for (const sibling of siblings) {
            if (sibling.alias) continue;
            sibling.alias = uniqueAlias(targetLabel(sibling.targets || []) || sibling.transport?.type || "v1");
            sibling.autoAlias = true;
          }
          const alias = siblings.length ? uniqueAlias(target.shortName || target.name) : "";
          server = { id: randomUUID(), name: change.name, alias,
            autoAlias: Boolean(alias), description: previous?.description || "", targets: [], createdAt: now };
          state.servers.push(server);
        }
        const transportChanged = transportSignature(server.transport) !== transportSignature(change.after.transport);
        Object.assign(server, { transport: change.after.transport, enabled: change.after.enabled !== false,
          updatedAt: now, isLoopback: false });
        if (transportChanged) server.oauthHeaderManaged = false;
        server.targets = [...new Set([...(server.targets ?? []), targetId])];
        await cleanupRemovedServerOAuth(releaseSiblingTargetClaims(state, server, targetId));
        setManagedOwner(state, targetId, change.nativeName, server.id);
        change.serverId = server.id;
      }
      await saveState(state);

      const plans = new Map();
      const candidates = [];
      const scanned = await scanTargets(state);
      for (const other of scanned.filter((t) => t.id !== targetId && t.enabled && !t.error)) {
        const descriptor = targets.find((t) => t.id === other.id);
        const snapshot = await readTargetConfig(descriptor);
        if (snapshot.error) continue;
        try {
          const plan = planConfigEditTarget(changes, descriptor, snapshot,
            (name) => getManagedOwnerId(state, other.id, name), home);
          if (!plan.operations.length && !plan.skippedCount) continue;
          plans.set(other.id, plan);
          candidates.push({ id: other.id, name: other.shortName || other.name,
            changeCount: plan.operations.length, skippedCount: plan.skippedCount });
        } catch (err) {
          candidates.push({ id: other.id, name: other.shortName || other.name,
            changeCount: 0, skippedCount: changes.length, error: err.message });
        }
      }
      for (const [key, pending] of pendingConfigEdits) {
        if (pending.expiresAt <= Date.now()) pendingConfigEdits.delete(key);
      }
      while (pendingConfigEdits.size >= 20) pendingConfigEdits.delete(pendingConfigEdits.keys().next().value);
      const syncToken = plans.size && changes.length ? randomUUID() : null;
      if (syncToken) pendingConfigEdits.set(syncToken, { sourceTargetId: targetId,
        sourceRevision: configRevision(target, draft), changes, plans, expiresAt: Date.now() + 15 * 60_000 });
      return { saved: true, changes: changes.map(({ name, action }) => ({ name, action })),
        targets: candidates, syncToken, overview: await buildOverview({ locked: true }) };
    });
  }

  async function syncTargetRaw({ syncToken, targetIds }) {
    return serialize(async () => {
      const pending = pendingConfigEdits.get(syncToken);
      if (!pending || pending.expiresAt <= Date.now()) {
        pendingConfigEdits.delete(syncToken);
        throw configEditError("CONFIG_SYNC_EXPIRED", "This sync confirmation expired. Reopen the editor.");
      }
      const selected = [...new Set(Array.isArray(targetIds) ? targetIds : [])];
      if (!selected.length || selected.some((id) => !pending.plans.has(id))) {
        throw configEditError("CONFIG_TARGET_MISSING", "Select an available AI to sync");
      }
      const state = await store.load();
      const descriptors = await resolveTargets(state);
      const activeIds = new Set((await scanTargets(state)).filter((t) => t.enabled).map((t) => t.id));
      const source = descriptors.find((t) => t.id === pending.sourceTargetId);
      if (!source || configRevision(source, await readTargetConfig(source)) !== pending.sourceRevision ||
        pending.changes.some((change) => change.after && !state.servers.some((s) => s.id === change.serverId &&
          sameNativeServer({ ...s, transport: resolveTransportForTarget(s.transport, source, home) }, change.after)))) {
        throw configEditError("CONFIG_CONFLICT", "The source configuration changed. Reopen the editor.");
      }
      pendingConfigEdits.delete(syncToken);
      const results = [];
      let updatedCount = 0;
      for (const id of selected) {
        const plan = pending.plans.get(id);
        const target = descriptors.find((t) => t.id === id);
        try {
          if (!activeIds.has(id)) throw new Error("MCP sync is disabled for this AI");
          if (!target || !plan.operations.length) throw new Error("No compatible MCP changes for this AI");
          const current = await readTargetConfig(target);
          if (current.error || configRevision(target, current) !== plan.configRevision) {
            throw new Error("Configuration changed since confirmation; reopen the editor");
          }
          for (const operation of plan.operations) {
            const owner = getManagedOwnerId(state, id, operation.name);
            if (owner !== operation.expectedOwnerId) {
              throw new Error("MCP account assignment changed; reopen the editor");
            }
          }
          await backupTargetIfNeeded(target, true);
          if (configRevision(target, await readTargetConfig(target)) !== plan.configRevision) {
            throw new Error("Configuration changed before writing; reopen the editor");
          }
          await writeTargetSafe(target, plan.upserts, plan.removals);
          for (const operation of plan.operations) {
            if (operation.action === "remove") {
              clearManagedOwner(state, id, operation.name);
              const previous = state.servers.find((s) => s.id === operation.expectedOwnerId);
              if (previous) previous.targets = (previous.targets ?? []).filter((tid) => tid !== id);
            } else {
              const server = state.servers.find((s) => s.id === operation.serverId);
              const previous = state.servers.find((s) => s.id === operation.expectedOwnerId);
              if (previous && previous.id !== server.id) {
                previous.targets = (previous.targets ?? []).filter((tid) => tid !== id);
              }
              server.targets = [...new Set([...(server.targets ?? []), id])];
              await cleanupRemovedServerOAuth(releaseSiblingTargetClaims(state, server, id));
              setManagedOwner(state, id, operation.name, server.id);
            }
          }
          updatedCount++;
          results.push({ targetId: id, targetName: target.name, status: "updated", skippedCount: plan.skippedCount });
        } catch (err) {
          results.push({ targetId: id, targetName: target?.name || id, status: "error", error: err.message });
        }
      }
      if (updatedCount) state.lastSyncedAt = new Date().toISOString();
      await saveState(state);
      return { updatedCount, errorCount: results.filter((r) => r.status === "error").length,
        results, overview: await buildOverview({ locked: true }) };
    });
  }

  function getAuthHeaderValue(headers) {
    if (!headers || typeof headers !== "object") return "";
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "authorization") return String(v ?? "").trim();
    }
    return "";
  }

  function syncOAuthAutoRefresh(oauthEnabled) {
    if (!disposed && oauthEnabled) {
      oauth.startAutoRefresh({
        intervalMs: oauthRefreshIntervalMs,
        thresholdMs: oauthRefreshThresholdMs,
        onRefreshed: (item) => propagateRefreshedOAuthToken(item),
      });
    } else {
      oauth.stopAutoRefresh();
    }
  }

  async function propagateRefreshedOAuthToken({
    serverId = null,
    serverKey,
    previousAccessToken = "",
    accessToken,
    tokenType = "Bearer",
  }) {
    if (!serverKey || !accessToken) return { updatedTargets: 0 };
    return serialize(async () => {
      const { oauthEnabled, gatewayEnabled, settings } = await readFeatureFlags();
      if (!oauthEnabled) return { updatedTargets: 0 };
      const autoBackup = settings.autoBackup !== false;
      const state = await store.load();
      const scanned = await scanTargets(state);
      const targetsById = new Map((await resolveTargets(state)).map((t) => [t.id, t]));
      const scanById = new Map(scanned.map((t) => [t.id, t]));
      const nextAuthValue = `${tokenType || "Bearer"} ${accessToken}`;
      const now = new Date().toISOString();

      let stateDirty = false;
      let updatedTargets = 0;

      for (let i = 0; i < state.servers.length; i++) {
        const srv = state.servers[i];
        if (!srv?.transport?.url || (srv.transport.type !== "http" && srv.transport.type !== "sse")) {
          continue;
        }
        // Strict per-card isolation: when token belongs to a specific card, never touch sibling variants
        if (serverId && srv.id !== serverId) continue;
        let srvKey;
        try {
          srvKey = normalizeOAuthServerKey(srv.transport.url);
        } catch {
          continue;
        }
        if (srvKey !== serverKey) continue;

        const currentAuth = getAuthHeaderValue(srv.transport.headers);
        const matchesPrev = Boolean(previousAccessToken && currentAuth.endsWith(` ${previousAccessToken}`));
        if (!srv.oauthHeaderManaged && !matchesPrev) continue;

        const nextHeaders = { ...(srv.transport.headers ?? {}) };
        for (const k of Object.keys(nextHeaders)) {
          if (k.toLowerCase() === "authorization") delete nextHeaders[k];
        }
        nextHeaders.Authorization = nextAuthValue;

        const updatedSrv = {
          ...srv,
          oauthHeaderManaged: true,
          transport: {
            ...srv.transport,
            headers: nextHeaders,
          },
          updatedAt: now,
        };
        state.servers[i] = updatedSrv;
        stateDirty = true;

        if (!updatedSrv.enabled) continue;
        for (const targetId of updatedSrv.targets ?? []) {
          const tg = targetsById.get(targetId);
          const scan = scanById.get(targetId);
          if (!tg || !scan || !scan.enabled || !scan.exists || scan.error) continue;
          const nativeName = resolveTargetServerName(updatedSrv.name, tg);
          const native = scan.nativeServers.find((ns) => ns.name === nativeName);
          if (!native) continue; // Only rotate already-synced AIs; never push to unapplied targets
          if (native.isHubGateway || isHubGatewayServer(native.name, native.transport, state.gateway)) continue;
          if (isProtectedBuiltinForTarget(native, targetId)) continue;
          const ownerId = getManagedOwnerId(state, targetId, nativeName);
          const nativeAuth = getAuthHeaderValue(native.transport?.headers);
          const nativeMatchesPrev = Boolean(previousAccessToken && nativeAuth.endsWith(` ${previousAccessToken}`));
          if (ownerId && ownerId !== updatedSrv.id && !nativeMatchesPrev) continue;
          if (!ownerId && !nativeMatchesPrev) continue;
          try {
            const effectiveSrv = {
              ...updatedSrv,
              transport: resolveTransportForTarget(updatedSrv.transport, tg, home),
            };
            if (scan.exists) {
              await backupTargetIfNeeded(tg, autoBackup);
            }
            await writeTargetSafe(tg, { [nativeName]: effectiveSrv }, []);
            setManagedOwner(state, targetId, nativeName, updatedSrv.id);
            updatedTargets++;
          } catch {
            // Keep rotating remaining targets
          }
        }
      }

      if (stateDirty) {
        await saveState(state);
        await syncGatewayRuntime(state, gatewayEnabled);
      }
      return { updatedTargets };
    });
  }

  async function runOAuthAutoRefreshCheck() {
    const { oauthEnabled, settings } = await readFeatureFlags();
    if (!oauthEnabled) return { refreshedCount: 0, updatedTargets: 0 };
    const refreshed = await oauth.refreshDueTokens({
      thresholdMs: oauthRefreshThresholdMs,
      timeoutMs: Math.max(5000, settings.httpProbeTimeoutMs ?? 4000),
    });
    let updatedTargets = 0;
    for (const item of refreshed) {
      const res = await propagateRefreshedOAuthToken(item);
      updatedTargets += res.updatedTargets;
    }
    return { refreshedCount: refreshed.length, updatedTargets };
  }

  async function initAutoSync() {
    if (disposed || backgroundInitialized) return;
    if (backgroundInitPromise) return backgroundInitPromise;
    const task = serialize(async () => {
      if (disposed || backgroundInitialized) return;
      await ensureAutoSyncLogsLoaded();
      if (disposed) return;
      const { autoSyncEnabled, oauthEnabled, gatewayEnabled } = await readFeatureFlags();
      if (disposed) return;
      const state = await store.load();
      if (disposed) return;
      if (oauthEnabled) {
        await oauth.migrateLegacyTokens(state.servers);
        if (disposed) return;
      }
      await syncGatewayRuntime(state, gatewayEnabled);
      if (disposed) return;
      const scanned = await scanTargets(state);
      if (disposed) return;
      let changed = false;
      if (reconcileAutoSyncWithSetting(state, autoSyncEnabled)) {
        await saveState(state);
        changed = true;
        if (disposed) return;
      }
      lastKnownFeatures = { autoSyncEnabled, oauthEnabled, gatewayEnabled };
      await syncWatchers(state, scanned, autoSyncEnabled);
      if (disposed) {
        watcher.stopAll();
        return;
      }
      syncOAuthAutoRefresh(oauthEnabled);
      backgroundInitialized = true;
      if (changed || watcher.dirWatchers.size > 0) {
        revision++;
      }
    });
    let wrapped;
    wrapped = task.finally(() => {
      if (backgroundInitPromise === wrapped) {
        backgroundInitPromise = null;
      }
    });
    backgroundInitPromise = wrapped;
    return wrapped;
  }

  function startBackgroundInit() {
    backgroundInitRequested = true;
    if (disposed || backgroundInitialized) return Promise.resolve();
    return initAutoSync().catch(() => {});
  }

  async function setAutoSyncConfig(patch) {
    return serialize(async () => {
      const { autoSyncEnabled, oauthEnabled } = await readFeatureFlags();
      const state = await store.load();
      const prev = normalizeAutoSyncConfig(state.autoSync);
      const next = normalizeAutoSyncConfig({
        ...prev,
        ...(patch ?? {}),
        lastPluginSetting: autoSyncEnabled,
      });
      state.autoSync = next;
      await saveState(state);
      const scanned = await scanTargets(state);
      // Reset baselines when enabling so existing differences never burst-sync
      if (next.enabled && !prev.enabled) {
        baselineByTarget.clear();
      }
      await syncWatchers(state, scanned, autoSyncEnabled);
      if (!backgroundInitialized) {
        lastKnownFeatures = { autoSyncEnabled, oauthEnabled };
        syncOAuthAutoRefresh(oauthEnabled);
        backgroundInitialized = true;
      }
      revision++;
      return buildOverview({ locked: true });
    });
  }

  async function clearAutoSyncLogs() {
    autoSyncLogsLoaded = true;
    autoSyncLogs = [];
    await queuePersistAutoSyncLogs();
    revision++;
    return { ok: true, revision };
  }

  async function oauthStart({ id }) {
    const { oauthEnabled, settings } = await readFeatureFlags();
    if (!oauthEnabled) {
      throw new OAuthError("OAUTH_DISABLED", "Built-in OAuth is disabled in extension settings");
    }
    const state = await store.load();
    const server = state.servers.find((s) => s.id === id);
    if (!server) throw new OAuthError("OAUTH_SERVER_NOT_FOUND", "Server not found");
    return oauth.startLogin(server, Math.max(5000, settings.httpProbeTimeoutMs ?? 4000));
  }

  async function oauthStatus({ id }) {
    const pending = oauth.getPendingStatus(id);
    const state = await store.load();
    const server = state.servers.find((s) => s.id === id);
    const tokenStatus =
      server?.transport?.url && (server.transport.type === "http" || server.transport.type === "sse")
        ? await oauth.getPublicStatus(server.transport.url, server.id)
        : null;
    return { pending, oauth: tokenStatus };
  }

  async function oauthCancel({ id }) {
    return oauth.cancelLogin(id);
  }

  async function oauthRefresh({ id }) {
    const { oauthEnabled, settings } = await readFeatureFlags();
    if (!oauthEnabled) {
      throw new OAuthError("OAUTH_DISABLED", "Built-in OAuth is disabled in extension settings");
    }
    const state = await store.load();
    const server = state.servers.find((s) => s.id === id);
    if (!server?.transport?.url) throw new OAuthError("OAUTH_SERVER_NOT_FOUND", "Server not found");
    const details = await oauth.refreshTokenWithDetails(
      server.transport.url,
      Math.max(5000, settings.httpProbeTimeoutMs ?? 4000),
      server.id,
    );
    const prop = await propagateRefreshedOAuthToken(details);
    return {
      oauth: details.status,
      updatedTargets: prop.updatedTargets,
      overview: await buildOverview(),
    };
  }

  async function oauthLogout({ id }) {
    return serialize(async () => {
      const state = await store.load();
      const idx = state.servers.findIndex((s) => s.id === id);
      if (idx === -1 || !state.servers[idx]?.transport?.url) throw new Error("Server not found");
      const server = state.servers[idx];
      oauth.cancelLogin(id);
      await oauth.logout(server.transport.url, server.id);
      if (server.oauthHeaderManaged) {
        const nextHeaders = { ...(server.transport.headers ?? {}) };
        for (const k of Object.keys(nextHeaders)) {
          if (k.toLowerCase() === "authorization") delete nextHeaders[k];
        }
        state.servers[idx] = {
          ...server,
          oauthHeaderManaged: false,
          transport: {
            ...server.transport,
            headers: nextHeaders,
          },
          updatedAt: new Date().toISOString(),
        };
        await saveState(state);
      }
      return buildOverview({ locked: true });
    });
  }

  async function oauthApplyHeader({ id }) {
    const { oauthEnabled, settings } = await readFeatureFlags();
    if (!oauthEnabled) {
      throw new OAuthError("OAUTH_DISABLED", "Built-in OAuth is disabled in extension settings");
    }
    // Resolve/refresh token OUTSIDE serialize() so onTokenRefreshed -> propagateRefreshedOAuthToken
    // cannot deadlock by re-entering serialize() while this call holds the mutex.
    const preState = await store.load();
    const preServer = preState.servers.find((s) => s.id === id);
    if (!preServer) throw new OAuthError("OAUTH_SERVER_NOT_FOUND", "Server not found");
    if (!preServer.transport?.url || (preServer.transport.type !== "http" && preServer.transport.type !== "sse")) {
      throw new OAuthError(
        "OAUTH_UNSUPPORTED_TRANSPORT",
        "OAuth Header sync is only supported for HTTP or SSE MCP servers",
      );
    }
    const token = await oauth.getValidAccessToken(
      preServer.transport.url,
      Math.max(5000, settings.httpProbeTimeoutMs ?? 4000),
      preServer.id,
    );
    if (!token?.accessToken) {
      throw new OAuthError("OAUTH_NO_TOKEN", "No valid OAuth token found — please log in again");
    }
    return serialize(async () => {
      const state = await store.load();
      const idx = state.servers.findIndex((s) => s.id === id);
      if (idx === -1) throw new OAuthError("OAUTH_SERVER_NOT_FOUND", "Server not found");
      const server = state.servers[idx];
      if (!server.transport?.url || (server.transport.type !== "http" && server.transport.type !== "sse")) {
        throw new OAuthError(
          "OAUTH_UNSUPPORTED_TRANSPORT",
          "OAuth Header sync is only supported for HTTP or SSE MCP servers",
        );
      }
      const nextHeaders = { ...(server.transport.headers ?? {}) };
      for (const k of Object.keys(nextHeaders)) {
        if (k.toLowerCase() === "authorization") delete nextHeaders[k];
      }
      nextHeaders.Authorization = `${token.tokenType || "Bearer"} ${token.accessToken}`;
      state.servers[idx] = {
        ...server,
        oauthHeaderManaged: true,
        transport: {
          ...server.transport,
          headers: nextHeaders,
        },
        updatedAt: new Date().toISOString(),
      };
      await saveState(state);
      return buildOverview({ locked: true });
    });
  }

  async function getRevision() {
    if (backgroundInitRequested && !backgroundInitialized && !disposed && !backgroundInitPromise) {
      void startBackgroundInit();
    }
    const { autoSyncEnabled, oauthEnabled, gatewayEnabled } = await readFeatureFlags();
    if (
      lastKnownFeatures.autoSyncEnabled !== null &&
      (lastKnownFeatures.autoSyncEnabled !== autoSyncEnabled ||
        lastKnownFeatures.oauthEnabled !== oauthEnabled ||
        lastKnownFeatures.gatewayEnabled !== gatewayEnabled)
    ) {
      await serialize(async () => {
        const state = await store.load();
        if (lastKnownFeatures.gatewayEnabled !== gatewayEnabled) await syncGatewayRuntime(state, gatewayEnabled);
        const scanned = await scanTargets(state);
        if (backgroundInitialized) {
          if (reconcileAutoSyncWithSetting(state, autoSyncEnabled)) {
            await saveState(state);
          }
          await syncWatchers(state, scanned, autoSyncEnabled);
          syncOAuthAutoRefresh(oauthEnabled);
        }
        lastKnownFeatures = { autoSyncEnabled, oauthEnabled, gatewayEnabled };
        revision++;
      });
    }
    // After a CLI handoff or temporary bind conflict the port can become free
    // without any state mutation to trigger another overview.
    if (gatewayEnabled && lastKnownGatewayCfg.enabled && lastKnownGatewayCfg.runtimeMode === "builtin" &&
        /EADDRINUSE/i.test(builtinGateway.listenError || "") && !disposed) {
      await serialize(async () => {
        if (!builtinGateway.listening && !disposed) await syncGatewayRuntime(await store.load(), gatewayEnabled);
      });
    }
    return { revision, revisionEpoch };
  }

  async function setGatewayConfig(patch) {
    return serialize(async () => {
      const { gatewayEnabled, settings } = await readFeatureFlags();
      const state = await store.load();
      const previousState = structuredClone(state);
      if (patch && Object.hasOwn(patch, "port")) {
        const port = Number(patch.port);
        if (!isValidGatewayPort(port)) {
          throw new Error("Choose a non-reserved gateway port between 1024 and 65535");
        }
      }
      const prev = normalizeGatewayConfig(state.gateway);
      const normalizedPatch = { ...(patch ?? {}) };
      if (normalizedPatch.codeModeCoexist === true && normalizedPatch.perServerCodeMode !== true) {
        normalizedPatch.perServerCodeMode = false;
      } else if (normalizedPatch.perServerCodeMode === true && normalizedPatch.codeModeCoexist !== true) {
        normalizedPatch.codeModeCoexist = false;
      }
      const merged = normalizeGatewayConfig({
        ...prev,
        ...normalizedPatch,
        featureEnabled: gatewayEnabled,
      });
      if (merged.enabled && !merged.token) {
        merged.token = generateGatewayToken();
      }
      if (Array.isArray(patch?.hostedServerIds)) {
        merged.initializedHosting = true;
      } else if (merged.enabled && !prev.initializedHosting && merged.hostedServerIds.length === 0) {
        merged.hostedServerIds = state.servers
          .filter((s) => s.enabled && s.transport?.type === "stdio" && !detectBuiltinMcp(s.name, s.transport).isBuiltin)
          .map((s) => s.id);
        merged.initializedHosting = true;
      }
      state.gateway = merged;
      return commitGatewayConfig(state, previousState, gatewayEnabled, settings, patch?.applyImmediately === true);
    });
  }

  async function restoreGatewayWrites(journal) {
    const errors = [];
    for (const entry of [...journal].reverse()) {
      try {
        const current = await readTargetConfig(entry.target);
        if (!current.exists || current.rawText !== entry.writtenText) {
          throw new Error("Configuration changed externally; restore from backup after reviewing the edit");
        }
        watcher.markSelfWrite(entry.target.id, 1800);
        if (entry.before.exists) await atomicWriteText(entry.target.configPath, entry.before.rawText);
        else await unlink(entry.target.configPath);
        watcher.markSelfWrite(entry.target.id, 1800, entry.before.rawText);
        await refreshBaselineForTarget(entry.target);
      } catch (error) {
        errors.push({ targetId: entry.target.id, targetName: entry.target.name, error: `Rollback failed: ${error.message}` });
      }
    }
    return errors;
  }

  async function commitGatewayConfig(state, previousState, gatewayEnabled, settings, applyImmediately) {
    const cfg = normalizeGatewayConfig(state.gateway);
    const prev = normalizeGatewayConfig(previousState.gateway);
    // The external daemon owns its listener. Preflight a changed destination,
    // but accept a matching, already-running daemon rather than treating it as
    // an unrelated port conflict. This reservation is only a preflight, not a lock.
    if (gatewayEnabled && cfg.enabled && cfg.runtimeMode === "daemon" &&
        (!prev.enabled || prev.runtimeMode !== "daemon" || prev.port !== cfg.port)) {
      const runtime = await gatewayClient.getRuntimeSnapshot({ cfg });
      if (!runtime.daemonOnline && !(builtinGateway.listening && builtinGateway.boundPort === cfg.port)) {
        const probe = net.createServer();
        await new Promise((resolve, reject) => {
          probe.once("error", reject);
          probe.listen(cfg.port, "127.0.0.1", () => probe.close(resolve));
        });
      }
    }
    const journal = [];
    let gatewayApply;
    let persistenceAttempted = false;
    try {
      // A built-in bind failure is detected before any persistent/client write.
      await syncGatewayRuntime(state, gatewayEnabled);
      if (gatewayEnabled && cfg.enabled && cfg.runtimeMode === "builtin" && !builtinGateway.listening) {
        throw new Error(builtinGateway.listenError || "Local gateway is not listening");
      }
      persistenceAttempted = true;
      await saveState(state);
      if (applyImmediately) {
        gatewayApply = await applyGatewayConnections(state, previousState, gatewayEnabled, settings, journal);
        if (gatewayApply.errorCount) throw new Error("Gateway connection migration failed");
        await saveState(state);
        await syncGatewayRuntime(state, gatewayEnabled);
      }
    } catch (error) {
      const rollbackErrors = await restoreGatewayWrites(journal);
      const failures = gatewayApply?.results.filter((entry) => entry.status === "error") || [];
      if (!failures.length && persistenceAttempted) {
        failures.push({ targetId: "hub", targetName: "Hub", status: "error", error: error.message });
      }
      if (persistenceAttempted) {
        previousState.gateway.connectionErrors = [...failures, ...rollbackErrors];
        try { await saveState(previousState); } catch (rollbackError) {
          rollbackErrors.push({ targetId: "hub", targetName: "Hub", error: `State rollback failed: ${rollbackError.message}` });
        }
      }
      try { await syncGatewayRuntime(previousState, gatewayEnabled); } catch (rollbackError) {
        rollbackErrors.push({ targetId: "gateway", targetName: "Gateway", error: `Runtime rollback failed: ${rollbackError.message}` });
      }
      if (!gatewayApply || rollbackErrors.length) {
        throw new Error(`${error.message}${rollbackErrors.length ? `; ${rollbackErrors.map((entry) => entry.error).join("; ")}` : ""}`);
      }
      gatewayApply = {
        ...gatewayApply,
        updatedCount: 0,
        errorCount: failures.length,
        rolledBack: true,
        results: [
          ...gatewayApply.results.map((entry) => entry.status === "updated" ? { ...entry, status: "rolled_back" } : entry),
          ...failures.filter((entry) => !gatewayApply.results.includes(entry)),
        ],
      };
    }
    revision++;
    const overview = await buildOverview({ locked: true });
    return gatewayApply ? { ...overview, gatewayApply } : overview;
  }

  // Only migrate gateway connections. Never flush unrelated MCP drafts.
  async function applyGatewayConnections(state, previousState, featureEnabled, settings, journal = []) {
    const scans = await scanTargets(state);
    const descriptors = new Map((await resolveTargets(state)).map((target) => [target.id, target]));
    const cfg = normalizeGatewayConfig(state.gateway);
    const prevCfg = normalizeGatewayConfig(previousState.gateway);
    const ready = createGatewayWriteGuard(cfg);
    const results = [];
    let updatedCount = 0;
    for (const scan of scans) {
      if (!scan.enabled) continue;
      const target = descriptors.get(scan.id);
      const diff = computeTargetDiff(state, scan, false, featureEnabled);
      const before = computeTargetDiff(previousState, scan, false, featureEnabled);
      const native = new Map(scan.nativeServers.map((entry) => [entry.name, entry]));
      const names = new Set();
      const applied = new Set(state.gatewayMembersByTarget[scan.id] || []);
      for (const srv of state.servers) {
        if ((srv.targets || []).includes(scan.id) &&
            ((cfg.enabled && cfg.hostedServerIds.includes(srv.id)) ||
             (previousState.gateway.enabled && prevCfg.hostedServerIds.includes(srv.id)) ||
             applied.has(srv.id))) names.add(resolveTargetServerName(srv.name, target));
      }
      for (const [name, srv] of Object.entries(diff.desired)) {
        if (isHubGatewayServer(name, srv.transport, cfg)) names.add(name);
      }
      for (const [name, srv] of Object.entries(before.desired)) {
        if (isHubGatewayServer(name, srv.transport, prevCfg)) names.add(name);
      }
      for (const entry of scan.nativeServers) {
        if (isHubGatewayServer(entry.name, entry.transport, cfg) ||
            isHubGatewayServer(entry.name, entry.transport, prevCfg)) names.add(entry.name);
      }
      for (const name of diff.removes) {
        const owner = getManagedOwnerId(state, scan.id, name);
        if (cfg.hostedServerIds.includes(owner) || prevCfg.hostedServerIds.includes(owner)) names.add(name);
      }
      if (!names.size && !diff.gatewayConflict) continue;
      try {
        if (scan.error || diff.error) throw new Error(scan.error || diff.error);
        const upserts = Object.create(null);
        const removes = [];
        const claims = [];
        for (const name of names) {
          const desired = diff.desired[name];
          const existing = native.get(name);
          const owner = getManagedOwnerId(state, scan.id, name);
          const isGateway = existing && (isHubGatewayServer(name, existing.transport, cfg) ||
            isHubGatewayServer(name, existing.transport, prevCfg));
          if (desired) {
            if (existing && isProtectedBuiltinForTarget(existing, scan.id)) throw new Error(`Protected MCP: ${name}`);
            // A pending card must not overwrite a different native account.
            if (existing && !isGateway && owner !== desired.id &&
                transportSignature(existing.transport) !== transportSignature(resolveTransportForTarget(desired.transport.type === "stdio"
                  ? desired.transport : state.servers.find((s) => s.id === desired.id)?.transport, target, home))) {
              throw new Error(`MCP configuration conflict: ${name}`);
            }
            if (!existing || existing.enabled === false ||
                transportSignature(existing.transport) !== transportSignature(desired.transport)) upserts[name] = desired;
            claims.push([name, desired]);
          } else if (existing && (isGateway || diff.removes.includes(name))) {
            removes.push(name);
          }
        }
        await ready(upserts);
        const changed = Object.keys(upserts).length > 0 || removes.length > 0;
        if (changed) {
          const before = await readTargetConfig(target);
          if (before.error) throw new Error(before.error);
          if (scan.exists) await backupTargetIfNeeded(target, settings.autoBackup !== false);
          const written = await writeTargetSafe(target, upserts, removes);
          journal.push({ target, before: { exists: written.hadOriginal, rawText: written.originalText }, writtenText: written.nextText });
          for (const name of removes) clearManagedOwner(state, scan.id, name);
        }
        for (const [name, srv] of claims) await confirmTargetOwner(state, scan, name, srv, Object.hasOwn(upserts, name));
        if (changed || diff.membershipChanged) updatedCount++;
        results.push({ targetId: scan.id, targetName: scan.name, status: "updated" });
      } catch (error) {
        results.push({ targetId: scan.id, targetName: scan.name, status: "error", error: error.message });
      }
    }
    if (updatedCount) state.lastSyncedAt = new Date().toISOString();
    const errors = results.filter((entry) => entry.status === "error");
    state.gateway.connectionErrors = errors;
    return { updatedCount, errorCount: errors.length, results };
  }

  async function gatewaySleep({ id } = {}) {
    if (!id) throw new Error("Missing server ID");
    const { gatewayEnabled } = await readFeatureFlags();
    const state = await store.load();
    const { cfg, hostedSlugById } = resolveEffectiveGateway(state, gatewayEnabled);
    if (!gatewayEnabled || !cfg.enabled) throw new Error("Local gateway is disabled");
    if (cfg.runtimeMode === "builtin" && builtinGateway.listening) {
      if (!(await builtinGateway.sleepUpstream(id))) throw new Error("Upstream not hosted");
      return {
        ok: true,
        runtime: { ...(await builtinGateway.getRuntimeSnapshot({ includeMemory: true })), activeRuntime: "builtin" },
        overview: await buildOverview(),
      };
    }
    if (cfg.runtimeMode !== "daemon") throw new Error("Local gateway is not listening");
    const res = await gatewayClient.sleepUpstream(cfg, id);
    return {
      ok: true,
      runtime: res?.runtime ? { ...res.runtime, activeRuntime: "daemon" } : await resolveGatewayRuntimeSnapshot({ state, gwCfg: cfg, hostedSlugById, gatewayEnabled, includeMemory: true }),
      overview: await buildOverview(),
    };
  }

  async function gatewaySleepAll() {
    const { gatewayEnabled } = await readFeatureFlags();
    const state = await store.load();
    const { cfg, hostedSlugById } = resolveEffectiveGateway(state, gatewayEnabled);
    if (!gatewayEnabled || !cfg.enabled) throw new Error("Local gateway is disabled");
    if (cfg.runtimeMode === "builtin" && builtinGateway.listening) {
      await builtinGateway.sleepAll();
      return {
        ok: true,
        runtime: { ...(await builtinGateway.getRuntimeSnapshot({ includeMemory: true })), activeRuntime: "builtin" },
        overview: await buildOverview(),
      };
    }
    if (cfg.runtimeMode !== "daemon") throw new Error("Local gateway is not listening");
    const res = await gatewayClient.sleepAll(cfg);
    return {
      ok: true,
      runtime: res?.runtime ? { ...res.runtime, activeRuntime: "daemon" } : await resolveGatewayRuntimeSnapshot({ state, gwCfg: cfg, hostedSlugById, gatewayEnabled, includeMemory: true }),
      overview: await buildOverview(),
    };
  }

  async function gatewayProbeUpstream({ id, force = true, sleepAfterProbe = true } = {}) {
    if (!id) throw new Error("Missing server ID");
    const { gatewayEnabled, settings } = await readFeatureFlags();
    const state = await store.load();
    const { cfg } = resolveEffectiveGateway(state, gatewayEnabled);
    if (!gatewayEnabled || !cfg.enabled) throw new Error("Local gateway is disabled");
    const gatewayProbeTimeoutMs = resolveGatewayProbeTimeoutMs(settings);
    if (cfg.runtimeMode === "builtin" && builtinGateway.listening) {
      const entry = await builtinGateway.probeUpstreamTools(id, {
        force,
        sleepAfterProbe,
        timeoutMs: gatewayProbeTimeoutMs,
        deferSleep: sleepAfterProbe,
      });
      return {
        ok: true,
        toolCount: entry.tools.length,
        probedAt: entry.probedAt,
        runtime: { ...(await builtinGateway.getRuntimeSnapshot({ includeMemory: true })), activeRuntime: "builtin" },
        overview: await buildOverview(),
      };
    }
    if (cfg.runtimeMode !== "daemon") throw new Error("Local gateway is not listening");
    const res = await gatewayClient.probeUpstream(cfg, id, {
      force,
      sleepAfterProbe,
      timeoutMs: gatewayProbeTimeoutMs,
      deferSleep: sleepAfterProbe,
    });
    return {
      ok: true,
      toolCount: res?.toolCount ?? 0,
      probedAt: res?.probedAt ?? null,
      runtime: res?.runtime ? { ...res.runtime, activeRuntime: "daemon" } : null,
      overview: await buildOverview(),
    };
  }

  async function gatewayRotateToken({ applyImmediately = false } = {}) {
    return serialize(async () => {
      const { gatewayEnabled, settings } = await readFeatureFlags();
      const state = await store.load();
      const previousState = structuredClone(state);
      const prev = normalizeGatewayConfig(state.gateway);
      state.gateway = { ...prev, token: generateGatewayToken() };
      return commitGatewayConfig(state, previousState, gatewayEnabled, settings, applyImmediately);
    });
  }

  async function gatewayRuntime({ includeMemory = true } = {}) {
    const { gatewayEnabled } = await readFeatureFlags();
    const state = await store.load();
    const { cfg, hostedSlugById } = resolveEffectiveGateway(state, gatewayEnabled);
    return resolveGatewayRuntimeSnapshot({
      state,
      gwCfg: cfg,
      hostedSlugById,
      gatewayEnabled,
      includeMemory,
    });
  }

  async function gatewayResetStats() {
    return serialize(async () => {
      const { gatewayEnabled } = await readFeatureFlags();
      const state = await store.load();
      const { cfg, isActive } = resolveEffectiveGateway(state, gatewayEnabled);
      let daemonReset = false;
      if (isActive && cfg.runtimeMode === "daemon") {
        try {
          await gatewayClient.resetStats(cfg);
          daemonReset = true;
        } catch {
          daemonReset = false;
        }
      }
      await builtinGateway.resetStats({ persist: !daemonReset });
      revision++;
      return { ok: true, overview: await buildOverview() };
    });
  }

  function dispose() {
    disposed = true;
    pendingConfigEdits.clear();
    watcher.dispose();
    oauth.dispose();
    void builtinGateway.dispose();
  }

  return {
    buildOverview,
    initAutoSync,
    startBackgroundInit,
    setAutoSyncConfig,
    clearAutoSyncLogs,
    setGatewayConfig,
    gatewaySleep,
    gatewaySleepAll,
    gatewayProbeUpstream,
    gatewayRotateToken,
    gatewayRuntime,
    gatewayResetStats,
    getRevision,
    handleWatchedTargetChange,
    dispose,
    saveServer,
    deleteServer,
    toggleServer,
    setServerTargets,
    applySingleServer,
    revertSingleServer,
    batchApplyTargets,
    batchUpdateTargets,
    importJson,
    importFromTarget,
    previewSync,
    applySync,
    setTargetEnabled,
    setTargetToolLoading,
    refreshDetection,
    setTargetPath,
    readTargetRaw,
    saveTargetRaw,
    syncTargetRaw,
    addCustomTarget,
    removeCustomTarget,
    scanProject,
    syncProject,
    probeServer,
    oauthStart,
    oauthStatus,
    oauthCancel,
    oauthRefresh,
    oauthLogout,
    oauthApplyHeader,
    probeUncheckedAuthHints,
    runOAuthAutoRefreshCheck,
    listBackups,
    restoreBackup,
  };
}

export async function activate(ctx) {
  const controller = createHubController({
    dataDir: ctx.dataDir,
    readSettings: () => ctx.readSettings(),
  });

  ctx.handle("overview", () => controller.buildOverview());
  ctx.handle("overview/revision", () => controller.getRevision());
  ctx.handle("autosync/set-config", (params) => controller.setAutoSyncConfig(params ?? {}));
  ctx.handle("autosync/clear-logs", () => controller.clearAutoSyncLogs());
  ctx.handle("gateway/set-config", (params) => controller.setGatewayConfig(params ?? {}));
  ctx.handle("gateway/sleep", (params) => controller.gatewaySleep(params ?? {}));
  ctx.handle("gateway/sleep-all", () => controller.gatewaySleepAll());
  ctx.handle("gateway/probe-upstream", async (params) => {
    try {
      return await controller.gatewayProbeUpstream(params ?? {});
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  ctx.handle("gateway/rotate-token", (params) => controller.gatewayRotateToken(params ?? {}));
  ctx.handle("gateway/runtime", (params) => controller.gatewayRuntime(params ?? {}));
  ctx.handle("gateway/reset-stats", () => controller.gatewayResetStats());
  ctx.handle("servers/save", (params) => controller.saveServer(params));
  ctx.handle("servers/delete", (params) => controller.deleteServer(params ?? {}));
  ctx.handle("servers/toggle", (params) => controller.toggleServer(params ?? {}));
  ctx.handle("servers/set-targets", (params) => controller.setServerTargets(params ?? {}));
  ctx.handle("servers/apply-single", (params) => controller.applySingleServer(params ?? {}));
  ctx.handle("servers/revert-single", (params) => controller.revertSingleServer(params ?? {}));
  ctx.handle("servers/batch-apply", (params) => controller.batchApplyTargets(params ?? {}));
  ctx.handle("servers/batch-targets", (params) => controller.batchUpdateTargets(params ?? {}));
  ctx.handle("servers/import-json", (params) => controller.importJson(params ?? {}));
  ctx.handle("servers/import-from-target", (params) => controller.importFromTarget(params ?? {}));
  // Wrap OAuth RPC handlers so expected business errors (e.g. non-DCR servers like GitHub)
  // are returned as structured `{ ok: false, code, error, meta }` payloads instead of being
  // masked into CodexHost's generic "Extension backend could not complete the call" IPC error.
  const wrapOAuthRpc = (fn) => async (params) => {
    try {
      const res = await fn(params ?? {});
      return res && typeof res === "object" && !Array.isArray(res) ? { ok: true, ...res } : res;
    } catch (err) {
      return {
        ok: false,
        code: typeof err?.code === "string" && err.code ? err.code : "OAUTH_ERROR",
        error: err instanceof Error ? err.message : String(err),
        ...(err?.meta && typeof err.meta === "object" ? { meta: err.meta } : {}),
      };
    }
  };

  ctx.handle("servers/probe", async (params) => {
    try {
      return await controller.probeServer(params ?? {});
    } catch (err) {
      return {
        ok: false,
        kind: params?.server?.transport?.type || "invalid",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  ctx.handle("oauth/start", wrapOAuthRpc((params) => controller.oauthStart(params)));
  ctx.handle("oauth/status", (params) => controller.oauthStatus(params ?? {}));
  ctx.handle("oauth/cancel", (params) => controller.oauthCancel(params ?? {}));
  ctx.handle("oauth/refresh", wrapOAuthRpc((params) => controller.oauthRefresh(params)));
  ctx.handle("oauth/logout", (params) => controller.oauthLogout(params ?? {}));
  ctx.handle("oauth/apply-header", wrapOAuthRpc((params) => controller.oauthApplyHeader(params)));
  ctx.handle("oauth/probe-auth-hints", () => controller.probeUncheckedAuthHints());
  ctx.handle("sync/preview", (params) => controller.previewSync(params ?? {}));
  ctx.handle("sync/apply", (params) => controller.applySync(params ?? {}));
  ctx.handle("targets/set-enabled", (params) => controller.setTargetEnabled(params ?? {}));
  ctx.handle("targets/set-tool-loading", (params) => controller.setTargetToolLoading(params ?? {}));
  ctx.handle("targets/refresh-detection", () => controller.refreshDetection());
  ctx.handle("targets/set-path", (params) => controller.setTargetPath(params ?? {}));
  ctx.handle("targets/read-raw", (params) => controller.readTargetRaw(params ?? {}));
  const configRpc = (fn) => async (params) => {
    try { return { ok: true, ...await fn(params ?? {}) }; }
    catch (err) { return { ok: false, code: err.code || "CONFIG_ERROR", error: err.message }; }
  };
  ctx.handle("targets/save-raw", configRpc((params) => controller.saveTargetRaw(params)));
  ctx.handle("targets/sync-raw", configRpc((params) => controller.syncTargetRaw(params)));
  ctx.handle("targets/custom-add", (params) => controller.addCustomTarget(params ?? {}));
  ctx.handle("targets/custom-remove", (params) => controller.removeCustomTarget(params ?? {}));
  ctx.handle("project/scan", (params) => controller.scanProject(params ?? {}));
  ctx.handle("project/sync", (params) => controller.syncProject(params ?? {}));
  ctx.handle("backups/list", () => controller.listBackups());
  ctx.handle("backups/restore", (params) => controller.restoreBackup(params ?? {}));

  // Defer background watcher & OAuth refresh initialization until after activate()
  // returns so cold-start I/O or slow settings IPC never hits CodexHost's 5s timeout.
  let initPromise = Promise.resolve();
  const initTimer = setTimeout(() => {
    initPromise = controller.startBackgroundInit();
  }, 0);
  initTimer.unref?.();

  return async () => {
    clearTimeout(initTimer);
    controller.dispose();
    await Promise.race([
      initPromise,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 200);
        timer.unref?.();
      }),
    ]);
  };
}
