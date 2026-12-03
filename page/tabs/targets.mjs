/** Client master/detail view; all native editing and custom-path actions stay on real APIs. */
import { el, icon, pathText } from "../dom.mjs";
export function targetFormat(target) {
  return target.format === "codex-toml" ? "TOML" : target.format?.endsWith("-yaml") ? "YAML" : /vscode|zed|jsonc/.test(target.format || "") ? "JSONC" : "JSON";
}
export function renderTargetsTab(ctx) {
  const { state, api, t, render, showToast, sortedTargets } = ctx;
  const targets = sortedTargets();
  const detected = targets.filter(tg => tg.detected || tg.exists || tg.custom || tg.overridden || tg.enabled);
  const hidden = targets.filter(tg => !detected.includes(tg));
  const selected = targets.find(tg => tg.id === state.selectedTargetId) || detected[0] || hidden[0];
  if (selected) state.selectedTargetId = selected.id;
  async function run(method, params, done) {
    try { state.overview = await api.backend.invoke(method, params); done?.(); render(); }
    catch (err) { showToast(err.message || String(err), true); }
  }
  function clientRow(tg) {
    return el("button", { className: `mh-client-row ${selected?.id === tg.id ? "is-selected" : ""}`, "aria-pressed": String(selected?.id === tg.id),
      onClick: () => { state.selectedTargetId = tg.id; state.editingTargetPathId = null; render(); } }, [
      el("span", { className: `mh-avatar ${/vscode|deepseek/i.test(tg.id) ? "is-blue" : ""}`, text: tg.name.charAt(0).toUpperCase() }),
      el("span", { className: "mh-client-copy" }, [el("strong", { text: tg.name }), el("small", { className: "mh-client-summary-desktop", text: `${targetFormat(tg)} · ${t("clientConfigSummary")}` }), el("small", { className: "mh-client-summary-mobile", text: `${targetFormat(tg)} · ${t("targetNativeCount", { count: tg.nativeCount || 0 })}` })]),
      el("span", { className: "mh-client-count", text: t("targetNativeCount", { count: tg.nativeCount || 0 }) }), icon("chevron", 16),
    ]);
  }
  const custom = state.customTargetDraft ||= { name: "", configPath: "", rootKey: "mcpServers" };
  const customForm = state.showCustomTargetForm ? el("div", { className: "mh-custom-inline-box mh-form-grid" }, [
    ...[["name", "customTargetName"], ["rootKey", "customTargetRootKey"], ["configPath", "customTargetPath"]].map(([key, label]) => el("label", { className: "mh-field" }, [
      el("span", { text: t(label) }), el("input", { className: "mh-input", value: custom[key], "data-keep-focus": `custom-${key}`, onInput: e => { custom[key] = e.target.value; } })])),
    el("div", { className: "mh-actions" }, [el("button", { className: "mh-btn", text: t("btnCancel"), onClick: () => { state.showCustomTargetForm = false; render(); } }),
      el("button", { className: "mh-btn mh-btn-primary", text: t("btnSave"), onClick: () => void run("targets/custom-add", custom, () => { state.showCustomTargetForm = false; state.customTargetDraft = null; }) })]),
  ]) : null;
  const list = el("div", { className: "mh-panel mh-clients-list" }, [
    el("div", { className: "mh-panel-head" }, [el("h3", { text: t("targetsPanelTitle") }), el("span", { className: "mh-tag", text: detected.length })]),
    customForm, ...detected.map(clientRow),
    hidden.length ? el("div", { className: "mh-panel-foot" }, [el("button", { className: "mh-btn-link", text: state.showUninstalledTargets ? t("targetsHideUninstalled") : t("targetsShowUninstalled"),
      onClick: () => { state.showUninstalledTargets = !state.showUninstalledTargets; render(); } }, [el("span", { className: "mh-inline-count", text: hidden.length })])]) : null,
    ...(state.showUninstalledTargets ? hidden.map(clientRow) : []),
  ]);
  if (!selected) return el("div", { className: "mh-targets-split" }, [list]);
  const tg = selected;
  const editing = state.editingTargetPathId === tg.id;
  const pathInput = el("input", { className: "mh-input", value: tg.configPath, "aria-label": t("customTargetPath"), "data-keep-focus": `target-path-${tg.id}` });
  const detail = el("div", { className: "mh-panel mh-client-detail" }, [
    el("div", { className: "mh-detail-heading" }, [el("span", { className: "mh-avatar", text: tg.name.charAt(0).toUpperCase() }),
      el("div", {}, [el("h3", { text: tg.name }), el("span", { className: `mh-status-pill ${tg.detected || tg.exists ? "is-ok" : "is-muted"}` }, [el("span", { className: "mh-dot" }), el("span", { text: tg.detected || tg.exists ? t("clientDetected") : t("badgeNotFound") })])])]),
    tg.error ? el("div", { className: "mh-hint-box mh-text-danger", text: tg.error }) : null,
    el("div", { className: "mh-detail-section" }, [el("label", { text: t("configFile") }),
      editing ? el("div", { className: "mh-form-grid" }, [pathInput, el("div", { className: "mh-actions" }, [
        el("button", { className: "mh-btn mh-btn-primary", text: t("btnSave"), onClick: () => void run("targets/set-path", { targetId: tg.id, configPath: pathInput.value }, () => { state.editingTargetPathId = null; }) }),
        tg.overridden ? el("button", { className: "mh-btn", text: t("targetResetPath"), onClick: () => void run("targets/set-path", { targetId: tg.id, configPath: "" }, () => { state.editingTargetPathId = null; }) }) : null,
        el("button", { className: "mh-btn", text: t("btnCancel"), onClick: () => { state.editingTargetPathId = null; render(); } }),
      ])]) : el("div", { className: "mh-detail-path", title: tg.configPath }, pathText(tg.configPath)),
      el("div", { className: "mh-actions" }, [el("button", { className: "mh-btn", text: t("targetEditPath"), onClick: () => { state.editingTargetPathId = editing ? null : tg.id; render(); } }),
        el("button", { className: "mh-btn mh-btn-primary", onClick: async () => {
          try { const raw = await api.backend.invoke("targets/read-raw", { targetId: tg.id }); state.modal = { type: "edit-config", ...raw, draft: raw.rawText, error: null }; render(); }
          catch (err) { showToast(err.message || String(err), true); }
        } }, [icon("code"), el("span", { text: t("targetEditConfig") })]),
        tg.custom ? el("button", { className: "mh-btn mh-btn-danger", text: t("btnDelete"), onClick: () => void run("targets/custom-remove", { targetId: tg.id }, () => { state.selectedTargetId = null; }) }) : null,
      ]),
    ]),
    el("div", { className: "mh-detail-format" }, [el("span", { text: t("configFormat") }), el("span", { text: targetFormat(tg) })]),
    el("div", { className: "mh-detail-section" }, [el("label", { text: t("currentMcp") }), el("div", { className: "mh-chips" },
      (tg.nativeServers || []).filter(ns => !ns.isBuiltin).map(ns => el("span", { className: "mh-tag", title: ns.managed ? undefined : t("badgeUnmanaged"), text: ns.name })))]),
    el("div", { className: "mh-notice" }, [icon("shield", 16), el("div", {}, [el("span", { text: t("saveSyncNotice") }), el("small", { text: t("saveSyncNoticeDesc") })])]),
  ]);
  return el("div", { className: "mh-targets-split" }, [list, detail]);
}
