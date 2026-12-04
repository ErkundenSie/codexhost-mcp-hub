/** Client master/detail view; all native editing and custom-path actions stay on real APIs. */
import { el, icon, pathText } from "../dom.mjs";

const MCP_PREVIEW_LIMIT = 8;

export function targetFormat(target) {
  return target.format === "codex-toml" ? "TOML" : target.format?.endsWith("-yaml") ? "YAML" : /vscode|zed|jsonc/.test(target.format || "") ? "JSONC" : "JSON";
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
  const nativeServers = (tg.nativeServers || []).filter(ns => !ns.isBuiltin);
  const canExpand = nativeServers.length > MCP_PREVIEW_LIMIT;
  const expanded = canExpand && state.expandedTargetMcpIds.has(tg.id);
  const visibleServers = expanded ? nativeServers : nativeServers.slice(0, MCP_PREVIEW_LIMIT);
  const chipsId = `target-mcp-${tg.id}`;
  const pathInput = editing ? el("input", { className: "mh-input mh-path-input", value: state.editingTargetPathDraft ?? tg.configPath,
    onInput: e => { state.editingTargetPathDraft = e.target.value; },
    "aria-label": t("customTargetPath"), "data-keep-focus": `target-path-${tg.id}` }) : null;
  const detail = el("div", { className: "mh-panel mh-client-detail" }, [
    el("div", { className: "mh-client-detail-body", "data-scroll-region": `target-detail-${tg.id}` }, [
      el("div", { className: "mh-detail-heading" }, [
        el("span", { className: "mh-avatar", text: tg.name.charAt(0).toUpperCase() }),
        el("div", {}, [el("h3", { text: tg.name }), el("span", { className: `mh-status-pill ${tg.detected || tg.exists ? "is-ok" : "is-muted"}` }, [el("span", { className: "mh-dot" }), el("span", { text: tg.detected || tg.exists ? t("clientDetected") : t("badgeNotFound") })])]),
        tg.custom && !editing ? el("button", { className: "mh-btn-link mh-target-delete", text: t("targetDeleteCustom"),
          onClick: () => void run("targets/custom-remove", { targetId: tg.id }, () => {
            state.selectedTargetId = null;
            state.expandedTargetMcpIds.delete(tg.id);
          }) }) : null,
      ]),
      tg.error ? el("div", { className: "mh-hint-box mh-text-danger", text: tg.error }) : null,
      el("div", { className: "mh-detail-section" }, [
        el("div", { className: "mh-detail-section-head" }, [
          el("span", { text: t("configFile") }),
          !editing ? el("button", { className: "mh-btn-link", text: t("targetEditPath"), onClick: () => { state.editingTargetPathId = tg.id; state.editingTargetPathDraft = tg.configPath; render(); } }) : null,
        ]),
        editing ? el("div", { className: "mh-path-editor" }, [pathInput, el("div", { className: "mh-actions mh-path-edit-actions" }, [
          tg.overridden ? el("button", { className: "mh-btn mh-path-reset", text: t("targetResetPath"), onClick: () => void run("targets/set-path", { targetId: tg.id, configPath: "" }, () => { state.editingTargetPathId = null; }) }) : null,
          el("button", { className: "mh-btn", text: t("btnCancel"), onClick: () => { state.editingTargetPathId = null; render(); } }),
          el("button", { className: "mh-btn mh-btn-primary", text: t("btnSave"), onClick: () => void run("targets/set-path", { targetId: tg.id, configPath: pathInput.value }, () => { state.editingTargetPathId = null; }) }),
        ])]) : el("div", { className: "mh-detail-path", title: tg.configPath }, pathText(tg.configPath)),
      ]),
      el("div", { className: "mh-detail-section mh-detail-section-head" }, [el("span", { text: t("configFormat") }), el("strong", { text: targetFormat(tg) })]),
      el("div", { className: "mh-detail-section" }, [
        el("div", { className: "mh-detail-section-head" }, [el("span", { text: t("currentMcp") }), el("span", { text: t("targetMcpCount", { count: nativeServers.length }) })]),
        el("div", { className: `mh-chips mh-target-chips${expanded ? " is-expanded" : ""}`, id: chipsId,
          tabindex: expanded ? 0 : undefined, role: expanded ? "region" : undefined, "aria-label": expanded ? t("currentMcp") : undefined,
          "data-scroll-region": expanded ? chipsId : undefined },
          visibleServers.map(ns => el("span", { className: "mh-tag", title: ns.managed ? undefined : t("badgeUnmanaged"), text: ns.name }))),
        canExpand ? el("button", { className: "mh-btn-link mh-target-chips-toggle", text: t(expanded ? "targetMcpShowLess" : "targetMcpShowAll"),
          "aria-controls": chipsId, "aria-expanded": String(expanded), "data-keep-focus": `target-mcp-toggle-${tg.id}`,
          onClick: () => {
            if (expanded) state.expandedTargetMcpIds.delete(tg.id);
            else state.expandedTargetMcpIds.add(tg.id);
            render();
          } }) : null,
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
