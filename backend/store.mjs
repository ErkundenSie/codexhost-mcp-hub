/**
 * Persistent state & backup store inside `$CODEXHOST_DATA_DIR/host-extension-data/mcp-sync-hub/`.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { atomicWriteText } from "./file-io.mjs";
import { createEmptyGatewayStats, normalizeGatewayStats } from "./gateway-stats.mjs";
import { isValidGatewayPort } from "../shared/models.mjs";
import { BACKUPS_PER_CONFIG_FILE } from "../shared/backup-policy.mjs";

const STATE_FILE = "hub-state.json";
const AUTOSYNC_LOGS_FILE = "autosync-logs.json";
const GATEWAY_CATALOG_FILE = "gateway-catalog.json";
const GATEWAY_STATS_FILE = "gateway-stats.json";
const BACKUPS_DIR = "backups";

export const DEFAULT_GATEWAY_PORT = 18766;
export const DEFAULT_GATEWAY_IDLE_SLEEP_SEC = 900;
export const DEFAULT_GATEWAY_ENDPOINT_NAME = "mcp-sync-hub";
export const DEFAULT_GATEWAY_CODE_ENDPOINT_NAME = "mcp-code";
export const DEFAULT_GATEWAY_CODE_TIMEOUT_SEC = 30;

export function createDefaultGateway() {
  return {
    enabled: false,
    featureEnabled: true,
    runtimeMode: "builtin",
    port: DEFAULT_GATEWAY_PORT,
    idleSleepSeconds: DEFAULT_GATEWAY_IDLE_SLEEP_SEC,
    routingMode: "per-server",
    endpointName: DEFAULT_GATEWAY_ENDPOINT_NAME,
    unifiedLazyLoad: false,
    perServerCodeMode: false,
    codeModeCoexist: false,
    codeModeEndpointName: DEFAULT_GATEWAY_CODE_ENDPOINT_NAME,
    codeModeTimeoutSec: DEFAULT_GATEWAY_CODE_TIMEOUT_SEC,
    codeModeReadOnly: false,
    outputMaxChars: 0,
    token: "",
    daemonScriptPath: "",
    hostedServerIds: [],
    initializedHosting: false,
  };
}

export function normalizeGatewayConfig(raw) {
  const base = createDefaultGateway();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const parsedPort = Number(raw.port);
  const port =
    isValidGatewayPort(parsedPort)
      ? parsedPort
      : DEFAULT_GATEWAY_PORT;
  const parsedIdle = raw.idleSleepSeconds == null || raw.idleSleepSeconds === ""
    ? NaN : Number(raw.idleSleepSeconds);
  const idleSleepSeconds =
    Number.isFinite(parsedIdle) && parsedIdle >= 0 && parsedIdle <= 86400
      ? Math.round(parsedIdle)
      : DEFAULT_GATEWAY_IDLE_SLEEP_SEC;
  const endpointRaw = typeof raw.endpointName === "string" ? raw.endpointName.trim() : "";
  const endpointName =
    /^[A-Za-z0-9_-]{1,64}$/.test(endpointRaw) ? endpointRaw : DEFAULT_GATEWAY_ENDPOINT_NAME;
  const codeEndpointRaw = typeof raw.codeModeEndpointName === "string" ? raw.codeModeEndpointName.trim() : "";
  const codeModeEndpointName =
    /^[A-Za-z0-9_-]{1,64}$/.test(codeEndpointRaw) && codeEndpointRaw.toLowerCase() !== endpointName.toLowerCase()
      ? codeEndpointRaw
      : DEFAULT_GATEWAY_CODE_ENDPOINT_NAME;
  const parsedCodeTimeout = raw.codeModeTimeoutSec == null || raw.codeModeTimeoutSec === ""
    ? NaN : Number(raw.codeModeTimeoutSec);
  const codeModeTimeoutSec =
    Number.isFinite(parsedCodeTimeout) && parsedCodeTimeout >= 5 && parsedCodeTimeout <= 120
      ? Math.round(parsedCodeTimeout)
      : DEFAULT_GATEWAY_CODE_TIMEOUT_SEC;
  const parsedMaxChars = raw.outputMaxChars == null || raw.outputMaxChars === ""
    ? NaN : Number(raw.outputMaxChars);
  const outputMaxChars =
    Number.isFinite(parsedMaxChars) && parsedMaxChars > 0
      ? Math.max(2000, Math.min(500_000, Math.round(parsedMaxChars)))
      : 0;
  const parsedDescBudget = raw.perServerDescBudgetChars == null || raw.perServerDescBudgetChars === ""
    ? NaN : Number(raw.perServerDescBudgetChars);
  const perServerDescBudgetChars =
    Number.isFinite(parsedDescBudget) && parsedDescBudget > 0
      ? Math.max(1024, Math.min(16384, Math.round(parsedDescBudget)))
      : undefined;
  const routingMode =
    raw.routingMode === "unified" || raw.routingMode === "code" ? raw.routingMode : "per-server";
  const perServerCodeMode = Boolean(raw.perServerCodeMode);
  const codeModeCoexist =
    routingMode === "per-server" && perServerCodeMode ? false : Boolean(raw.codeModeCoexist);
  const rawOverrides =
    raw.perServerCodeOverrides && typeof raw.perServerCodeOverrides === "object" && !Array.isArray(raw.perServerCodeOverrides)
      ? raw.perServerCodeOverrides
      : null;
  const perServerCodeOverrides = rawOverrides
    ? Object.fromEntries(
        Object.entries(rawOverrides)
          .map(([k, v]) => [String(k).trim(), String(v || "").trim().toLowerCase()])
          .filter(([k, v]) => Boolean(k) && (v === "code" || v === "direct")),
      )
    : {};
  const hasPerServerOverrides = Object.keys(perServerCodeOverrides).length > 0;
  return {
    enabled: Boolean(raw.enabled),
    featureEnabled: raw.featureEnabled !== false,
    runtimeMode: raw.runtimeMode === "daemon" ? "daemon" : "builtin",
    port,
    idleSleepSeconds,
    routingMode,
    endpointName,
    unifiedLazyLoad: Boolean(raw.unifiedLazyLoad),
    perServerCodeMode,
    codeModeCoexist,
    codeModeEndpointName,
    codeModeTimeoutSec,
    codeModeReadOnly: Boolean(raw.codeModeReadOnly),
    outputMaxChars,
    ...(perServerDescBudgetChars !== undefined ? { perServerDescBudgetChars } : {}),
    ...(hasPerServerOverrides ? { perServerCodeOverrides } : {}),
    token: typeof raw.token === "string" && /^[A-Za-z0-9._~+/-]+=*$/.test(raw.token.trim())
      ? raw.token.trim()
      : "",
    daemonScriptPath: typeof raw.daemonScriptPath === "string" ? raw.daemonScriptPath.trim() : "",
    hostedServerIds: Array.isArray(raw.hostedServerIds)
      ? [...new Set(raw.hostedServerIds.map((x) => String(x).trim()).filter(Boolean))]
      : [],
    initializedHosting: Boolean(raw.initializedHosting),
    connectionErrors: Array.isArray(raw.connectionErrors) ? raw.connectionErrors
      .filter((entry) => entry && typeof entry.targetId === "string" && typeof entry.error === "string")
      .slice(0, 100).map(({ targetId, targetName, error }) => ({ targetId, targetName: String(targetName || targetId), error })) : [],
  };
}

function backupConfigKey(configPath) {
  const value = String(configPath ?? "");
  // Handle Windows metadata consistently even when inspecting it on another OS.
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(value)) return path.win32.resolve(value).toLowerCase();
  const absolute = path.resolve(value);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

export function createDefaultAutoSync() {
  return {
    enabled: false,
    lastPluginSetting: null,
    mode: "bidirectional",
    primaryTargetId: "",
    updateScope: "existing-only",
    mcpScope: "all",
    selectedMcpNames: [],
    targetIds: null,
    syncAdditions: true,
    syncUpdates: true,
    syncRemovals: false,
  };
}

export function normalizeAutoSyncConfig(raw) {
  const base = createDefaultAutoSync();
  if (!raw || typeof raw !== "object") return base;
  return {
    enabled: Boolean(raw.enabled),
    lastPluginSetting:
      typeof raw.lastPluginSetting === "boolean" ? raw.lastPluginSetting : null,
    mode: raw.mode === "primary" ? "primary" : "bidirectional",
    primaryTargetId: typeof raw.primaryTargetId === "string" ? raw.primaryTargetId.trim() : "",
    updateScope: raw.updateScope === "all-selected" ? "all-selected" : "existing-only",
    mcpScope: raw.mcpScope === "selected" ? "selected" : "all",
    selectedMcpNames: Array.isArray(raw.selectedMcpNames)
      ? [...new Set(raw.selectedMcpNames.map((x) => String(x).trim()).filter(Boolean))]
      : [],
    targetIds: Array.isArray(raw.targetIds)
      ? [...new Set(raw.targetIds.map((x) => String(x).trim()).filter(Boolean))]
      : null,
    syncAdditions: raw.syncAdditions !== false,
    syncUpdates: raw.syncUpdates !== false,
    syncRemovals: raw.syncRemovals === true,
  };
}

export function createEmptyState() {
  return {
    version: 1,
    servers: [],
    enabledTargets: null,
    targetEnabledOverrides: {},
    targetToolLoadingOnDemand: {},
    targetConfigPaths: {},
    targetPathOverrides: {},
    customTargets: [],
    managedKeysByTarget: {},
    managedOwnersByTarget: {},
    gatewayMembersByTarget: {},
    authHintsByUrl: {},
    autoSync: createDefaultAutoSync(),
    gateway: createDefaultGateway(),
    lastSyncedAt: null,
  };
}

export class HubStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, STATE_FILE);
    this.autoSyncLogsPath = path.join(dataDir, AUTOSYNC_LOGS_FILE);
    this.gatewayCatalogPath = path.join(dataDir, GATEWAY_CATALOG_FILE);
    this.gatewayStatsPath = path.join(dataDir, GATEWAY_STATS_FILE);
    this.backupsDir = path.join(dataDir, BACKUPS_DIR);
    this.lastBackupTime = 0;
  }

  async loadGatewayStats() {
    try {
      const text = await readFile(this.gatewayStatsPath, "utf8");
      const parsed = JSON.parse(text);
      return normalizeGatewayStats(parsed);
    } catch {
      return createEmptyGatewayStats();
    }
  }

  async saveGatewayStats(stats) {
    const safe = normalizeGatewayStats(stats);
    await atomicWriteText(this.gatewayStatsPath, JSON.stringify(safe, null, 2) + "\n", { mode: 0o600 });
    return safe;
  }

  async loadGatewayCatalog() {
    try {
      const text = await readFile(this.gatewayCatalogPath, "utf8");
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  async saveGatewayCatalog(catalog) {
    const safe = catalog && typeof catalog === "object" && !Array.isArray(catalog) ? catalog : {};
    await atomicWriteText(this.gatewayCatalogPath, JSON.stringify(safe, null, 2) + "\n", { mode: 0o600 });
    return safe;
  }

  async loadAutoSyncLogs() {
    try {
      const text = await readFile(this.autoSyncLogsPath, "utf8");
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async saveAutoSyncLogs(logs) {
    const safe = Array.isArray(logs) ? logs : [];
    await atomicWriteText(this.autoSyncLogsPath, JSON.stringify(safe, null, 2) + "\n");
    return safe;
  }

  async load() {
    const retryable = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "EMFILE"]);
    let text;
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        text = await readFile(this.statePath, "utf8");
        lastErr = null;
        break;
      } catch (err) {
        if (err?.code === "ENOENT") return createEmptyState();
        lastErr = err;
        if (!retryable.has(err?.code) || attempt === 3) break;
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
      }
    }
    if (lastErr) throw lastErr;
    if (!text || !text.trim()) return createEmptyState();
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return createEmptyState();
    return {
      version: 1,
      servers: Array.isArray(parsed.servers) ? parsed.servers : [],
      enabledTargets: Array.isArray(parsed.enabledTargets) ? parsed.enabledTargets : null,
      targetEnabledOverrides: Object.fromEntries(Object.entries(parsed.targetEnabledOverrides || {})
        .filter(([id, value]) => /^[a-z][a-z0-9._-]*$/.test(id) && typeof value === "boolean")),
      targetToolLoadingOnDemand: Object.fromEntries(Object.entries(parsed.targetToolLoadingOnDemand || {})
        .filter(([id, value]) => /^[a-z][a-z0-9._-]*$/.test(id) && typeof value === "boolean")),
      targetConfigPaths: Object.fromEntries(Object.entries(parsed.targetConfigPaths || {})
        .filter(([id, value]) => /^[a-z][a-z0-9._-]*$/.test(id) && typeof value === "string" && path.isAbsolute(value))),
      targetPathOverrides:
        parsed.targetPathOverrides && typeof parsed.targetPathOverrides === "object"
          ? parsed.targetPathOverrides
          : {},
      customTargets: Array.isArray(parsed.customTargets) ? parsed.customTargets : [],
      managedKeysByTarget:
        parsed.managedKeysByTarget && typeof parsed.managedKeysByTarget === "object"
          ? parsed.managedKeysByTarget
          : {},
      managedOwnersByTarget:
        parsed.managedOwnersByTarget && typeof parsed.managedOwnersByTarget === "object"
          ? parsed.managedOwnersByTarget
          : {},
      gatewayMembersByTarget: Object.fromEntries(
        Object.entries(parsed.gatewayMembersByTarget || {})
          .filter(([id, members]) => /^[a-z][a-z0-9._-]*$/.test(id) && Array.isArray(members))
          .map(([id, members]) => [id, [...new Set(members.filter((member) => typeof member === "string"))]]),
      ),
      authHintsByUrl:
        parsed.authHintsByUrl && typeof parsed.authHintsByUrl === "object" && !Array.isArray(parsed.authHintsByUrl)
          ? parsed.authHintsByUrl
          : {},
      autoSync: normalizeAutoSyncConfig(parsed.autoSync),
      gateway: normalizeGatewayConfig(parsed.gateway),
      lastSyncedAt: typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : null,
    };
  }

  async save(state) {
    await atomicWriteText(this.statePath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    return state;
  }

  async createBackup({ targetId, targetName, configPath, content }) {
    await mkdir(this.backupsDir, { recursive: true });
    // Preserve creation order even when several backups share one clock tick.
    const now = new Date(Math.max(Date.now(), this.lastBackupTime + 1));
    this.lastBackupTime = now.getTime();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const suffix = randomBytes(6).toString("hex");
    const safeTarget = String(targetId).replace(/[^a-zA-Z0-9_-]/g, "_");
    const id = `${stamp}_${suffix}_${safeTarget}`;
    const ext = configPath.endsWith(".toml")
      ? ".toml"
      : configPath.endsWith(".yml") || configPath.endsWith(".yaml")
        ? ".yml"
        : ".json";
    const payloadFile = `${id}${ext}`;
    const metaFile = `${id}.meta.json`;

    await atomicWriteText(path.join(this.backupsDir, payloadFile), content, { mode: 0o600 });
    const meta = {
      id,
      targetId,
      targetName,
      configPath,
      payloadFile,
      createdAt: now.toISOString(),
      sizeBytes: Buffer.byteLength(content, "utf8"),
    };
    await atomicWriteText(path.join(this.backupsDir, metaFile), JSON.stringify(meta, null, 2) + "\n", {
      mode: 0o600,
    });
    await this.#pruneBackups(configPath);
    return meta;
  }

  async listBackups() {
    try {
      const files = await readdir(this.backupsDir);
      const metas = [];
      for (const f of files) {
        if (!f.endsWith(".meta.json")) continue;
        try {
          const parsed = JSON.parse(await readFile(path.join(this.backupsDir, f), "utf8"));
          if (parsed && parsed.id && parsed.payloadFile) metas.push(parsed);
        } catch {
          // skip corrupt metadata
        }
      }
      metas.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return metas;
    } catch {
      return [];
    }
  }

  async readBackupMeta(backupId) {
    const safeId = String(backupId ?? "").trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) {
      throw new Error("Invalid backup ID");
    }
    const metaPath = path.join(this.backupsDir, `${safeId}.meta.json`);
    return JSON.parse(await readFile(metaPath, "utf8"));
  }

  async restoreBackup(backupId, { beforeRestore } = {}) {
    const meta = await this.readBackupMeta(backupId);
    const payloadPath = path.join(this.backupsDir, path.basename(meta.payloadFile));
    const content = await readFile(payloadPath, "utf8");
    // Read the selected payload before pruning: the safety backup may evict it.
    let current;
    try { current = await readFile(meta.configPath, "utf8"); }
    catch (err) { if (err?.code !== "ENOENT") throw err; }
    if (current !== undefined && current !== content) {
      await this.createBackup({ targetId: meta.targetId, targetName: meta.targetName,
        configPath: meta.configPath, content: current });
    }
    await beforeRestore?.(meta);
    await atomicWriteText(meta.configPath, content);
    return meta;
  }

  async #pruneBackups(configPath) {
    const key = backupConfigKey(configPath);
    // A busy AI must not evict another AI's history. Different projects and
    // changed configuration paths also have independent retention budgets.
    const metas = (await this.listBackups()).filter((meta) =>
      typeof meta.configPath === "string" && backupConfigKey(meta.configPath) === key);
    for (const old of metas.slice(BACKUPS_PER_CONFIG_FILE)) {
      await rm(path.join(this.backupsDir, `${old.id}.meta.json`), { force: true }).catch(() => {});
      await rm(path.join(this.backupsDir, path.basename(old.payloadFile)), { force: true }).catch(() => {});
    }
  }
}
