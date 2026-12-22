/** Master-Detail AI configuration view (left client sidebar + right workspace, collapsing cleanly on narrow panels). */
import { resolveTargetServerName } from "../../shared/models.mjs";
import { acceptOverview, el, icon, pathText } from "../dom.mjs";

export function targetFormat(target) {
  return target.format === "codex-toml" ? "TOML" : target.format?.endsWith("-yaml") ? "YAML" : target.supportsJsonc || /vscode|zed|jsonc/.test(target.format || "") ? "JSONC" : "JSON";
}
function formatMcpTransport(transport) {
  const raw = String(transport?.type || "").toLowerCase();
  if (!raw) return "";
  return raw === "stdio" ? "stdio" : raw.toUpperCase();
}
export function targetInstallationLabel(target) {
  if (target.installed || target.detected) return "clientInstalled";
  if (target.manual || target.custom || target.overridden) return "clientManual";
  if (target.installationStatus === "unknown") return "clientUnknown";
  return target.configDetected || target.exists ? "clientConfigOnly" : "clientUndetected";
}
function targetDotTone(target) {
  if (target.installed || target.detected) return "is-ok";
  if (target.configDetected || target.exists || target.manual || target.custom || target.overridden) return "is-warn";
  return "is-off";
}
const INSTALLATION_HINTS = {
  clientInstalled: "clientInstalledHint", clientConfigOnly: "clientConfigOnlyHint",
  clientManual: "clientManualHint", clientUnknown: "clientUnknownHint", clientUndetected: "clientUndetectedHint",
};
const CONFIG_PATH_SOURCES = {
  default: "configSourceDefault", "user-path": "configSourceUserPath", "plugin-setting": "configSourcePluginSetting",
  environment: "configSourceEnvironment", "runtime-marker": "configSourceRuntime", "candidate-file": "configSourceCandidate",
  "confirmed-path": "configSourceConfirmed",
};
let pathHelpSeq = 0;

