/** Compact MCP table, responsive cards, real connection state and account hierarchy. */
import { acceptOverview, el, formatTransportPreview, icon, selectDropdown } from "../dom.mjs";

export function computeServerCardChanges(server, managed) {
  const result = { synced: [], adds: [], overwrites: [], removes: [] };
  const keys = { synced: "synced", "pending-add": "adds", "pending-update": "overwrites", "pending-remove": "removes" };
  for (const target of managed) {
    const key = keys[server.targetStatuses?.[target.id]];
    if (key) result[key].push(target);
  }
  result.hasChanges = result.adds.length + result.overwrites.length + result.removes.length > 0;
  return result;
}

export function hasManualAuth(server) {
  const tr = server?.transport;
  if (!tr || tr.type === "stdio") return false;
  if (typeof tr.bearerTokenEnvVar === "string" && tr.bearerTokenEnvVar.trim().length > 0) return true;
  if (tr.headers && typeof tr.headers === "object") {
    for (const [k, v] of Object.entries(tr.headers)) {
      const key = k.toLowerCase().trim();
      const val = String(v ?? "").trim();
      if (!val) continue;
      if (key === "authorization" && server.oauthHeaderManaged) continue;
      if (
        key === "authorization" ||
        key === "x-api-key" ||
        key === "api-key" ||
        key === "x-auth-token" ||
        key.includes("token") ||
        key.includes("auth")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function connectionState(server, probe, oauthEnabled, gatewayCtx = null) {
  if (server.enabled === false) return { key: "statusDisabled", tone: "muted" };
  if (server.isGatewayHosted && gatewayCtx) {
    if (!gatewayCtx.listening) return { key: "statusGatewayOffline", tone: "warn" };
    const up = gatewayCtx.upstreamsById?.get(server.id);
    if (!up) return { key: "statusGatewayOffline", tone: "warn" };
    if (up.status === "error") return { key: "statusFailed", tone: "danger" };
    if (up.status === "running") return { key: "statusGatewayRunning", tone: "ok" };
    if (up.status === "starting") return { key: "statusTesting", tone: "info" };
    return { key: "statusReady", tone: "ready" };
  }
  if (probe?.viaGateway) probe = null;
  if (probe?.needsAuth) return { key: "statusLogin", tone: "warn" };
  if (probe?.ok) {
    return { key: "statusReady", tone: "ready" };
  }
  if (probe && !probe.ok) return { key: "statusFailed", tone: "danger" };
  if (server.oauth?.authenticated && !server.oauth?.expired) {
    return { key: "statusReady", tone: "ready" };
  }
  if (server.oauth?.expired) return { key: "statusLogin", tone: "warn" };
  if (oauthEnabled && !hasManualAuth(server) && server.oauthAuthHint?.needsAuth) {
    return { key: "statusLogin", tone: "warn" };
  }
  return { key: "statusUntested", tone: "muted" };
}

export function renderServersTab(ctx) {
  const { state, api, t, render, showToast, managedTargets, openUnifiedAddModal,
    openServerEditor, openCloneServerModal, applySingleServer, revertSingleServer, probeServer, probeSelectedServers,
    openOAuthConfirmModal, cancelOAuthLogin, refreshOAuthToken, logoutOAuth, copyOAuthLink, copyServerJson } = ctx;
  const all = state.overview?.servers ?? [];
  const managed = managedTargets();
  const oauthEnabled = Boolean(state.overview?.features?.oauthEnabled);
  const gw = state.overview?.gateway;
  const gwRuntime = state.gatewayRuntime || gw?.runtime || null;
  const gatewayCtx = gw?.enabled && state.overview?.features?.gatewayEnabled !== false
    ? {
        listening: Boolean(gwRuntime?.listening),
        routingMode: gw.routingMode || "per-server",
        perServerCodeMode: Boolean(gw.perServerCodeMode),
        codeModeCoexist: Boolean(gw.codeModeCoexist),
        perServerCodeOverrides: gw.perServerCodeOverrides && typeof gw.perServerCodeOverrides === "object"
          ? gw.perServerCodeOverrides
          : null,
        port: gwRuntime?.port || gw.port || 18766,
        upstreamsById: new Map((gwRuntime?.upstreams ?? []).map((u) => [u.serverId, u])),
      }
    : null;
  const groups = new Map();
  for (const s of all) { if (!groups.has(s.name)) groups.set(s.name, []); groups.get(s.name).push(s); }
  const ids = new Set(all.map(s => s.id));
  for (const id of state.selectedServerIds) if (!ids.has(id)) state.selectedServerIds.delete(id);
  const needsAttention = s => ["warn", "danger"].includes(connectionState(s, state.probes[s.id], oauthEnabled, gatewayCtx).tone);
  const attentionCount = [...groups.values()].filter(v => v.some(needsAttention)).length;
  const q = state.search.trim().toLowerCase();
  const visible = [...groups.values()].filter(v => v.some(s =>
    (!q || `${s.name} ${s.alias || ""} ${s.description || ""} ${formatTransportPreview(s.transport)}`.toLowerCase().includes(q)) &&
    (state.transportFilter === "all" || s.transport?.type === state.transportFilter) &&
    (state.statusFilter !== "attention" || needsAttention(s))));
  const filtered = visible.flat();
  const count = state.overview?.summary?.newImportableCount ?? 0;
  async function copyPathText(value, copiedId) {
    try {
      await navigator.clipboard.writeText(value);
      if (api?.signal?.aborted || state._gwDisposed) return;
      showToast(t("btnCopied"));
      if (copiedId) {
        if (state._copiedPathTimer) clearTimeout(state._copiedPathTimer);
        state.copiedPathId = copiedId;
        render();
        state._copiedPathTimer = setTimeout(() => {
          state._copiedPathTimer = null;
          if (state.copiedPathId === copiedId) {
            state.copiedPathId = null;
            render();
          }
        }, 1800);
      }
    } catch {
      showToast(t("gatewayCopyFailed"), true);
    }
  }
  const toggleIds = (servers, on) => { for (const s of servers) on ? state.selectedServerIds.add(s.id) : state.selectedServerIds.delete(s.id); render(); };
  const checkbox = (servers, label) => {
    const selected = servers.filter(s => state.selectedServerIds.has(s.id)).length;
    const input = el("input", { type: "checkbox", "aria-label": label,
      checked: selected > 0 && selected === servers.length,
      onChange: e => toggleIds(servers, e.target.checked) });
    input.indeterminate = selected > 0 && selected < servers.length;
    return input;
  };
  const transportLabels = { all: t("filterType"), http: "HTTP", sse: "SSE", stdio: "stdio" };
  const toolbar = el("div", { className: "mh-toolbar" }, [
    el("div", { className: "mh-toolbar-filters" }, [
      el("div", { className: "mh-status-filter", role: "group", "aria-label": t("filterStatus") },
        [["all", "filterAll", groups.size], ["attention", "filterAttention", attentionCount]].map(([id, key, n]) =>
          el("button", { className: state.statusFilter === id ? "is-active" : "", "aria-pressed": String(state.statusFilter === id),
            onClick: () => { state.statusFilter = id; render(); } }, [el("span", { text: t(key) }), el("span", { className: `mh-filter-count ${id === "attention" && n > 0 ? "is-warn" : ""}`, text: n })]))),
      count > 0 && !q ? el("span", { className: "mh-toolbar-divider", "aria-hidden": "true" }) : null,
      count > 0 && !q ? el("button", { className: "mh-discover-pill", text: t("discoverImport", { count }), onClick: () => openUnifiedAddModal("import") }) : null,
    ]),
    el("div", { className: "mh-toolbar-search" }, [
      el("div", { className: "mh-search-wrap" }, [icon("search", 16),
        el("input", { className: "mh-input mh-search", type: "search", "data-keep-focus": "server-search",
          placeholder: t("searchPlaceholder"), "aria-label": t("searchPlaceholder"), value: state.search,
          onCompositionstart: () => { state.searchComposing = true; },
          onCompositionend: e => { state.searchComposing = false; state.search = e.target.value; render(); },
          onInput: e => { state.search = e.target.value; if (!state.searchComposing) render(); } })]),
      selectDropdown({
        id: "servers-transport-filter",
        state,
        render,
        value: state.transportFilter,
        options: Object.entries(transportLabels).map(([value, label]) => ({ value, label })),
        ariaLabel: t("filterType"),
        keepFocus: "transport-filter",
        wrapClassName: "mh-type-filter-wrap",
        triggerClassName: "mh-type-filter",
        align: "right",
        minMenuWidth: 132,
        onChange: (nextVal) => {
          state.transportFilter = nextVal;
          render();
        },
      }),
    ]),
  ]);
  const selected = all.filter(s => state.selectedServerIds.has(s.id));
  const openBatch = mode => {
    state.modal = { type: "batch-apply", step: 2, fromWizard: false, mode, ids: selected.map(s => s.id), targets: new Set(), skipExisting: mode === "add" };
    render();
  };
  const batchBar = selected.length ? el("div", { className: "mh-batch-bar" }, [
    el("div", { className: "mh-batch-summary" }, [
      el("strong", { text: t("batchSelectedLabel", { count: selected.length, names: selected.slice(0, 3).map(s => s.alias ? `${s.name} · ${s.alias}` : s.name).join("、") + (selected.length > 3 ? "…" : "") }) }),
      state.batchProbe ? el("small", { className: "mh-batch-progress", role: "status", text: t("batchTestProgress", { done: state.batchProbe.completed, total: state.batchProbe.total }) }) : null,
    ]),
    el("div", { className: "mh-actions" }, [
      el("button", { className: "mh-btn mh-btn-primary", text: t("batchAddBtn"), onClick: () => openBatch("add") }),
      el("button", { className: "mh-btn", text: t("batchRemoveBtn"), onClick: () => openBatch("remove") }),
      el("button", { className: `mh-btn ${state.batchProbe ? "is-busy" : ""}`, disabled: Boolean(state.batchProbe), "aria-busy": String(Boolean(state.batchProbe)),
        text: t("batchTestBtn"),
        onClick: () => void probeSelectedServers(selected) }),
      el("button", { className: "mh-btn-link mh-batch-deselect", text: t("batchClearSelection"), onClick: () => { state.selectedServerIds.clear(); render(); } }),
    ])]) : null;

  function moreMenu(s, showTest = false, menuKey = s.id, triggerLabel = s.name) {
    const open = state.openMoreId === menuKey;
    const item = (key, glyph, action, danger = false) => el("button", { className: `mh-more-item ${danger ? "is-danger" : ""}`, role: "menuitem",
      onClick: () => { state.openMoreId = null; action(); } }, [icon(glyph), el("span", { text: t(key) })]);
    const isUrl = s.transport?.type !== "stdio";
    const menu = open ? el("div", { className: "mh-more-menu", role: "menu", "aria-label": t("moreActions") }, [
      showTest ? item("testConnection", "test", () => void probeServer(s)) : null,
      item("btnCopyJson", "copy", () => { void copyServerJson(s); render(); }),
      item("addVariant", "plus", () => openCloneServerModal(s)),
      oauthEnabled && isUrl ? item("manageOAuth", "key", () => {
        state.modal = { type: "oauth-accounts", serverId: s.id }; render();
      }) : null,
      computeServerCardChanges(s, managed).hasChanges ? item("btnRevert", "copy", () => void revertSingleServer(s)) : null,
      el("div", { className: "mh-more-sep", role: "separator" }),
      item("deleteConfig", "trash", () => { state.modal = { type: "confirm-delete", server: s }; render(); }, true),
    ]) : null;
    const trigger = el("button", { className: `mh-btn mh-more-trigger ${open ? "is-active" : ""}`, text: "···", "aria-label": `${t("moreActions")} · ${triggerLabel}`,
      "aria-expanded": String(open), "aria-haspopup": "menu", onClick: e => { e.stopPropagation(); state.openMoreId = open ? null : menuKey; render(); } });
    if (menu) window.requestAnimationFrame?.(() => {
      if (!menu.isConnected) return;
      const rect = trigger.getBoundingClientRect();
      const height = menu.getBoundingClientRect().height;
      menu.style.position = "fixed";
      menu.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
      menu.style.top = `${rect.bottom + 6 + height > window.innerHeight ? Math.max(8, rect.top - height - 6) : rect.bottom + 6}px`;
    });
    return el("div", { className: "mh-more-wrap" }, [trigger, menu]);
  }
  function statusPill(s) {
    const probing = state.probingIds.has(s.id);
    const st = probing
      ? { key: "statusTesting", tone: "info" }
      : state.oauthPendingById[s.id]
        ? { key: "statusAuthorizing", tone: "info" }
        : connectionState(s, state.probes[s.id], oauthEnabled, gatewayCtx);
    const gwUp = s.isGatewayHosted ? gatewayCtx?.upstreamsById?.get(s.id) : null;
    const tip =
      s.isGatewayHosted && gwUp && typeof gwUp.cachedToolCount === "number"
        ? `${t(st.key)} · ${t("toolCount", { count: gwUp.cachedToolCount })}`
        : undefined;
    return el("span", { className: `mh-status-pill is-${st.tone} ${probing ? "is-pulsing" : ""}`, title: tip }, [el("span", { className: "mh-dot" }), el("span", { text: t(st.key) })]);
  }
  function row(s, variants = null, child = false, isLastChild = false) {
    const grouped = variants?.length > 1;
    const changes = computeServerCardChanges(s, managed);
    const error = !state.probes[s.id]?.ok ? state.probes[s.id]?.error : null;
    const timeout = error?.match(/^Timeout after (\d+)ms$/);
    const pending = !grouped ? state.oauthPendingById[s.id] : null;
    const oauthBusy = Boolean(state.oauthBusyIds?.has(s.id));
    const login = connectionState(s, state.probes[s.id], oauthEnabled, gatewayCtx).key === "statusLogin" && oauthEnabled;
    const expanded = state.expandedGroups.has(s.name);
    const managedIds = new Set(managed.map(tg => tg.id));
    const selectedManagedIds = (s.targets ?? []).filter(id => managedIds.has(id));
    const hiddenTargetIds = (s.targets ?? []).filter(id => !managedIds.has(id));
    const effective = grouped ? new Set(variants.flatMap(v => managed.filter(tg => v.targetStatuses?.[tg.id] === "synced").map(tg => tg.id))).size : changes.synced.length;
    const isEnabled = s.enabled !== false && (selectedManagedIds.length > 0 || effective > 0);
    const isToggleOn = isEnabled || (state.modal?.type === "server-targets" && state.modal.fromEnableToggle && state.modal.serverId === s.id);
    const countText = changes.hasChanges && !grouped ? t("effectiveCount", { count: effective }) : effective ? t("syncedAiCount", { count: effective }) : "—";
    const button = (text, onClick, { className = "", busy = false, glyph, title } = {}) => el("button", {
      className: `mh-btn mh-btn-sm ${glyph ? "mh-btn-has-glyph" : ""} ${className} ${busy ? "is-busy" : ""}`.trim(),
      title: title || (glyph ? text : undefined),
      "aria-label": glyph ? `${text} · ${name}` : undefined,
      onClick, disabled: busy, "aria-busy": String(busy),
    }, [busy ? el("span", { className: "mh-spinner", "aria-hidden": "true" }) : glyph ? icon(glyph, 13) : null, el("span", { className: "mh-btn-label", text })]);
    const busy = state.probingIds.has(s.id) || Boolean(state.batchProbe?.ids.has(s.id)) || state.applyingServerIds.has(s.id) || state.oauthStartingIds?.has(s.id) || oauthBusy || Boolean(pending);
    const name = child ? s.alias || t("variantDefaultLabel") : s.name;
    const gwUp = s.isGatewayHosted ? gatewayCtx?.upstreamsById?.get(s.id) : null;
    const isPerServerCodeActive =
      gatewayCtx?.routingMode === "per-server"
        ? typeof gwUp?.perServerCodeActive === "boolean"
          ? gwUp.perServerCodeActive
          : gatewayCtx?.perServerCodeOverrides?.[s.id] === "direct"
            ? false
            : gatewayCtx?.perServerCodeOverrides?.[s.id] === "code"
              ? !Boolean(gatewayCtx?.codeModeCoexist)
              : Boolean(gatewayCtx?.perServerCodeMode)
        : false;
    const gwRouteLabel = s.isGatewayHosted
      ? gatewayCtx?.routingMode === "per-server"
        ? isPerServerCodeActive
          ? `/mcp/${gwUp?.slug || s.gatewaySlug || s.name} (Code · tools.*)`
          : `/mcp/${gwUp?.slug || s.gatewaySlug || s.name}`
        : gatewayCtx?.routingMode === "code"
          ? `/mcp/code (mcp.${gwUp?.slug || s.gatewaySlug || s.name}.*)`
          : `/mcp (${gwUp?.slug || s.gatewaySlug || s.name}__*)`
      : "";
    const transportLabel = s.isGatewayHosted
      ? t("transportViaGateway")
      : s.transport?.type === "stdio"
        ? "stdio"
        : s.transport?.type?.toUpperCase() || "HTTP";
    const transportPreview = grouped ? "" : formatTransportPreview(s.transport);
    const customDesc = String(s.description || "").trim();
    const description = grouped ? t("groupDescription") : customDesc || transportPreview;
    const canCopyPath = Boolean(!grouped && transportPreview && !customDesc);
    const isPathCopied = state.copiedPathId === s.id;
    const descriptionTip = transportPreview && transportPreview !== description ? `${description}\n${transportPreview}` : description;
    const isChecked = grouped ? variants.every(v => state.selectedServerIds.has(v.id)) : state.selectedServerIds.has(s.id);
    return el("div", { className: `mh-server-row ${child ? "is-child" : ""} ${isLastChild ? "is-child-last" : ""} ${grouped ? "is-group" : ""} ${isChecked ? "is-checked" : ""}`, role: "row" }, [
      el("div", { className: "mh-cell-check", role: "cell" }, [checkbox(grouped ? variants : [s], s.alias || s.name)]),
      el("div", { className: "mh-cell-name", role: "cell" }, [
        !child ? el("span", { className: "mh-avatar", text: s.name.toLowerCase().includes("ssh") ? ">" : s.name.charAt(0).toUpperCase() }) : null,
        el("div", { className: "mh-service-title" }, [
          el("strong", { className: "mh-service-name", text: name, title: name }),
          el("div", { className: "mh-service-meta" }, [
            canCopyPath
              ? el("button", {
                  type: "button",
                  className: `mh-service-desc mh-copy-path-btn ${isPathCopied ? "is-copied" : ""}`,
                  title: `${t("clickToCopyTip")}\n${transportPreview}`,
                  "aria-label": `${t("clickToCopyTip")} · ${name}`,
                  onClick: () => void copyPathText(transportPreview, s.id),
                }, [
                  el("span", { className: "mh-copy-path-text" }, [
                    el("span", { className: "mh-service-proto", text: `${transportLabel} · ` }),
                    description,
                  ]),
                  el("span", { className: "mh-copy-path-icon", "aria-hidden": "true" }, [
                    icon(isPathCopied ? "check" : "copy", 11),
                  ]),
                ])
              : el("span", { className: "mh-service-desc", title: descriptionTip }, [
                  !grouped ? el("span", { className: "mh-service-proto", text: `${transportLabel} · ` }) : null,
                  description,
                ]),
            grouped ? el("button", { className: "mh-variant-expand", "aria-expanded": String(expanded),
              onClick: () => { expanded ? state.expandedGroups.delete(s.name) : state.expandedGroups.add(s.name); render(); } },
              [el("span", { text: t("variantConfigCountBadge", { count: variants.length }) }), icon("chevronDown", 12)]) : null,
          ]),
          s.isLoopback ? el("span", { className: "mh-tag mh-tag-warn", text: t("badgeLoopback"), title: t("loopbackTip") }) : null,
          s.isBuiltin ? el("span", { className: "mh-tag mh-tag-warn", text: t("badgeBuiltinCard", { vendor: s.builtinVendor || "Vendor" }) }) : null,
          s.vscodeInputVars?.length ? el("span", { className: "mh-tag mh-tag-warn", text: t("badgeVscodeVars"), title: t("vscodeVarsTip", { vars: s.vscodeInputVars.join(", ") }) }) : null,
        ])]),
      el("div", { className: "mh-cell-transport", role: "cell", title: s.isGatewayHosted ? gwRouteLabel : undefined, text: transportLabel }),
      el("div", { className: "mh-cell-status", role: "cell" }, [statusPill(s),
        error ? el("span", { className: "mh-status-error", title: error,
          text: timeout ? t("connectionTimeout", { seconds: Number(timeout[1]) / 1000 }) : error,
        }) : null,
      ]),
      el("div", { className: "mh-cell-sync", role: "cell" }, [(() => {
        const formatNames = (list) => list.map(tg => tg.shortName || tg.name).join("、");
        const tipLines = !grouped ? [
          changes.synced.length ? `${t("tileStatusSynced")}：${formatNames(changes.synced)}` : "",
          changes.overwrites.length ? `${t("tileStatusUpdate")}：${formatNames(changes.overwrites)}` : "",
          changes.adds.length ? `${t("tileStatusAdd")}：${formatNames(changes.adds)}` : "",
          changes.removes.length ? `${t("tileStatusRemove")}：${formatNames(changes.removes)}` : "",
        ].filter(Boolean) : [];
        const pendingItems = !grouped ? [
          ["overwrites", "pendingUpdate", "tileStatusUpdate", "warn"],
          ["adds", "pendingAdd", "tileStatusAdd", "ok"],
          ["removes", "pendingRemove", "tileStatusRemove", "danger"],
        ].filter(([key]) => changes[key].length).map(([key, label, tipKey, tone]) => el("small", {
          className: `mh-text-${tone}`,
          title: `${t(tipKey)}：${changes[key].map(tg => tg.shortName || tg.name).join("、")}`,
          text: t(label, { count: changes[key].length }),
        })) : [];
        return el("button", {
          type: "button",
          className: "mh-sync-count",
          "aria-label": `${t("manageServerTargets")} · ${s.name}`,
          title: tipLines.length ? tipLines.join("\n") : undefined,
          onClick: () => {
            const initialTargets = s.enabled === false ? hiddenTargetIds : (s.targets ?? []);
            state.modal = { type: "server-targets", serverId: s.id, variantIds: (grouped ? variants : [s]).map(v => v.id), targets: new Set(initialTargets) };
            render();
          },
        }, [
          el("span", { className: "mh-sync-count-row" }, [
            el("span", { className: "mh-sync-count-main", text: countText }),
            el("span", { className: "mh-sync-count-arrow", "aria-hidden": "true" }, [icon("chevron", 12)]),
          ]),
          ...pendingItems,
        ]);
      })()]),
      el("div", { className: "mh-cell-toggle", role: "cell" }, [!grouped ? el("button", { className: `mh-toggle-btn ${isToggleOn ? "is-on" : ""}`, role: "switch", "aria-label": `${t("enableServer")} · ${s.name}`, "aria-checked": String(isToggleOn), disabled: state.applyingServerIds.has(s.id) || state.syncing,
        onClick: async () => {
          if (state.applyingServerIds.has(s.id) || state.syncing) return;
          if (!isEnabled) {
            state.modal = { type: "server-targets", serverId: s.id, variantIds: [s.id], targets: new Set(hiddenTargetIds), fromEnableToggle: true };
            render();
            return;
          }
          state.applyingServerIds.add(s.id);
          state.syncing = true;
          render();
          try {
            acceptOverview(state, await api.backend.invoke("servers/set-targets", { id: s.id, targets: hiddenTargetIds, autoEnable: false, enabled: false }));
            const res = await api.backend.invoke("servers/apply-single", { id: s.id });
            acceptOverview(state, res.overview);
            if (res.errorCount > 0) {
              showToast(t("syncPartialErr", { count: res.errorCount }), true);
            } else if (res.updatedCount > 0) {
              showToast(t("syncDone", { count: res.updatedCount }));
            }
          } catch (e) {
            showToast(String(e.message || e), true);
          } finally {
            state.applyingServerIds.delete(s.id);
            state.syncing = false;
            render();
          }
        } }, [el("span", { className: "mh-toggle-thumb" })]) : null]),
      el("div", { className: "mh-cell-actions", role: "cell" }, [
        grouped ? el("button", { className: `mh-btn mh-btn-sm mh-configs-toggle ${expanded ? "mh-btn-soft" : ""}`, "aria-expanded": String(expanded),
          onClick: () => { expanded ? state.expandedGroups.delete(s.name) : state.expandedGroups.add(s.name); render(); } },
          [icon("chevronDown", 14), el("span", { text: t("manageConfigs") })]) : null,
        grouped ? button(t("addShort"), () => openCloneServerModal(s), { glyph: "plus" }) : button(
          login || pending ? t("oauthBtnLogin") : changes.hasChanges ? t("btnApplyNow") : t("btnTest"),
          () => login ? openOAuthConfirmModal(s) : changes.hasChanges ? void applySingleServer(s) : void probeServer(s),
          { className: login ? "mh-btn-warning" : "", busy, glyph: login || pending || changes.hasChanges ? null : "test" }),
        !grouped ? button(t("btnEdit"), () => openServerEditor(s), { glyph: "edit" }) : null,
        moreMenu(s, !grouped && (login || Boolean(pending) || changes.hasChanges), grouped ? `\0group:${s.name}` : s.id, name),
      ]),
      pending ? el("div", { className: "mh-oauth-wait-bar" }, [
        el("div", { className: "mh-oauth-wait-copy" }, [
          el("strong", { text: t("oauthWaitTitle") }),
          el("span", { text: t("oauthWaitHint", { sec: Math.max(0, Math.ceil((pending.expiresAt - Date.now()) / 1000)) }) }),
        ]),
        el("div", { className: "mh-actions" }, [
          el("a", { className: "mh-btn mh-btn-sm mh-btn-soft", href: pending.authUrl, target: "_blank", rel: "noopener noreferrer", text: t("oauthWaitReopen") }),
          button(t("oauthWaitCopy"), () => void copyOAuthLink(pending.authUrl)),
          button(t("btnCancel"), () => void cancelOAuthLogin(s), { busy: oauthBusy }),
        ]),
      ]) : null,
    ]);
  }
  const safety = el("div", { className: "mh-safety-note" }, [icon("shield"), el("span", { text: t("backupSafety") })]);
  const empty = el("div", { className: "mh-empty" }, [icon("search", 26),
    el("h3", { text: all.length ? t("noResultsTitle") : t("emptyServersTitle") }),
    el("p", { text: all.length ? t("noResultsDesc") : t("emptyServersDesc") }),
    el("div", { className: "mh-actions" }, [el("button", { className: `mh-btn ${all.length ? "" : "mh-btn-primary"}`, text: all.length ? t("clearSearch") : t("btnAddUnified"),
      onClick: () => { if (all.length) { state.search = ""; state.statusFilter = "all"; state.transportFilter = "all"; render(); } else openUnifiedAddModal("json"); } }),
      !all.length ? el("button", { className: "mh-btn", text: t("scanImport"), onClick: () => openUnifiedAddModal("import") }) : null])]);
  return el("div", { className: "mh-servers" }, [toolbar, batchBar, visible.length ? el("div", { className: "mh-server-table", role: "table", "aria-label": t("tabServers") }, [
    el("div", { className: "mh-table-head", role: "row" }, [el("div", { role: "columnheader" }, [checkbox(filtered, t("btnSelectAll"))]),
      ...["columnService", "columnTransport", "columnStatus", "columnSynced", "columnEnabled", "columnActions"].map(key => el("div", { role: "columnheader", text: t(key) }))]),
    ...visible.flatMap(v => [row(v[0], v), ...(v.length > 1 && state.expandedGroups.has(v[0].name) ? v.map((s, idx) => row(s, null, true, idx === v.length - 1)) : [])]),
    el("div", { className: "mh-table-foot", text: t("totalMcps", { count: visible.length }) }),
  ]) : state.loading ? el("div", { className: "mh-empty", role: "status", text: t("loading") }) : empty, safety]);
}
