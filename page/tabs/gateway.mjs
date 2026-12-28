/**
 * "Local Gateway" tab renderer (V2: Minimalist Main View + Right-Side Slide-Over Config & Tools Drawers):
 *  - Zone 1: Compact Hero + 4-column Live Telemetry Strip (Active Processes, Upstream Memory,
 *            Loopback Address with copy, Runtime & Sleep policy with quick drawer trigger)
 *  - Conflict & partial-apply banners (only when present)
 *  - Zone 2: Focused Hosted stdio Services Table with status filter pills, deterministic avatars,
 *            clickable monospace endpoint chips with inline copied feedback, semantic status pills,
 *            memory & idle countdown, clickable cached tool count, per-service toggle, and aligned
 *            [Sleep] [Probe] actions
 *  - Zone 3: Right-Side Slide-Over Config Drawer (click scrim or Escape to close) with draft Save/Cancel
 *  - Zone 4: Right-Side Cached Tools Drawer (search, one-click copy tool name, Re-probe)
 */

import { buildDaemonLaunchCommand } from "../../shared/gateway-command.mjs";
import { acceptOverview, el, formatDate, formatTransportPreview, icon, selectDropdown } from "../dom.mjs";
import { isGatewayHostableServer, isValidGatewayPort } from "../../shared/models.mjs";

const AVATAR_TONES = ["av-indigo", "av-teal", "av-amber", "av-violet"];

function formatMb(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "0 MB";
  const mb = n / (1024 * 1024);
  if (mb < 1) return "< 1 MB";
  return `${Math.round(mb)} MB`;
}

function formatCompactChars(chars) {
  const n = Number(chars) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(Math.max(0, Math.round(n)));
}

const PER_SERVER_DESC_BUDGET_PRESETS = [2000, 4000, 8000, 16000];