function configPathHelp(t, target) {
  const lines = [t(target.id === "workbuddy" ? "configPathRulesWorkBuddy"
    : target.id === "codebuddy" ? "configPathRulesCodeBuddy" : "configPathRulesGeneral")];
  if (target.configProfile) {
    lines.push(t("configPathSource", {
      source: t(CONFIG_PATH_SOURCES[target.configPathSource] || "configSourceDefault"),
      detail: target.configPathVariable ? ` · ${target.configPathVariable}` : "",
    }));
  }
  if (target.requiresPathConfirmation) lines.push(t(target.configPathSource === "candidate-file" && !target.bindingsPathChanged ? "configCandidateHint" : "configPathChangedHint"));
  if (target.sharedConfigTargets?.length) lines.push(t("configSharedFileHint", { names: target.sharedConfigTargets.map((other) => other.name).join(" / ") }));
  const id = `mh-path-help-${++pathHelpSeq}`;
  const tooltip = el("span", { id, role: "tooltip", className: "mh-path-tooltip", text: lines.join("\n\n") });
  tooltip.hidden = true;
  const button = el("button", { type: "button", className: "mh-path-help-button",
    "aria-label": t("configPathRules"), "aria-describedby": id,
    onFocus: () => { tooltip.hidden = false; }, onBlur: () => { tooltip.hidden = true; },
    onClick: () => { tooltip.hidden = false; },
    onKeydown: (event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); tooltip.hidden = true; } },
  }, [icon("info", 15)]);
  return el("span", { className: "mh-path-help",
    onMouseenter: () => { tooltip.hidden = false; },
    onMouseleave: () => { if (document.activeElement !== button) tooltip.hidden = true; },
  }, [button, tooltip]);
}
export function renderTargetsTab(ctx) {
  const { state, api, t, render, showToast, sortedTargets } = ctx;
  const targets = sortedTargets();
  const detected = targets.filter(tg => tg.detected || tg.configDetected || tg.exists || tg.manual || tg.custom || tg.overridden || tg.enabled);
  const hidden = targets.filter(tg => !detected.includes(tg));
  const layoutClass = "mh-targets-layout";
  const selected = targets.find(tg => tg.id === state.selectedTargetId) || detected[0] || hidden[0];
  if (selected) state.selectedTargetId = selected.id;
  async function run(method, params, done) {
    try { acceptOverview(state, await api.backend.invoke(method, params)); ctx.invalidateTargetRawPreview?.(); done?.(); render(); }
    catch (err) { showToast(err.message || String(err), true); }
  }
  async function refreshDetection() {
    if (state.refreshingDetection) return;
    state.refreshingDetection = true;
    render();
    try { await run("targets/refresh-detection", {}); }
    finally { state.refreshingDetection = false; render(); }
  }
  async function setSyncEnabled(target) {
    if (state.togglingTargetId || state.syncing) return;
    state.togglingTargetId = target.id;
    render();
    const enabled = !(target.managementEnabled ?? target.enabled);
    try { await run("targets/set-enabled", { targetId: target.id, enabled,
      ...(enabled && target.requiresPathConfirmation ? { configPath: target.configPath } : {}) }); }
    finally { state.togglingTargetId = null; render(); }
  }
  async function setDshToolLoadingOnDemand(target) {
    if (state.togglingTargetOptionId || state.syncing) return;
    state.togglingTargetOptionId = target.id;
    render();
    const onDemand = target.dshToolLoadingOnDemand === false;
    try { await run("targets/set-tool-loading", { targetId: target.id, onDemand }); }
    finally { state.togglingTargetOptionId = null; render(); }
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
  function clientChip(tg, isHidden = false) {
    const isSelected = selected?.id === tg.id;
    const statusText = t(targetInstallationLabel(tg));
    const countLabel = t("targetNativeCount", { count: tg.nativeCount || 0 });
    return el("button", {
      type: "button",
      className: `mh-client-select ${isSelected ? "is-selected" : ""} ${isHidden ? "is-hidden-client" : ""}`.trim(),
      "aria-pressed": String(isSelected),
      title: `${tg.name} · ${targetFormat(tg)} · ${statusText} · ${countLabel}`,
      "data-keep-focus": `client-select-${tg.id}`,
      onClick: () => { state.selectedTargetId = tg.id; state.editingTargetPathId = null; render(); },
    }, [
      el("span", { className: `mh-client-dot ${targetDotTone(tg)}`, "aria-hidden": "true" }),
      el("span", { className: "mh-client-name", text: tg.name }),
      el("span", { className: "mh-sr-only", text: ` · ${statusText} · ${countLabel}` }),
      el("span", { className: "mh-client-count", "aria-hidden": "true", text: String(tg.nativeCount || 0) }),
    ]);
  }
  const showHidden = state.showUninstalledTargets !== false;
  const list = el("div", { className: "mh-panel mh-clients-list" }, [
    el("div", { className: "mh-panel-head" }, [
      el("div", { className: "mh-clients-title" }, [el("h3", { text: t("targetsPanelTitle") }), el("span", { className: "mh-tag", text: detected.length })]),
      el("div", { className: "mh-actions" }, [
        el("button", { type: "button", className: "mh-btn mh-btn-sm", text: t("clientRefreshDetection"), disabled: Boolean(state.refreshingDetection || state.syncing), onClick: refreshDetection }),
        el("button", { type: "button", className: "mh-btn mh-btn-sm", text: t("btnAddCustomTargetShort"),
          onClick: () => { state.modal = { type: "add-custom-target" }; render(); } }),
      ]),
    ]),
    el("div", { className: "mh-clients-body", "data-scroll-region": "target-clients" }, [
      detected.length
        ? el("div", { className: "mh-clients-strip" }, detected.map(tg => clientChip(tg, false)))
        : null,
      hidden.length
        ? el("div", { className: `mh-clients-hidden-group ${detected.length ? "has-divider" : ""}`.trim() }, [
            el("button", {
              type: "button",
              className: `mh-btn-link mh-clients-hidden-toggle ${showHidden ? "is-open" : ""}`.trim(),
              "aria-expanded": String(showHidden),
              onClick: () => { state.showUninstalledTargets = !showHidden; render(); },
            }, [
              el("span", { className: "mh-clients-hidden-caret", "aria-hidden": "true", text: showHidden ? "▾" : "▸" }),
              el("span", { text: t("targetsShowUninstalled") }),
              el("span", { className: "mh-inline-count", text: hidden.length }),
            ]),
            showHidden
              ? el("div", { className: "mh-clients-strip mh-clients-hidden-strip" }, hidden.map(tg => clientChip(tg, true)))
              : null,
          ])
        : null,
    ]),
  ]);
  if (!selected) return el("div", { className: layoutClass }, [list]);
  const tg = selected;
  const managementEnabled = tg.managementEnabled ?? tg.enabled;
  const editing = state.editingTargetPathId === tg.id;
  const managedIds = new Set((ctx.managedTargets ? ctx.managedTargets() : targets.filter(x => x.enabled)).map(x => x.id));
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
  const nativeOnly = (tg.nativeServers || []).filter(
    ns => !ns.isBuiltin && !ns.isHubGateway && !hubNameSet.has(ns.name.toLowerCase()),
  );
  const gw = state.overview?.gateway;
  const code = gw?.routingMode === "code" || (Boolean(gw?.codeModeCoexist) && !(gw?.routingMode === "per-server" && gw?.perServerCodeMode));
  const aggregated = gw?.enabled && state.overview.features?.gatewayEnabled && (code || gw.routingMode === "unified")
    ? state.overview.servers.filter((s) => s.isGatewayHosted && s.targetStatuses?.[tg.id] === "synced").length
    : 0;
  const mcpItems = [
    ...hubServers.map(s => ({
      id: s.id,
      label: (nameCounts.get(s.name) || 0) > 1 ? `${s.name} · ${s.alias || t("variantDefaultLabel")}` : s.name,
      transportLabel: s.isGatewayHosted ? t("badgeGatewayShort") : formatMcpTransport(s.transport),
      transportHint: s.isGatewayHosted
        ? t(s.targetStatuses?.[tg.id] === "synced" ? "targetGatewaySynced" : "targetGatewayDesired")
        : undefined,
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
      acceptOverview(state, await api.backend.invoke("servers/set-targets", {
        id: server.id,
        targets: nextTargets,
        autoEnable: enable || hasActive,
        enabled: enable ? true : hasActive,
      }));
      const res = await api.backend.invoke("servers/apply-single", { id: server.id, targetIds: [tg.id] });
      acceptOverview(state, res.overview);
      ctx.invalidateTargetRawPreview?.();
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
  const formatLabel = targetFormat(tg);
  const rawPreview = state.targetRawPreview;
  const previewMatches = Boolean(rawPreview && rawPreview.targetId === tg.id && rawPreview.configPath === tg.configPath);
  const previewStatus = previewMatches ? rawPreview.status : (ctx.ensureTargetRawPreview ? "loading" : "idle");
  const hasPreviewText = Boolean(previewMatches && previewStatus === "ready" && rawPreview.rawText && rawPreview.rawText.trim());

  function buildRawPreviewBody() {
    if (previewStatus === "loading") {
      return el("div", { className: "mh-target-raw-state", role: "status", text: t("targetConfigPreviewLoading") });
    }
    if (previewStatus === "error") {
      return el("div", { className: "mh-target-raw-state is-error", text: t("targetConfigPreviewError", { error: rawPreview.error || "" }) });
    }
    if (previewStatus !== "ready") {
      return el("div", { className: "mh-target-raw-state", text: t("targetConfigPreviewLoading") });
    }
    if (rawPreview.error && !rawPreview.rawText) {
      return el("div", { className: "mh-target-raw-state is-error", text: t("targetConfigPreviewError", { error: rawPreview.error }) });
    }
    if (!rawPreview.exists && !rawPreview.rawText) {
      return el("div", { className: "mh-target-raw-state", text: t("targetConfigPreviewMissing") });
    }
    if (!rawPreview.rawText.trim()) {
      return el("div", { className: "mh-target-raw-state", text: t("targetConfigPreviewEmpty") });
    }
    const lines = rawPreview.rawText.split("\n");
    return el("div", { className: `mh-target-raw-code-wrap ${rawPreview.refreshing ? "is-refreshing" : ""}`.trim() }, [
      rawPreview.error ? el("div", { className: "mh-target-raw-parse-err", text: rawPreview.error }) : null,
      el("div", {
        className: "mh-target-raw-scroll",
        "data-scroll-region": `target-raw-${tg.id}`,
        tabindex: "0",
        role: "region",
        "aria-label": `${t("targetConfigPreviewTitle")} · ${tg.name}`,
      }, [
        el("div", { className: "mh-target-raw-code" }, lines.map((line, idx) =>
          el("div", { className: "mh-target-raw-line" }, [
            el("span", { className: "mh-target-raw-ln", "aria-hidden": "true", text: String(idx + 1) }),
            el("span", { className: "mh-target-raw-lc", text: line || " " }),
          ])
        )),
      ]),
    ]);
  }

  const detail = el("div", { className: "mh-panel mh-client-detail" }, [
    el("div", { className: "mh-detail-heading" }, [
      el("div", { className: "mh-detail-identity" }, [
        el("span", { className: "mh-avatar", text: tg.name.charAt(0).toUpperCase() }),
        el("div", { className: "mh-detail-title-group" }, [
          el("h3", { text: tg.name }),
          el("div", { className: "mh-detail-badges" }, [
            el("span", { className: `mh-status-pill ${tg.installed || tg.detected ? "is-ok" : "is-warn"}`, title: t(INSTALLATION_HINTS[targetInstallationLabel(tg)]) }, [el("span", { className: "mh-dot" }), el("span", { text: t(targetInstallationLabel(tg)) })]),
          ]),
        ]),
      ]),
      el("div", { className: "mh-detail-header-actions" }, [
        tg.custom && !editing ? el("button", { type: "button", className: "mh-btn-link mh-target-delete", text: t("targetDeleteCustom"),
          onClick: () => void run("targets/custom-remove", { targetId: tg.id }, () => {
            state.selectedTargetId = null;
          }) }) : null,
        el("div", { className: "mh-detail-manage-control" }, [
          el("span", { className: "mh-detail-manage-label", text: t("clientSyncParticipation") }),
          el("button", { type: "button", className: `mh-toggle-btn ${managementEnabled ? "is-on" : ""}`, role: "switch",
            "aria-checked": String(Boolean(managementEnabled)), "aria-label": `${t("clientSyncParticipation")} · ${tg.name}`,
            disabled: Boolean(state.togglingTargetId || state.syncing || state.refreshingDetection),
            onClick: () => setSyncEnabled(tg) }, [el("span", { className: "mh-toggle-thumb" })]),
        ]),
      ]),
    ]),
    el("div", { className: `mh-config-path-section ${editing ? "is-editing" : ""}`.trim() }, [
      el("div", { className: "mh-config-path-bar" }, [
        el("span", { className: "mh-config-path-label" }, [
          el("span", { text: t("configFile") }),
          tg.id === "workbuddy" || tg.id === "codebuddy" || tg.requiresPathConfirmation || tg.sharedConfigTargets?.length
            ? configPathHelp(t, tg)
            : null,
        ]),
        !editing ? el("div", { className: "mh-detail-path", title: tg.configPath }, pathText(tg.configPath)) : null,
        !editing ? el("button", { type: "button", className: "mh-btn-link mh-path-edit-trigger", text: t("targetEditPath"), onClick: () => { state.editingTargetPathId = tg.id; state.editingTargetPathDraft = tg.configPath; state.pendingFocusKey = `target-path-${tg.id}`; render(); } }) : null,
      ]),
      editing ? el("div", { className: "mh-path-editor" }, [pathInput, el("div", { className: "mh-actions mh-path-edit-actions" }, [
        tg.overridden ? el("button", { type: "button", className: "mh-btn mh-path-reset", text: t("targetResetPath"), onClick: () => void run("targets/set-path", { targetId: tg.id, configPath: "" }, () => { state.editingTargetPathId = null; }) }) : null,
        el("button", { type: "button", className: "mh-btn", text: t("btnCancel"), onClick: cancelPath }),
        el("button", { type: "button", className: "mh-btn mh-btn-primary", text: t("btnSave"), onClick: savePath }),
      ])]) : null,
      tg.format === "dsh-cordis-yaml"
        ? el("div", { className: "mh-target-option-bar" }, [
            el("div", { className: "mh-target-option-copy" }, [
              el("span", { className: "mh-target-option-label", text: t("dshToolLoadingOnDemand") }),
              el("span", { className: "mh-target-option-hint", text: t("dshToolLoadingOnDemandHint") }),
            ]),
            el("button", {
              type: "button",
              className: `mh-toggle-btn ${tg.dshToolLoadingOnDemand !== false ? "is-on" : ""}`,
              role: "switch",
              "aria-checked": String(tg.dshToolLoadingOnDemand !== false),
              "aria-label": `${t("dshToolLoadingOnDemand")} · ${tg.name}`,
              "data-keep-focus": `target-tool-loading-${tg.id}`,
              disabled: Boolean(state.togglingTargetOptionId || state.syncing),
              onClick: () => setDshToolLoadingOnDemand(tg),
            }, [el("span", { className: "mh-toggle-thumb" })]),
          ])
        : null,
    ]),
    el("div", { className: "mh-client-detail-body", "data-scroll-region": `target-detail-${tg.id}` }, [
      tg.error ? el("div", { className: "mh-hint-box mh-text-danger mh-detail-error", text: tg.error }) : null,
      el("div", { className: "mh-target-mcp-section" }, [
        el("div", { className: "mh-target-mcp-head" }, [
          el("div", { className: "mh-target-mcp-heading" }, [
            el("span", { className: "mh-target-mcp-title", text: t("targetMcpTitle") }),
            el("span", { className: "mh-tag", text: t("targetMcpCount", { count: mcpItems.length }) }),
          ]),
          el("span", { className: "mh-target-mcp-scope", text: t("targetMcpScopeHint") }),
        ]),
        aggregated ? el("div", { className: "mh-target-aggregate" }, [
          el("span", { text: code
            ? t("targetCodeSummary", { count: aggregated, endpoint: gw.codeModeEndpointName || "mcp-code" })
            : t("targetUnifiedSummary", { count: aggregated, endpoint: gw.endpointName || "mcp-sync-hub" }) }),
          el("button", { type: "button", className: "mh-btn-link", text: t("targetGoGateway"),
            onClick: () => { state.tab = "gateway"; render(); } }),
        ]) : null,
        mcpItems.length === 0
          ? el("div", { className: "mh-target-mcp-empty" }, [icon("package", 18), el("span", { text: t("targetMcpEmpty") })])
          : el("div", { className: "mh-chips mh-target-chips", id: chipsId, "data-scroll-region": chipsId },
              mcpItems.map(item => {
                const targetReady = tg.enabled !== false && !tg.error && !tg.requiresPathConfirmation;
                const blockedReason = tg.requiresPathConfirmation ? t("clientPathPending") : tg.error || t("clientSyncDisabled");
                const busy = Boolean(item.server && (state.applyingServerIds?.has(item.server.id) || state.syncing));
                const interactive = Boolean(item.server && !item.unmanaged && targetReady);
                return el("div", {
                  className: `mh-target-mcp-card ${item.isOn ? "is-on" : ""} ${interactive ? "is-interactive" : "is-readonly"}`,
                  title: item.unmanaged
                    ? `${item.label} · ${t("badgeUnmanaged")}`
                    : !targetReady
                      ? `${item.label} · ${blockedReason}`
                      : item.label,
                  onClick: interactive
                    ? () => {
                        if (!busy) return toggleTargetMcp(item.server, !item.isOn);
                      }
                    : undefined,
                }, [
                  el("div", { className: "mh-target-mcp-meta" }, [
                    el("span", { className: "mh-target-mcp-name", text: item.label }),
                    item.transportLabel ? el("span", { className: "mh-target-mcp-type", title: item.transportHint, text: item.transportLabel }) : null,
                  ]),
                  el("button", {
                    type: "button",
                    className: `mh-toggle-btn ${item.isOn ? "is-on" : ""}`,
                    role: "switch",
                    "aria-checked": String(item.isOn),
                    "aria-label": `${item.label} · ${tg.name}`,
                    disabled: item.unmanaged || !targetReady || busy,
                    title: item.unmanaged ? t("badgeUnmanaged") : !targetReady ? blockedReason : undefined,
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
    el("div", { className: "mh-target-raw-section" }, [
      el("div", { className: "mh-target-raw-head" }, [
        el("div", { className: "mh-target-raw-heading" }, [
          el("span", { className: "mh-target-raw-title", text: t("targetConfigPreviewTitle") }),
          el("span", { className: "mh-format-tag", title: `${t("configFormat")} · ${formatLabel}`, "aria-label": `${t("configFormat")} · ${formatLabel}`, text: formatLabel }),
        ]),
        el("div", { className: "mh-target-raw-actions" }, [
          hasPreviewText
            ? el("button", {
                type: "button",
                className: "mh-btn-link mh-target-raw-copy",
                onClick: async () => {
                  try {
                    await navigator.clipboard.writeText(rawPreview.rawText);
                    showToast(t("btnCopied"));
                  } catch (err) {
                    showToast(err instanceof Error ? err.message : String(err), true);
                  }
                },
              }, [icon("copy", 13), el("span", { text: t("btnCopyContent") })])
            : null,
          !editing
            ? el("button", {
                type: "button",
                className: "mh-btn mh-btn-sm mh-target-raw-edit-btn",
                title: t("targetConfigEditFile"),
                "aria-label": `${t("targetConfigEditFile")} · ${tg.name}`,
                onClick: () => openConfigEditor(tg),
              }, [icon("edit", 13), el("span", { text: t("targetConfigEditFile") })])
            : null,
        ]),
      ]),
      el("div", { className: "mh-target-raw-box" }, [buildRawPreviewBody()]),
    ]),
  ]);
  return el("div", { className: layoutClass }, [list, detail]);
}
