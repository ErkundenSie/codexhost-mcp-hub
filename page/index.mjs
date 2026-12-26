/**
 * Cross-platform MCP Hub settings page (`manifestVersion: 2` `page` entry).
 *
 * Orchestrates shared page state, header/segmented navigation, modal lifecycle (including Escape close),
 * focus-preserving re-renders, and toast notifications across modular tabs.
 */

import { createTranslator } from "../shared/i18n.mjs";
import { toStandardMcpJson } from "../shared/models.mjs";
import { acceptOverview, brandIcon, el, formatKvLines, svgEl, icon } from "./dom.mjs";
import { renderModal } from "./modals.mjs";
import { renderAutoSyncTab } from "./tabs/autosync.mjs";
import { renderGatewayTab } from "./tabs/gateway.mjs";
import { renderProjectAndBackupsTab } from "./tabs/project-backups.mjs";
import { renderServersTab } from "./tabs/servers.mjs";
import { renderTargetsTab } from "./tabs/targets.mjs";
import { createHeaderTextAligner } from "./text-alignment.mjs";

export async function mount(root, api) {
  if (api.signal?.aborted) {
    return () => {};
  }
  let disposed = false;
  const state = {
    locale: api.locale || "zh-CN",
    colorScheme: api.colorScheme || "light",
    tab: "servers",
    search: "",
    searchComposing: false,
    statusFilter: "all",
    transportFilter: "all",
    expandedGroups: new Set(),
    selectedTargetId: null,
    selectedServerIds: new Set(),
    openMoreId: null,
    openDropdownId: null,
    showUninstalledTargets: true,
    editingTargetPathId: null,
    editingTargetPathDraft: null,
    targetRawPreview: {
      key: "",
      targetId: null,
      configPath: null,
      status: "idle",
      refreshing: false,
      exists: false,
      rawText: "",
      format: null,
      configRevision: null,
      error: null,
    },
    targetRawPreviewNonce: 0,
    loading: true,
    syncing: false,
    applyingServerIds: new Set(),
    overview: null,
    backups: [],
    projectDir: "",
    projectScan: null,
    projectFormats: new Set(["project-mcp-json"]),
    probes: {},
    probingIds: new Map(),
    batchProbe: null,
    expandedToolIds: new Set(),
    activeVariantByName: {},
    oauthStartingIds: new Set(),
    oauthBusyIds: new Set(),
    oauthPendingById: {},
    modal: null,
    toasts: [],
  };

  let translate = createTranslator(state.locale);
  const t = (key, vars) => translate(key, vars);

  const rootEl = el("div", {
    className: `mh-root ${state.colorScheme === "dark" ? "is-dark" : ""} ${api.isWebPanel ? "is-web-panel" : ""}`.trim(),
    lang: state.locale,
  });
  root.replaceChildren(rootEl);
  const headerTextAligner = createHeaderTextAligner(rootEl, api.signal);

  // Close overflow menu or custom dropdown when clicking outside
  rootEl.addEventListener(
    "click",
    (e) => {
      let changed = false;
      if (state.openMoreId && !e.target.closest?.(".mh-more-wrap")) {
        state.openMoreId = null;
        changed = true;
      }
      if (state.openDropdownId && !e.target.closest?.(".mh-dd-wrap")) {
        state.openDropdownId = null;
        changed = true;
      }
      if (changed) render();
    },
    { signal: api.signal },
  );

  // Close active modal or overflow menu on Escape
  window.addEventListener(
    "keydown",
    (e) => {
      if (disposed || rootEl.isConnected === false) return;
      if (e.key === "Tab" && (state.modal || state.gatewayConfigOpen || state.gatewayToolsServerId)) {
        const dialog = rootEl.querySelector('[role="dialog"]');
        const controls = dialog ? [...dialog.querySelectorAll("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary")].filter(node => node.getClientRects().length) : [];
        const active = root.activeElement || document.activeElement;
        const first = controls[0], last = controls.at(-1);
        if (controls.length && (e.shiftKey ? active === first || !dialog.contains(active) : active === last || !dialog.contains(active))) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
        return;
      }
      if (e.isComposing || e.key !== "Escape") return;
      if (state.openDropdownId) {
        state.openDropdownId = null;
        render();
      } else if (state.modal && !state.syncing && !state.modal.busy) {
        state.modal = null;
        render();
      } else if (state.gatewayConfigOpen && !state.gatewayConfigBusy && !state.gatewayBusy) {
        state.gatewayConfigOpen = false;
        state.gatewayConfirmRotate = false;
        state.gatewayConfirmResetStats = false;
        state.gatewayShowScriptInput = false;
        state.gatewayScriptComposing = false;
        state.gatewayDrawerDraft = null;
        render();
      } else if (state.gatewayToolsServerId) {
        state.gatewayToolsServerId = null;
        state.gatewayToolsQuery = "";
        state.gatewayToolsComposing = false;
        render();
      } else if (state.openMoreId) {
        state.openMoreId = null;
        render();
      }
    },
    { signal: api.signal },
  );

  let toastContainer = null;
  function renderToasts() {
    if (!toastContainer) {
      toastContainer = el("div", { className: "mh-toast-wrap", role: "region", "aria-live": "polite" });
      rootEl.appendChild(toastContainer);
    }
    toastContainer.replaceChildren(
      ...state.toasts.map((item) =>
        el("div", {
          className: `mh-toast ${item.isError ? "is-error" : ""}`,
          role: item.isError ? "alert" : "status",
          "aria-live": item.isError ? "assertive" : "polite",
          text: item.msg,
        }),
      ),
    );
  }

  const toastTimers = new Set();
  function clearToastTimers() {
    for (const timer of toastTimers) clearTimeout(timer);
    toastTimers.clear();
  }
  api.signal.addEventListener("abort", clearToastTimers, { once: true });

  function showToast(msg, isError = false) {
    if (disposed || api.signal.aborted) return;
    const id = `${Date.now()}-${Math.random()}`;
    state.toasts.push({ id, msg, isError });
    renderToasts();
    const timer = setTimeout(() => {
      toastTimers.delete(timer);
      if (disposed || api.signal.aborted) return;
      state.toasts = state.toasts.filter((x) => x.id !== id);
      renderToasts();
    }, 3800);
    toastTimers.add(timer);
  }

  const oauthPollTimers = new Map();

  function stopOAuthPolling(serverId) {
    const timer = oauthPollTimers.get(serverId);
    if (timer) {
      clearInterval(timer);
      oauthPollTimers.delete(serverId);
    }
  }

  function stopAllOAuthPolling() {
    for (const timer of oauthPollTimers.values()) clearInterval(timer);
    oauthPollTimers.clear();
  }

  api.signal.addEventListener("abort", stopAllOAuthPolling, { once: true });

  const EDITING_MODAL_TYPES = new Set([
    "edit-config",
    "edit-server",
    "add-unified",
    "batch-apply",
    "confirm-config-sync",
    "add-custom-target",
  ]);
  const isEditingModalOpen = () => Boolean(state.modal && EDITING_MODAL_TYPES.has(state.modal.type));

  function ensureOAuthPolling(serverId, serverName) {
    if (disposed || api.signal.aborted || oauthPollTimers.has(serverId)) return;
    let inFlight = false;
    const timer = setInterval(async () => {
      if (disposed || api.signal.aborted || inFlight || state.oauthBusyIds.has(serverId)) return;
      if (!state.oauthPendingById[serverId]) {
        stopOAuthPolling(serverId);
        return;
      }
      inFlight = true;
      try {
        const res = await api.backend.invoke("oauth/status", { id: serverId });
        if (disposed || api.signal.aborted || !state.oauthPendingById[serverId] || state.oauthBusyIds.has(serverId)) return;
        const status = res?.pending?.status;
        if (status === "completed") {
          stopOAuthPolling(serverId);
          delete state.oauthPendingById[serverId];
          showToast(t("oauthToastSuccess", { name: serverName }));
          await refreshOverview(true);
          if (disposed || api.signal.aborted) return;
          const fresh = (state.overview?.servers ?? []).find((s) => s.id === serverId);
          if (fresh) {
            if (!isEditingModalOpen()) {
              openOAuthSyncModal(fresh, true);
            }
            void probeServer(fresh, { showResult: false });
          }
          return;
        }
        if (status === "error") {
          stopOAuthPolling(serverId);
          delete state.oauthPendingById[serverId];
          showToast(
            t("oauthToastFailed", {
              name: serverName,
              error: res.pending.error || "Unknown error",
            }),
            true,
          );
          if (!state.searchComposing) render();
          return;
        }
        if (status === "idle") {
          stopOAuthPolling(serverId);
          delete state.oauthPendingById[serverId];
          if (!state.searchComposing) render();
          return;
        }
        // Still pending — re-render so countdown ticks smoothly without disrupting IME or modals
        if (!state.searchComposing && !state.modal) render();
      } catch {
        // Ignore transient poll errors
      } finally {
        inFlight = false;
      }
    }, 1200);
    oauthPollTimers.set(serverId, timer);
  }

  function hydratePendingOAuth(overview) {
    if (disposed || api.signal.aborted) return;
    const oauthOn = Boolean(overview?.features?.oauthEnabled);
    if (!oauthOn) {
      stopAllOAuthPolling();
      state.oauthPendingById = {};
      return;
    }
    const activeIds = new Set();
    for (const srv of overview?.servers ?? []) {
      if (srv.oauthPending && srv.oauthPending.status === "pending") {
        activeIds.add(srv.id);
        state.oauthPendingById[srv.id] = srv.oauthPending;
        ensureOAuthPolling(srv.id, srv.name);
      }
    }
    for (const id of Object.keys(state.oauthPendingById)) {
      if (!activeIds.has(id)) {
        stopOAuthPolling(id);
        delete state.oauthPendingById[id];
      }
    }
  }

  let authHintProbeInFlight = false;

  async function maybeProbeUncheckedAuthHints(overview) {
    if (disposed || api.signal.aborted || authHintProbeInFlight) return;
    if (!overview?.features?.oauthEnabled) return;
    const hasUnchecked = (overview.servers ?? []).some((s) => s.needsAuthCheck);
    if (!hasUnchecked) return;
    authHintProbeInFlight = true;
    try {
      const res = await api.backend.invoke("oauth/probe-auth-hints");
      if (disposed || api.signal.aborted) return;
      if (res?.overview) {
        acceptOverview(state, res.overview);
        hydratePendingOAuth(state.overview);
        render();
      }
    } catch {
      // Ignore silent background discovery errors
    } finally {
      authHintProbeInFlight = false;
    }
  }

  async function refreshOverview(silent = false) {
    if (disposed || api.signal.aborted) return;
    if (!silent) {
      state.loading = true;
      render();
    }
    try {
      const overview = await api.backend.invoke("overview");
      if (disposed || api.signal.aborted) return;
      acceptOverview(state, overview);
      hydratePendingOAuth(state.overview);
      void maybeProbeUncheckedAuthHints(state.overview);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.loading = false;
      render();
    }
  }

  let rawPreviewSeq = 0;

  function targetPreviewKey(target) {
    if (!target) return "";
    return `${target.id}\0${target.configPath || ""}\0${state.overview?.revision ?? ""}\0${state.targetRawPreviewNonce || 0}`;
  }

  function invalidateTargetRawPreview() {
    state.targetRawPreviewNonce = (state.targetRawPreviewNonce || 0) + 1;
  }

  function ensureTargetRawPreview(target, { force = false } = {}) {
    if (disposed || api.signal?.aborted || !target) return;
    if (force) invalidateTargetRawPreview();
    const key = targetPreviewKey(target);
    const prev = state.targetRawPreview;
    if (!force && prev.key === key && prev.status !== "idle") return;
    const sameSource = prev.targetId === target.id && prev.configPath === target.configPath && prev.status === "ready";
    const seq = ++rawPreviewSeq;
    state.targetRawPreview = sameSource
      ? { ...prev, key, refreshing: true }
      : {
          key,
          targetId: target.id,
          configPath: target.configPath,
          status: "loading",
          refreshing: false,
          exists: false,
          rawText: "",
          format: target.format ?? null,
          configRevision: null,
          error: null,
        };
    Promise.resolve()
      .then(() => api.backend.invoke("targets/read-raw", { targetId: target.id }))
      .then((raw) => {
        if (disposed || api.signal?.aborted || seq !== rawPreviewSeq || state.selectedTargetId !== target.id) return;
        const rawText = typeof raw?.rawText === "string" ? raw.rawText : "";
        state.targetRawPreview = {
          key,
          targetId: target.id,
          configPath: raw?.configPath ?? target.configPath,
          status: "ready",
          refreshing: false,
          exists: Boolean(raw?.exists),
          rawText,
          format: raw?.format ?? target.format ?? null,
          configRevision: raw?.configRevision ?? null,
          error: raw?.error || null,
        };
        render();
      })
      .catch((err) => {
        if (disposed || api.signal?.aborted || seq !== rawPreviewSeq || state.selectedTargetId !== target.id) return;
        state.targetRawPreview = {
          key,
          targetId: target.id,
          configPath: target.configPath,
          status: "error",
          refreshing: false,
          exists: false,
          rawText: "",
          format: target.format ?? null,
          configRevision: null,
          error: err instanceof Error ? err.message : String(err),
        };
        render();
      });
  }

  async function refreshBackups() {
    try {
      const res = await api.backend.invoke("backups/list");
      state.backups = res?.backups ?? [];
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
    render();
  }

  const unsubLocale = api.onLocaleChange((next) => {
    state.locale = next;
    rootEl.setAttribute("lang", next);
    translate = createTranslator(next);
    render();
  });

  const unsubTheme = api.onColorSchemeChange((next) => {
    state.colorScheme = next;
    rootEl.className = `mh-root ${next === "dark" ? "is-dark" : ""} ${api.isWebPanel ? "is-web-panel" : ""}`.trim();
    render();
  });

  function sortedTargets() {
    const targets = state.overview?.targets ?? [];
    return [...targets].sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      if (a.exists !== b.exists) return a.exists ? -1 : 1;
      if (a.detected !== b.detected) return a.detected ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  function managedTargets() {
    return sortedTargets().filter((tg) => tg.enabled);
  }

  function managedTargetIds() {
    return managedTargets().map((tg) => tg.id);
  }

  function openBatchWizard() {
    const allServers = state.overview?.servers ?? [];
    state.modal = {
      type: "batch-apply",
      step: 1,
      fromWizard: true,
      mode: "add",
      ids: allServers.map((s) => s.id),
      targets: new Set(),
      skipExisting: true,
    };
    render();
  }

  function openUnifiedAddModal(initialMode = "json") {
    const candidates = state.overview?.importCandidates ?? [];
    const defaultSelected = new Set(
      candidates.filter((c) => !c.alreadyInHub).map((c) => c.variantKey || c.name),
    );
    state.modal = {
      type: "add-unified",
      mode: initialMode,
      jsonText: "",
      jsonTargets: new Set(managedTargetIds()),
      jsonOverwrite: false,
      name: "",
      alias: "",
      description: "",
      enabled: true,
      transportType: "stdio",
      command: "",
      argsText: "",
      cwd: "",
      envText: "",
      url: "",
      headersText: "",
      bearerTokenEnvVar: "",
      formTargets: new Set(managedTargetIds()),
      importSelected: defaultSelected,
    };
    render();
  }

  function openServerEditor(server) {
    const tr = server?.transport ?? { type: "stdio", command: "", args: [], env: {} };
    state.modal = {
      type: "edit-server",
      isClone: false,
      id: server.id,
      name: server.name ?? "",
      alias: server.alias ?? "",
      description: server.description ?? "",
      enabled: server.enabled !== false,
      transportType: tr.type || "stdio",
      command: tr.command || "",
      argsText: (tr.args ?? []).join("\n"),
      cwd: tr.cwd || "",
      envText: formatKvLines(tr.env, "="),
      url: tr.url || "",
      headersText: formatKvLines(tr.headers, ": "),
      bearerTokenEnvVar: tr.bearerTokenEnvVar || "",
      targets: new Set(server.targets ?? []),
    };
    render();
  }

  function openCloneServerModal(server) {
    const tr = server?.transport ?? { type: "stdio", command: "", args: [], env: {} };
    const oauthFeatureOn = Boolean(state.overview?.features?.oauthEnabled);
    const isUrlTransport = tr.type === "http" || tr.type === "sse";
    const isAccountMode = Boolean(oauthFeatureOn && isUrlTransport);
    const existingAliases = new Set(
      (state.overview?.servers ?? [])
        .filter((s) => s.name === server.name)
        .map((s) => (s.alias || "").trim()),
    );
    const isZh = state.locale.toLowerCase().startsWith("zh");
    const prefix = isAccountMode
      ? isZh
        ? "账号 "
        : "Account "
      : isZh
        ? "配置 "
        : "Config ";
    let idx = 2;
    let suggestedAlias = `${prefix}${idx}`;
    while (existingAliases.has(suggestedAlias)) {
      idx++;
      suggestedAlias = `${prefix}${idx}`;
    }
    // Strip OAuth-managed Authorization header so the cloned variant starts clean for a separate account
    const clonedHeaders = { ...(tr.headers ?? {}) };
    if (isAccountMode && (server.oauthHeaderManaged || server.oauth?.authenticated)) {
      for (const k of Object.keys(clonedHeaders)) {
        if (k.toLowerCase() === "authorization") delete clonedHeaders[k];
      }
    }
    state.modal = {
      type: "edit-server",
      isClone: true,
      isAccountMode,
      cloneAuthMode: isAccountMode ? "oauth" : "config",
      id: null,
      name: server.name ?? "",
      alias: suggestedAlias,
      description: server.description ?? "",
      enabled: true,
      transportType: tr.type || "stdio",
      command: tr.command || "",
      argsText: (tr.args ?? []).join("\n"),
      cwd: tr.cwd || "",
      envText: formatKvLines(tr.env, "="),
      url: tr.url || "",
      headersText: formatKvLines(clonedHeaders, ": "),
      bearerTokenEnvVar: tr.bearerTokenEnvVar || "",
      targets: new Set(),
    };
    render();
  }

  async function applySingleServer(server) {
    state.applyingServerIds.add(server.id);
    render();
    try {
      const res = await api.backend.invoke("servers/apply-single", { id: server.id });
      acceptOverview(state, res.overview);
      if (res.errorCount > 0) {
        showToast(t("syncPartialErr", { count: res.errorCount }), true);
      } else {
        showToast(t("syncDone", { count: res.updatedCount }));
      }
      if (state.tab === "project-backups") await refreshBackups();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.applyingServerIds.delete(server.id);
      render();
    }
  }

  async function revertSingleServer(server) {
    try {
      acceptOverview(state, await api.backend.invoke("servers/revert-single", { id: server.id }));
      showToast(t("toastReverted", { name: server.name }));
      render();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function probeServer(server, { showResult = true } = {}) {
    let pending = state.probingIds.get(server.id);
    if (!pending) {
      pending = Promise.resolve().then(async () => {
        try {
          state.probes[server.id] = await api.backend.invoke("servers/probe", { id: server.id });
          if (state.probes[server.id]?.viaGateway && !disposed && !api.signal.aborted) {
            void api.backend.invoke("gateway/runtime", { includeMemory: false })
              .then((rt) => {
                if (disposed || api.signal.aborted || !rt) return;
                state.gatewayRuntime = rt;
                render();
              })
              .catch(() => {});
          }
        } catch (err) {
          state.probes[server.id] = {
            ok: false,
            kind: server.transport?.type || "http",
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          state.probingIds.delete(server.id);
          render();
        }
        return state.probes[server.id];
      });
      state.probingIds.set(server.id, pending);
      render();
    }
    const result = await pending;
    if (showResult && !disposed && !api.signal.aborted) {
      if (result?.needsAuth) {
        showToast(t("toastProbeAuth", { name: server.name }), true);
      } else if (result?.ok) {
        if (Array.isArray(result.tools) && result.tools.length > 0) {
          showToast(t("toastProbeOkTools", { name: server.name, count: result.tools.length }));
          state.expandedToolIds.add(server.id);
          if (!state.modal || state.modal.type === "test-result") {
            state.modal = { type: "test-result", serverId: server.id };
            render();
          }
        } else {
          showToast(t(server.transport?.type === "stdio" ? "toastProbePathOk" : "toastProbeOk", { name: server.name }));
        }
      } else {
        const timeout = result?.error?.match(/^Timeout after (\d+)ms$/);
        const reason = timeout ? t("connectionTimeout", { seconds: Number(timeout[1]) / 1000 }) : result?.error || t("statusFailed");
        showToast(t("toastProbeFail", { name: server.name, error: reason }), true);
      }
    }
    return result;
  }

  async function probeSelectedServers(queue) {
    if (state.batchProbe) return;
    if (!queue.length) return;
    const progress = { total: queue.length, completed: 0, failed: 0, ids: new Set(queue.map(server => server.id)) };
    state.batchProbe = progress;
    render();
    let next = 0;
    const worker = async () => {
      while (next < queue.length && !disposed && !api.signal.aborted) {
        const result = await probeServer(queue[next++], { showResult: false });
        progress.completed++;
        if (!result?.ok || result?.needsAuth) progress.failed++;
        render();
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
      if (!disposed && !api.signal.aborted) showToast(t("batchTestDone", {
        passed: progress.completed - progress.failed, failed: progress.failed,
      }), progress.failed > 0);
    } finally {
      state.batchProbe = null;
      render();
    }
  }

  async function startOAuthLogin(server) {
    if (state.oauthStartingIds.has(server.id) || state.oauthPendingById[server.id]) return;
    state.oauthStartingIds.add(server.id);
    render();
    try {
      const res = await api.backend.invoke("oauth/start", { id: server.id });
      if (disposed || api.signal.aborted) return;
      if (res && res.ok === false) {
        if (res.code === "OAUTH_NO_DCR") {
          let fallbackOrigin = "";
          try {
            fallbackOrigin = new URL(server.transport?.url || "").origin;
          } catch {
            fallbackOrigin = server.transport?.url || "";
          }
          state.modal = {
            type: "oauth-no-dcr",
            server,
            serverName: server.alias ? `${server.name}（${server.alias}）` : server.name,
            authOrigin: res.meta?.authOrigin || fallbackOrigin,
          };
          return;
        }
        const errText =
          res.code === "OAUTH_NO_METADATA"
            ? t("oauthErrNoMetadata")
            : res.error || "Unknown error";
        showToast(t("oauthToastFailed", { name: server.name, error: errText }), true);
        return;
      }
      state.oauthPendingById[server.id] = {
        status: "pending",
        sessionId: res.sessionId,
        authUrl: res.authUrl,
        redirectUri: res.redirectUri,
        expiresAt: res.expiresAt,
      };
      ensureOAuthPolling(server.id, server.name);
      showToast(t("oauthToastStarted", { name: server.name }));
      try {
        window.open(res.authUrl, "_blank", "noopener,noreferrer");
      } catch {
        // Fallback link button is always shown in the waiting bar
      }
    } catch (err) {
      showToast(
        t("oauthToastFailed", {
          name: server.name,
          error: err instanceof Error ? err.message : String(err),
        }),
        true,
      );
    } finally {
      state.oauthStartingIds.delete(server.id);
      render();
    }
  }

  async function cancelOAuthLogin(server) {
    if (state.oauthBusyIds.has(server.id)) return;
    state.oauthBusyIds.add(server.id);
    render();
    try {
      await api.backend.invoke("oauth/cancel", { id: server.id });
      stopOAuthPolling(server.id);
      delete state.oauthPendingById[server.id];
      showToast(t("oauthToastCancelled", { name: server.name }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.oauthBusyIds.delete(server.id);
      render();
    }
  }

  async function refreshOAuthToken(server) {
    state.oauthBusyIds.add(server.id);
    render();
    try {
      const res = await api.backend.invoke("oauth/refresh", { id: server.id });
      if (res && res.ok === false) {
        showToast(res.error || t("oauthErrRefreshFailed"), true);
        return;
      }
      if (res?.overview) {
        acceptOverview(state, res.overview);
        hydratePendingOAuth(state.overview);
      }
      showToast(
        res?.updatedTargets > 0
          ? t("oauthToastRefreshedSynced", { name: server.name, count: res.updatedTargets })
          : t("oauthToastRefreshed", { name: server.name }),
      );
      const fresh = (state.overview?.servers ?? []).find((s) => s.id === server.id) || server;
      void probeServer(fresh);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.oauthBusyIds.delete(server.id);
      render();
    }
  }

  async function logoutOAuth(server) {
    state.oauthBusyIds.add(server.id);
    render();
    try {
      stopOAuthPolling(server.id);
      delete state.oauthPendingById[server.id];
      acceptOverview(state, await api.backend.invoke("oauth/logout", { id: server.id }));
      hydratePendingOAuth(state.overview);
      if (state.probes[server.id]?.usedOAuth) {
        delete state.probes[server.id];
      }
      showToast(t("oauthToastLoggedOut", { name: server.name }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.oauthBusyIds.delete(server.id);
      render();
    }
  }

  function openOAuthConfirmModal(server) {
    state.modal = {
      type: "oauth-confirm",
      server,
      serverName: server.alias ? `${server.name}（${server.alias}）` : server.name,
    };
    render();
  }

  function openOAuthSyncModal(server, fromLogin = false) {
    const managedIds = new Set(managedTargetIds());
    const initialTargets = (server.targets ?? []).filter((id) => managedIds.has(id));
    state.modal = {
      type: "oauth-sync",
      fromLogin,
      serverId: server.id,
      serverName: server.alias ? `${server.name}（${server.alias}）` : server.name,
      hasRefreshToken: Boolean(server.oauth?.hasRefreshToken),
      targets: new Set(initialTargets),
    };
    render();
  }

  async function applyOAuthHeaderToTargets(serverId, serverDisplayName, targetIds) {
    state.syncing = true;
    state.oauthBusyIds.add(serverId);
    render();
    try {
      await api.backend.invoke("servers/set-targets", {
        id: serverId,
        targets: [...targetIds],
        autoEnable: true,
      });
      const headerRes = await api.backend.invoke("oauth/apply-header", { id: serverId });
      if (headerRes && headerRes.ok === false) {
        showToast(headerRes.error || t("oauthErrApplyHeaderFailed"), true);
        return;
      }
      const res = await api.backend.invoke("servers/apply-single", { id: serverId });
      acceptOverview(state, res.overview);
      hydratePendingOAuth(state.overview);
      state.modal = null;
      if (res.errorCount > 0) {
        showToast(t("syncPartialErr", { count: res.errorCount }), true);
      } else {
        showToast(
          t("oauthToastHeaderApplied", {
            name: serverDisplayName,
            count: res.updatedCount || targetIds.length,
          }),
        );
      }
      if (state.tab === "project-backups") await refreshBackups();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.syncing = false;
      state.oauthBusyIds.delete(serverId);
      render();
    }
  }

  async function copyOAuthLink(url) {
    try {
      await navigator.clipboard.writeText(url);
      showToast(t("oauthToastLinkCopied"));
    } catch {
      showToast(url);
    }
  }

  async function copyServerJson(server) {
    const json = toStandardMcpJson(server);
    try {
      await navigator.clipboard.writeText(json);
      showToast(`${t("btnCopied")}: ${server.name}`);
    } catch {
      showToast(json);
    }
  }

  function makePlusIcon() {
    return svgEl(
      "svg",
      {
        width: 14,
        height: 14,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": 1.8,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true",
      },
      [svgEl("path", { d: "M12 5v14" }), svgEl("path", { d: "M5 12h14" })],
    );
  }

  function makeBoltIcon() {
    return svgEl(
      "svg",
      {
        width: 14,
        height: 14,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": 1.8,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true",
      },
      [svgEl("polygon", { points: "13 2 3 14 12 14 11 22 21 10 12 10 13 2" })],
    );
  }

  function renderHeader() {
    const serverCount = (state.overview?.servers ?? []).length;
    const addLabel = t("btnAddUnified").replace(/^\+\s*/, "");
    return el("div", { className: "mh-header" }, [
      el("div", { className: "mh-brand" }, [
        el("span", { className: "mh-logo" }, [brandIcon(44)]),
        el("div", { className: "mh-title-wrap" }, [
          el("h1", { text: t("appTitle") }),
          el("p", { className: "mh-subtitle", text: t("appSubtitle") }),
        ]),
      ]),
      el("div", { className: "mh-actions mh-header-actions" }, [
        el(
          "button",
          {
            className: "mh-btn",
            disabled: state.loading || serverCount === 0,
            onClick: () => openBatchWizard(),
          },
          [makeBoltIcon(), el("span", { className: "mh-header-label" }, [
            t("btnBatchConfig"),
            el("span", { className: "mh-text-baseline", "aria-hidden": "true" }),
          ])],
        ),
        el(
          "button",
          {
            className: "mh-btn mh-btn-primary",
            onClick: () => openUnifiedAddModal("json"),
          },
          [makePlusIcon(), el("span", { className: "mh-header-label" }, [
            addLabel,
            el("span", { className: "mh-text-baseline", "aria-hidden": "true" }),
          ])],
        ),
      ]),
    ]);
  }

  function formatRelativeSyncTime(date) {
    const diffMs = Math.max(0, Date.now() - date.getTime());
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return t("navSyncJustNow");
    if (mins < 60) return t("navSyncMinutesAgo", { n: mins });
    const hours = Math.floor(mins / 60);
    if (hours < 24) return t("navSyncHoursAgo", { n: hours });
    return t("navSyncDaysAgo", { n: Math.floor(hours / 24) });
  }

  function refreshRelativeSyncTime() {
    const node = rootEl.querySelector(".mh-nav-sync")?.querySelector("time");
    if (!node) return;
    const date = new Date(node.getAttribute("datetime"));
    if (Number.isNaN(date.getTime())) return;
    const text = formatRelativeSyncTime(date);
    // Update only the label: no backend read, input replacement, or focus loss.
    if (node.textContent !== text) node.textContent = text;
  }

  function renderTabs() {
    const autoSyncFeatureOn = state.overview?.features?.autoSyncEnabled !== false;
    const autoSyncOn = autoSyncFeatureOn && Boolean(state.overview?.autoSync?.enabled);
    const hasSyncStatus = !autoSyncFeatureOn || typeof state.overview?.autoSync?.enabled === "boolean";
    const lastSyncedAt = state.overview?.summary?.lastSyncedAt;
    const lastSync = lastSyncedAt ? new Date(lastSyncedAt) : null;
    const validLastSync = lastSync && !Number.isNaN(lastSync.getTime()) ? lastSync : null;
    const fullTimeText = validLastSync
      ? t("navLastSync", { time: validLastSync.toLocaleString(state.locale, { dateStyle: "short", timeStyle: "short" }) })
      : "";
    const latestLog = (state.overview?.autoSyncLogs ?? [])[0];
    const hasSyncError = autoSyncOn && latestLog?.status === "blocked";
    const goAutoSync = () => {
      if (state.tab !== "autosync") {
        state.tab = "autosync";
        render();
      }
    };
    const tabs = [
      ["servers", t("tabServers"), "package"],
      ["targets", t("tabTargets"), "layers"],
      ["gateway", t("tabGateway"), "server"],
      ["autosync", t("tabAutoSync"), "sync"],
      ["project-backups", t("tabProjectBackups"), "database"],
    ];
    let syncFeedback = null;
    if (hasSyncStatus) {
      if (hasSyncError) {
        syncFeedback = el("button", {
          type: "button",
          className: "mh-nav-sync-btn is-error",
          title: fullTimeText ? `${t("navAutoSyncError")} · ${fullTimeText}` : t("navAutoSyncError"),
          onClick: goAutoSync,
        }, [el("span", { text: t("navAutoSyncError") })]);
      } else if (!autoSyncOn) {
        syncFeedback = el("button", {
          type: "button",
          className: "mh-nav-sync-btn is-paused",
          title: fullTimeText ? `${t("navAutoSyncOff")} · ${fullTimeText}` : t("navAutoSyncOff"),
          onClick: goAutoSync,
        }, [el("span", { text: t("navAutoSyncPaused") })]);
      } else if (validLastSync) {
        syncFeedback = el("button", {
          type: "button",
          className: "mh-nav-sync-btn",
          title: fullTimeText,
          onClick: goAutoSync,
        }, [
          icon("clock", 13),
          el("time", {
            datetime: validLastSync.toISOString(),
            text: formatRelativeSyncTime(validLastSync),
          }),
        ]);
      } else {
        syncFeedback = el("button", {
          type: "button",
          className: "mh-nav-sync-btn",
          title: t("navAutoSyncOn"),
          onClick: goAutoSync,
        }, [
          icon("clock", 13),
          el("span", { text: t("navAutoSyncOn") }),
        ]);
      }
    }
    return el("div", { className: "mh-nav-bar" }, [
      el(
        "div",
        { className: "mh-seg-tabs", role: "tablist" },
        tabs.map(([id, label, glyph]) =>
          el(
            "button",
            {
              className: `mh-seg-tab ${state.tab === id ? "is-active" : ""}`,
              role: "tab",
              "aria-selected": String(state.tab === id),
              onClick: () => {
                if (state.tab !== id) {
                  state.searchComposing = false;
                  state.projectDirComposing = false;
                  state.gatewayConfigOpen = false;
                  state.gatewayConfirmRotate = false;
                  state.gatewayConfirmResetStats = false;
                  state.gatewayShowScriptInput = false;
                  state.gatewayScriptComposing = false;
                  state.gatewayDrawerDraft = null;
                  state.gatewayToolsServerId = null;
                  state.gatewayToolsQuery = "";
                  state.gatewayToolsComposing = false;
                  state.gatewaySearchComposing = false;
                }
                state.tab = id;
                if (id === "project-backups") void refreshBackups();
                if (id === "gateway") {
                  const overview = state.overview;
                  void api.backend.invoke("gateway/runtime", { includeMemory: true })
                    .then((rt) => {
                      if (overview !== state.overview || state.gatewayConfigBusy || state.gatewayBusy || state.gatewayBusyIds?.size) return;
                      state.gatewayRuntime = rt;
                      render();
                    })
                    .catch(() => {});
                }
                render();
              },
            },
            [
              icon(glyph, 16),
              el("span", { text: label }),
            ],
          ),
        ),
      ),
      syncFeedback ? el("div", { className: "mh-nav-sync" }, [syncFeedback]) : null,
    ]);
  }

  const ctx = {
    state,
    api,
    t,
    render,
    refreshOverview,
    showToast,
    sortedTargets,
    managedTargets,
    openUnifiedAddModal,
    openServerEditor,
    openCloneServerModal,
    applySingleServer,
    revertSingleServer,
    probeServer,
    probeSelectedServers,
    startOAuthLogin,
    cancelOAuthLogin,
    refreshOAuthToken,
    logoutOAuth,
    openOAuthConfirmModal,
    openOAuthSyncModal,
    applyOAuthHeaderToTargets,
    maybeProbeUncheckedAuthHints,
    copyOAuthLink,
    copyServerJson,
    ensureTargetRawPreview,
    invalidateTargetRawPreview,
  };

  function captureFocusState() {
    const active = root.activeElement || document.activeElement;
    if (!active || (typeof rootEl.contains === "function" && !rootEl.contains(active))) return null;
    const key = active?.getAttribute?.("data-keep-focus");
    if (!key) return null;
    return {
      key,
      start: typeof active.selectionStart === "number" ? active.selectionStart : null,
      end: typeof active.selectionEnd === "number" ? active.selectionEnd : null,
      scrollTop: active.scrollTop || 0,
      scrollLeft: active.scrollLeft || 0,
    };
  }

  function restoreFocusState(focusInfo) {
    if (!focusInfo) return;
    const target = Array.from(rootEl.querySelectorAll("[data-keep-focus]")).find(
      (el) => el.getAttribute("data-keep-focus") === focusInfo.key,
    );
    if (!target) return;
    target.focus({ preventScroll: true });
    target.scrollTop = focusInfo.scrollTop;
    target.scrollLeft = focusInfo.scrollLeft;
    target.dispatchEvent?.(new Event("scroll"));
    if (focusInfo.start !== null && focusInfo.end !== null && typeof target.setSelectionRange === "function") {
      try {
        target.setSelectionRange(focusInfo.start, focusInfo.end);
      } catch {
        // Ignore input types that reject setSelectionRange
      }
    }
  }

  const panelScroll = new Map();
  let lastRenderedModal = null;
  let modalOpenerDesc = null;

  function describeShellControl(shellEl, node) {
    if (
      !shellEl ||
      !node ||
      (typeof shellEl.contains === "function" && !shellEl.contains(node)) ||
      !node.closest?.(".mh-shell")
    ) {
      return null;
    }
    const tag = (node.tagName || node.tag || "").toLowerCase();
    if (!tag) return null;
    const keepFocus = node.getAttribute?.("data-keep-focus") || null;
    const ariaLabel = node.getAttribute?.("aria-label") || null;
    const className = node.className || "";
    const text = (node.textContent || "").trim();
    const candidates = Array.from(shellEl.querySelectorAll(tag)).filter(
      (n) => (n.className || "") === className && (n.textContent || "").trim() === text,
    );
    const index = Math.max(0, candidates.indexOf(node));
    return { tag, keepFocus, ariaLabel, className, text, index };
  }

  function findShellControl(shellEl, desc) {
    if (!shellEl || !desc) return null;
    if (desc.keepFocus) {
      const byKey = Array.from(shellEl.querySelectorAll("[data-keep-focus]")).find(
        (n) => n.getAttribute("data-keep-focus") === desc.keepFocus,
      );
      if (byKey && !byKey.disabled) return byKey;
    }
    if (desc.ariaLabel) {
      const byLabel = Array.from(shellEl.querySelectorAll(desc.tag)).find(
        (n) => n.getAttribute("aria-label") === desc.ariaLabel && !n.disabled,
      );
      if (byLabel) return byLabel;
    }
    const candidates = Array.from(shellEl.querySelectorAll(desc.tag)).filter(
      (n) => (n.className || "") === desc.className && (n.textContent || "").trim() === desc.text && !n.disabled,
    );
    return candidates[desc.index] || candidates[0] || null;
  }

  let lastRenderedDrawer = null;
  let drawerOpenerDesc = null;

  function render() {
    if (disposed || api.signal?.aborted) return;
    const focusInfo = captureFocusState();
    const prevModal = lastRenderedModal;
    let drawer = state.tab === "gateway" && (state.gatewayConfigOpen ? "config" : state.gatewayToolsServerId || null);
    const prevDrawer = lastRenderedDrawer;
    const activeBeforeRender = root.activeElement || document.activeElement;
    const previousShell = drawer || prevDrawer ? rootEl.querySelector(".mh-shell") : null;
    if (drawer && !prevDrawer) drawerOpenerDesc = describeShellControl(previousShell, activeBeforeRender);
    const drawerFocusDesc = drawer && prevDrawer
      ? describeShellControl(previousShell, activeBeforeRender) : null;
    if (!prevModal && state.modal) {
      const active = root.activeElement || document.activeElement;
      modalOpenerDesc = describeShellControl(rootEl.querySelector(".mh-shell"), active);
    }
    const modalScroll = new Map();
    for (const node of rootEl.querySelectorAll("[data-scroll-region]")) {
      const key = node.getAttribute("data-scroll-region");
      if (node.closest(".mh-shell")) panelScroll.set(key, node.scrollTop);
      else if (lastRenderedModal === state.modal) modalScroll.set(key, node.scrollTop);
    }

    let bodyContent;
    if (state.tab === "servers") bodyContent = renderServersTab(ctx);
    else if (state.tab === "targets") {
      const targetList = sortedTargets();
      const detectedTargets = targetList.filter(tg => tg.detected || tg.configDetected || tg.exists || tg.manual || tg.custom || tg.overridden || tg.enabled);
      const selectedTarget = targetList.find(tg => tg.id === state.selectedTargetId) || detectedTargets[0] || targetList[0] || null;
      if (selectedTarget) {
        state.selectedTargetId = selectedTarget.id;
        ensureTargetRawPreview(selectedTarget);
      }
      bodyContent = renderTargetsTab(ctx);
    } else if (state.tab === "gateway") bodyContent = renderGatewayTab(ctx);
    else if (state.tab === "autosync") bodyContent = renderAutoSyncTab(ctx);
    else bodyContent = renderProjectAndBackupsTab(ctx);

    // A service can disappear in a probe response while its drawer is open.
    if (drawer && !bodyContent.querySelector('[role="dialog"]')) drawer = null;
    // Re-renders replace the drawer DOM too. Only animate an actual open/switch,
    // not dropdown, draft, copy-feedback or search updates inside the same drawer.
    if (drawer && drawer !== prevDrawer) {
      const layer = bodyContent.querySelector(".mh-gw-drawer-backdrop");
      if (layer) layer.className += " is-entering";
    }
    const shell = el("div", { className: "mh-shell" }, [
      renderHeader(),
      renderTabs(),
      bodyContent,
    ]);

    if (drawer) {
      for (const child of shell.children) {
        if (child !== bodyContent) child.setAttribute("inert", "");
      }
    }
    const modalEl = renderModal(ctx);
    if (modalEl) shell.setAttribute("inert", "");
    rootEl.replaceChildren(...(modalEl ? [shell, modalEl] : [shell]));
    lastRenderedModal = state.modal;
    lastRenderedDrawer = drawer;
    for (const node of rootEl.querySelectorAll("[data-scroll-region]")) {
      const positions = node.closest(".mh-shell") ? panelScroll : modalScroll;
      const top = positions.get(node.getAttribute("data-scroll-region"));
      if (top) node.scrollTop = top;
    }
    toastContainer = null;
    renderToasts();
    restoreFocusState(focusInfo);
    if (state.pendingFocusKey) {
      const key = state.pendingFocusKey;
      state.pendingFocusKey = null;
      const pendingTarget = Array.from(rootEl.querySelectorAll("[data-keep-focus]")).find(
        (n) => n.getAttribute("data-keep-focus") === key,
      );
      if (pendingTarget) {
        pendingTarget.focus({ preventScroll: true });
        if (typeof pendingTarget.value === "string" && typeof pendingTarget.setSelectionRange === "function") {
          try {
            const len = pendingTarget.value.length;
            pendingTarget.setSelectionRange(len, len);
          } catch {
            // Ignore input types that reject setSelectionRange
          }
        }
      }
    } else if (prevModal && !state.modal) {
      const opener = findShellControl(shell, modalOpenerDesc) || shell.querySelector('[role="tab"]');
      modalOpenerDesc = null;
      if (opener && !focusInfo) {
        opener.focus({ preventScroll: true });
      }
    }
    if (!state.modal && drawer) {
      const dialog = rootEl.querySelector('[role="dialog"]');
      const preserved = focusInfo && dialog?.contains(root.activeElement || document.activeElement);
      if (!preserved) (findShellControl(dialog, drawerFocusDesc) || dialog)?.focus({ preventScroll: true });
    } else if (!state.modal && prevDrawer && !drawer) {
      (findShellControl(shell, drawerOpenerDesc) || shell.querySelector('[role="tab"]'))?.focus({ preventScroll: true });
      drawerOpenerDesc = null;
    }
    // On open or a step transition, place focus inside the dialog without stealing
    // a preserved editor/search caret on subsequent renders.
    if (modalEl && (!focusInfo || !(root.activeElement || document.activeElement)?.isConnected)) {
      modalEl.querySelector('[role="dialog"]')?.focus({ preventScroll: true });
    }
    headerTextAligner.schedule();
  }

  // Zero-I/O revision heartbeat so background auto-sync updates reflect automatically in UI
  let pollInFlight = false;
  const pollTimer = setInterval(async () => {
    if (disposed || api.signal.aborted) return;
    refreshRelativeSyncTime();
    if (pollInFlight || state.loading || state.syncing || state.gatewayBusy || state.gatewayConfigBusy ||
        state.gatewayConfigOpen || state.gatewayToolsServerId || state.gatewayBusyIds?.size || state.modal || state.searchComposing || state.projectDirComposing || state.gatewaySearchComposing) {
      return;
    }
    const { revision: knownRev, revisionEpoch: knownEpoch } = state.overview ?? {};
    if (!knownRev) return;
    pollInFlight = true;
    try {
      const res = await api.backend.invoke("overview/revision");
      if (disposed || api.signal.aborted) return;
      if (res && typeof res.revision === "number" &&
          (res.revision !== knownRev || res.revisionEpoch !== knownEpoch)) {
        await refreshOverview(true);
      } else if (state.overview?.gateway?.enabled && state.overview.gateway.runtimeMode === "daemon" &&
          state.overview.features?.gatewayEnabled !== false && ["gateway", "servers", "targets"].includes(state.tab)) {
        const overview = state.overview;
        const runtime = await api.backend.invoke("gateway/runtime", { includeMemory: false });
        if (overview === state.overview && !state.gatewayConfigBusy && !state.gatewayBusy && !state.gatewayBusyIds?.size) {
          const prev = state.gatewayRuntime;
          if (prev?.listening && runtime.listening) {
            runtime.upstreamsMemoryBytes = runtime.upstreams.reduce((sum, upstream) => {
              const previousMemory = prev.upstreams?.find((entry) => entry.serverId === upstream.serverId && entry.pid === upstream.pid)?.memoryBytes || 0;
              upstream.memoryBytes = previousMemory;
              return sum + previousMemory;
            }, 0);
          }
          if (JSON.stringify(prev) !== JSON.stringify(runtime)) {
            state.gatewayRuntime = runtime;
            render();
          }
        }
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      pollInFlight = false;
    }
  }, 2500);
  api.signal.addEventListener("abort", () => {
    disposed = true;
    state._gwDisposed = true;
    if (state._gwCopiedTimer) {
      clearTimeout(state._gwCopiedTimer);
      state._gwCopiedTimer = null;
    }
    if (state._copiedPathTimer) {
      clearTimeout(state._copiedPathTimer);
      state._copiedPathTimer = null;
    }
    clearInterval(pollTimer);
  }, { once: true });

  render();
  await refreshOverview(false);

  return () => {
    disposed = true;
    headerTextAligner.dispose();
    state._gwDisposed = true;
    if (state._gwCopiedTimer) {
      clearTimeout(state._gwCopiedTimer);
      state._gwCopiedTimer = null;
    }
    if (state._copiedPathTimer) {
      clearTimeout(state._copiedPathTimer);
      state._copiedPathTimer = null;
    }
    clearInterval(pollTimer);
    clearToastTimers();
    stopAllOAuthPolling();
    unsubLocale();
    unsubTheme();
    if (typeof rootEl.remove === "function") {
      rootEl.remove();
    } else if (Array.isArray(root.children)) {
      root.replaceChildren(...root.children.filter((c) => c !== rootEl));
    }
  };
}