function formatThousands(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatCodeToolCall(slug, toolName) {
  const safeProp = (key) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`);
  return `mcp${safeProp(slug)}${safeProp(toolName)}`;
}

function formatFlatCodeToolCall(toolName) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(toolName) ? `tools.${toolName}` : `tools[${JSON.stringify(toolName)}]`;
}

let gwHelpSeq = 0;

function renderGatewayHelpTip(label, content, align = "left") {
  const tipId = `mh-gw-help-${++gwHelpSeq}`;
  const tooltip = el("span", {
    id: tipId,
    role: "tooltip",
    className: `mh-gw-help-tip is-align-${align}`,
    text: content,
  });
  tooltip.hidden = true;
  tooltip.popover = "manual";
  function hideTip() {
    tooltip.hidePopover?.();
    tooltip.hidden = true;
  }
  function showTip() {
    tooltip.hidden = false;
    if (!tooltip.showPopover || !tooltip.isConnected) return;
    tooltip.showPopover();
    const rect = button.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left - 64, window.innerWidth - tooltip.offsetWidth - 8));
    const below = rect.bottom + 6;
    const top = below + tooltip.offsetHeight <= window.innerHeight - 8
      ? below : Math.max(8, rect.top - tooltip.offsetHeight - 6);
    tooltip.style.left = left + "px";
    tooltip.style.top = top + "px";
  }
  const button = el(
    "button",
    {
      type: "button",
      className: "mh-gw-help-btn",
      "aria-label": label,
      "aria-describedby": tipId,
      onFocus: showTip,
      onBlur: hideTip,
      onClick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        showTip();
      },
      onKeydown: (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          hideTip();
        }
      },
    },
    [icon("helpCircle", 14)],
  );
  return el(
    "span",
    {
      className: "mh-gw-help",
      onMouseenter: showTip,
      onMouseleave: () => { if (document.activeElement !== button) hideTip(); },
    },
    [button, tooltip],
  );
}

function formatIdleCountdownFull(sec, t) {
  if (sec === null || sec === undefined) return "";
  if (sec <= 0) return t("gatewaySleepSoon");
  const mins = Math.ceil(sec / 60);
  if (mins >= 2) return t("gatewaySleepInMinFull", { n: mins });
  return t("gatewaySleepInSecFull", { n: sec });
}

function formatPolicySleepShort(seconds, t) {
  const s = Number(seconds);
  if (!s || s <= 0) return t("gatewayPolicyNeverShort");
  if (s >= 3600 && s % 3600 === 0) {
    return t("gatewayPolicySleepHoursShort", { n: Math.round(s / 3600) });
  }
  return t("gatewayPolicySleepShort", { n: Math.max(1, Math.round(s / 60)) });
}

function getAvatarTone(name, hosted, gwEnabled) {
  if (!hosted || !gwEnabled) return "av-slate";
  let hash = 2166136261;
  const str = String(name || "");
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

function getAvatarLetter(name) {
  const trimmed = String(name || "").trim();
  const match = trimmed.match(/[A-Za-z0-9\u4e00-\u9fff]/);
  return (match ? match[0] : "?").toUpperCase();
}

export function renderGatewayTab(ctx) {
  const { state, api, t, render, showToast, refreshOverview } = ctx;
  const gw = state.overview?.gateway ?? {
    enabled: false,
    featureEnabled: true,
    runtimeMode: "builtin",
    port: 18766,
    idleSleepSeconds: 900,
    routingMode: "per-server",
    endpointName: "mcp-sync-hub",
    perServerCodeMode: false,
    codeModeCoexist: false,
    codeModeEndpointName: "mcp-code",
    codeModeTimeoutSec: 30,
    codeModeReadOnly: false,
    outputMaxChars: 0,
    token: "",
    daemonScriptPath: "",
    hostedServerIds: [],
    runtime: {
      listening: false,
      activeRuntime: null,
      port: 18766,
      url: "http://127.0.0.1:18766/mcp",
      codeUrl: "http://127.0.0.1:18766/mcp/code",
      codeModeActive: false,
      listenError: null,
      activeProcesses: 0,
      hostedCount: 0,
      hostedStdioCount: 0,
      hostedRemoteCount: 0,
      codeSavedCharsTotal: 0,
      upstreamCharsTotal: 0,
      savedCharsTotal: 0,
      compressedCallCount: 0,
      codeExecutionsCount: 0,
      gatewayMemoryBytes: 0,
      upstreamsMemoryBytes: 0,
      upstreams: [],
    },
  };
  const runtime = state.gatewayRuntime || gw.runtime || {};
  const runtimeById = new Map((runtime.upstreams ?? []).map((u) => [u.serverId, u]));
  const featureDisabled = state.overview?.features?.gatewayEnabled === false || gw.featureEnabled === false;
  const configBusy = Boolean(state.gatewayConfigBusy);
  const isLive = Boolean(!featureDisabled && gw.enabled && runtime.listening);
  const hasListenError = Boolean(!featureDisabled && gw.enabled && runtime.listenError);
  const runtimeMode = gw.runtimeMode === "daemon" ? "daemon" : "builtin";
  const routingMode = gw.routingMode === "unified" ? "unified" : gw.routingMode === "code" ? "code" : "per-server";
  const unifiedLazyLoad = Boolean(gw.unifiedLazyLoad);
  const perServerCodeMode = Boolean(gw.perServerCodeMode);
  const perServerDescBudgetChars = Number(gw.perServerDescBudgetChars ?? 4000) || 4000;
  const codeModeCoexist = Boolean(gw.codeModeCoexist);
  const codeModeTimeoutSec = Number(gw.codeModeTimeoutSec ?? 30) || 30;
  const codeModeReadOnly = Boolean(gw.codeModeReadOnly);
  const outputMaxChars = Number(gw.outputMaxChars ?? 0) || 0;
  const daemonOffline = Boolean(!featureDisabled && gw.enabled && runtimeMode === "daemon" && !isLive && !hasListenError);
  const activeRuntimeKind = runtime.activeRuntime || (isLive ? runtimeMode : runtimeMode);
  const port = runtime.port || gw.port || 18766;
  const unifiedUrl = runtime.url || `http://127.0.0.1:${port}/mcp`;
  const codeUrl = runtime.codeUrl || `http://127.0.0.1:${port}/mcp/code`;

  const dataDir = state.overview?.dataDir || "";
  const daemonScript = gw.daemonScript ?? {
    path: gw.daemonScriptPath || "scripts/gateway-daemon.mjs",
    source: gw.daemonScriptPath ? "custom" : "fallback",
    exists: false,
  };
  const launchCmd =
    gw.launchCommand ||
    buildDaemonLaunchCommand(daemonScript.path, dataDir, state.overview?.platform);

  const hostableServers = (state.overview?.servers ?? []).filter((s) => isGatewayHostableServer(s, gw));
  const hostedSet = new Set(gw.hostedServerIds ?? []);
  const hostedTotalCount = hostableServers.filter((s) => hostedSet.has(s.id)).length;
  const hostedStdioTotalCount = hostableServers.filter((s) => hostedSet.has(s.id) && s.transport?.type === "stdio").length;
  const hostedRemoteTotalCount = hostableServers.filter((s) => hostedSet.has(s.id) && s.transport?.type !== "stdio").length;
  const effectiveHostedCount = gw.enabled ? hostedTotalCount : 0;
  const effectiveHostedStdioCount = gw.enabled ? hostedStdioTotalCount : 0;
  const effectiveHostedRemoteCount = gw.enabled ? hostedRemoteTotalCount : 0;
  const applyErrors = gw.connectionErrors || state.gatewayApply?.results?.filter((entry) => entry.status === "error") || [];
  const gatewayConflicts = (state.overview?.diffs || []).filter((diff) => diff.gatewayConflict);
  const probingIds = state.gatewayProbingIds || new Set();
  const activeFilter = state.gatewayFilter === "sleeping" ? "ready" : (state.gatewayFilter || "all");

  function openDrawer() {
    state.gatewayToolsServerId = null;
    state.gatewayToolsQuery = "";
    state.gatewayToolsComposing = false;
    state.gatewayConfigOpen = true;
    state.gatewayConfirmRotate = false;
    state.gatewayConfirmResetStats = false;
    state.gatewayShowScriptInput = false;
    state.gatewayScriptComposing = false;
    state.gatewayDrawerDraft = {
      runtimeMode,
      routingMode,
      unifiedLazyLoad,
      perServerCodeMode,
      perServerDescBudgetChars,
      codeModeCoexist,
      codeModeTimeoutSec,
      codeModeReadOnly,
      outputMaxChars,
      port: String(gw.port ?? 18766),
      idleSleepSeconds: Number(gw.idleSleepSeconds ?? 900),
      daemonScriptPath: String(gw.daemonScriptPath || ""),
    };
    render();
  }

  function closeDrawer() {
    if (state.gatewayConfigBusy || state.gatewayBusy) return;
    if (state.openDropdownId === "gateway-desc-budget") state.openDropdownId = null;
    state.gatewayConfigOpen = false;
    state.gatewayConfirmRotate = false;
    state.gatewayConfirmResetStats = false;
    state.gatewayShowScriptInput = false;
    state.gatewayScriptComposing = false;
    state.gatewayDrawerDraft = null;
    render();
  }

  function openToolsDrawer(serverId) {
    state.gatewayConfigOpen = false;
    state.gatewayConfirmRotate = false;
    state.gatewayConfirmResetStats = false;
    state.gatewayScriptComposing = false;
    state.gatewayDrawerDraft = null;
    state.gatewayToolsServerId = serverId;
    state.gatewayToolsQuery = "";
    state.gatewayToolsComposing = false;
    render();
  }

  function closeToolsDrawer() {
    state.gatewayToolsServerId = null;
    state.gatewayToolsQuery = "";
    state.gatewayToolsComposing = false;
    render();
  }

  function patchGateway(patch, { closeDrawerOnSuccess = false } = {}) {
    if (featureDisabled) return Promise.resolve(false);
    const seq = (state._gwSeq = (state._gwSeq || 0) + 1);
    state.gatewayConfigBusy = true;
    const prevQueue = state._gwQueue || Promise.resolve();
    const run = prevQueue
      .catch(() => {})
      .then(async () => {
        let succeeded = false;
        try {
          const nextOverview = await api.backend.invoke("gateway/set-config", { ...patch, applyImmediately: true });
          if (state._gwSeq === seq) {
            acceptOverview(state, nextOverview);
            state.gatewayApply = nextOverview.gatewayApply || null;
            succeeded = true;
            if (closeDrawerOnSuccess) {
              state.gatewayConfigOpen = false;
              state.gatewayConfirmRotate = false;
              state.gatewayConfirmResetStats = false;
              state.gatewayShowScriptInput = false;
              state.gatewayScriptComposing = false;
              state.gatewayDrawerDraft = null;
            }
            showToast(
              t(nextOverview.gatewayApply?.errorCount ? "gatewayAutoApplyPartial" : "gatewayAutoApplied"),
              Boolean(nextOverview.gatewayApply?.errorCount),
            );
          }
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), true);
          if (state._gwSeq === seq) {
            await refreshOverview?.(true).catch(() => {});
          }
        } finally {
          if (state._gwSeq === seq) {
            state.gatewayConfigBusy = false;
            render();
          }
        }
        return succeeded;
      });
    state._gwQueue = run;
    render();
    return run;
  }

  async function refreshRuntime() {
    if (state.gatewayBusy || state.gatewayConfigBusy) return;
    state.gatewayBusy = true;
    const overview = state.overview;
    render();
    try {
      const nextRuntime = await api.backend.invoke("gateway/runtime", { includeMemory: true });
      if (overview === state.overview && !state.gatewayConfigBusy && !state.gatewayBusyIds?.size) state.gatewayRuntime = nextRuntime;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusy = false;
      render();
    }
  }

  async function resetStats() {
    if (state.gatewayConfigBusy || state.gatewayBusy) return;
    state.gatewayConfirmResetStats = false;
    state.gatewayBusy = true;
    render();
    try {
      const res = await api.backend.invoke("gateway/reset-stats");
      if (res?.overview) acceptOverview(state, res.overview);
      showToast(t("gatewayToastStatsReset"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusy = false;
      render();
    }
  }

  async function sleepAll() {
    if (state.gatewayConfigBusy || state.gatewayBusy || state.gatewayBusyIds?.size) return;
    state.gatewayBusy = true;
    render();
    try {
      const res = await api.backend.invoke("gateway/sleep-all");
      if (res?.overview) acceptOverview(state, res.overview);
      showToast(t("gatewayToastSleptAll"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusy = false;
      render();
    }
  }

  async function resetStats() {
    if (state.gatewayConfigBusy || state.gatewayBusy) return;
    state.gatewayConfirmResetStats = false;
    state.gatewayBusy = true;
    render();
    try {
      const res = await api.backend.invoke("gateway/reset-stats");
      if (res?.overview) acceptOverview(state, res.overview);
      showToast(t("gatewayToastStatsReset"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusy = false;
      render();
    }
  }

  async function sleepOne(server) {
    if (state.gatewayConfigBusy || state.gatewayBusyIds?.has(server.id)) return;
    state.gatewayBusyIds ??= new Set();
    state.gatewayBusyIds.add(server.id);
    render();
    try {
      const res = await api.backend.invoke("gateway/sleep", { id: server.id });
      if (res?.overview) acceptOverview(state, res.overview);
      showToast(t("gatewayToastSleptOne", { name: server.name }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusyIds.delete(server.id);
      render();
    }
  }

  async function probeOne(server) {
    if (state.gatewayConfigBusy || state.gatewayBusy || state.gatewayBusyIds?.has(server.id)) return;
    state.gatewayBusyIds ??= new Set();
    state.gatewayProbingIds ??= new Set();
    state.gatewayBusyIds.add(server.id);
    state.gatewayProbingIds.add(server.id);
    render();
    try {
      const res = await api.backend.invoke("gateway/probe-upstream", {
        id: server.id,
        force: true,
        sleepAfterProbe: true,
      });
      if (res?.ok === false) {
        throw new Error(res.error || t("statusFailed"));
      }
      if (res?.overview) acceptOverview(state, res.overview);
      showToast(t("gatewayToastProbed", { name: server.name, count: res?.toolCount ?? 0 }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusyIds.delete(server.id);
      state.gatewayProbingIds.delete(server.id);
      render();
    }
  }

  async function rotateToken() {
    if (state.gatewayConfigBusy || state.gatewayBusy) return;
    state.gatewayConfirmRotate = false;
    state.gatewayBusy = true;
    render();
    try {
      const nextOverview = await api.backend.invoke("gateway/rotate-token", { applyImmediately: true });
      acceptOverview(state, nextOverview);
      state.gatewayApply = nextOverview.gatewayApply || null;
      state.gatewayTokenVisible = false;
      showToast(
        t(nextOverview.gatewayApply?.errorCount ? "gatewayAutoApplyPartial" : "gatewayToastTokenRotated"),
        Boolean(nextOverview.gatewayApply?.errorCount),
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusy = false;
      render();
    }
  }

  async function resetStats() {
    if (state.gatewayConfigBusy || state.gatewayBusy) return;
    state.gatewayConfirmResetStats = false;
    state.gatewayBusy = true;
    render();
    try {
      const res = await api.backend.invoke("gateway/reset-stats");
      if (res?.overview) acceptOverview(state, res.overview);
      showToast(t("gatewayToastStatsReset"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusy = false;
      render();
    }
  }

  async function copyText(value, copiedId = null) {
    try {
      await navigator.clipboard.writeText(value);
      if (api.signal?.aborted || state._gwDisposed) return;
      showToast(t("btnCopied"));
      if (copiedId) {
        if (state._gwCopiedTimer) clearTimeout(state._gwCopiedTimer);
        state.gatewayCopiedId = copiedId;
        render();
        state._gwCopiedTimer = setTimeout(() => {
          state._gwCopiedTimer = null;
          if (state.gatewayCopiedId === copiedId) {
            state.gatewayCopiedId = null;
            render();
          }
        }, 1800);
      }
    } catch {
      showToast(t("gatewayCopyFailed"), true);
    }
  }

  // Classify each hostable service (stdio + HTTP/SSE) once so telemetry, filter counts, and table rows stay consistent
  const classifiedRows = hostableServers.map((s) => {
    const transportType = s.transport?.type || "stdio";
    const isRemote = transportType === "http" || transportType === "sse";
    const hosted = hostedSet.has(s.id);
    const rt = runtimeById.get(s.id);
    const busy = Boolean(state.gatewayBusyIds?.has(s.id));
    const probing = Boolean(probingIds.has(s.id));
    const rawStatus = rt?.status || (isRemote ? "ready" : "sleeping");
    const activeHosted = Boolean(hosted && gw.enabled && isLive && s.enabled);

    let bucket = "direct";
    let statusClass = "st-direct";
    let statusLabel = t("gatewayStateDirectShort");
    if (!s.enabled) {
      bucket = "direct";
      statusClass = "st-direct";
      statusLabel = t("gatewayServiceDisabled");
    } else if (!hosted || !gw.enabled) {
      bucket = "direct";
      statusClass = "st-direct";
      statusLabel = t("gatewayStateDirectShort");
    } else if (!isLive) {
      bucket = hasListenError ? "error" : "direct";
      statusClass = hasListenError ? "st-danger" : "st-direct";
      statusLabel = t(hasListenError ? "gatewayStateError" : "gatewayStateDirectShort");
    } else if (probing || (!isRemote && rawStatus === "starting")) {
      bucket = "running";
      statusClass = "st-probing";
      statusLabel = t("gatewayStateConnecting");
    } else if (rawStatus === "error") {
      bucket = "error";
      statusClass = "st-danger";
      statusLabel = t("gatewayStateError");
    } else if (!isRemote && rawStatus === "running") {
      bucket = "running";
      statusClass = "st-running";
      statusLabel = t("gatewayStateRunning");
    } else {
      bucket = "ready";
      statusClass = "st-ready";
      statusLabel = t("gatewayStateReady");
    }

    return {
      server: s,
      transportType,
      isRemote,
      hosted,
      activeHosted,
      rt,
      busy,
      probing,
      rawStatus,
      bucket,
      statusClass,
      statusLabel,
    };
  });

  const liveStdioCount = classifiedRows.filter((r) => !r.isRemote && r.bucket === "running").length;
  const totalSleepingStdioCount = classifiedRows.filter((r) => !r.isRemote && r.bucket === "ready").length;
  const probingCount = classifiedRows.filter((r) => r.probing).length;
  const runningOnlyCount = classifiedRows.filter((r) => !r.isRemote && r.activeHosted && !r.probing && r.rawStatus === "running").length;

  const activeProtocol = state.gatewayProtocolFilter || "all";
  const searchQuery = String(state.gatewaySearch || "");
  const searchNeedle = searchQuery.trim().toLowerCase();
  const baseFilteredRows = classifiedRows.filter((r) => {
    if (activeProtocol !== "all" && r.transportType !== activeProtocol) return false;
    if (searchNeedle) {
      const slug = r.rt?.slug || r.server.gatewaySlug || r.server.name;
      const haystack = `${r.server.name} ${r.server.alias || ""} ${slug} ${r.transportType}`.toLowerCase();
      if (!haystack.includes(searchNeedle)) return false;
    }
    return true;
  });

  const liveFilterCount = baseFilteredRows.filter((r) => r.bucket === "running").length;
  const readyFilterCount = baseFilteredRows.filter((r) => r.bucket === "ready").length;
  const errorFilterCount = baseFilteredRows.filter((r) => r.bucket === "error").length;
  // Unhosted means no effective hosting, not merely an offline/error runtime.
  const unhostedRows = baseFilteredRows.filter((r) => !r.hosted || !gw.enabled || !r.server.enabled);
  const filteredRows =
    activeFilter === "running"
      ? baseFilteredRows.filter((r) => r.bucket === "running")
      : activeFilter === "ready"
        ? baseFilteredRows.filter((r) => r.bucket === "ready")
        : activeFilter === "error"
          ? baseFilteredRows.filter((r) => r.bucket === "error")
          : activeFilter === "unhosted"
            ? unhostedRows
            : baseFilteredRows;

  // =========================================================================
  // ZONE 1: Compact Hero + 4-Column Telemetry Strip
  // =========================================================================
  const heroTitle = featureDisabled
    ? t("gatewayStatusDisabledBySetting")
    : hasListenError
      ? t("gatewayStatusError", { error: runtime.listenError })
      : daemonOffline
        ? t("gatewayStatusDaemonOffline", { port })
        : isLive
          ? t("gatewayStatusOn", { port })
          : t("gatewayStatusOff");

  const heroIconTone = isLive
    ? "is-live"
    : hasListenError
      ? "is-danger"
      : daemonOffline
        ? "is-warn"
        : "is-off";

  const heroStatusClass = configBusy
    ? "st-probing"
    : isLive
      ? "st-running"
      : hasListenError
        ? "st-danger"
        : daemonOffline
          ? "st-warn"
          : "st-sleeping";

  const heroStatusText = t(
    configBusy
      ? "gatewayApplying"
      : isLive
        ? "gatewayReady"
        : hasListenError
          ? "gatewayStateError"
          : gw.enabled
            ? "gatewayWaiting"
            : "gatewayInactive",
  );

  const heroAlertText = featureDisabled
    ? t("gatewayDisabledBySettingDesc")
    : daemonOffline
      ? t("gatewayDaemonOfflineDesc")
      : hasListenError
        ? heroTitle
        : "";

  const activeProcessCount = isLive ? Math.max(runtime.activeProcesses ?? 0, liveStdioCount) : 0;
  const telemetryStdioHostedCount = isLive ? (runtime.hostedStdioCount ?? effectiveHostedStdioCount) : effectiveHostedStdioCount;

  // Metric 1: Mode & Endpoint
  const modeDisplayName = t(
    routingMode === "code"
      ? "gatewayModeCodeTitle"
      : routingMode === "unified"
        ? "gatewayModeUnifiedTitle"
        : perServerCodeMode
          ? "gatewayModePerServerCodeTitle"
          : "gatewayModePerServerTitle",
  );
  const endpointShortDisplay =
    routingMode === "code"
      ? `127.0.0.1:${port}/mcp/code`
      : routingMode === "unified"
        ? `127.0.0.1:${port}/mcp`
        : `127.0.0.1:${port}/mcp/*`;
  const addrCopyValue = routingMode === "code" ? codeUrl : routingMode === "unified" ? unifiedUrl : `http://127.0.0.1:${port}`;
  const addrCopied = state.gatewayCopiedId === "__addr__";

  // Metric 2: Saved Tokens (Layer 1 Code Mode filter + Layer 2 output compression; persisted across restarts)
  const statsPeriod =
    state.gatewayStatsPeriod === "7d" || state.gatewayStatsPeriod === "all"
      ? state.gatewayStatsPeriod
      : "30d";
  const persistedStats = runtime.stats && typeof runtime.stats === "object" ? runtime.stats : null;
  const activeStatsBucket = persistedStats
    ? (statsPeriod === "7d"
        ? persistedStats.last7d
        : statsPeriod === "all"
          ? persistedStats.all
          : persistedStats.last30d)
    : null;
  const charsToTokens = (chars) => {
    const n = Number(chars) || 0;
    return n > 0 ? Math.max(1, Math.round(n / 4)) : 0;
  };
  const formatBucketTokensText = (bucket) => {
    const totalChars = (Number(bucket?.codeSavedChars) || 0) + (Number(bucket?.savedChars) || 0);
    const tokens = charsToTokens(totalChars);
    return tokens > 0 ? `~${formatCompactChars(tokens)}` : "0";
  };

  const codeUpstreamChars = activeStatsBucket
    ? (Number(activeStatsBucket.upstreamChars ?? 0) || 0)
    : (Number(runtime.upstreamCharsTotal ?? 0) || 0);
  const codeSavedChars = activeStatsBucket
    ? (Number(activeStatsBucket.codeSavedChars ?? 0) || 0)
    : (Number(runtime.codeSavedCharsTotal ?? 0) || 0);
  const compressedSavedChars = activeStatsBucket
    ? (Number(activeStatsBucket.savedChars ?? 0) || 0)
    : (Number(runtime.savedCharsTotal ?? 0) || 0);
  const totalSavedChars = codeSavedChars + compressedSavedChars;
  const codeSavedTokens = charsToTokens(codeSavedChars);
  const compressedSavedTokens = charsToTokens(compressedSavedChars);
  const totalSavedTokens = charsToTokens(totalSavedChars);
  const codeSavedPct = codeUpstreamChars > 0 ? Math.min(100, Math.round((codeSavedChars / codeUpstreamChars) * 100)) : 0;
  const savedNumText = totalSavedTokens > 0 ? `~${formatCompactChars(totalSavedTokens)}` : "0";
  const savedTooltipText = persistedStats
    ? [
        t("gatewayMetricSavedTooltip"),
        "",
        t("gatewayStatsTooltipToday", {
          tokens: formatBucketTokensText(persistedStats.today),
          calls: formatThousands(persistedStats.today?.callCount ?? 0),
        }),
        t("gatewayStatsTooltip7d", {
          tokens: formatBucketTokensText(persistedStats.last7d),
          calls: formatThousands(persistedStats.last7d?.callCount ?? 0),
        }),
        t("gatewayStatsTooltip30d", {
          tokens: formatBucketTokensText(persistedStats.last30d),
          calls: formatThousands(persistedStats.last30d?.callCount ?? 0),
        }),
        persistedStats.since
          ? t("gatewayStatsTooltipAllSince", {
              tokens: formatBucketTokensText(persistedStats.all),
              calls: formatThousands(persistedStats.all?.callCount ?? 0),
              since: persistedStats.since,
            })
          : t("gatewayStatsTooltipAll", {
              tokens: formatBucketTokensText(persistedStats.all),
              calls: formatThousands(persistedStats.all?.callCount ?? 0),
            }),
      ].join("\n")
    : t("gatewayMetricSavedTooltip");
  let savedSubText;
  const showCompressHintLink = totalSavedTokens === 0 && (Number(gw.outputMaxChars) || 0) === 0;
  if (codeSavedTokens > 0 && compressedSavedTokens > 0) {
    savedSubText = t("gatewayMetricSavedSplit", {
      code: formatCompactChars(codeSavedTokens),
      compress: formatCompactChars(compressedSavedTokens),
    });
  } else if (codeSavedTokens > 0) {
    savedSubText = t("gatewayMetricSavedCode", {
      chars: formatCompactChars(codeSavedChars),
      pct: codeSavedPct,
    });
  } else if (compressedSavedChars > 0) {
    savedSubText = t("gatewayMetricSavedSub", {
      chars: formatCompactChars(compressedSavedChars),
      tokens: formatCompactChars(compressedSavedTokens),
    });
  } else if ((Number(gw.outputMaxChars) || 0) > 0) {
    savedSubText = t("gatewayMetricCompressOn", {
      limit: `${Math.round(Number(gw.outputMaxChars) / 1000)}K`,
    });
  } else {
    savedSubText = t("gatewayMetricCompressOff");
  }

  // Metric 3: Connected AIs & Call Activity
  const managedTargets = (state.overview?.targets ?? []).filter((tg) => tg.enabled);
  const hostedActiveServers = hostableServers.filter((s) => hostedSet.has(s.id) && s.enabled);
  const connectedAiCount =
    gw.enabled && hostedActiveServers.length > 0
      ? managedTargets.filter((tg) =>
          hostedActiveServers.some((s) => s.targetStatuses?.[tg.id] === "synced" || (s.targets ?? []).includes(tg.id)),
        ).length
      : 0;
  const totalCallCount = activeStatsBucket
    ? (Number(activeStatsBucket.callCount) || 0)
    : (runtime.upstreams ?? []).reduce((sum, u) => sum + (Number(u?.callCount) || 0), 0);
  const totalCachedTools = hostableServers.reduce((sum, s) => {
    if (!hostedSet.has(s.id) || !s.enabled) return sum;
    const count = runtimeById.get(s.id)?.cachedToolCount;
    return sum + (typeof count === "number" && count > 0 ? count : 0);
  }, 0);
  const reuseMainText = t("gatewayMetricReuseVal", { count: connectedAiCount });
  const reusePeriodLabel = statsPeriod === "7d" ? t("gatewayStatsPeriod7dLong") : t("gatewayStatsPeriod30dLong");
  const reuseSubText = statsPeriod === "all" || !persistedStats
    ? (totalCachedTools > 0
        ? t("gatewayMetricReuseSubTools", { calls: totalCallCount, tools: totalCachedTools })
        : t("gatewayMetricReuseSub", { calls: totalCallCount }))
    : (totalCachedTools > 0
        ? t("gatewayMetricReuseSubToolsPeriod", { period: reusePeriodLabel, calls: totalCallCount, tools: totalCachedTools })
        : t("gatewayMetricReuseSubPeriod", { period: reusePeriodLabel, calls: totalCallCount }));

  // Metric 4: Processes, Memory & Policy
  const memText = formatMb(isLive ? (runtime.upstreamsMemoryBytes ?? 0) : 0);
  const resourceMainText = t("gatewayMetricResourceVal", {
    active: activeProcessCount,
    total: telemetryStdioHostedCount,
    mem: memText,
  });
  const policyText = `${t(activeRuntimeKind === "daemon" ? "gatewayPolicyDaemonShort" : "gatewayPolicyBuiltinShort")} · ${formatPolicySleepShort(gw.idleSleepSeconds ?? 900, t)}`;

  const heroCard = el("section", { className: "mh-as-card mh-gw-hero-card" }, [
    el("div", { className: "mh-gw-hero-top" }, [
      el("div", { className: "mh-gw-hero-left", "aria-live": "polite" }, [
        el("span", { className: `mh-gw-hero-icon ${heroIconTone}`, "aria-hidden": "true" }, [
          icon("server", 20),
        ]),
        el("div", { className: "mh-gw-hero-copy" }, [
          el("div", { className: "mh-gw-hero-title-row" }, [
            el("h3", { className: "mh-gw-hero-title", text: t("gatewayTitle") }),
            el("span", { className: `mh-gw-status-pill ${heroStatusClass}`, title: heroTitle }, [
              el("span", { className: "mh-gw-dot", "aria-hidden": "true" }),
              el("span", { className: "mh-gw-status-label", text: heroStatusText }),
            ]),
          ]),
          el("p", { className: "mh-gw-hero-desc", text: t("gatewayHeroDesc") }),
          heroAlertText
            ? el("p", {
                className: `mh-gw-hero-alert ${hasListenError ? "is-danger" : "is-warn"}`,
                text: heroAlertText,
              })
            : null,
        ]),
      ]),
      el("div", { className: "mh-gw-hero-controls" }, [
        el(
          "button",
          {
            type: "button",
            className: "mh-gw-btn mh-gw-btn-secondary mh-gw-btn-md",
            title: t("gatewaySleepAllTip"),
            disabled: !isLive || configBusy || state.gatewayBusy || Boolean(state.gatewayBusyIds?.size) || (runtime.activeProcesses ?? 0) === 0,
            onClick: () => void sleepAll(),
          },
          [icon("moon", 13), el("span", { text: t("gatewaySleepAll") })],
        ),
        el(
          "button",
          {
            type: "button",
            className: "mh-gw-btn mh-gw-btn-subtle-blue mh-gw-btn-md mh-gw-open-config-btn",
            "aria-expanded": String(Boolean(state.gatewayConfigOpen)),
            "aria-controls": "mh-gw-config-drawer",
            onClick: openDrawer,
          },
          [icon("sliders", 14), el("span", { text: t("gatewayConfigBtn") })],
        ),
        el("span", { className: "mh-gw-v-sep", "aria-hidden": "true" }),
        el("div", { className: "mh-gw-master-toggle" }, [
          el("span", { className: "mh-gw-master-label", text: t("gatewayEnable") }),
          el(
            "button",
            {
              type: "button",
              className: `mh-toggle-btn ${gw.enabled && !featureDisabled ? "is-on" : ""}`,
              role: "switch",
              disabled: featureDisabled || configBusy,
              "aria-checked": String(Boolean(gw.enabled && !featureDisabled)),
              "aria-label": t("gatewayEnable"),
              onClick: () => void patchGateway({ enabled: !gw.enabled }),
            },
            [el("span", { className: "mh-toggle-thumb" })],
          ),
        ]),
      ]),
    ]),
    el("div", { className: "mh-gw-telemetry" }, [
      el("div", { className: "mh-gw-metric" }, [
        el("div", { className: "mh-gw-metric-left" }, [
          el("span", { className: "mh-gw-metric-label" }, [
            icon("radio", 14),
            el("span", { text: t("gatewayMetricModeLabel") }),
          ]),
          el("span", { className: "mh-gw-metric-val", text: modeDisplayName }),
          el("span", { className: "mh-gw-metric-sub is-mono", title: addrCopyValue, text: endpointShortDisplay }),
        ]),
        el(
          "button",
          {
            type: "button",
            className: `mh-gw-icon-btn ${addrCopied ? "is-copied" : ""}`,
            title: addrCopied ? t("gatewayCopiedShort") : t("gatewayCopyAddrTip"),
            "aria-label": t("gatewayCopyAddrTip"),
            onClick: () => void copyText(addrCopyValue, "__addr__"),
          },
          [icon(addrCopied ? "check" : "copy", 12)],
        ),
      ]),
      el("div", { className: "mh-gw-metric mh-gw-metric-saved" }, [
        el("div", { className: "mh-gw-metric-left" }, [
          el("div", { className: "mh-gw-metric-head" }, [
            el("span", { className: "mh-gw-metric-label" }, [
              icon("gauge", 14),
              el("span", { text: t("gatewayMetricSavedLabel") }),
              renderGatewayHelpTip(t("gatewayMetricSavedLabel"), savedTooltipText, "left"),
            ]),
            el(
              "div",
              { className: "mh-gw-period-tabs", role: "group", "aria-label": t("gatewayStatsPeriodAria") },
              [
                ["7d", t("gatewayStatsPeriod7d")],
                ["30d", t("gatewayStatsPeriod30d")],
                ["all", t("gatewayStatsPeriodAll")],
              ].map(([periodId, periodLabel]) =>
                el(
                  "button",
                  {
                    type: "button",
                    className: `mh-gw-period-btn ${statsPeriod === periodId ? "is-active" : ""}`,
                    "aria-pressed": String(statsPeriod === periodId),
                    "data-keep-focus": `gateway-stats-period-${periodId}`,
                    onClick: () => {
                      if (statsPeriod === periodId) return;
                      state.gatewayStatsPeriod = periodId;
                      render();
                    },
                  },
                  [el("span", { text: periodLabel })],
                ),
              ),
            ),
          ]),
          el("span", { className: "mh-gw-metric-val-inline" }, [
            el("span", {
              className: `mh-gw-metric-val ${totalSavedTokens > 0 ? "is-accent-ok" : "is-zero"}`,
              text: savedNumText,
            }),
            el("span", { className: "mh-gw-metric-unit", text: "tokens" }),
          ]),
          showCompressHintLink
            ? el(
                "button",
                {
                  type: "button",
                  className: "mh-gw-metric-sub is-warn-link",
                  title: savedSubText,
                  onClick: openDrawer,
                },
                [el("span", { text: savedSubText })],
              )
            : el("span", { className: "mh-gw-metric-sub", title: savedSubText, text: savedSubText }),
        ]),
      ]),
      el("div", { className: "mh-gw-metric" }, [
        el("div", { className: "mh-gw-metric-left" }, [
          el("span", { className: "mh-gw-metric-label" }, [
            icon("server", 14),
            el("span", { text: t("gatewayMetricReuseLabel") }),
          ]),
          el("span", { className: "mh-gw-metric-val", text: reuseMainText }),
          el("span", { className: "mh-gw-metric-sub", title: reuseSubText, text: reuseSubText }),
        ]),
      ]),
      el("div", { className: "mh-gw-metric" }, [
        el("div", { className: "mh-gw-metric-left" }, [
          el("span", { className: "mh-gw-metric-label" }, [
            icon("cpu", 14),
            el("span", { text: t("gatewayMetricResourceLabel") }),
          ]),
          el("span", { className: "mh-gw-metric-val", text: resourceMainText }),
          el("span", { className: "mh-gw-metric-sub", title: policyText, text: policyText }),
        ]),
      ]),
    ]),
  ]);

  // =========================================================================
  // Conflict & Partial-Apply Callouts (only when present)
  // =========================================================================
  const conflictBanner = gatewayConflicts.length
    ? el("div", { className: "mh-gw-callout", role: "status" }, [
        el("div", { className: "mh-gw-callout-copy" }, [
          icon("alertTriangle", 15),
          el("span", {
            text: t("gatewayEndpointConflict", {
              targets: gatewayConflicts.map((diff) => diff.targetName).join(", "),
            }),
          }),
        ]),
      ])
    : null;

  const applyBanner = applyErrors.length > 0
    ? el("div", { className: "mh-gw-callout is-info" }, [
        el("div", { className: "mh-gw-callout-copy" }, [
          icon("info", 15),
          el("span", {
            text:
              t("gatewayAutoApplyPartial") +
              " " +
              applyErrors.map((entry) => `${entry.targetName}: ${entry.error}`).join("; "),
          }),
        ]),
        el(
          "button",
          {
            type: "button",
            className: "mh-gw-btn mh-gw-btn-outline mh-gw-btn-sm",
            disabled: state.syncing || configBusy,
            onClick: () => void patchGateway({}),
          },
          [el("span", { text: t("gatewayRetry") })],
        ),
      ])
    : null;

  // =========================================================================
  // ZONE 2: Focused Hosted stdio Services Table
  // =========================================================================
  if (!(state.gatewaySelectedIds instanceof Set)) {
    state.gatewaySelectedIds = new Set();
  }
  const hostableIdSet = new Set(hostableServers.map((s) => s.id));
  for (const id of [...state.gatewaySelectedIds]) {
    if (!hostableIdSet.has(id)) state.gatewaySelectedIds.delete(id);
  }

  const toggleHosted = (serverId) => {
    const next = new Set(gw.enabled ? hostedSet : []);
    if (gw.enabled && next.has(serverId)) next.delete(serverId);
    else next.add(serverId);
    void patchGateway({ enabled: true, hostedServerIds: [...next] });
  };

  const selectedServers = hostableServers.filter((s) => state.gatewaySelectedIds.has(s.id));
  const hasSelection = selectedServers.length > 0;
  const visibleRowIds = filteredRows.map((r) => r.server.id);
  const visibleSelectedCount = visibleRowIds.filter((id) => state.gatewaySelectedIds.has(id)).length;
  const allVisibleSelected = visibleRowIds.length > 0 && visibleSelectedCount === visibleRowIds.length;
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected;
  const toggleSelectAllVisible = (checked) => {
    for (const id of visibleRowIds) {
      if (checked) state.gatewaySelectedIds.add(id);
      else state.gatewaySelectedIds.delete(id);
    }
    render();
  };
  const toggleSelectRow = (serverId, checked) => {
    if (checked) state.gatewaySelectedIds.add(serverId);
    else state.gatewaySelectedIds.delete(serverId);
    render();
  };

  const hasRowFilter = activeProtocol !== "all" || Boolean(searchNeedle) || activeFilter !== "all";
  const batchScopeServers = hasSelection
    ? selectedServers
    : hasRowFilter
      ? filteredRows.map((r) => r.server)
      : hostableServers;
  const batchHostedCount = batchScopeServers.filter((s) => hostedSet.has(s.id)).length;
  const selectAllHostable = () => {
    const next = new Set(gw.enabled ? hostedSet : []);
    for (const s of batchScopeServers) next.add(s.id);
    if (hasSelection) state.gatewaySelectedIds.clear();
    void patchGateway({ enabled: true, hostedServerIds: [...next] });
  };
  const clearAllHostable = () => {
    const scopeIds = new Set(batchScopeServers.map((s) => s.id));
    const next = [...hostedSet].filter((id) => !scopeIds.has(id));
    if (hasSelection) state.gatewaySelectedIds.clear();
    void patchGateway({ hostedServerIds: next });
  };

  const filterDefs = [
    ["all", t("gatewayFilterAll"), baseFilteredRows.length],
    ["running", t("gatewayFilterRunning"), liveFilterCount],
    ["ready", t("gatewayFilterReady"), readyFilterCount],
    ...(errorFilterCount > 0 || activeFilter === "error" ? [["error", t("gatewayFilterError"), errorFilterCount]] : []),
    ["unhosted", t("gatewayFilterUnhosted"), unhostedRows.length],
  ];

  const protocolLabels = { all: t("filterType"), stdio: "stdio", http: "HTTP", sse: "SSE" };

  const tableRowsEl =
    hostableServers.length === 0
      ? el("div", { className: "mh-gw-empty", text: t("gatewayNoStdioServers") })
      : filteredRows.length === 0
        ? el("div", { className: "mh-gw-empty mh-gw-empty-filter" }, [
            el("span", { text: t("gatewayFilterEmpty") }),
            el(
              "button",
              {
                type: "button",
                className: "mh-gw-link-btn",
                onClick: () => {
                  state.gatewayFilter = "all";
                  state.gatewayProtocolFilter = "all";
                  state.gatewaySearch = "";
                  state.gatewaySearchComposing = false;
                  render();
                },
              },
              [el("span", { text: t("gatewayFilterReset") })],
            ),
          ])
        : el(
            "div",
            { className: "mh-gw-list" },
            filteredRows.map((row) => {
              const { server: s, transportType, isRemote, hosted, activeHosted, rt, busy, probing, rawStatus, statusClass, statusLabel } = row;
              const isRunning = rawStatus === "running";
              const isError = rawStatus === "error";
              const slug = rt?.slug || s.gatewaySlug || s.name;
              const isCopied = state.gatewayCopiedId === s.id;
              const endpointLabel = `/mcp/${slug}`;
              const endpointCopyUrl = `http://127.0.0.1:${port}/mcp/${encodeURIComponent(slug)}`;
              const sourcePreview = formatTransportPreview(s.transport);

              // Single-line resource & policy summary (strategy text first · numeric stat second)
              let memLabel = isRemote ? t("gatewayMemRemoteDirectSub") : t("gatewayMemDirectSub");
              let memStat = "";
              let memLive = false;
              if (!s.enabled) {
                memLabel = "—";
                memStat = "";
              } else if (!hosted || !gw.enabled) {
                memLabel = isRemote ? t("gatewayMemRemoteDirectSub") : t("gatewayMemDirectSub");
                memStat = "";
              } else if (!isLive) {
                memLabel = t(daemonOffline ? "gatewayDaemonWaitNote" : "gatewayWaiting");
                memStat = "";
              } else if (probing) {
                memLabel = t("gatewayMemProbingSub");
                memStat = !isRemote && (rt?.memoryBytes ?? 0) > 0 ? formatMb(rt.memoryBytes) : "";
                memLive = !isRemote && (rt?.memoryBytes ?? 0) > 0;
              } else if (isRemote) {
                memLabel = isError ? t("gatewayStateError") : t("gatewayMemRemoteVal");
                memStat = isError ? "" : t("gatewayMemRemoteSub");
              } else if (isRunning) {
                memLabel = formatIdleCountdownFull(rt?.idleRemainingSec, t) || t("gatewayMemRunningSub");
                memStat = formatMb(rt?.memoryBytes ?? 0);
                memLive = true;
              } else if (rawStatus === "starting") {
                memLabel = t("gatewayStateStarting");
                memStat = formatMb(rt?.memoryBytes ?? 0);
                memLive = true;
              } else if (isError) {
                memLabel = t("gatewayStateError");
                memStat = "0 MB";
              } else {
                memLabel = t("gatewayMemWakeOnDemand");
                memStat = "0 MB";
              }

              const isManagedByGateway = Boolean(hosted && gw.enabled && s.enabled);
              const cachedCount = typeof rt?.cachedToolCount === "number" ? rt.cachedToolCount : null;
              const toolSummary = !isManagedByGateway
                ? "—"
                : cachedCount !== null
                  ? t("toolCount", { count: cachedCount })
                  : t("gatewayToolsUncachedShort");
              const toolsTitle = !isManagedByGateway
                ? t(isRemote ? "gatewayDirectRemoteNote" : "gatewayDirectNote")
                : (rt?.callCount ?? 0) > 0
                  ? `${toolSummary} · ${t("gatewayCallsCount", { count: rt.callCount })}`
                  : toolSummary;
              const canInspectTools = Boolean(isManagedByGateway && cachedCount !== null && cachedCount > 0);

              // Route / endpoint subline
              let routeNode;
              if (activeHosted && isError && rt?.lastError) {
                routeNode = el("span", {
                  className: "mh-gw-direct-note is-error",
                  title: rt.lastError,
                  text: rt.lastError,
                });
              } else if (activeHosted && routingMode === "per-server") {
                routeNode = el(
                  "button",
                  {
                    type: "button",
                    className: `mh-gw-endpoint-chip ${isCopied ? "is-copied" : ""}`,
                    title: `${t("gatewayCopyEndpoint")}: ${endpointCopyUrl}`,
                    "aria-label": `${t("gatewayCopyEndpoint")} · ${s.name}`,
                    onClick: () => void copyText(endpointCopyUrl, s.id),
                  },
                  [
                    el("span", { className: "mh-gw-mono", text: endpointLabel }),
                    el("span", { className: "mh-gw-ep-icon", "aria-hidden": "true" }, [
                      icon(isCopied ? "check" : "copy", 12),
                    ]),
                    isCopied ? el("span", { className: "mh-gw-copied-tag", text: t("gatewayCopiedShort") }) : null,
                  ],
                );
              } else if (activeHosted) {
                const isSourceCopied = state.gatewayCopiedId === `src:${s.id}`;
                routeNode = sourcePreview
                  ? el(
                      "button",
                      {
                        type: "button",
                        className: `mh-gw-direct-note mh-copy-path-btn ${isSourceCopied ? "is-copied" : ""}`,
                        title: `${t("clickToCopyTip")}\n${sourcePreview}`,
                        "aria-label": `${t("clickToCopyTip")} · ${s.name}`,
                        onClick: () => void copyText(sourcePreview, `src:${s.id}`),
                      },
                      [
                        el("span", { className: "mh-copy-path-text", text: sourcePreview }),
                        el("span", { className: "mh-copy-path-icon", "aria-hidden": "true" }, [
                          icon(isSourceCopied ? "check" : "copy", 11),
                        ]),
                      ],
                    )
                  : el("span", {
                      className: "mh-gw-direct-note",
                      title: endpointLabel,
                      text: endpointLabel,
                    });
              } else if (!s.enabled) {
                routeNode = el("span", { className: "mh-gw-direct-note", text: t("gatewayDisabledNote") });
              } else if (!gw.enabled && hosted) {
                routeNode = el("span", { className: "mh-gw-direct-note", text: t("gatewayOfflineNote") });
              } else if (daemonOffline && hosted) {
                routeNode = el("span", { className: "mh-gw-direct-note", text: t("gatewayDaemonWaitNote") });
              } else {
                routeNode = el("span", {
                  className: "mh-gw-direct-note",
                  text: t(isRemote ? "gatewayDirectRemoteNote" : "gatewayDirectNote"),
                });
              }

              const canSleepOne = Boolean(!isRemote && activeHosted && isRunning && !probing && !busy && !configBusy);
              const canProbeOne = Boolean(activeHosted && !busy && !configBusy && !state.gatewayBusy);
              const isSelected = state.gatewaySelectedIds.has(s.id);

              return el(
                "div",
                {
                  className: `mh-gw-tr ${!hosted || !gw.enabled ? "is-direct" : ""} ${probing ? "is-probing-row" : ""} ${isSelected ? "is-selected" : ""}`,
                },
                [
                  el("div", { className: "mh-gw-td mh-gw-col-check" }, [
                    el("input", {
                      type: "checkbox",
                      "data-keep-focus": `gateway-select-${s.id}`,
                      "aria-label": `${t("gatewaySelectServer")} ${s.name}`,
                      checked: isSelected,
                      disabled: featureDisabled || configBusy,
                      onChange: (e) => toggleSelectRow(s.id, Boolean(e.target.checked)),
                    }),
                  ]),
                  el("div", { className: "mh-gw-td mh-gw-col-service" }, [
                    el("div", {
                      className: `mh-gw-avatar ${getAvatarTone(s.name, hosted, gw.enabled)}`,
                      "aria-hidden": "true",
                      text: getAvatarLetter(s.name),
                    }),
                    el("div", { className: "mh-gw-srv-meta" }, [
                      el("div", { className: "mh-gw-srv-name-row" }, [
                        el("div", {
                          className: "mh-gw-srv-name",
                          title: s.alias ? `${s.name} · ${s.alias}` : s.name,
                          text: s.alias ? `${s.name} · ${s.alias}` : s.name,
                        }),
                        el("span", {
                          className: `mh-gw-proto-tag ${isRemote ? "is-remote" : "is-stdio"}`,
                        }, [el("span", { className: "mh-gw-proto-label", text: isRemote ? transportType.toUpperCase() : "stdio" })]),
                      ]),
                      el("div", { className: "mh-gw-row-route" }, [routeNode]),
                    ]),
                  ]),
                  el("div", { className: "mh-gw-td mh-gw-col-status" }, [
                    el("span", { className: `mh-gw-status-pill ${statusClass}` }, [
                      el("span", { className: "mh-gw-dot", "aria-hidden": "true" }),
                      el("span", { className: "mh-gw-status-label", text: statusLabel }),
                    ]),
                  ]),
                  el("div", { className: "mh-gw-td mh-gw-col-mem", title: memLabel && memStat ? `${memLabel} · ${memStat}` : (memLabel || memStat) }, [
                    memLabel ? el("span", { className: "mh-gw-mem-sub", text: memLabel }) : null,
                    memLabel && memStat ? el("span", { className: "mh-gw-mem-sep", "aria-hidden": "true", text: "·" }) : null,
                    memStat ? el("span", { className: `mh-gw-mem-val ${memLive ? "is-live" : ""}`, text: memStat }) : null,
                  ]),
                  el("div", { className: "mh-gw-td mh-gw-col-tools" }, [
                    canInspectTools
                      ? el(
                          "button",
                          {
                            type: "button",
                            className: "mh-gw-tools-btn",
                            title: `${toolsTitle} · ${t("gatewayViewToolsTip")}`,
                            "aria-label": `${s.name} · ${toolSummary} · ${t("gatewayViewToolsTip")}`,
                            onClick: () => openToolsDrawer(s.id),
                          },
                          [el("span", { text: toolSummary })],
                        )
                      : el("span", {
                          className: `mh-gw-tools-text ${!isManagedByGateway || cachedCount === null ? "is-muted" : ""}`,
                          title: toolsTitle,
                          text: toolSummary,
                        }),
                  ]),
                  el("div", { className: "mh-gw-td mh-gw-col-toggle" }, [
                    el(
                      "button",
                      {
                        type: "button",
                        role: "switch",
                        className: `mh-toggle-btn mh-gw-service-toggle ${hosted && gw.enabled ? "is-on" : ""}`,
                        "aria-checked": String(Boolean(hosted && gw.enabled)),
                        disabled: featureDisabled || configBusy,
                        "aria-label": `${t("gatewayHostServer")} ${s.name}`,
                        onClick: () => toggleHosted(s.id),
                      },
                      [el("span", { className: "mh-toggle-thumb" })],
                    ),
                  ]),
                  el("div", { className: "mh-gw-td mh-gw-col-actions mh-gw-row-actions" }, [
                    el(
                      "button",
                      {
                        type: "button",
                        className: `mh-gw-btn mh-gw-btn-sm ${canSleepOne ? "mh-gw-btn-warm" : "mh-gw-btn-outline is-disabled"}`,
                        disabled: !canSleepOne,
                        title: canSleepOne ? t("gatewaySleepOne") : statusLabel,
                        onClick: () => {
                          if (canSleepOne) void sleepOne(s);
                        },
                      },
                      [icon("moon", 13), el("span", { text: t("gatewaySleepOne") })],
                    ),
                    probing
                      ? el(
                          "button",
                          {
                            type: "button",
                            className: "mh-gw-btn mh-gw-btn-loading mh-gw-btn-sm",
                            disabled: true,
                            "aria-busy": "true",
                          },
                          [
                            el("span", { className: "mh-gw-spin", "aria-hidden": "true" }, [icon("loader", 13)]),
                            el("span", { text: t("gatewayProbeTools") }),
                          ],
                        )
                      : el(
                          "button",
                          {
                            type: "button",
                            className: `mh-gw-btn mh-gw-btn-outline mh-gw-btn-sm ${!canProbeOne ? "is-disabled" : ""}`,
                            disabled: !canProbeOne,
                            title: canProbeOne ? t("gatewayProbeTools") : t("gatewayProbeDisabledTip"),
                            "aria-busy": String(busy),
                            onClick: () => void probeOne(s),
                          },
                          [icon("test", 13), el("span", { text: t("gatewayProbeTools") })],
                        ),
                  ]),
                ],
              );
            }),
          );

  const headerCheckbox = el("input", {
    type: "checkbox",
    "data-keep-focus": "gateway-select-all",
    "aria-label": t("gatewaySelectAll"),
    checked: allVisibleSelected,
    disabled: featureDisabled || configBusy || filteredRows.length === 0,
    onChange: (e) => toggleSelectAllVisible(Boolean(e.target.checked)),
  });
  headerCheckbox.indeterminate = someVisibleSelected;

  const hostBatchTip = hasSelection
    ? t("gatewayHostSelectedTip", { n: selectedServers.length })
    : hasRowFilter
      ? t("gatewayHostFilteredTip", { n: batchScopeServers.length })
      : t("gatewayHostFilteredTip", { n: batchScopeServers.length });
  const directBatchTip = hasSelection
    ? t("gatewayDirectSelectedTip", { n: selectedServers.length })
    : hasRowFilter
      ? t("gatewayDirectFilteredTip", { n: batchScopeServers.length })
      : t("gatewayDirectFilteredTip", { n: batchScopeServers.length });

  const canBatchHost = !(featureDisabled || configBusy || batchScopeServers.length === 0 || (gw.enabled && batchHostedCount === batchScopeServers.length));
  const canBatchDirect = !(featureDisabled || configBusy || !gw.enabled || batchHostedCount === 0);

  const servicesCard = el("section", { className: "mh-as-card mh-gw-services" }, [
    el("div", { className: "mh-gw-sec-bar" }, [
      el("div", { className: "mh-gw-sec-head" }, [
        el("div", { className: "mh-gw-sec-left" }, [
          el("span", { className: "mh-gw-sec-title", text: t("gatewayServicesTitle") }),
          el("span", {
            className: "mh-gw-hosted-summary",
            text: t("gatewayHostedCountPill", { hosted: effectiveHostedCount, total: hostableServers.length }),
          }),
        ]),
        hasSelection
          ? el("div", { className: "mh-gw-sel-badge", role: "status", "aria-live": "polite", "aria-atomic": "true" }, [
              el("span", { className: "mh-gw-sel-dot", "aria-hidden": "true" }),
              el("span", { className: "mh-gw-sel-text", text: t("gatewaySelectedCount", { n: selectedServers.length }) }),
              el("span", { className: "mh-gw-sel-sep", "aria-hidden": "true" }),
              el(
                "button",
                {
                  type: "button",
                  className: "mh-gw-sel-clear",
                  onClick: () => {
                    state.gatewaySelectedIds.clear();
                    render();
                  },
                },
                [el("span", { text: t("gatewayClearSelection") })],
              ),
            ])
          : null,
      ]),
      el("div", { className: "mh-gw-sec-toolbar" }, [
        hostableServers.length > 0
          ? el(
              "div",
              { className: "mh-gw-filter-pills", role: "group", "aria-label": t("gatewayColStatus") },
              filterDefs.map(([key, label, count]) =>
                el(
                  "button",
                  {
                    type: "button",
                    "aria-pressed": String(activeFilter === key),
                    "data-keep-focus": `gateway-filter-${key}`,
                    className: `mh-gw-fp ${activeFilter === key ? "is-active" : ""}`,
                    onClick: () => {
                      state.gatewayFilter = key;
                      render();
                    },
                  },
                  [el("span", { text: label }), el("span", { className: "mh-gw-fp-num", text: String(count) })],
                ),
              ),
            )
          : null,
        hostableServers.length > 0
          ? el("div", { className: "mh-gw-filter-controls" }, [
              el("div", { className: "mh-gw-search-wrap" }, [
                icon("search", 13),
                el("input", {
                  type: "search",
                  className: "mh-input mh-gw-search",
                  "data-keep-focus": "gateway-search",
                  placeholder: t("gatewaySearchPlaceholder"),
                  "aria-label": t("gatewaySearchPlaceholder"),
                  value: searchQuery,
                  onCompositionstart: () => {
                    state.gatewaySearchComposing = true;
                  },
                  onCompositionend: (e) => {
                    state.gatewaySearchComposing = false;
                    state.gatewaySearch = e.target.value;
                    render();
                  },
                  onInput: (e) => {
                    state.gatewaySearch = e.target.value;
                    if (!e.isComposing && !state.gatewaySearchComposing) render();
                  },
                }),
              ]),
              selectDropdown({
                id: "gateway-protocol-filter",
                state,
                render,
                value: activeProtocol,
                options: Object.entries(protocolLabels).map(([value, label]) => ({ value, label })),
                ariaLabel: t("filterType"),
                keepFocus: "gateway-protocol-filter",
                wrapClassName: "mh-type-filter-wrap mh-gw-proto-filter",
                triggerClassName: "mh-type-filter mh-gw-proto-select",
                align: "left",
                minMenuWidth: 124,
                onChange: (nextVal) => {
                  state.gatewayProtocolFilter = nextVal;
                  render();
                },
              }),
            ])
          : null,
        el("div", { className: "mh-gw-sec-actions" }, [
          hostableServers.length > 0
            ? el(
                "button",
                {
                  type: "button",
                  className: `mh-gw-btn ${hasSelection && canBatchHost ? "mh-gw-btn-subtle-blue" : "mh-gw-btn-outline"} mh-gw-btn-sm`,
                  title: hostBatchTip,
                  disabled: !canBatchHost,
                  onClick: selectAllHostable,
                },
                [icon("checkCircle", 13), el("span", { text: t("gatewayHostAll") })],
              )
            : null,
          hostableServers.length > 0
            ? el(
                "button",
                {
                  type: "button",
                  className: `mh-gw-btn ${hasSelection && canBatchDirect ? "mh-gw-btn-subtle-blue" : "mh-gw-btn-outline"} mh-gw-btn-sm`,
                  title: directBatchTip,
                  disabled: !canBatchDirect,
                  onClick: clearAllHostable,
                },
                [icon("power", 13), el("span", { text: t("gatewayDirectAll") })],
              )
            : null,
          hostableServers.length > 0 ? el("span", { className: "mh-gw-v-sep", "aria-hidden": "true" }) : null,
          el(
            "button",
            {
              type: "button",
              className: "mh-gw-btn mh-gw-btn-outline mh-gw-btn-sm",
              title: t("gatewayRefreshMemTip"),
              disabled: !isLive || state.gatewayBusy || configBusy,
              onClick: () => void refreshRuntime(),
            },
            [icon("refresh", 13), el("span", { text: t("gatewayRefreshMem") })],
          ),
        ]),
      ]),
    ]),
    hostableServers.length > 0
      ? el("div", { className: "mh-gw-thead" }, [
          el("div", { className: "mh-gw-col-check" }, [headerCheckbox]),
          el("div", { className: "mh-gw-col-service", text: t("gatewayColService") }),
          el("div", { className: "mh-gw-col-status", text: t("gatewayColStatus") }),
          el("div", { className: "mh-gw-col-mem", text: t("gatewayColMem") }),
          el("div", { className: "mh-gw-col-tools mh-gw-th-help" }, [
            el("span", { text: t("gatewayColTools") }),
            renderGatewayHelpTip(t("gatewayColTools"), t("gatewayColToolsTooltip"), "right"),
          ]),
          el("div", { className: "mh-gw-col-toggle", text: t("gatewayColHost") }),
          el("div", { className: "mh-gw-col-actions", text: t("gatewayColActions") }),
        ])
      : null,
    tableRowsEl,
  ]);

  const pageFoot = el("div", { className: "mh-gw-page-foot" }, [
    el("div", { className: "mh-gw-page-foot-left" }, [
      icon("shield", 13),
      el("span", { text: t("gatewayPageFootLeft") }),
    ]),
  ]);

  // =========================================================================
  // ZONE 3: Right-Side Slide-Over Config Drawer (V2-02)
  // =========================================================================
  let drawerLayer = null;
  if (state.gatewayConfigOpen) {
    const draft = (state.gatewayDrawerDraft ??= {
      runtimeMode,
      routingMode,
      unifiedLazyLoad,
      perServerCodeMode,
      perServerDescBudgetChars,
      codeModeCoexist,
      codeModeTimeoutSec,
      codeModeReadOnly,
      outputMaxChars,
      port: String(gw.port ?? 18766),
      idleSleepSeconds: Number(gw.idleSleepSeconds ?? 900),
      daemonScriptPath: String(gw.daemonScriptPath || ""),
    });
    const draftRuntimeMode = draft.runtimeMode === "daemon" ? "daemon" : "builtin";
    const draftRoutingMode = draft.routingMode === "unified" ? "unified" : draft.routingMode === "code" ? "code" : "per-server";
    const draftUnifiedLazyLoad = Boolean(draft.unifiedLazyLoad);
    const draftPerServerCodeMode = Boolean(draft.perServerCodeMode);
    const rawDraftDescBudget = Number(draft.perServerDescBudgetChars ?? perServerDescBudgetChars);
    const draftDescBudget =
      Number.isFinite(rawDraftDescBudget) && rawDraftDescBudget > 0 ? Math.round(rawDraftDescBudget) : 4000;
    const draftCodeModeCoexist =
      Boolean(draft.codeModeCoexist) && !(draftRoutingMode === "per-server" && draftPerServerCodeMode);
    const draftCodeTimeoutSec = Number(draft.codeModeTimeoutSec ?? codeModeTimeoutSec) || 30;
    const draftCodeReadOnly = Boolean(draft.codeModeReadOnly);
    const draftOutputMaxChars = Number(draft.outputMaxChars ?? outputMaxChars) || 0;
    const draftPortStr = String(draft.port ?? gw.port ?? 18766);
    const draftIdleSec = Number(draft.idleSleepSeconds ?? gw.idleSleepSeconds ?? 900);
    const draftScriptPath = String(draft.daemonScriptPath ?? "");
    const isDirty =
      draftRuntimeMode !== runtimeMode ||
      draftRoutingMode !== routingMode ||
      draftUnifiedLazyLoad !== unifiedLazyLoad ||
      draftPerServerCodeMode !== perServerCodeMode ||
      draftDescBudget !== perServerDescBudgetChars ||
      draftCodeModeCoexist !== codeModeCoexist ||
      draftCodeTimeoutSec !== codeModeTimeoutSec ||
      draftCodeReadOnly !== codeModeReadOnly ||
      draftOutputMaxChars !== outputMaxChars ||
      Number(draftPortStr) !== Number(gw.port ?? 18766) ||
      draftIdleSec !== Number(gw.idleSleepSeconds ?? 900) ||
      draftScriptPath.trim() !== String(gw.daemonScriptPath || "").trim();

    function saveDrawer() {
      if (state.gatewayConfigBusy || state.gatewayBusy) return;
      const parsedPort = Number(draftPortStr);
      if (!isValidGatewayPort(parsedPort)) {
        showToast(t("gatewayPortInvalid"), true);
        return;
      }
      if (!isDirty) {
        closeDrawer();
        return;
      }
      void patchGateway(
        {
          runtimeMode: draftRuntimeMode,
          routingMode: draftRoutingMode,
          unifiedLazyLoad: draftUnifiedLazyLoad,
          perServerCodeMode: draftPerServerCodeMode,
          ...(draftDescBudget !== perServerDescBudgetChars ? { perServerDescBudgetChars: draftDescBudget } : {}),
          codeModeCoexist: draftCodeModeCoexist,
          codeModeTimeoutSec: draftCodeTimeoutSec,
          codeModeReadOnly: draftCodeReadOnly,
          outputMaxChars: draftOutputMaxChars,
          port: parsedPort,
          idleSleepSeconds: draftIdleSec,
          daemonScriptPath: draftScriptPath.trim(),
        },
        { closeDrawerOnSuccess: true },
      );
    }

    const sleepOptions = [
      ...(![0, 60, 300, 900, 1800, 3600].includes(draftIdleSec)
        ? [[draftIdleSec, formatPolicySleepShort(draftIdleSec, t)]] : []),
      ...(draftIdleSec === 60 ? [[60, t("gatewayIdle1m")]] : []),
      [300, t("gatewayIdle5m")],
      [900, t("gatewayIdle15m")],
      [1800, t("gatewayIdle30m")],
      [3600, t("gatewayIdle60m")],
      [0, t("gatewayIdleNever")],
    ];
    const outputOptions = [
      ...(![0, 16000, 32000, 64000].includes(draftOutputMaxChars)
        ? [[draftOutputMaxChars, `${formatCompactChars(draftOutputMaxChars)}`]] : []),
      [0, t("gatewayOutputOff")],
      [16000, t("gatewayOutput16k")],
      [32000, t("gatewayOutput32k")],
      [64000, t("gatewayOutput64k")],
    ];
    const timeoutOptions = [
      ...(![15, 30, 60, 120, 300].includes(draftCodeTimeoutSec)
        ? [[draftCodeTimeoutSec, t("gatewayCodeTimeoutSec", { n: draftCodeTimeoutSec })]] : []),
      [15, t("gatewayCodeTimeoutSec", { n: 15 })],
      [30, t("gatewayCodeTimeoutSec", { n: 30 })],
      [60, t("gatewayCodeTimeoutSec", { n: 60 })],
      [120, t("gatewayCodeTimeoutSec", { n: 120 })],
      [300, t("gatewayCodeTimeoutSec", { n: 300 })],
    ];
    const descBudgetOptions = [
      ...(!PER_SERVER_DESC_BUDGET_PRESETS.includes(draftDescBudget)
        ? [[draftDescBudget, t("gatewayPerServerDescBudgetCustom", { n: formatThousands(draftDescBudget) })]]
        : []),
      [2000, t("gatewayPerServerDescBudget2k")],
      [4000, t("gatewayPerServerDescBudget4k")],
      [8000, t("gatewayPerServerDescBudget8k")],
      [16000, t("gatewayPerServerDescBudget16k")],
    ];
    const tokenRevealed = Boolean(state.gatewayTokenVisible && gw.token);
    const tokenDisplay = !gw.token
      ? t("gatewayTokenNotGenerated")
      : tokenRevealed
        ? gw.token
        : `${gw.token.slice(0, 6)}••••••${gw.token.slice(-4)}`;

    const previewScriptPath = draftScriptPath.trim() || daemonScript.path;
    const previewLaunchCmd = !draftScriptPath.trim()
      ? launchCmd
      : buildDaemonLaunchCommand(previewScriptPath, dataDir, state.overview?.platform);
    const previewPort = isValidGatewayPort(Number(draftPortStr)) ? Number(draftPortStr) : port;
    const previewUnifiedUrl = `http://127.0.0.1:${previewPort}/mcp`;
    const previewCodeUrl = `http://127.0.0.1:${previewPort}/mcp/code`;
    const codeEndpointVisible = draftRoutingMode === "code" || draftCodeModeCoexist;
    const hasServerCodeOverride =
      !draftCodeModeCoexist &&
      Object.values(gw.perServerCodeOverrides || {}).some((mode) => mode === "code");
    const anyCodeModeEnabled =
      codeEndpointVisible ||
      (draftRoutingMode === "per-server" && (draftPerServerCodeMode || hasServerCodeOverride));

    const showScriptEditor = Boolean(state.gatewayShowScriptInput || draftScriptPath.trim() || !daemonScript.exists);
    const scriptSummaryName = draftScriptPath.trim() ? draftScriptPath.trim() : t("gatewayScriptDefault");

    drawerLayer = el("div", { className: "mh-gw-drawer-backdrop" }, [
      el("div", {
        className: "mh-gw-scrim",
        "aria-hidden": "true",
        onClick: closeDrawer,
      }),
      el(
        "aside",
        {
          id: "mh-gw-config-drawer",
          className: "mh-gw-drawer",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": t("gatewayConfigBtn"),
          tabindex: "-1",
        },
        [
          // Security Strip (clean top bar matching Figma V2-02)
          el("div", { className: "mh-gw-dr-security" }, [
            icon("shield", 13),
            el("span", { text: t("gatewaySecurityBanner") }),
          ]),
          // Scrollable Drawer Body
          el("div", { className: "mh-gw-dr-body mh-gw-config-body", "data-scroll-region": "gateway-drawer" }, [
            // 1. Runtime Mode
            el("div", { className: "mh-gw-field" }, [
              el("div", { className: "mh-gw-field-head" }, [
                el("span", { className: "mh-gw-label", text: t("gatewayRuntimeModeTitle") }),
                el("span", { className: "mh-gw-label-hint", text: t("gatewayRuntimeModeHint") }),
              ]),
              el("div", { className: "mh-gw-seg", role: "group", "aria-label": t("gatewayRuntimeModeTitle") }, [
                el(
                  "button",
                  {
                    type: "button",
                    className: `mh-gw-seg-item ${draftRuntimeMode === "builtin" ? "is-active" : ""}`,
                    disabled: featureDisabled || configBusy,
                    "aria-pressed": String(draftRuntimeMode === "builtin"),
                    "data-keep-focus": "gateway-runtime-builtin",
                    onClick: () => {
                      draft.runtimeMode = "builtin";
                      state.gatewayScriptComposing = false;
                      render();
                    },
                  },
                  [
                    el("span", { text: t("gatewayModeBuiltinTitle") }),
                    el("span", { className: "mh-gw-rec-pill", text: t("gatewayRecommended") }),
                  ],
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: `mh-gw-seg-item ${draftRuntimeMode === "daemon" ? "is-active" : ""}`,
                    disabled: featureDisabled || configBusy,
                    "aria-pressed": String(draftRuntimeMode === "daemon"),
                    "data-keep-focus": "gateway-runtime-daemon",
                    onClick: () => {
                      draft.runtimeMode = "daemon";
                      render();
                    },
                  },
                  [el("span", { text: t("gatewayModeDaemonTitle") })],
                ),
              ]),
              el("p", {
                className: "mh-gw-field-desc",
                text: t(draftRuntimeMode === "daemon" ? "gatewayModeDaemonDesc" : "gatewayModeBuiltinDesc"),
              }),
              // Progressive Disclosure: Dark CLI Terminal Block when daemon mode is selected
              draftRuntimeMode === "daemon"
                ? el("div", { className: "mh-gw-daemon-box" }, [
                    el("div", { className: "mh-gw-daemon-top" }, [
                      el("span", { className: "mh-gw-daemon-title" }, [
                        icon("terminal", 13),
                        el("span", { text: t("gatewayDaemonCmdTitle") }),
                        !daemonScript.exists && !draftScriptPath.trim()
                          ? el("span", { className: "mh-gw-daemon-pill is-warn", text: t("gatewayScriptMissing") })
                          : null,
                      ]),
                      el("div", { className: "mh-gw-daemon-btns" }, [
                        el(
                          "button",
                          {
                            type: "button",
                            className: "mh-gw-dark-btn",
                            onClick: () => void copyText(previewLaunchCmd, "__cmd__"),
                          },
                          [
                            icon(state.gatewayCopiedId === "__cmd__" ? "check" : "copy", 12),
                            el("span", {
                              text: state.gatewayCopiedId === "__cmd__" ? t("gatewayCopiedShort") : t("gatewayCopyCmd"),
                            }),
                          ],
                        ),
                        el(
                          "button",
                          {
                            type: "button",
                            className: "mh-gw-dark-btn",
                            disabled: state.gatewayBusy || configBusy,
                            onClick: () => void refreshRuntime(),
                          },
                          [icon("refresh", 12), el("span", { text: t("gatewayRecheckDaemonFull") })],
                        ),
                      ]),
                    ]),
                    el("code", { className: "mh-gw-daemon-cmd", text: previewLaunchCmd }),
                  ])
                : null,
              draftRuntimeMode === "daemon"
                ? el("div", { className: "mh-gw-script-row" }, [
                    el("span", { className: "mh-gw-script-left", title: previewScriptPath }, [
                      icon("folder", 13),
                      el("span", {
                        className: "mh-gw-script-summary",
                        text: `${t("gatewayScriptSummaryLabel")}${scriptSummaryName}`,
                      }),
                    ]),
                    el(
                      "button",
                      {
                        type: "button",
                        className: "mh-gw-link-btn",
                        onClick: () => {
                          state.gatewayShowScriptInput = !showScriptEditor;
                          if (!state.gatewayShowScriptInput) state.gatewayScriptComposing = false;
                          render();
                        },
                      },
                      [
                        el("span", {
                          text: t(showScriptEditor ? "gatewayHideScriptBtn" : "gatewayCustomScriptBtn"),
                        }),
                      ],
                    ),
                  ])
                : null,
              draftRuntimeMode === "daemon" && showScriptEditor
                ? el("div", { className: "mh-gw-script-edit" }, [
                    el("input", {
                      id: "mh-gw-script-input",
                      type: "text",
                      className: "mh-input mh-gw-script-input",
                      "data-keep-focus": "gateway-script-path",
                      disabled: featureDisabled || configBusy,
                      placeholder: daemonScript.exists ? daemonScript.path : t("gatewayScriptPathPlaceholder"),
                      value: draftScriptPath,
                      onCompositionstart: () => {
                        state.gatewayScriptComposing = true;
                      },
                      onCompositionend: (e) => {
                        state.gatewayScriptComposing = false;
                        draft.daemonScriptPath = e.target.value;
                        render();
                      },
                      onInput: (e) => {
                        draft.daemonScriptPath = e.target.value;
                        if (e.isComposing || state.gatewayScriptComposing) return;
                        render();
                      },
                    }),
                    draftScriptPath.trim()
                      ? el(
                          "button",
                          {
                            type: "button",
                            className: "mh-gw-btn mh-gw-btn-outline mh-gw-btn-md",
                            disabled: featureDisabled || configBusy,
                            onClick: () => {
                              draft.daemonScriptPath = "";
                              render();
                            },
                          },
                          [el("span", { text: t("gatewayScriptResetAuto") })],
                        )
                      : null,
                  ])
                : null,
            ]),

            el("div", { className: "mh-gw-dr-divider", "aria-hidden": "true" }),

            // 2. Routing Mode (Code Mode / Per-server / Unified)
            el("div", { className: "mh-gw-field" }, [
              el("div", { className: "mh-gw-field-head" }, [
                el("span", { className: "mh-gw-label", text: t("gatewayRoutingTitle") }),
                el("span", { className: "mh-gw-label-hint", text: t("gatewayRoutingHint") }),
              ]),
              el("div", { className: "mh-gw-seg mh-gw-seg-3", role: "group", "aria-label": t("gatewayRoutingTitle") }, [
                el(
                  "button",
                  {
                    type: "button",
                    className: `mh-gw-seg-item ${draftRoutingMode === "code" ? "is-active" : ""}`,
                    disabled: featureDisabled || configBusy,
                    "aria-pressed": String(draftRoutingMode === "code"),
                    "data-keep-focus": "gateway-routing-code",
                    onClick: () => {
                      draft.routingMode = "code";
                      if (state.openDropdownId === "gateway-desc-budget") state.openDropdownId = null;
                      render();
                    },
                  },
                  [
                    el("span", { text: t("gatewayModeCodeTitle") }),
                    el("span", { className: "mh-gw-rec-pill", text: t("gatewayRecommended") }),
                  ],
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: `mh-gw-seg-item ${draftRoutingMode === "per-server" ? "is-active" : ""}`,
                    disabled: featureDisabled || configBusy,
                    "aria-pressed": String(draftRoutingMode === "per-server"),
                    "data-keep-focus": "gateway-routing-per-server",
                    onClick: () => {
                      draft.routingMode = "per-server";
                      if (draft.perServerCodeMode && draft.codeModeCoexist) {
                        draft.codeModeCoexist = false;
                      }
                      render();
                    },
                  },
                  [el("span", { text: t("gatewayModePerServerTitle") })],
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: `mh-gw-seg-item ${draftRoutingMode === "unified" ? "is-active" : ""}`,
                    disabled: featureDisabled || configBusy,
                    "aria-pressed": String(draftRoutingMode === "unified"),
                    "data-keep-focus": "gateway-routing-unified",
                    onClick: () => {
                      draft.routingMode = "unified";
                      if (state.openDropdownId === "gateway-desc-budget") state.openDropdownId = null;
                      render();
                    },
                  },
                  [el("span", { text: t("gatewayModeUnifiedTitle") })],
                ),
              ]),
              el("p", {
                className: "mh-gw-field-desc",
                text: t(
                  draftRoutingMode === "code"
                    ? "gatewayModeCodeDesc"
                    : draftRoutingMode === "unified"
                      ? "gatewayModeUnifiedDesc"
                      : "gatewayModePerServerDesc",
                ),
              }),
              draftRoutingMode === "per-server" && !draftCodeModeCoexist
                ? el("div", { className: "mh-gw-coexist-row is-stacked" }, [
                    el("div", { className: "mh-gw-coexist-main" }, [
                      el("div", { className: "mh-gw-coexist-copy" }, [
                        el("div", { className: "mh-gw-label-with-help" }, [
                          el("span", { className: "mh-gw-coexist-title", text: t("gatewayPerServerCodeLabel") }),
                          renderGatewayHelpTip(
                            t("gatewayPerServerCodeLabel"),
                            t("gatewayPerServerCodeTooltip"),
                            "center",
                          ),
                        ]),
                        el("span", { className: "mh-gw-coexist-hint", text: t("gatewayPerServerCodeHint") }),
                      ]),
                      el(
                        "button",
                        {
                          type: "button",
                          role: "switch",
                          className: `mh-toggle-btn ${draftPerServerCodeMode ? "is-on" : ""}`,
                          disabled: featureDisabled || configBusy,
                          "aria-checked": String(draftPerServerCodeMode),
                          "aria-label": t("gatewayPerServerCodeLabel"),
                          "data-keep-focus": "gateway-per-server-code",
                          onClick: () => {
                            const next = !draftPerServerCodeMode;
                            draft.perServerCodeMode = next;
                            if (next) draft.codeModeCoexist = false;
                            else if (state.openDropdownId === "gateway-desc-budget") state.openDropdownId = null;
                            render();
                          },
                        },
                        [el("span", { className: "mh-toggle-thumb" })],
                      ),
                    ]),
                    draftPerServerCodeMode
                      ? el("div", { className: "mh-gw-coexist-sub" }, [
                          el("div", { className: "mh-gw-coexist-sub-label" }, [
                            el("div", { className: "mh-gw-label-with-help" }, [
                              el("label", {
                                className: "mh-gw-coexist-sub-title",
                                for: "mh-gw-desc-budget-select",
                                text: t("gatewayPerServerDescBudgetLabel"),
                              }),
                              renderGatewayHelpTip(
                                t("gatewayPerServerDescBudgetLabel"),
                                t("gatewayPerServerDescBudgetTooltip"),
                                "left",
                              ),
                            ]),
                            el("span", {
                              className: "mh-gw-coexist-sub-hint",
                              text: t("gatewayPerServerDescBudgetShortHint"),
                            }),
                          ]),
                          selectDropdown({
                            id: "gateway-desc-budget",
                            triggerId: "mh-gw-desc-budget-select",
                            keepFocus: "gateway-desc-budget",
                            state,
                            render,
                            value: String(draftDescBudget),
                            disabled: featureDisabled || configBusy,
                            ariaLabel: t("gatewayPerServerDescBudgetLabel"),
                            wrapClassName: "mh-gw-coexist-sub-control",
                            triggerClassName: "mh-gw-select mh-gw-select-compact",
                            align: "right",
                            minMenuWidth: 204,
                            options: descBudgetOptions.map(([val, label]) => ({ value: String(val), label })),
                            onChange: (nextVal) => {
                              draft.perServerDescBudgetChars = Number(nextVal);
                              render();
                            },
                          }),
                        ])
                      : null,
                  ])
                : null,
              draftRoutingMode === "unified"
                ? el("div", { className: "mh-gw-coexist-row" }, [
                    el("div", { className: "mh-gw-coexist-copy" }, [
                      el("span", { className: "mh-gw-coexist-title", text: t("gatewayUnifiedLazyLabel") }),
                      el("span", { className: "mh-gw-coexist-hint", text: t("gatewayUnifiedLazyHint") }),
                    ]),
                    el(
                      "button",
                      {
                        type: "button",
                        role: "switch",
                        className: `mh-toggle-btn ${draftUnifiedLazyLoad ? "is-on" : ""}`,
                        disabled: featureDisabled || configBusy,
                        "aria-checked": String(draftUnifiedLazyLoad),
                        "aria-label": t("gatewayUnifiedLazyLabel"),
                        "data-keep-focus": "gateway-unified-lazy",
                        onClick: () => {
                          draft.unifiedLazyLoad = !draftUnifiedLazyLoad;
                          render();
                        },
                      },
                      [el("span", { className: "mh-toggle-thumb" })],
                    ),
                  ])
                : null,
              draftRoutingMode !== "code" && !(draftRoutingMode === "per-server" && draftPerServerCodeMode)
                ? el("div", { className: "mh-gw-coexist-row" }, [
                    el("div", { className: "mh-gw-coexist-copy" }, [
                      el("div", { className: "mh-gw-label-with-help" }, [
                        el("span", { className: "mh-gw-coexist-title", text: t("gatewayCodeCoexistLabel") }),
                        renderGatewayHelpTip(t("gatewayCodeCoexistLabel"), t("gatewayCodeCoexistTooltip"), "center"),
                      ]),
                      el("span", { className: "mh-gw-coexist-hint", text: t("gatewayCodeCoexistHint") }),
                    ]),
                    el(
                      "button",
                      {
                        type: "button",
                        role: "switch",
                        className: `mh-toggle-btn ${draftCodeModeCoexist ? "is-on" : ""}`,
                        disabled: featureDisabled || configBusy,
                        "aria-checked": String(draftCodeModeCoexist),
                        "aria-label": t("gatewayCodeCoexistLabel"),
                        "data-keep-focus": "gateway-code-coexist",
                        onClick: () => {
                          const next = !draftCodeModeCoexist;
                          draft.codeModeCoexist = next;
                          if (next) draft.perServerCodeMode = false;
                          render();
                        },
                      },
                      [el("span", { className: "mh-toggle-thumb" })],
                    ),
                  ])
                : null,
              anyCodeModeEnabled
                ? el("div", { className: "mh-gw-coexist-row" }, [
                    el("div", { className: "mh-gw-coexist-copy" }, [
                      el("div", { className: "mh-gw-label-with-help" }, [
                        el("span", { className: "mh-gw-coexist-title", text: t("gatewayCodeReadOnlyLabel") }),
                        renderGatewayHelpTip(t("gatewayCodeReadOnlyLabel"), t("gatewayCodeReadOnlyTooltip"), "center"),
                      ]),
                      el("span", { className: "mh-gw-coexist-hint", text: t("gatewayCodeReadOnlyHint") }),
                    ]),
                    el(
                      "button",
                      {
                        type: "button",
                        role: "switch",
                        className: `mh-toggle-btn ${draftCodeReadOnly ? "is-on" : ""}`,
                        disabled: featureDisabled || configBusy,
                        "aria-checked": String(draftCodeReadOnly),
                        "aria-label": t("gatewayCodeReadOnlyLabel"),
                        "data-keep-focus": "gateway-code-readonly",
                        onClick: () => {
                          draft.codeModeReadOnly = !draftCodeReadOnly;
                          render();
                        },
                      },
                      [el("span", { className: "mh-toggle-thumb" })],
                    ),
                  ])
                : null,
              draftRoutingMode === "unified"
                ? el("div", { className: "mh-gw-script-row" }, [
                    el("span", { className: "mh-gw-script-left", title: previewUnifiedUrl }, [
                      icon("radio", 13),
                      el("span", {
                        className: "mh-gw-script-summary mh-gw-mono",
                        text: previewUnifiedUrl,
                      }),
                    ]),
                    el(
                      "button",
                      {
                        type: "button",
                        className: "mh-gw-link-btn",
                        onClick: () => void copyText(previewUnifiedUrl, "__unified__"),
                      },
                      [
                        el("span", {
                          text: state.gatewayCopiedId === "__unified__" ? t("gatewayCopiedShort") : t("gatewayCopyUrl"),
                        }),
                      ],
                    ),
                  ])
                : null,
              codeEndpointVisible
                ? el("div", { className: "mh-gw-script-row" }, [
                    el("span", { className: "mh-gw-script-left", title: previewCodeUrl }, [
                      icon("terminal", 13),
                      el("span", {
                        className: "mh-gw-script-summary mh-gw-mono",
                        text: previewCodeUrl,
                      }),
                    ]),
                    el(
                      "button",
                      {
                        type: "button",
                        className: "mh-gw-link-btn",
                        onClick: () => void copyText(previewCodeUrl, "__code_url__"),
                      },
                      [
                        el("span", {
                          text: state.gatewayCopiedId === "__code_url__" ? t("gatewayCopiedShort") : t("gatewayCopyUrl"),
                        }),
                      ],
                    ),
                  ])
                : null,
            ]),

            el("div", { className: "mh-gw-dr-divider", "aria-hidden": "true" }),

            // 3. Port + Idle Auto-Sleep (2-column)
            el("div", { className: "mh-gw-form-row-2" }, [
              el("div", { className: "mh-gw-field" }, [
                el("label", { className: "mh-gw-label", for: "mh-gw-port-input", text: t("gatewayPortLabel") }),
                el("div", { className: "mh-gw-input-group" }, [
                  el("span", { className: "mh-gw-input-prefix", text: "127.0.0.1:" }),
                  el("input", {
                    id: "mh-gw-port-input",
                    type: "number",
                    min: 1024,
                    max: 65535,
                    className: "mh-gw-input-bare",
                    "data-keep-focus": "gateway-port",
                    disabled: featureDisabled || configBusy,
                    value: draftPortStr,
                    onInput: (e) => {
                      draft.port = e.target.value;
                      render();
                    },
                  }),
                ]),
              ]),
              el("div", { className: "mh-gw-field" }, [
                el("label", { className: "mh-gw-label", for: "mh-gw-idle-select", text: t("gatewayIdleLabel") }),
                selectDropdown({
                  id: "gateway-idle-policy",
                  triggerId: "mh-gw-idle-select",
                  keepFocus: "gateway-idle-policy",
                  state,
                  render,
                  value: String(draftIdleSec),
                  disabled: featureDisabled || configBusy,
                  ariaLabel: t("gatewayIdleLabel"),
                  wrapClassName: "mh-dd-field",
                  triggerClassName: "mh-gw-select",
                  options: sleepOptions.map(([val, label]) => ({ value: String(val), label })),
                  onChange: (nextVal) => {
                    draft.idleSleepSeconds = Number(nextVal);
                    render();
                  },
                }),
              ]),
            ]),

            // 3b. Output Compression + Code Timeout (2-column)
            el("div", { className: "mh-gw-form-row-2" }, [
              el("div", { className: "mh-gw-field" }, [
                el("div", { className: "mh-gw-label-with-help" }, [
                  el("label", { className: "mh-gw-label", for: "mh-gw-output-select", text: t("gatewayOutputLimitLabel") }),
                  renderGatewayHelpTip(t("gatewayOutputLimitLabel"), t("gatewayOutputLimitTooltip"), "left"),
                ]),
                selectDropdown({
                  id: "gateway-output-limit",
                  triggerId: "mh-gw-output-select",
                  keepFocus: "gateway-output-limit",
                  state,
                  render,
                  value: String(draftOutputMaxChars),
                  disabled: featureDisabled || configBusy,
                  ariaLabel: t("gatewayOutputLimitLabel"),
                  wrapClassName: "mh-dd-field",
                  triggerClassName: "mh-gw-select",
                  options: outputOptions.map(([val, label]) => ({ value: String(val), label })),
                  onChange: (nextVal) => {
                    draft.outputMaxChars = Number(nextVal);
                    render();
                  },
                }),
              ]),
              el("div", { className: "mh-gw-field" }, [
                el("label", { className: "mh-gw-label", for: "mh-gw-code-timeout-select", text: t("gatewayCodeTimeoutLabel") }),
                selectDropdown({
                  id: "gateway-code-timeout",
                  triggerId: "mh-gw-code-timeout-select",
                  keepFocus: "gateway-code-timeout",
                  state,
                  render,
                  value: String(draftCodeTimeoutSec),
                  disabled: featureDisabled || configBusy || !anyCodeModeEnabled,
                  ariaLabel: t("gatewayCodeTimeoutLabel"),
                  wrapClassName: "mh-dd-field",
                  triggerClassName: "mh-gw-select",
                  options: timeoutOptions.map(([val, label]) => ({ value: String(val), label })),
                  onChange: (nextVal) => {
                    draft.codeModeTimeoutSec = Number(nextVal);
                    render();
                  },
                }),
              ]),
            ]),
            anyCodeModeEnabled && draftOutputMaxChars === 0
              ? el("p", {
                  className: "mh-gw-field-tip is-warn",
                  text: t("gatewayOutputCodeRecommendHint"),
                })
              : null,

            // 4. Bearer Access Token + Inline Danger Confirm
            el("div", { className: "mh-gw-field" }, [
              el("div", { className: "mh-gw-field-head" }, [
                el("span", { className: "mh-gw-label", text: t("gatewayBearerTokenLabel") }),
                el("span", { className: "mh-gw-label-hint", text: t("gatewayTokenAutoHint") }),
              ]),
              el("div", { className: "mh-gw-token-row" }, [
                el("div", { className: "mh-gw-token-box" }, [
                  el("code", {
                    className: "mh-gw-token-code",
                    title: tokenRevealed ? gw.token : t("gatewayTokenTip"),
                    text: tokenDisplay,
                  }),
                  gw.token
                    ? el("div", { className: "mh-gw-token-icons" }, [
                        el(
                          "button",
                          {
                            type: "button",
                            className: "mh-gw-mini-icon-btn",
                            title: tokenRevealed ? t("gatewayHideToken") : t("gatewayShowToken"),
                            "aria-label": tokenRevealed ? t("gatewayHideToken") : t("gatewayShowToken"),
                            "aria-pressed": String(tokenRevealed),
                            onClick: () => {
                              state.gatewayTokenVisible = !state.gatewayTokenVisible;
                              render();
                            },
                          },
                          [icon(tokenRevealed ? "eyeOff" : "eye", 14)],
                        ),
                        el(
                          "button",
                          {
                            type: "button",
                            className: `mh-gw-mini-icon-btn ${state.gatewayCopiedId === "__token__" ? "is-copied" : ""}`,
                            title: t("gatewayCopyTokenTip"),
                            "aria-label": t("gatewayCopyTokenTip"),
                            onClick: () => void copyText(gw.token, "__token__"),
                          },
                          [icon(state.gatewayCopiedId === "__token__" ? "check" : "copy", 13)],
                        ),
                      ])
                    : null,
                ]),
                el(
                  "button",
                  {
                    type: "button",
                    className: `mh-gw-btn mh-gw-btn-lg ${state.gatewayConfirmRotate ? "mh-gw-btn-danger-outline" : "mh-gw-btn-outline"}`,
                    disabled: featureDisabled || configBusy || state.gatewayBusy || !gw.token,
                    title: t("gatewayRotateTokenTip"),
                    "aria-expanded": String(Boolean(state.gatewayConfirmRotate)),
                    onClick: () => {
                      state.gatewayConfirmRotate = !state.gatewayConfirmRotate;
                      render();
                    },
                  },
                  [icon("refresh", 13), el("span", { text: t("gatewayRotateToken") })],
                ),
              ]),
              state.gatewayConfirmRotate && gw.token
                ? el("div", { className: "mh-gw-token-confirm", role: "alert" }, [
                    el("div", { className: "mh-gw-confirm-text" }, [
                      icon("alertTriangle", 14),
                      el("span", { text: t("gatewayRotateConfirm") }),
                    ]),
                    el("div", { className: "mh-gw-confirm-actions" }, [
                      el(
                        "button",
                        {
                          type: "button",
                          className: "mh-gw-btn mh-gw-btn-outline mh-gw-btn-sm",
                          onClick: () => {
                            state.gatewayConfirmRotate = false;
                            render();
                          },
                        },
                        [el("span", { text: t("btnCancel") })],
                      ),
                      el(
                        "button",
                        {
                          type: "button",
                          className: "mh-gw-btn mh-gw-btn-danger-solid mh-gw-btn-sm",
                          disabled: configBusy || featureDisabled || state.gatewayBusy,
                          onClick: () => void rotateToken(),
                        },
                        [icon("key", 13), el("span", { text: t("gatewayRotateConfirmAction") })],
                      ),
                    ]),
                  ])
                : null,
            ]),

            // 5. Persisted Statistics Reset
            (() => {
              const allStats = persistedStats?.all || {
                codeSavedChars: Number(runtime.codeSavedCharsTotal ?? 0) || 0,
                savedChars: Number(runtime.savedCharsTotal ?? 0) || 0,
                upstreamChars: Number(runtime.upstreamCharsTotal ?? 0) || 0,
                compressedCallCount: Number(runtime.compressedCallCount ?? 0) || 0,
                codeExecutionsCount: Number(runtime.codeExecutionsCount ?? 0) || 0,
                callCount: (runtime.upstreams ?? []).reduce((sum, u) => sum + (Number(u?.callCount) || 0), 0),
              };
              const hasAnyStats =
                (allStats.codeSavedChars || 0) +
                  (allStats.savedChars || 0) +
                  (allStats.upstreamChars || 0) +
                  (allStats.compressedCallCount || 0) +
                  (allStats.codeExecutionsCount || 0) +
                  (allStats.callCount || 0) >
                0;
              const statsSummaryText = !hasAnyStats
                ? t("gatewayStatsSectionEmpty")
                : persistedStats?.since
                  ? t("gatewayStatsSectionSummarySince", {
                      since: persistedStats.since,
                      tokens: formatBucketTokensText(allStats),
                      calls: formatThousands(allStats.callCount || 0),
                    })
                  : t("gatewayStatsSectionSummary", {
                      tokens: formatBucketTokensText(allStats),
                      calls: formatThousands(allStats.callCount || 0),
                    });
              return el("div", { className: "mh-gw-field" }, [
                el("div", { className: "mh-gw-field-head" }, [
                  el("span", { className: "mh-gw-label", text: t("gatewayStatsSectionLabel") }),
                  el("span", { className: "mh-gw-label-hint", text: t("gatewayStatsSectionHint") }),
                ]),
                el("div", { className: "mh-gw-stats-reset-row" }, [
                  el("span", { className: "mh-gw-stats-summary", text: statsSummaryText }),
                  el(
                    "button",
                    {
                      type: "button",
                      className: `mh-gw-btn mh-gw-btn-md ${state.gatewayConfirmResetStats ? "mh-gw-btn-danger-outline" : "mh-gw-btn-outline"}`,
                      disabled: featureDisabled || configBusy || state.gatewayBusy || !hasAnyStats,
                      "aria-expanded": String(Boolean(state.gatewayConfirmResetStats)),
                      "data-keep-focus": "gateway-reset-stats",
                      onClick: () => {
                        state.gatewayConfirmResetStats = !state.gatewayConfirmResetStats;
                        render();
                      },
                    },
                    [icon("trash", 13), el("span", { text: t("gatewayStatsResetBtn") })],
                  ),
                ]),
                state.gatewayConfirmResetStats && hasAnyStats
                  ? el("div", { className: "mh-gw-token-confirm", role: "alert" }, [
                      el("div", { className: "mh-gw-confirm-text" }, [
                        icon("alertTriangle", 14),
                        el("span", { text: t("gatewayStatsResetConfirm") }),
                      ]),
                      el("div", { className: "mh-gw-confirm-actions" }, [
                        el(
                          "button",
                          {
                            type: "button",
                            className: "mh-gw-btn mh-gw-btn-outline mh-gw-btn-sm",
                            onClick: () => {
                              state.gatewayConfirmResetStats = false;
                              render();
                            },
                          },
                          [el("span", { text: t("btnCancel") })],
                        ),
                        el(
                          "button",
                          {
                            type: "button",
                            className: "mh-gw-btn mh-gw-btn-danger-solid mh-gw-btn-sm",
                            disabled: configBusy || featureDisabled || state.gatewayBusy,
                            "data-keep-focus": "gateway-reset-stats-confirm",
                            onClick: () => void resetStats(),
                          },
                          [icon("trash", 13), el("span", { text: t("gatewayStatsResetConfirmAction") })],
                        ),
                      ]),
                    ])
                  : null,
              ]);
            })(),
          ]),
          // Sticky Drawer Footer: status left, 取消 + 保存 right
          el("div", { className: "mh-gw-dr-foot" }, [
            el("div", { className: "mh-gw-dr-saved" }, [
              el("span", {
                className: `mh-gw-saved-dot ${configBusy ? "is-busy" : isDirty ? "is-dirty" : ""}`,
                "aria-hidden": "true",
              }),
              el("span", {
                text: t(configBusy ? "gatewayDrawerApplying" : isDirty ? "gatewayDrawerUnsaved" : "gatewayDrawerSaved"),
              }),
            ]),
            el("div", { className: "mh-gw-dr-foot-actions" }, [
              el(
                "button",
                {
                  type: "button",
                  className: "mh-gw-btn mh-gw-btn-secondary mh-gw-btn-md",
                  disabled: configBusy || state.gatewayBusy,
                  onClick: closeDrawer,
                },
                [el("span", { text: t("btnCancel") })],
              ),
              el(
                "button",
                {
                  type: "button",
                  className: "mh-gw-btn mh-gw-btn-primary mh-gw-btn-md mh-gw-save-config-btn",
                  disabled: featureDisabled || configBusy || state.gatewayBusy,
                  onClick: saveDrawer,
                },
                [el("span", { text: t("btnSave") })],
              ),
            ]),
          ]),
        ],
      ),
    ]);
  }

  // =========================================================================
  // ZONE 4: Right-Side Cached Tools Drawer (click "N 个工具" to inspect)
  // =========================================================================
  let toolsDrawerLayer = null;
  if (!state.gatewayConfigOpen && state.gatewayToolsServerId) {
    const toolServer = hostableServers.find((s) => s.id === state.gatewayToolsServerId);
    if (!toolServer) {
      state.gatewayToolsServerId = null;
      state.gatewayToolsQuery = "";
      state.gatewayToolsComposing = false;
    }
    if (toolServer) {
      const rt = runtimeById.get(toolServer.id);
      const hosted = hostedSet.has(toolServer.id);
      const slug = rt?.slug || toolServer.gatewaySlug || toolServer.name;
      const toolsList = Array.isArray(rt?.cachedTools) ? rt.cachedTools : [];
      const query = String(state.gatewayToolsQuery || "");
      const needle = query.trim().toLowerCase();
      const totalToolCount = typeof rt?.cachedToolCount === "number" ? rt.cachedToolCount : toolsList.length;
      const serverCodeOverride = gw.perServerCodeOverrides?.[toolServer.id] || null;
      const isPerServerCodeWrapped = Boolean(
        routingMode === "per-server" &&
        (serverCodeOverride === "code" ? !codeModeCoexist : serverCodeOverride === "direct" ? false : perServerCodeMode),
      );
      const canTogglePerServerCode = Boolean(
        routingMode === "per-server" && !codeModeCoexist && hosted && gw.enabled && toolServer.enabled,
      );
      const togglePerServerCodeOverride = () => {
        if (!canTogglePerServerCode || featureDisabled || configBusy) return;
        const nextWrapped = !isPerServerCodeWrapped;
        const nextOverrides = { ...(gw.perServerCodeOverrides || {}) };
        if (nextWrapped === perServerCodeMode) {
          delete nextOverrides[toolServer.id];
        } else {
          nextOverrides[toolServer.id] = nextWrapped ? "code" : "direct";
        }
        void patchGateway({ perServerCodeOverrides: nextOverrides });
      };
      const perServerCodeStateText = serverCodeOverride === "code"
        ? t("gatewayToolsPerServerCodeOverrideOn")
        : serverCodeOverride === "direct"
          ? t("gatewayToolsPerServerCodeOverrideOff")
          : t(perServerCodeMode ? "gatewayToolsPerServerCodeDefaultOn" : "gatewayToolsPerServerCodeDefaultOff");
      const displayToolName = (tool) => {
        const name = String(tool?.name || "").trim();
        if (routingMode === "code") return formatCodeToolCall(slug, name);
        if (isPerServerCodeWrapped) return formatFlatCodeToolCall(name);
        return routingMode === "unified" ? `${slug}__${name}` : name;
      };
      const visibleTools = needle
        ? toolsList.filter(
            (item) =>
              displayToolName(item).toLowerCase().includes(needle) ||
              String(item?.description || "").toLowerCase().includes(needle),
          )
        : toolsList;
      const isProbingServer = Boolean(probingIds.has(toolServer.id));
      const canReprobe = Boolean(hosted && gw.enabled && isLive && toolServer.enabled &&
        !state.gatewayBusyIds?.has(toolServer.id) && !state.gatewayBusy && !configBusy);

      toolsDrawerLayer = el("div", { className: "mh-gw-drawer-backdrop" }, [
        el("div", {
          className: "mh-gw-scrim",
          "aria-hidden": "true",
          onClick: closeToolsDrawer,
        }),
        el(
          "aside",
          {
            id: "mh-gw-tools-drawer",
            className: "mh-gw-drawer mh-gw-tools-drawer",
            role: "dialog",
            "aria-modal": "true",
            "aria-labelledby": "mh-gw-tools-drawer-title",
            tabindex: "-1",
          },
          [
            el("div", { className: "mh-gw-dr-head" }, [
              el("div", { className: "mh-gw-dr-hleft" }, [
                el("div", {
                  className: `mh-gw-avatar ${getAvatarTone(toolServer.name, hosted, gw.enabled)}`,
                  "aria-hidden": "true",
                  text: getAvatarLetter(toolServer.name),
                }),
                el("div", { className: "mh-gw-tools-head-copy" }, [
                  el("div", { className: "mh-gw-tools-title-row" }, [
                    el("h3", {
                      id: "mh-gw-tools-drawer-title",
                      className: "mh-gw-dr-title",
                      text: toolServer.alias ? `${toolServer.name} · ${toolServer.alias}` : toolServer.name,
                    }),
                    el("span", {
                      className: "mh-gw-count-badge",
                      text: t("toolCount", { count: totalToolCount }),
                    }),
                  ]),
                  el("p", {
                    className: "mh-gw-dr-sub mh-gw-mono",
                    text: `${t("gatewayToolsDrawerTitle")} · ${
                      routingMode === "code"
                        ? `/mcp/code (mcp.${slug}.*)`
                        : isPerServerCodeWrapped
                          ? `/mcp/${slug} (Code · tools.*)`
                          : routingMode === "unified"
                            ? `/mcp (${slug}__*)`
                            : `/mcp/${slug}`
                    }`,
                  }),
                ]),
              ]),
              el(
                "button",
                {
                  type: "button",
                  className: "mh-gw-dr-close",
                  title: t("btnClose"),
                  "aria-label": t("btnClose"),
                  onClick: closeToolsDrawer,
                },
                [icon("close", 16)],
              ),
            ]),
            canTogglePerServerCode
              ? el("div", { className: "mh-gw-tools-mode-bar" }, [
                  el("div", { className: "mh-gw-tools-mode-copy" }, [
                    el("span", { className: "mh-gw-tools-mode-title", text: t("gatewayToolsPerServerCodeLabel") }),
                    el("span", { className: "mh-gw-tools-mode-sub", text: perServerCodeStateText }),
                  ]),
                  el(
                    "button",
                    {
                      type: "button",
                      role: "switch",
                      className: `mh-toggle-btn ${isPerServerCodeWrapped ? "is-on" : ""}`,
                      disabled: featureDisabled || configBusy,
                      "aria-checked": String(isPerServerCodeWrapped),
                      "aria-label": t("gatewayToolsPerServerCodeLabel"),
                      "data-keep-focus": "gateway-tool-server-code",
                      onClick: togglePerServerCodeOverride,
                    },
                    [el("span", { className: "mh-toggle-thumb" })],
                  ),
                ])
              : null,
            el("div", { className: "mh-gw-tools-search-bar" }, [
              el("span", { className: "mh-gw-tools-search-icon", "aria-hidden": "true" }, [icon("search", 14)]),
              el("input", {
                type: "text",
                className: "mh-gw-tools-search-input",
                "data-keep-focus": "gateway-tools-search",
                placeholder: t("gatewayToolsSearchPlaceholder"),
                "aria-label": t("gatewayToolsSearchPlaceholder"),
                value: query,
                onCompositionstart: () => {
                  state.gatewayToolsComposing = true;
                },
                onCompositionend: (e) => {
                  state.gatewayToolsComposing = false;
                  state.gatewayToolsQuery = e.target.value;
                  render();
                },
                onInput: (e) => {
                  state.gatewayToolsQuery = e.target.value;
                  if (e.isComposing || state.gatewayToolsComposing) return;
                  render();
                },
              }),
              query
                ? el(
                    "button",
                    {
                      type: "button",
                      className: "mh-gw-mini-icon-btn",
                      title: t("clearSearch"),
                      "aria-label": t("clearSearch"),
                      onClick: () => {
                        state.gatewayToolsQuery = "";
                        state.gatewayToolsComposing = false;
                        state.pendingFocusKey = "gateway-tools-search";
                        render();
                      },
                    },
                    [icon("close", 13)],
                  )
                : null,
            ]),
            el("div", { className: "mh-gw-dr-body mh-gw-tools-list", "data-scroll-region": "gateway-tools-drawer" }, [
              toolsList.length === 0
                ? el("div", { className: "mh-gw-empty", text: t("gatewayToolsEmptyList") })
                : visibleTools.length === 0
                  ? el("div", { className: "mh-gw-empty", text: t("gatewayToolsEmptySearch") })
                  : el(
                      "div",
                      { className: "mh-gw-tools-cards" },
                      visibleTools.map((tool) => {
                        const displayName = displayToolName(tool);
                        const toolKey = `__tool_${toolServer.id}_${displayName}`;
                        const copied = state.gatewayCopiedId === toolKey;
                        return el("div", { className: "mh-gw-tool-card" }, [
                          el("div", { className: "mh-gw-tool-card-head" }, [
                            el("code", { className: "mh-gw-tool-name", text: displayName }),
                            el(
                              "button",
                              {
                                type: "button",
                                className: `mh-gw-mini-icon-btn ${copied ? "is-copied" : ""}`,
                                title: copied ? t("gatewayCopiedShort") : t("gatewayCopyCmd"),
                                "aria-label": `${t("gatewayCopyCmd")} ${displayName}`,
                                onClick: () => void copyText(displayName, toolKey),
                              },
                              [icon(copied ? "check" : "copy", 12)],
                            ),
                          ]),
                          el("p", {
                            className: `mh-gw-tool-desc ${tool.description ? "" : "is-empty"}`,
                            text: tool.description || t("gatewayToolsNoDesc"),
                          }),
                        ]);
                      }),
                    ),
            ]),
            el("div", { className: "mh-gw-dr-foot" }, [
              el("span", {
                className: "mh-gw-dr-saved",
                title: rt?.probedAt ? t("gatewayToolsCachedAt", { time: formatDate(rt.probedAt) }) : undefined,
                text: [
                  needle
                    ? t("gatewayToolsSummaryFiltered", { shown: visibleTools.length, total: toolsList.length })
                    : t("gatewayToolsSummaryCount", { count: totalToolCount }),
                  rt?.probedAt ? t("gatewayToolsCachedAt", { time: formatDate(rt.probedAt) }) : "",
                ].filter(Boolean).join(" · "),
              }),
              el("div", { className: "mh-gw-dr-foot-actions" }, [
                el(
                  "button",
                  {
                    type: "button",
                    className: `mh-gw-btn mh-gw-btn-md ${isProbingServer ? "mh-gw-btn-loading" : "mh-gw-btn-outline"}`,
                    disabled: !canReprobe,
                    "aria-busy": String(isProbingServer),
                    onClick: () => void probeOne(toolServer),
                  },
                  [
                    isProbingServer
                      ? el("span", { className: "mh-gw-spin", "aria-hidden": "true" }, [icon("loader", 13)])
                      : icon("test", 13),
                    el("span", { text: t("gatewayReprobeTools") }),
                  ],
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: "mh-gw-btn mh-gw-btn-secondary mh-gw-btn-md",
                    onClick: closeToolsDrawer,
                  },
                  [el("span", { text: t("btnClose") })],
                ),
              ]),
            ]),
          ],
        ),
      ]);
    }
  }

  return el("div", { className: "mh-gw-layout", "aria-busy": String(configBusy) }, [
    el("div", { className: "mh-gw-main", inert: drawerLayer || toolsDrawerLayer ? "" : null }, [
      heroCard,
      conflictBanner,
      applyBanner,
      servicesCard,
      pageFoot,
    ]),
    drawerLayer,
    toolsDrawerLayer,
  ]);
}
