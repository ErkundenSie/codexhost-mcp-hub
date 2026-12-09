/** Client master/detail view; all native editing, per-AI MCP toggles, and custom-path actions stay on real APIs. */
import { resolveTargetServerName } from "../../shared/models.mjs";
import { el, icon, pathText } from "../dom.mjs";

export function targetFormat(target) {
  return target.format === "codex-toml" ? "TOML" : target.format?.endsWith("-yaml") ? "YAML" : /vscode|zed|jsonc/.test(target.format || "") ? "JSONC" : "JSON";
}
function formatMcpTransport(transport) {
  const raw = String(transport?.type || "").toLowerCase();
  if (!raw) return "";
  return raw === "stdio" ? "stdio" : raw.toUpperCase();
}
export function renderTargetsTab(ctx) {
  const { state, api, t, render, showToast, sortedTargets } = ctx;
  const targets = sortedTargets();
  const detected = targets.filter(tg => tg.detected || tg.exists || tg.custom || tg.overridden || tg.enabled);
  const hidden = targets.filter(tg => !detected.includes(tg));
  const visibleCount = state.showUninstalledTargets ? targets.length : detected.length;
  const compact = visibleCount <= 2;
  const layoutClass = `mh-targets-split ${compact ? "is-compact" : ""}`;
  const selected = targets.find(tg => tg.id === state.selectedTargetId) || detected[0] || hidden[0];
  if (selected) state.selectedTargetId = selected.id;
  async function run(method, params, done) {
    try { state.overview = await api.backend.invoke(method, params); done?.(); render(); }
    catch (err) { showToast(err.message || String(err), true); }
  }
  async function openConfigEditor(tg) {
    try {
      const raw = await api.backend.invoke("targets/read-raw", { targetId: tg.id });
      state.selectedTargetId = tg.id;
      state.editingTargetPathId = null;
      state.modal = { type: "edit-config", ...raw, draft: raw.rawText, error: null };
      render();
    } catch (err) { showToast(err.message || String(err), true); }
  }
  function clientRow(tg) {
    return el("div", { className: `mh-client-row ${selected?.id === tg.id ? "is-selected" : ""}` }, [
      el("button", { className: "mh-client-select", "aria-pressed": String(selected?.id === tg.id),
        "data-keep-focus": `client-select-${tg.id}`,
        onClick: () => { state.selectedTargetId = tg.id; state.editingTargetPathId = null; render(); } }, [
        el("span", { className: "mh-avatar", text: tg.name.charAt(0).toUpperCase() }),
        el("span", { className: "mh-client-copy" }, [el("strong", { text: tg.name }), el("small", { text: `${targetFormat(tg)} · ${t("clientConfigSummary")}` })]),
      ]),
      el("button", { className: "mh-client-edit", "aria-label": `${t("targetEditConfig")} · ${tg.name}`, onClick: () => openConfigEditor(tg) }, [
        el("span", { className: "mh-client-count", text: t("targetNativeCount", { count: tg.nativeCount || 0 }) }), icon("chevron", 16),
      ]),
    ]);
  }
  const list = el("div", { className: `mh-panel mh-clients-list ${visibleCount === 1 ? "is-single" : ""}` }, [
    el("div", { className: "mh-panel-head" }, [
      el("div", { className: "mh-clients-title" }, [el("h3", { text: t("targetsPanelTitle") }), el("span", { className: "mh-tag", text: detected.length })]),
      el("button", { className: "mh-btn mh-btn-sm", text: t("btnAddCustomTargetShort"),
        onClick: () => { state.modal = { type: "add-custom-target" }; render(); } }),
    ]),
    el("div", { className: "mh-clients-body", "data-scroll-region": "target-clients" }, [
      ...detected.map(clientRow),
      hidden.length ? el("div", { className: "mh-panel-foot" }, [el("button", { className: "mh-btn-link", text: state.showUninstalledTargets ? t("targetsHideUninstalled") : t("targetsShowUninstalled"),
        onClick: () => { state.showUninstalledTargets = !state.showUninstalledTargets; render(); } }, [el("span", { className: "mh-inline-count", text: hidden.length })])]) : null,
      ...(state.showUninstalledTargets ? hidden.map(clientRow) : []),
    ]),
  ]);
  if (!selected) return el("div", { className: layoutClass }, [list]);
  const tg = selected;
  const editing = state.editingTargetPathId === tg.id;
  const managedIds = new Set(detected.map(x => x.id));
  const hubServers = (state.overview?.servers ?? [])
    .filter(s => !s.isBuiltin)
    .sort((a, b) => a.name.localeCompare(b.name) || (a.alias || "").localeCompare(b.alias || ""));
  const nameCounts = new Map();
  for (const s of hubServers) nameCounts.set(s.name, (nameCounts.get(s.name) || 0) + 1);
  const hubNameSet = new Set();
  for (const s of hubServers) {
    hubNameSet.add(s.name.toLowerCase());
    hubNameSet.add(resolveTargetServerName(s.name, tg).toLowerCase());
  }
  const nativeOnly = (tg.nativeServers || []).filter(ns => !ns.isBuiltin && !hubNameSet.has(ns.name.toLowerCase()));
  const mcpItems = [
    ...hubServers.map(s => ({
      id: s.id,
      label: (nameCounts.get(s.name) || 0) > 1 ? `${s.name} · ${s.alias || t("variantDefaultLabel")}` : s.name,
      transportLabel: formatMcpTransport(s.transport),
      isOn: s.enabled !== false && ((s.targets ?? []).includes(tg.id) || s.targetStatuses?.[tg.id] === "synced"),
      server: s,
      unmanaged: false,
    })),
    ...nativeOnly.map(ns => ({
      id: `native:${ns.name}`,
      label: ns.name,
      transportLabel: formatMcpTransport(ns.transport),
      isOn: ns.enabled !== false,
      server: null,
      unmanaged: true,
    })),
  ];

  async function toggleTargetMcp(server, enable) {
    if (state.applyingServerIds?.has(server.id) || state.syncing) return;
    state.applyingServerIds?.add(server.id);
    state.syncing = true;
    render();
    try {
      if (enable) {
        const siblings = hubServers.filter(o => o.id !== server.id && o.name === server.name && (o.targets ?? []).includes(tg.id));
        for (const sib of siblings) {
          const sibNext = (sib.targets ?? []).filter(tid => tid !== tg.id);
          const sibActive = sibNext.some(tid => managedIds.has(tid));
          await api.backend.invoke("servers/set-targets", { id: sib.id, targets: sibNext, autoEnable: sibActive, enabled: sibActive });
        }
      }
      const nextSet = new Set(server.targets ?? []);
      if (enable) nextSet.add(tg.id);
      else nextSet.delete(tg.id);
      const nextTargets = [...nextSet];
      const hasActive = nextTargets.some(tid => managedIds.has(tid));
      state.overview = await api.backend.invoke("servers/set-targets", {
        id: server.id,
        targets: nextTargets,
        autoEnable: enable || hasActive,
        enabled: enable ? true : hasActive,
      });
      const res = await api.backend.invoke("servers/apply-single", { id: server.id });
      state.overview = res.overview;
      if (res.errorCount > 0) {
        showToast(t("syncPartialErr", { count: res.errorCount }), true);
      } else if (res.updatedCount > 0) {
        showToast(t("syncDone", { count: res.updatedCount }));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.applyingServerIds?.delete(server.id);
      state.syncing = false;
      render();
    }
  }

  const chipsId = `target-mcp-${tg.id}`;
  const savePath = () =>
    run("targets/set-path", { targetId: tg.id, configPath: pathInput.value }, () => {
      state.editingTargetPathId = null;
    });
  const cancelPath = () => {
    state.editingTargetPathId = null;
    render();
  };
  const pathInput = editing ? el("input", { className: "mh-input mh-path-input", value: state.editingTargetPathDraft ?? tg.configPath,
    onInput: e => { state.editingTargetPathDraft = e.target.value; },
    onKeydown: e => {
      if (e.isComposing) return;
      if (e.key === "Enter") {
        e.preventDefault();
        return savePath();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancelPath();
      }
    },
    "aria-label": t("customTargetPath"), "data-keep-focus": `target-path-${tg.id}` }) : null;
  const detail = el("div", { className: "mh-panel mh-client-detail" }, [
    el("div", { className: "mh-client-detail-body", "data-scroll-region": `target-detail-${tg.id}` }, [
      el("div", { className: "mh-detail-heading" }, [
        el("span", { className: "mh-avatar", text: tg.name.charAt(0).toUpperCase() }),
        el("div", {}, [el("h3", { text: tg.name }), el("span", { className: `mh-status-pill ${tg.detected || tg.exists ? "is-ok" : "is-muted"}` }, [el("span", { className: "mh-dot" }), el("span", { text: tg.detected || tg.exists ? t("clientDetected") : t("badgeNotFound") })])]),
        tg.custom && !editing ? el("button", { className: "mh-btn-link mh-target-delete", text: t("targetDeleteCustom"),
          onClick: () => void run("targets/custom-remove", { targetId: tg.id }, () => {
            state.selectedTargetId = null;
          }) }) : null,
      ]),
      tg.error ? el("div", { className: "mh-hint-box mh-text-danger", text: tg.error }) : null,
      el("div", { className: "mh-detail-section" }, [
        el("div", { className: "mh-detail-section-head" }, [
          el("span", { text: t("configFile") }),
          !editing ? el("button", { className: "mh-btn-link", text: t("targetEditPath"), onClick: () => { state.editingTargetPathId = tg.id; state.editingTargetPathDraft = tg.configPath; state.pendingFocusKey = `target-path-${tg.id}`; render(); } }) : null,
        ]),
        editing ? el("div", { className: "mh-path-editor" }, [pathInput, el("div", { className: "mh-actions mh-path-edit-actions" }, [
          tg.overridden ? el("button", { className: "mh-btn mh-path-reset", text: t("targetResetPath"), onClick: () => void run("targets/set-path", { targetId: tg.id, configPath: "" }, () => { state.editingTargetPathId = null; }) }) : null,
          el("button", { className: "mh-btn", text: t("btnCancel"), onClick: cancelPath }),
          el("button", { className: "mh-btn mh-btn-primary", text: t("btnSave"), onClick: savePath }),
        ])]) : el("div", { className: "mh-detail-path", title: tg.configPath }, pathText(tg.configPath)),
      ]),
      el("div", { className: "mh-detail-section mh-detail-section-head" }, [el("span", { text: t("configFormat") }), el("strong", { text: targetFormat(tg) })]),
      el("div", { className: "mh-detail-section mh-target-mcp-section" }, [
        el("div", { className: "mh-detail-section-head mh-target-mcp-head" }, [
          el("span", { text: `${t("currentMcp")} (${t("targetMcpCount", { count: mcpItems.length })})` }),
        ]),
        mcpItems.length === 0
          ? el("div", { className: "mh-row-sub", text: "—" })
          : el("div", { className: "mh-chips mh-target-chips", id: chipsId, "data-scroll-region": chipsId },
              mcpItems.map(item => {
                const targetReady = tg.enabled !== false;
                const busy = Boolean(item.server && (state.applyingServerIds?.has(item.server.id) || state.syncing));
                const interactive = Boolean(item.server && !item.unmanaged && targetReady);
                return el("div", {
                  className: `mh-target-mcp-card ${item.isOn ? "is-on" : ""} ${interactive ? "is-interactive" : ""}`,
                  title: item.unmanaged
                    ? `${item.label} · ${t("badgeUnmanaged")}`
                    : !targetReady
                      ? `${item.label} · ${t("badgeNotFound")}`
                      : item.label,
                  onClick: interactive
                    ? () => {
                        if (!busy) return toggleTargetMcp(item.server, !item.isOn);
                      }
                    : undefined,
                }, [
                  el("div", { className: "mh-target-mcp-meta" }, [
                    el("span", { className: "mh-target-mcp-name", text: item.label }),
                    item.transportLabel ? el("span", { className: "mh-target-mcp-type", text: item.transportLabel }) : null,
                  ]),
                  el("button", {
                    className: `mh-toggle-btn ${item.isOn ? "is-on" : ""}`,
                    role: "switch",
                    "aria-checked": String(item.isOn),
                    "aria-label": `${item.label} · ${tg.name}`,
                    disabled: item.unmanaged || !targetReady || busy,
                    title: item.unmanaged ? t("badgeUnmanaged") : !targetReady ? t("badgeNotFound") : undefined,
                    onClick: interactive
                      ? (e) => {
                          e?.stopPropagation?.();
                          return toggleTargetMcp(item.server, !item.isOn);
                        }
                      : undefined,
                  }, [el("span", { className: "mh-toggle-thumb" })]),
                ]);
              })),
      ]),
    ]),
    el("div", { className: "mh-client-detail-footer" }, [
      el("div", { className: "mh-notice" }, [icon("shield", 16), el("div", {}, [el("span", { text: t("saveSyncNotice") }), el("small", { text: t("saveSyncNoticeDesc") })])]),
      !editing ? el("button", { className: "mh-btn mh-btn-primary", title: t("targetEditConfig"),
        "aria-label": `${t("targetEditConfig")} · ${tg.name}`, onClick: () => openConfigEditor(tg) },
        [icon("edit", 14), el("span", { text: t("btnEdit") })]) : null,
    ]),
  ]);
  return el("div", { className: layoutClass }, [list, detail]);
}
