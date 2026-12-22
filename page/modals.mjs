/**
 * Modal dialogs renderer: Quick Config (2-step batch-apply), Unified Add MCP, Edit Server, and confirmations.
 */

import {
  parseMcpJsonInput,
  resolveTargetServerName,
  resolveTransportForTarget,
  transportSignature,
} from "../shared/models.mjs";
import { acceptOverview, el, formatTransportPreview, parseKvLines, svgEl, icon, codeEditor, pathText, selectDropdown } from "./dom.mjs";

function makeWizardBoltIcon() {
  return svgEl(
    "svg",
    {
      width: 15,
      height: 15,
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

function buildTransportFromForm(m) {
  if (m.transportType === "stdio") {
    const transport = {
      type: "stdio",
      command: m.command.trim(),
      args: m.argsText
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean),
      env: parseKvLines(m.envText, "="),
    };
    const cwd = m.cwd.trim();
    if (cwd) transport.cwd = cwd;
    return transport;
  }
  const transport = {
    type: m.transportType,
    url: m.url.trim(),
    headers: parseKvLines(m.headersText, ":"),
  };
  const bearerEnv = m.bearerTokenEnvVar.trim();
  if (bearerEnv) transport.bearerTokenEnvVar = bearerEnv;
  return transport;
}

function resolveTargetTileStatus(server, tg, selected, draftTransport = null, homeDir = "") {
  if (!server) return selected ? "pending-add" : "off";
  const base = server.targetStatuses?.[tg.id] || "off";
  const nativeName = resolveTargetServerName(server.name, tg);
  const hasNativeList = Array.isArray(tg.nativeServers);
  const native = hasNativeList ? tg.nativeServers.find((ns) => ns.name === nativeName) : null;
  const effectiveTransport = resolveTransportForTarget(draftTransport || server.transport, tg, homeDir);
  const matchesNative = native
    ? native.enabled !== false &&
      transportSignature(native.transport) === transportSignature(effectiveTransport)
    : false;
  const transportEdited = Boolean(
    draftTransport &&
      transportSignature(resolveTransportForTarget(draftTransport, tg, homeDir)) !==
        transportSignature(resolveTransportForTarget(server.transport, tg, homeDir)),
  );

  if (selected) {
    if (base === "pending-add") return "pending-add";
    if (base === "pending-update") return hasNativeList && matchesNative ? "synced" : "pending-update";
    if (base === "synced") return transportEdited && (!hasNativeList || !matchesNative) ? "pending-update" : "synced";
    if (base === "pending-remove") {
      if (hasNativeList) return matchesNative ? "synced" : "pending-update";
      return transportEdited ? "pending-update" : "synced";
    }
    if (hasNativeList && native) {
      return matchesNative ? "synced" : "pending-update";
    }
    return "pending-add";
  }

  if (base === "pending-remove" || base === "synced") return "pending-remove";
  if (base === "pending-update") {
    return !hasNativeList || Boolean(native && native.managed !== false) ? "pending-remove" : "off";
  }
  return "off";
}

function renderAiTargetGrid(managed, selectedTargets, render, busy = false, options = null) {
  const getStatus = options?.getStatus;
  const t = options?.t;
  return el("div", { className: "mh-ai-grid" }, managed.map(tg => {
    const selected = selectedTargets.has(tg.id);
    const status = getStatus ? getStatus(tg, selected) : (selected ? "synced" : "off");
    const statusClass =
      status === "pending-add" ? "is-selected-solid is-status-add"
      : status === "pending-update" ? "is-selected-solid is-status-update"
      : status === "pending-remove" ? "is-status-remove"
      : selected ? "is-selected-solid"
      : "";
    const statusLabel =
      t && status === "pending-add" ? t("tileStatusAdd")
      : t && status === "pending-update" ? t("tileStatusUpdate")
      : t && status === "pending-remove" ? t("tileStatusRemove")
      : t && status === "synced" ? t("tileStatusSynced")
      : "";
    const trailing =
      status === "pending-add" && t ? el("span", { className: "mh-tile-badge is-add", text: t("tileStatusAdd") })
      : status === "pending-update" && t ? el("span", { className: "mh-tile-badge is-update", text: t("tileStatusUpdate") })
      : status === "pending-remove" && t ? el("span", { className: "mh-tile-badge is-remove", text: t("tileStatusRemove") })
      : el("span", { className: "mh-tile-mark", text: selected ? "✓" : "" });
    const displayName = tg.shortName || tg.name;
    return el("button", {
      className: `mh-ai-tile ${statusClass}`.trim(),
      "aria-pressed": String(selected),
      "data-target-status": getStatus ? status : undefined,
      title: statusLabel ? `${displayName} · ${statusLabel}` : displayName,
      disabled: busy,
      onClick: () => { selected ? selectedTargets.delete(tg.id) : selectedTargets.add(tg.id); render(); },
    }, [el("span", { className: "mh-tile-name", text: displayName }), trailing]);
  }));
}

function renderTargetDiffBar(managed, selectedTargets, getStatus, t, showWhenClean = true) {
  const groups = { synced: [], adds: [], updates: [], removes: [] };
  for (const tg of managed) {
    const st = getStatus(tg, selectedTargets.has(tg.id));
    if (st === "synced") groups.synced.push(tg);
    else if (st === "pending-add") groups.adds.push(tg);
    else if (st === "pending-update") groups.updates.push(tg);
    else if (st === "pending-remove") groups.removes.push(tg);
  }
  const hasChanges = groups.adds.length + groups.updates.length + groups.removes.length > 0;
  if (!hasChanges && !showWhenClean) return null;
  const names = (list) => list.map(tg => tg.shortName || tg.name).join("、");
  return el("div", { className: "mh-target-diff-bar" }, [
    groups.synced.length ? el("span", {
      className: "mh-diff-pill is-synced",
      title: `${t("tileStatusSynced")}：${names(groups.synced)}`,
    }, [el("span", { className: "mh-diff-dot" }), el("span", { text: t("effectiveCount", { count: groups.synced.length }) })]) : null,
    groups.adds.length ? el("span", {
      className: "mh-diff-pill is-add",
      title: `${t("tileStatusAdd")}：${names(groups.adds)}`,
    }, [el("span", { className: "mh-diff-dot" }), el("span", { text: t("pendingAdd", { count: groups.adds.length }) })]) : null,
    groups.updates.length ? el("span", {
      className: "mh-diff-pill is-update",
      title: `${t("tileStatusUpdate")}：${names(groups.updates)}`,
    }, [el("span", { className: "mh-diff-dot" }), el("span", { text: t("pendingUpdate", { count: groups.updates.length }) })]) : null,
    groups.removes.length ? el("span", {
      className: "mh-diff-pill is-remove",
      title: `${t("tileStatusRemove")}：${names(groups.removes)}`,
    }, [el("span", { className: "mh-diff-dot" }), el("span", { text: t("pendingRemove", { count: groups.removes.length }) })]) : null,
    !hasChanges ? el("span", { className: "mh-diff-clean", text: t("tileDiffNoChanges") }) : null,
  ]);
}

function renderServerFormFields(ctx, m, targetSetKey, hosting = null) {
  const { state, t, render, managedTargets } = ctx;
  const managed = managedTargets();
  const targetsSet = m[targetSetKey];
  const existingServer = m.type === "edit-server" && m.id && !m.isClone
    ? (state.overview?.servers ?? []).find(s => s.id === m.id) || null
    : null;
  const homeDir = state.overview?.homeDir || "";
  const draftTransport = existingServer ? buildTransportFromForm(m) : null;
  const getStatus = existingServer
    ? (tg, selected) => resolveTargetTileStatus(existingServer, tg, selected, draftTransport, homeDir)
    : null;
  const field = (key, label, multiline = false, placeholder = "") => el("label", { className: "mh-field" }, [
    el("span", { text: t(label) }), el(multiline ? "textarea" : "input", {
      className: multiline ? "mh-textarea" : "mh-input", value: m[key] || "", placeholder,
      "data-keep-focus": `server-field-${key}`, onInput: e => {
        m[key] = e.target.value;
        if (m.error) { m.error = null; render(); }
      },
    }),
  ]);
  return el("div", { className: "mh-form-grid" }, [
    m.type === "edit-server" ? el("div", { className: "mh-editor-identity" }, [
      el("span", { className: "mh-avatar", text: m.name.charAt(0).toUpperCase() }),
      el("div", {}, [el("strong", { text: m.name }), el("small", { text: m.transportType === "stdio" ? "stdio" : "HTTP / Streamable HTTP" })]),
    ]) : null,
    field("name", "fieldName"),
    field("description", "fieldDesc"),
    el("div", { className: "mh-field" }, [el("span", { text: t("fieldTransport") }),
      selectDropdown({
        id: "modal-transport-type",
        state,
        render,
        value: m.transportType,
        ariaLabel: t("fieldTransport"),
        wrapClassName: "mh-dd-field",
        options: [
          { value: "stdio", label: "stdio" },
          { value: "http", label: "HTTP / Streamable HTTP" },
          { value: "sse", label: "SSE" },
        ],
        onChange: (nextVal) => { m.transportType = nextVal; m.error = null; render(); },
      }),
    ]),
    ...(m.transportType === "stdio" ? [field("command", "fieldCommand"), field("argsText", "fieldArgs", true)] : [field("url", "fieldUrl")]),
    el("section", { className: "mh-advanced", "aria-label": t("advancedAuth") }, [
      el("div", { className: "mh-advanced-title" }, [icon("shield", 16), el("span", { text: t("advancedAuth") })]),
      el("div", { className: "mh-form-grid" }, m.transportType === "stdio"
        ? [field("envText", "fieldEnv", true, "API_KEY=xxx"), field("cwd", "fieldCwd")]
        : [field("headersText", "fieldHeaders", true, "Authorization: Bearer xxx"), field("bearerTokenEnvVar", "fieldBearerEnv")]),
    ]),
    el("div", { className: "mh-field" }, [
      el("div", { className: "mh-ai-panel-head" }, [el("strong", { text: t("fieldTargets") }),
        el("div", { className: "mh-actions" }, [el("small", { text: t("selectedTargetCount", { count: targetsSet.size, total: managed.length }) }),
          el("button", { className: "mh-btn-link", text: t("btnSelectAll"), onClick: () => { m[targetSetKey] = new Set(managed.map(x => x.id)); render(); } }),
          el("button", { className: "mh-btn-link", text: t("btnSelectNone"), onClick: () => { m[targetSetKey] = new Set(); render(); } }),
        ]),
      ]),
      renderAiTargetGrid(managed, targetsSet, render, Boolean(m.busy), getStatus ? { getStatus, t } : null),
      getStatus ? renderTargetDiffBar(managed, targetsSet, getStatus, t, false) : null,
      hosting,
    ]),
  ]);
}

function renderBatchPreviewRows(ctx, m, managed) {
  const { state, t } = ctx;
  const allServers = state.overview?.servers ?? [];
  const selectedServers = allServers.filter((s) => m.ids.includes(s.id));
  const chosenTargets = managed.filter((tg) => m.targets.has(tg.id));

  if (chosenTargets.length === 0) {
    return [el("div", { className: "mh-preview-row", text: t("batchPreviewEmpty") })];
  }

  const rows = [];
  for (const tg of chosenTargets) {
    const nativeByName = new Map(tg.nativeServers.map((ns) => [ns.name, ns]));
    const adds = [];
    const overwrites = [];
    const skips = [];
    const removes = [];

    for (const s of selectedServers) {
      const nativeName = resolveTargetServerName(s.name, tg);
      const effectiveTransport = resolveTransportForTarget(s.transport, tg, state.overview?.homeDir);
      const native = nativeByName.get(nativeName);
      if (m.mode === "add") {
        if (!native) {
          adds.push(s.name);
        } else {
          const same =
            native.enabled !== false &&
            transportSignature(native.transport) === transportSignature(effectiveTransport);
          if (!same) {
            if (m.skipExisting) skips.push(s.name);
            else overwrites.push(s.name);
          }
        }
      } else if (
        native &&
        !(native.isBuiltin && (!native.builtinOwnerTargetId || native.builtinOwnerTargetId === tg.id))
      ) {
        removes.push(s.name);
      }
    }

    const parts = [];
    if (adds.length) parts.push(el("span", { text: t("batchPreviewAdd", { names: adds.join("、") }) }));
    if (overwrites.length) {
      parts.push(
        el("span", {
          className: "mh-text-warn",
          text: t("batchPreviewOverwrite", { names: overwrites.join("、") }),
        }),
      );
    }
    if (skips.length) {
      parts.push(
        el("span", {
          className: "mh-text-warn",
          text: t("batchPreviewSkip", { names: skips.join("、") }),
        }),
      );
    }
    if (removes.length) {
      parts.push(
        el("span", {
          className: "mh-text-danger",
          text: t("batchPreviewRemove", { names: removes.join("、") }),
        }),
      );
    }

    if (parts.length > 0) {
      const interleaved = [el("strong", { text: `• ${tg.shortName || tg.name}：` })];
      parts.forEach((p, idx) => {
        if (idx > 0) interleaved.push(document.createTextNode(" ｜ "));
        interleaved.push(p);
      });
      rows.push(el("div", { className: "mh-preview-row" }, interleaved));
    }
  }

  if (rows.length === 0) {
    return [el("div", { className: "mh-preview-row", text: t("batchPreviewNoop") })];
  }
  return rows;
}

function isConfigSyncConflict(result) {
  return result?.status === "conflict" || result?.code === "CONFIG_CONFLICT" ||
    /conflict|changed|modified|修改/i.test(result?.error || "");
}

function syncResultBadge(t, result, selected, changeCount) {
  const ok = result?.status === "updated";
  const conflict = isConfigSyncConflict(result);
  return el("span", { className: `mh-tag ${ok ? "mh-tag-ok" : result ? conflict ? "mh-tag-warn" : "mh-tag-danger" : ""}`,
    text: ok ? t("resultSynced", { count: result.changeCount ?? result.changes?.length ?? changeCount }) : conflict ? t("resultConflict") : result?.error || (selected ? t("resultSkipped") : t("resultUnselected")) });
}

export function renderModal(ctx) {
  const { state, api, t, render, showToast, managedTargets } = ctx;
  const m = state.modal;
  if (!m) return null;
  const gateway = state.overview?.gateway;
  function hostingOption() {
    if (!gateway?.enabled || !state.overview.features?.gatewayEnabled) return null;
    m.hostInGateway ??= Boolean(gateway.hostedServerIds?.length || ["code", "unified"].includes(gateway.routingMode));
    return el("label", { className: "mh-switch" }, [
      el("input", { type: "checkbox", checked: m.hostInGateway, disabled: m.busy,
        onChange: (e) => { m.hostInGateway = e.target.checked; } }),
      t("hostInGateway"),
    ]);
  }
  const isDrawer = m.type === "edit-server" || m.type === "test-result";

  const close = () => {
    if (m.busy || state.syncing) return;
    state.modal = null;
    render();
  };

  let title = "";
  let titleIcon = null;
  let modalTabs = null;
  let body = [];
  let footer = [];

  if (m.type === "add-custom-target") {
    const custom = state.customTargetDraft ||= { name: "", configPath: "", rootKey: "mcpServers" };
    title = t("modalAddCustomTargetTitle");
    body = [el("div", { className: "mh-form-grid" }, [
      ...[["name", "customTargetName"], ["rootKey", "customTargetRootKey"], ["configPath", "customTargetPath"]].map(([key, label]) => el("label", { className: "mh-field" }, [
        el("span", { text: t(label) }),
        el("input", { className: "mh-input", value: custom[key], disabled: m.busy, "data-keep-focus": `custom-${key}`,
          onInput: e => { custom[key] = e.target.value; } }),
      ])),
      m.error ? el("div", { className: "mh-probe-bar is-err", role: "alert", text: m.error }) : null,
    ])];
    footer = [
      el("button", { className: "mh-btn", text: t("btnCancel"), disabled: m.busy, onClick: close }),
      el("button", { className: `mh-btn mh-btn-primary ${m.busy ? "is-busy" : ""}`, text: t("btnSave"), disabled: m.busy, "aria-busy": String(Boolean(m.busy)),
        onClick: async () => {
          if (m.busy) return;
          m.busy = true;
          m.error = null;
          render();
          try {
            acceptOverview(state, await api.backend.invoke("targets/custom-add", { ...custom }));
            state.customTargetDraft = null;
            state.modal = null;
          } catch (err) {
            m.error = err instanceof Error ? err.message : String(err);
          } finally {
            m.busy = false;
            render();
          }
        },
      }),
    ];
  } else if (m.type === "server-targets") {
    const managed = managedTargets();
    const variants = (state.overview?.servers ?? []).filter(s => m.variantIds.includes(s.id));
    const server = variants.find(s => s.id === m.serverId);
    title = t("manageServerTargets");
    body = [
      el("p", { className: "mh-desc", text: t("serverTargetsHint") }),
      variants.length > 1 ? el("div", { className: "mh-field" }, [
        el("span", { text: t("serverTargetsVariant") }),
        selectDropdown({
          id: "modal-server-variant",
          state,
          render,
          value: m.serverId,
          disabled: m.busy,
          ariaLabel: t("serverTargetsVariant"),
          wrapClassName: "mh-dd-field",
          options: variants.map((s) => ({ value: s.id, label: `${s.name} · ${s.alias || t("variantDefaultLabel")}` })),
          onChange: (nextVal) => {
            m.serverId = nextVal;
            const nextServer = variants.find(s => s.id === m.serverId);
            const managedIds = new Set(managed.map(tg => tg.id));
            m.targets = new Set(
              nextServer?.enabled === false
                ? (nextServer.targets ?? []).filter(id => !managedIds.has(id))
                : (nextServer?.targets ?? [])
            );
            m.error = null;
            m.results = [];
            render();
          },
        }),
      ]) : el("strong", { text: server?.name || "" }),
      server ? el("p", { className: "mh-desc", text: formatTransportPreview(server.transport) }) : null,
      el("div", { className: "mh-ai-panel-head" }, [
        el("strong", { text: t("fieldTargets") }),
        el("div", { className: "mh-actions" }, [
          el("small", { text: t("selectedTargetCount", { count: managed.filter(tg => m.targets.has(tg.id)).length, total: managed.length }) }),
          el("button", { className: "mh-btn-link", text: t("btnSelectAll"), disabled: m.busy,
            onClick: () => { managed.forEach(tg => m.targets.add(tg.id)); render(); } }),
          el("button", { className: "mh-btn-link", text: t("btnSelectNone"), disabled: m.busy,
            onClick: () => { managed.forEach(tg => m.targets.delete(tg.id)); render(); } }),
        ]),
      ]),
      (() => {
        const homeDir = state.overview?.homeDir || "";
        const getStatus = (tg, selected) => resolveTargetTileStatus(server, tg, selected, null, homeDir);
        return el("div", { className: "mh-target-grid-wrap" }, [
          renderAiTargetGrid(managed, m.targets, render, m.busy, { getStatus, t }),
          renderTargetDiffBar(managed, m.targets, getStatus, t, true),
        ]);
      })(),
      m.error ? el("p", { className: "mh-probe-bar is-err", role: "alert", text: m.error }) : null,
      ...(m.results ?? []).filter(r => r.status === "error").map(r => el("p", { className: "mh-probe-bar is-err", text: `${r.targetName}: ${r.error}` })),
    ];
    footer = [
      el("button", { className: "mh-btn", text: t("btnCancel"), disabled: m.busy, onClick: close }),
      el("button", { className: `mh-btn mh-btn-primary ${m.busy ? "is-busy" : ""}`, text: t("btnApplyNow"), "aria-busy": String(Boolean(m.busy)),
        disabled: m.busy || state.syncing || !server || !managed.length,
        onClick: async () => {
          if (m.busy || state.syncing) return;
          const selectedManagedCount = managed.filter(tg => m.targets.has(tg.id)).length;
          if (m.fromEnableToggle && selectedManagedCount === 0) {
            // Opened from turning the switch ON, but no AI was selected -> revert to OFF.
            if (server && server.enabled !== false) {
              m.busy = true;
              state.syncing = true;
              m.error = null;
              render();
              try {
                acceptOverview(state, await api.backend.invoke("servers/set-targets", { id: m.serverId, targets: [...m.targets], autoEnable: false, enabled: false }));
                const res = await api.backend.invoke("servers/apply-single", { id: m.serverId });
                acceptOverview(state, res.overview);
                if (res.errorCount > 0) {
                  m.error = t("syncPartialErr", { count: res.errorCount });
                  m.results = res.results;
                  return;
                }
              } catch (err) {
                m.error = err instanceof Error ? err.message : String(err);
                return;
              } finally {
                m.busy = false;
                state.syncing = false;
                render();
              }
            }
            state.modal = null;
            render();
            return;
          }
          m.busy = true;
          state.syncing = true;
          m.error = null;
          m.results = [];
          render();
          try {
            const enable = selectedManagedCount > 0;
            acceptOverview(state, await api.backend.invoke("servers/set-targets", { id: m.serverId, targets: [...m.targets], autoEnable: enable, enabled: enable }));
            const res = await api.backend.invoke("servers/apply-single", { id: m.serverId });
            acceptOverview(state, res.overview);
            if (res.errorCount > 0) {
              m.error = t("syncPartialErr", { count: res.errorCount });
              m.results = res.results;
            } else {
              state.modal = null;
              showToast(t("syncDone", { count: res.updatedCount }));
            }
          } catch (err) {
            m.error = err instanceof Error ? err.message : String(err);
          } finally {
            m.busy = false;
            state.syncing = false;
            render();
          }
        },
      }),
    ];
  } else if (m.type === "batch-apply") {
    const managed = managedTargets();
    const allServers = state.overview?.servers ?? [];
    const isStep1 = m.step === 1;
    const isAdd = m.mode === "add";

    if (m.fromWizard) {
      titleIcon = el("span", { className: "mh-wizard-title-icon" }, [makeWizardBoltIcon()]);
      modalTabs = el("div", { className: "mh-wizard-stepper" }, [
        el("span", { className: `mh-wizard-step ${isStep1 ? "is-active" : "is-done"}` }, [
          el("span", { className: "mh-wizard-step-num", text: isStep1 ? "1" : "✓" }),
          el("span", { text: t("wizardStep1") }),
        ]),
        el("span", { className: `mh-wizard-step-line ${!isStep1 ? "is-done" : ""}` }),
        el("span", { className: `mh-wizard-step ${!isStep1 ? "is-active" : ""}` }, [
          el("span", { className: "mh-wizard-step-num", text: "2" }),
          el("span", { text: t("wizardStep2") }),
        ]),
      ]);
    }

    if (isStep1) {
      title = m.fromWizard ? t("wizardTitle") : t("modalBatchStep1Title");
      const selectedSet = new Set(m.ids);
      body = [
        el("input", { className: "mh-input", type: "search", value: m.search || "", placeholder: t("searchPlaceholder"), "data-keep-focus": "wizard-search",
          onCompositionstart: () => { m.composing = true; },
          onCompositionend: e => { m.composing = false; m.search = e.target.value; render(); },
          onInput: e => { m.search = e.target.value; if (!m.composing) render(); } }),

        el("div", { className: "mh-ai-panel-head", style: "margin-bottom:10px" }, [
          el("span", { text: t("modalBatchStep1Hint") }),
          el("div", { className: "mh-actions" }, [
            el("button", {
              className: "mh-btn-link",
              text: t("btnSelectAll"),
              onClick: () => {
                m.ids = allServers.map((s) => s.id);
                render();
              },
            }),
            el("button", {
              className: "mh-btn-link",
              text: t("btnSelectNone"),
              onClick: () => {
                m.ids = [];
                render();
              },
            }),
          ]),
        ]),
        el(
          "div",
          { className: "mh-list mh-wizard-list", style: "gap:8px", "data-scroll-region": "wizard-mcp-list", role: "group", "aria-label": t("modalBatchStep1Hint"), tabindex: "0" },
          allServers.filter(s => !m.search || `${s.name} ${s.alias || ""}`.toLowerCase().includes(m.search.toLowerCase())).map((s) => {
            const picked = selectedSet.has(s.id);
            const togglePick = () => {
              if (picked) m.ids = m.ids.filter((id) => id !== s.id);
              else m.ids = [...m.ids, s.id];
              render();
            };
            return el(
              "div",
              {
                className: `mh-import-row mh-pick-row ${picked ? "is-picked" : ""}`,
                onClick: (e) => {
                  if (e.target.tagName !== "INPUT" && !e.target.closest("label")) togglePick();
                },
              },
              [
                el("label", { className: "mh-switch" }, [
                  el("input", {
                    type: "checkbox",
                    checked: picked,
                    onChange: () => togglePick(),
                  }),
                ]),
                el("div", { className: "mh-import-row-main" }, [
                  el("div", { className: "mh-card-title", style: "font-size:13px" }, [
                    el("span", { text: s.name }),
                    s.alias ? el("span", { className: "mh-tag mh-tag-alias", text: s.alias }) : null,
                    el("span", { className: "mh-tag mh-tag-mono", text: s.transport?.type || "stdio" }),
                  ]),
                  el("div", {
                    className: "mh-cmd-inline",
                    text: formatTransportPreview(s.transport),
                  }),
                ]),
              ],
            );
          }),
        ),
      ];

      footer = [
        el("button", { className: "mh-btn", text: t("btnCancel"), onClick: close }),
        el("button", {
          className: "mh-btn mh-btn-primary",
          disabled: m.ids.length === 0,
          text: t("btnNextStep"),
          onClick: () => {
            m.step = 2;
            render();
          },
        }),
      ];
    } else {
      title = t("wizardTitle");

      body = [
        el("div", { className: "mh-wizard-summary", text: m.ids.map(id => {
          const s = allServers.find(x => x.id === id); return s ? `${s.name}${s.alias ? " · " + s.alias : ""}` : id;
        }).join(" · ") }),
        el("div", { className: "mh-ai-panel-head", style: "margin-bottom:10px" }, [

          el("div", { className: "mh-mode-seg" }, [
            el("button", {
              className: isAdd ? "is-active" : "",
              disabled: state.syncing,
              text: t("modeAddAi"),
              onClick: () => {
                if (state.syncing) return;
                m.mode = "add";
                m.skipExisting = true;
                render();
              },
            }),
            el("button", {
              className: !isAdd ? "is-active-danger" : "",
              disabled: state.syncing,
              text: t("modeRemoveAi"),
              onClick: () => {
                if (state.syncing) return;
                m.mode = "remove";
                m.skipExisting = false;
                render();
              },
            }),
          ]),
        ]),
        !isAdd ? el("div", { className: "mh-notice mh-text-warn", text: t("removeWarning") }) : null,
        el("div", { className: "mh-ai-panel-head", style: "margin-bottom:8px" }, [
          el("span", { text: isAdd ? t("batchAddHint") : t("batchRemoveHint") }),
          el("div", { className: "mh-actions" }, [
            el("button", {
              className: "mh-btn-link",
              disabled: state.syncing,
              text: t("btnSelectAll"),
              onClick: () => {
                if (state.syncing) return;
                m.targets = new Set(managed.map((x) => x.id));
                render();
              },
            }),
            el("button", {
              className: "mh-btn-link",
              disabled: state.syncing,
              text: t("btnSelectNone"),
              onClick: () => {
                if (state.syncing) return;
                m.targets = new Set();
                render();
              },
            }),
          ]),
        ]),
        el(
          "div",
          { className: "mh-ai-grid", style: "grid-template-columns: repeat(3, minmax(0, 1fr))" },
          managed.map((tg) => {
            const selected = m.targets.has(tg.id);
            return el(
              "button",
              {
                className: `mh-ai-tile ${selected ? "is-selected-solid" : ""}`,
                disabled: state.syncing,
                onClick: () => {
                  if (state.syncing) return;
                  if (selected) m.targets.delete(tg.id);
                  else m.targets.add(tg.id);
                  render();
                },
              },
              [
                el("span", { text: tg.shortName || tg.name }),
                el("span", { className: "mh-tile-mark", text: selected ? "✓" : "" }),
              ],
            );
          }),
        ),
        isAdd
          ? el("label", { className: "mh-switch", style: "margin-top:12px" }, [
              el("input", {
                type: "checkbox",
                checked: m.skipExisting,
                disabled: state.syncing,
                onChange: (e) => {
                  if (state.syncing) return;
                  m.skipExisting = e.target.checked;
                  render();
                },
              }),
              t("batchSkipExisting"),
            ])
          : null,
        el("div", { className: "mh-batch-preview" }, [
          el("strong", { text: t("batchPreviewTitle") }),
          ...renderBatchPreviewRows(ctx, m, managed),
        ]),
      ];

      footer = [
        m.fromWizard
          ? el("button", {
              className: "mh-btn",
              disabled: state.syncing,
              text: t("btnPrevStep"),
              onClick: () => {
                if (state.syncing) return;
                m.step = 1;
                render();
              },
            })
          : null,
        el("button", { className: "mh-btn", disabled: state.syncing, text: t("btnCancel"), onClick: close }),
        el("button", {
          className: `mh-btn ${isAdd ? "mh-btn-apply" : "mh-btn-danger"} ${state.syncing ? "is-busy" : ""}`,
          "aria-busy": String(state.syncing),
          disabled: state.syncing || m.targets.size === 0,
          text: isAdd ? t("btnApplyNow") : t("removeShort"),
          onClick: async () => {
            state.syncing = true;
            render();
            try {
              const res = await api.backend.invoke("servers/batch-apply", {
                ids: m.ids,
                targetIds: [...m.targets],
                mode: m.mode,
                skipExisting: m.skipExisting,
              });
              acceptOverview(state, res.overview);
              state.selectedServerIds.clear();
              state.modal = null;
              if (res.errorCount > 0) {
                showToast(t("syncPartialErr", { count: res.errorCount }), true);
              } else if (res.skippedCount > 0) {
                showToast(
                  t("syncDoneWithSkipped", { count: res.updatedCount, skipped: res.skippedCount }),
                );
              } else {
                showToast(t("syncDone", { count: res.updatedCount }));
              }
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true);
            } finally {
              state.syncing = false;
              render();
            }
          },
        }),
      ];
    }
  } else if (m.type === "add-unified") {
    title = t("modalAddTitle");
    const managed = managedTargets();
    modalTabs = el(
      "div",
      { className: "mh-modal-tabs" },
      [
        ["json", t("addTabJson")],
        ["form", "stdio"],
        ["http", "HTTP / SSE"],
        ["import", t("addTabImport")],
      ].map(([id, label]) =>
        el("button", {
          className: `mh-tab ${m.mode === id ? "is-active" : ""}`,
          text: label,
          onClick: () => {
            m.mode = id;
            if (id === "form") m.transportType = "stdio";
            if (id === "http" && m.transportType === "stdio") m.transportType = "http";
            render();
          },
        }),
      ),
    );

    if (m.mode === "json") {
      const communityUrl = String(state.locale ?? "").toLowerCase().startsWith("zh")
        ? "https://mcp.so/zh"
        : "https://mcp.so/";
      const jsonPreview = el("div", { className: "mh-json-preview", "aria-live": "polite" });
      const updateJsonPreview = text => {
        if (!text.trim()) { jsonPreview.textContent = ""; return; }
        try {
          const entries = parseMcpJsonInput(text);
          jsonPreview.textContent = t("identifiedMcps", { count: entries.length, names: entries.map(entry => entry.name).join(" · ") });
        } catch (err) { jsonPreview.textContent = err.message; }
      };
      updateJsonPreview(m.jsonText);
      body = [
        el("div", { className: "mh-form-grid" }, [
          el("div", { className: "mh-mcp-discovery" }, [
            el("div", {}, [el("strong", { text: t("mcpDiscoveryPrompt") }), el("small", { text: t("mcpDiscoveryHint") })]),
            el("div", { className: "mh-actions" }, [
              el("a", { className: "mh-btn mh-btn-sm", href: "https://registry.modelcontextprotocol.io/", target: "_blank", rel: "noopener noreferrer", text: `${t("mcpDiscoveryOfficial")} ↗` }),
              el("a", { className: "mh-btn mh-btn-sm", href: communityUrl, target: "_blank", rel: "noopener noreferrer", text: `${t("mcpDiscoveryCommunity")} ↗` }),
            ]),
          ]),
          el("div", { className: "mh-field" }, [
            el("label", { text: t("fieldJsonPaste") }),
            codeEditor({
              "data-keep-focus": "add-json",
              "aria-label": t("fieldJsonPaste"),
              placeholder:
                '{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:\\\\Projects"]\n    }\n  }\n}',
              value: m.jsonText,
              onInput: (e) => {
                m.jsonText = e.target.value;
                updateJsonPreview(m.jsonText);
              },
            }),
          ]),
          jsonPreview,
          el("div", { className: "mh-field" }, [
            el("div", { className: "mh-ai-panel-head" }, [el("label", { text: t("fieldTargets") }), el("small", { text: t("selectedTargetCount", { count: m.jsonTargets.size, total: managed.length }) })]),
            el(
              "div",
              { className: "mh-ai-grid", style: "grid-template-columns: repeat(3, minmax(0, 1fr))" },
              managed.map((tg) => {
                const selected = m.jsonTargets.has(tg.id);
                return el(
                  "button",
                  {
                    className: `mh-ai-tile ${selected ? "is-selected-solid" : ""}`,
                    onClick: () => {
                      if (selected) m.jsonTargets.delete(tg.id);
                      else m.jsonTargets.add(tg.id);
                      render();
                    },
                  },
                  [
                    el("span", { text: tg.shortName || tg.name }),
                    el("span", { className: "mh-tile-mark", text: selected ? "✓" : "" }),
                  ],
                );
              }),
            ),
          ]),
          hostingOption(),
          el("label", { className: "mh-switch" }, [
            el("input", {
              type: "checkbox",
              checked: m.jsonOverwrite,
              onChange: (e) => {
                m.jsonOverwrite = e.target.checked;
              },
            }),
            t("importOverwrite"),
          ]),
        ]),
      ];
      footer = [
        el("button", { className: "mh-btn", text: t("btnCancel"), disabled: m.busy, onClick: close }),
        el("button", {
          className: `mh-btn mh-btn-primary ${m.busy ? "is-busy" : ""}`,
          text: t("importAction"),
          disabled: m.busy,
          "aria-busy": String(Boolean(m.busy)),
          onClick: async () => {
            if (m.busy) return;
            m.busy = true;
            render();
            try {
              const targetIds = [...m.jsonTargets];
              const res = await api.backend.invoke("servers/import-json", {
                jsonText: m.jsonText,
                targets: targetIds,
                overwrite: m.jsonOverwrite,
                ...(m.hostInGateway && { hostInGateway: true }),
              });
              acceptOverview(state, res.overview);
              let syncErrorCount = 0;
              let syncedAny = false;
              const affectedIds = Array.isArray(res.affectedIds) ? res.affectedIds : [];
              if (affectedIds.length > 0 && targetIds.length > 0) {
                for (const serverId of affectedIds) {
                  try {
                    const applyRes = await api.backend.invoke("servers/apply-single", {
                      id: serverId,
                      targetIds,
                    });
                    if (applyRes?.overview) acceptOverview(state, applyRes.overview);
                    if ((applyRes?.updatedCount ?? 0) > 0) syncedAny = true;
                    syncErrorCount += Number(applyRes?.errorCount ?? 0);
                  } catch {
                    syncErrorCount += 1;
                  }
                }
              }
              if (syncErrorCount > 0) {
                showToast(t("syncPartialErr", { count: syncErrorCount }), true);
              } else if (syncedAny) {
                showToast(t("toastImportedSynced", { added: res.added, updated: res.updated }));
              } else {
                showToast(t("toastImported", { added: res.added, updated: res.updated }));
              }
              if (state.modal === m) state.modal = null;
              void ctx.maybeProbeUncheckedAuthHints?.(state.overview);
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true);
            } finally {
              m.busy = false;
              render();
            }
          },
        }),
      ];
    } else if (m.mode === "form" || m.mode === "http") {
      body = [renderServerFormFields(ctx, m, "formTargets", hostingOption())];
      footer = [
        el("button", { className: "mh-btn", text: t("btnCancel"), disabled: m.busy, onClick: close }),
        el("button", {
          className: `mh-btn mh-btn-primary ${m.busy ? "is-busy" : ""}`,
          text: t("btnSave"),
          disabled: m.busy,
          "aria-busy": String(Boolean(m.busy)),
          onClick: async () => {
            if (m.busy) return;
            if (m.transportType !== "stdio" && /[=\s]/.test(m.bearerTokenEnvVar.trim())) {
              showToast(t("errInvalidBearerEnv"), true);
              return;
            }
            m.busy = true;
            render();
            try {
              const targetIds = [...m.formTargets];
              const prevIds = new Set((state.overview?.servers ?? []).map((s) => s.id));
              const savedOverview = await api.backend.invoke("servers/save", {
                name: m.name,
                alias: m.alias,
                description: m.description,
                enabled: targetIds.length > 0,
                transport: buildTransportFromForm(m),
                targets: targetIds,
                allowOverwrite: false,
                ...(m.hostInGateway && { hostInGateway: true }),
              });
              acceptOverview(state, savedOverview);
              const created = (state.overview?.servers ?? []).find((s) => !prevIds.has(s.id));
              let syncErrorCount = 0;
              let syncedAny = false;
              if (created && targetIds.length > 0) {
                const applyRes = await api.backend.invoke("servers/apply-single", {
                  id: created.id,
                  targetIds,
                });
                if (applyRes?.overview) acceptOverview(state, applyRes.overview);
                if ((applyRes?.updatedCount ?? 0) > 0) syncedAny = true;
                syncErrorCount += Number(applyRes?.errorCount ?? 0);
              }
              if (syncErrorCount > 0) {
                showToast(t("syncPartialErr", { count: syncErrorCount }), true);
              } else if (syncedAny) {
                showToast(t("toastSavedSynced", { name: m.name.trim() }));
              } else {
                showToast(t("toastSaved", { name: m.name.trim() }));
              }
              if (state.modal === m) state.modal = null;
              void ctx.maybeProbeUncheckedAuthHints?.(state.overview);
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true);
            } finally {
              m.busy = false;
              render();
            }
          },
        }),
      ];
    } else {
      const candidates = state.overview?.importCandidates ?? [];
      const excludedBuiltins = state.overview?.excludedBuiltins ?? [];
      body = [
        el("div", { className: "mh-hint-box", text: t("importActualHint") }),
        candidates.length === 0
          ? el("div", { className: "mh-desc", text: t("importEmptyCandidates") })
          : el(
              "div",
              { className: "mh-list" },
              candidates.map((c) => {
                const key = c.variantKey || c.name;
                const checked = m.importSelected.has(key);
                const aisText = c.presentIn.map((p) => p.targetName).join(", ");
                return el("div", { className: "mh-import-row" }, [
                  el("label", { className: "mh-switch" }, [
                    el("input", {
                      type: "checkbox",
                      checked,
                      onChange: (e) => {
                        if (e.target.checked) m.importSelected.add(key);
                        else m.importSelected.delete(key);
                        render();
                      },
                    }),
                  ]),
                  el("div", { className: "mh-import-row-main" }, [
                    el("div", { className: "mh-card-title", style: "font-size:13px" }, [
                      el("span", { text: c.name }),
                      c.hasVariants
                        ? el("span", {
                            className: "mh-tag mh-tag-alias",
                            text: t("importVariantTag", { alias: c.suggestedAlias }),
                          })
                        : null,
                      el("span", { className: "mh-tag mh-tag-mono", text: c.transport?.type || "stdio" }),
                      c.alreadyInHub
                        ? el("span", { className: "mh-tag mh-tag-accent", text: t("importAlreadyInHub") })
                        : null,
                      c.isLoopback
                        ? el("span", { className: "mh-tag mh-tag-danger", text: t("badgeLoopback") })
                        : null,
                    ]),
                    el("div", {
                      className: "mh-cmd-inline",
                      text: formatTransportPreview(c.transport),
                    }),
                    el("div", {
                      className: "mh-import-row-meta",
                      text: t("importPresentIn", { ais: aisText }),
                    }),
                  ]),
                ]);
              }),
            ),
        excludedBuiltins.length > 0
          ? el("div", { className: "mh-field", style: "margin-top:12px" }, [
              el("div", {
                className: "mh-desc",
                text: t("importSkippedBuiltinCount", { count: excludedBuiltins.length }),
              }),
              el(
                "div",
                { className: "mh-chips" },
                excludedBuiltins.map((b) =>
                  el("span", {
                    className: "mh-tag",
                    text: `${b.name} · ${t("badgeBuiltin", { vendor: b.vendor })}`,
                  }),
                ),
              ),
            ])
          : null,
      ];
      footer = [
        el("button", { className: "mh-btn", text: t("btnCancel"), disabled: m.busy, onClick: close }),
        el("button", {
          className: `mh-btn mh-btn-primary ${m.busy ? "is-busy" : ""}`,
          disabled: m.busy || m.importSelected.size === 0,
          "aria-busy": String(Boolean(m.busy)),
          text: t("importAction", { count: m.importSelected.size }),
          onClick: async () => {
            if (m.busy) return;
            m.busy = true;
            render();
            try {
              const res = await api.backend.invoke("servers/import-from-target", {
                sourceTargetId: "all",
                selectedVariants: [...m.importSelected],
                overwrite: false,
              });
              acceptOverview(state, res.overview);
              showToast(
                res.skippedBuiltin > 0
                  ? t("toastImportedWithSkipped", {
                      added: res.added,
                      updated: res.updated,
                      skipped: res.skippedBuiltin,
                    })
                  : t("toastImported", { added: res.added, updated: res.updated }),
              );
              if (state.modal === m) state.modal = null;
              void ctx.maybeProbeUncheckedAuthHints?.(state.overview);
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true);
            } finally {
              m.busy = false;
              render();
            }
          },
        }),
      ];
    }
  } else if (m.type === "edit-server") {
    const managed = managedTargets();
    const isAccountClone = Boolean(m.isClone && m.isAccountMode);
    const isOAuthClone = Boolean(isAccountClone && m.cloneAuthMode === "oauth");
    title = !m.isClone
      ? t("modalEditTitle")
      : isAccountClone
        ? t("modalCloneAccountTitle", { name: m.name })
        : t("modalCloneConfigTitle", { name: m.name });

    const modeSwitcher = isAccountClone
      ? el("div", { className: "mh-seg-tabs", style: "margin-bottom:14px" }, [
          el("button", {
            className: `mh-seg-tab ${m.cloneAuthMode === "oauth" ? "is-active" : ""}`,
            text: t("cloneModeOAuth"),
            onClick: () => {
              m.cloneAuthMode = "oauth";
              render();
            },
          }),
          el("button", {
            className: `mh-seg-tab ${m.cloneAuthMode === "config" ? "is-active" : ""}`,
            text: t("cloneModeConfig"),
            onClick: () => {
              m.cloneAuthMode = "config";
              render();
            },
          }),
        ])
      : null;

    const editErrorBanner = m.error
      ? el("div", { className: "mh-probe-bar is-err", role: "alert", style: "margin-bottom:14px", text: m.error })
      : null;

    if (isOAuthClone) {
      body = [
        modeSwitcher,
        editErrorBanner,
        el("p", { className: "mh-desc", text: t("cloneOAuthHint") }),
        el("div", { className: "mh-form-grid" }, [
          el("div", { className: "mh-field" }, [
            el("label", { text: t("cloneAccountAliasLabel") }),
            el("input", {
              className: "mh-input",
              placeholder: t("cloneAccountAliasPlaceholder"),
              value: m.alias || "",
              "data-keep-focus": "server-field-alias",
              onInput: (e) => {
                m.alias = e.target.value;
                if (m.error) {
                  m.error = null;
                  render();
                }
              },
            }),
          ]),
          el("div", { className: "mh-field" }, [
            el("div", { className: "mh-ai-panel-head" }, [
              el("label", { style: "margin:0", text: t("cloneAccountTargetsLabel") }),
              el("div", { className: "mh-actions" }, [
                el("button", {
                  className: "mh-btn-link",
                  text: t("btnSelectAll"),
                  onClick: () => {
                    m.targets = new Set(managed.map((tg) => tg.id));
                    render();
                  },
                }),
                el("button", {
                  className: "mh-btn-link",
                  text: t("btnSelectNone"),
                  onClick: () => {
                    m.targets = new Set();
                    render();
                  },
                }),
              ]),
            ]),
            el(
              "div",
              { className: "mh-ai-grid", style: "margin-top:6px" },
              managed.map((tg) => {
                const on = m.targets.has(tg.id);
                return el(
                  "button",
                  {
                    className: `mh-ai-tile ${on ? "is-selected-solid" : ""}`,
                    onClick: () => {
                      if (on) m.targets.delete(tg.id);
                      else m.targets.add(tg.id);
                      render();
                    },
                  },
                  [
                    el("span", { text: tg.shortName || tg.name }),
                    el("span", { className: "mh-tile-mark", text: on ? "✓" : "" }),
                  ],
                );
              }),
            ),
          ]),
        ]),
      ];
    } else {
      body = [
        modeSwitcher,
        editErrorBanner,
        m.isClone
          ? el("p", {
              className: "mh-desc",
              text: isAccountClone ? t("modalCloneAccountConfigHint") : t("modalCloneConfigHint"),
            })
          : null,
        renderServerFormFields(ctx, m, "targets"),
      ];
    }

    footer = [
      el("button", { className: "mh-btn", text: t("btnCancel"), disabled: m.busy, onClick: close }),
      el("button", {
        className: `mh-btn mh-btn-primary ${m.busy ? "is-busy" : ""}`,
        text: isOAuthClone ? t("cloneOAuthSubmitBtn") : t("btnSave"),
        disabled: m.busy,
        "aria-busy": String(Boolean(m.busy)),
        onClick: async () => {
          if (m.busy) return;
          if (!isOAuthClone && m.transportType !== "stdio" && /[=\s]/.test(m.bearerTokenEnvVar.trim())) {
            m.error = t("errInvalidBearerEnv");
            showToast(m.error, true);
            render();
            return;
          }
          m.error = null;
          m.busy = true;
          render();
          try {
            const prevIds = new Set((state.overview?.servers ?? []).map((s) => s.id));
            const transport = isOAuthClone
              ? { type: m.transportType, url: m.url.trim(), headers: {} }
              : buildTransportFromForm(m);
            const hasSelectedManaged = managed.some((tg) => m.targets.has(tg.id));
            const payload = {
              name: m.name,
              alias: m.alias,
              description: m.description,
              enabled: m.isClone ? m.enabled : hasSelectedManaged,
              transport,
              targets: [...m.targets],
            };
            if (m.id) payload.id = m.id;
            else payload.allowOverwrite = false;
            const previous = state.overview?.servers?.find((s) => s.id === m.id);
            acceptOverview(state, await api.backend.invoke("servers/save", payload));
            const saved = state.overview?.servers?.find((s) => s.id === m.id);
            let applied;
            if (m.id && !m.isClone && saved?.enabled) {
              const affected = new Set(Object.entries(saved.targetStatuses ?? {})
                .filter(([, status]) => status.startsWith("pending-")).map(([id]) => id));
              // After a rename, old native keys are no longer found by the new name.
              if (previous && previous.name !== saved.name) {
                for (const id of [...(previous.targets ?? []), ...(saved.targets ?? [])]) affected.add(id);
              }
              if (affected.size) {
                try {
                  applied = await api.backend.invoke("servers/apply-single", { id: m.id, targetIds: [...affected] });
                  if (applied?.overview) acceptOverview(state, applied.overview);
                } catch {
                  applied = { errorCount: 1 };
                }
              }
            }
            const savedName = m.name.trim();
            let created = null;
            if (m.isClone) {
              created = (state.overview?.servers ?? []).find(
                (s) => s.name === savedName && !prevIds.has(s.id),
              );
              if (created) {
                state.activeVariantByName[savedName] = created.id;
              }
            }
            if (state.modal === m) state.modal = null;
            if (isOAuthClone && created) {
              void ctx.startOAuthLogin(created);
            } else {
              if (applied?.errorCount) showToast(t("syncPartialErr", { count: applied.errorCount }), true);
              else showToast(t(applied?.updatedCount ? "toastSavedSynced" : "toastSaved", { name: savedName }));
              void ctx.maybeProbeUncheckedAuthHints?.(state.overview);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            m.error = msg;
            showToast(msg, true);
          } finally {
            m.busy = false;
            render();
          }
        },
      }),
    ];
  } else if (m.type === "test-result") {
    const server = (state.overview?.servers || []).find(s => s.id === m.serverId);
    const probe = state.probes[m.serverId];
    title = t("testResultTitle");
    body = [el("p", { className: "mh-desc", text: `${server?.name || ""} / ${server?.transport?.type || ""}` }),
      el("span", {
        className: `mh-status-pill ${probe?.needsAuth ? "is-warn" : probe?.ok ? "is-ok" : "is-danger"}`,
        text: probe?.needsAuth ? t("statusLogin") : probe?.ok ? t("statusReady") : t("statusFailed"),
      }),
      el("p", { className: "mh-desc", text: probe?.error || `${probe?.status ? "HTTP " + probe.status + " · " : ""}${t("toolCount", { count: probe?.toolCount ?? probe?.tools?.length ?? 0 })}` }),
      el("h3", { text: t("availableTools") }),
      ...(probe?.tools || []).map(tool => el("div", { className: "mh-tool-card" }, [el("strong", { text: tool.name }), el("p", { text: tool.description || "" })])),
    ];
    footer = [el("button", { className: "mh-btn", text: t("btnClose"), onClick: close }),
      el("button", { className: "mh-btn mh-btn-primary", text: t("testAgain"), disabled: state.probingIds.has(m.serverId), onClick: () => server && void ctx.probeServer(server) })];
  } else if (m.type === "oauth-accounts") {
    const server = (state.overview?.servers || []).find(s => s.id === m.serverId);
    title = t("manageOAuth");
    body = [el("div", { className: "mh-oauth-account" }, [
      el("div", { className: "mh-editor-identity" }, [
        el("span", { className: "mh-avatar", text: server?.name?.charAt(0).toUpperCase() || "" }),
        el("div", {}, [el("strong", { text: server?.name || "" }), el("small", { text: server?.alias || t("variantDefaultLabel") })]),
      ]),
      el("div", { className: "mh-actions" }, [
        el("button", { className: "mh-btn", text: t("oauthMenuLogin"), onClick: () => server && ctx.openOAuthConfirmModal(server) }),
        server?.oauth?.hasRefreshToken ? el("button", { className: "mh-btn", text: t("oauthMenuRefresh"), disabled: state.oauthBusyIds.has(m.serverId), onClick: () => void ctx.refreshOAuthToken(server) }) : null,
        server?.oauth?.authenticated ? el("button", { className: "mh-btn mh-btn-danger", text: t("oauthMenuLogout"), disabled: state.oauthBusyIds.has(m.serverId), onClick: () => void ctx.logoutOAuth(server) }) : null,
        server ? el("button", { className: "mh-btn", text: t("addVariant"), onClick: () => ctx.openCloneServerModal(server) }) : null,
      ]),
    ])];
    footer = [el("button", { className: "mh-btn", text: t("btnClose"), onClick: close })];
  } else if (m.type === "oauth-no-dcr") {
    title = t("oauthNoDcrTitle", { name: m.serverName });
    body = [
      el("p", {
        className: "mh-desc",
        text: t("oauthNoDcrDesc", { origin: m.authOrigin || m.server?.transport?.url || "" }),
      }),
      el("ul", { className: "mh-confirm-list" }, [
        el("li", { text: t("oauthNoDcrHint1") }),
        el("li", { text: t("oauthNoDcrHint2") }),
      ]),
    ];
    footer = [
      el("button", { className: "mh-btn", text: t("btnClose"), onClick: close }),
      el("button", {
        className: "mh-btn mh-btn-primary",
        text: t("oauthNoDcrEditBtn"),
        onClick: () => {
          const targetServer = m.server;
          state.modal = null;
          ctx.openServerEditor(targetServer);
        },
      }),
    ];
  } else if (m.type === "oauth-confirm") {
    title = t("oauthConfirmTitle", { name: m.serverName });
    body = [
      el("p", { className: "mh-desc", text: t("oauthConfirmLead") }),
      el("ul", { className: "mh-confirm-list" }, [
        el("li", { text: t("oauthConfirmPoint1") }),
        el("li", { text: t("oauthConfirmPoint2") }),
        el("li", { text: t("oauthConfirmPoint3") }),
      ]),
    ];
    footer = [
      el("button", { className: "mh-btn", text: t("btnCancel"), onClick: close }),
      el("button", {
        className: "mh-btn mh-btn-primary",
        text: t("oauthConfirmProceedBtn"),
        onClick: () => {
          const targetServer = m.server;
          state.modal = null;
          render();
          void ctx.startOAuthLogin(targetServer);
        },
      }),
    ];
  } else if (m.type === "oauth-sync") {
    const managed = managedTargets();
    title = m.fromLogin
      ? t("oauthModalTitle", { name: m.serverName })
      : t("oauthModalSyncTitle", { name: m.serverName });
    body = [
      el("p", { className: "mh-desc", text: t("oauthModalDesc") }),
      el("div", { className: "mh-note-box", style: "margin-bottom:12px" }, [
        el("span", {
          text: m.hasRefreshToken ? t("oauthModalAutoRefreshNote") : t("oauthModalNoRefreshNote"),
        }),
      ]),
      el("div", { className: "mh-ai-panel-head" }, [
        el("span", { text: t("oauthModalTargetsLabel", { count: m.targets.size }) }),
        el("div", { className: "mh-actions" }, [
          el("button", {
            className: "mh-btn-link",
            text: t("btnSelectAll"),
            onClick: () => {
              m.targets = new Set(managed.map((tg) => tg.id));
              render();
            },
          }),
          el("button", {
            className: "mh-btn-link",
            text: t("btnSelectNone"),
            onClick: () => {
              m.targets = new Set();
              render();
            },
          }),
        ]),
      ]),
      el(
        "div",
        { className: "mh-ai-grid", style: "margin-top:8px" },
        managed.map((tg) => {
          const on = m.targets.has(tg.id);
          return el(
            "button",
            {
              className: `mh-ai-tile ${on ? "is-selected-solid" : ""}`,
              onClick: () => {
                if (on) m.targets.delete(tg.id);
                else m.targets.add(tg.id);
                render();
              },
            },
            [
              el("span", { text: tg.shortName || tg.name }),
              el("span", { className: "mh-tile-mark", text: on ? "✓" : "" }),
            ],
          );
        }),
      ),
      m.targets.size === 0
        ? el("p", {
            className: "mh-desc",
            style: "margin-top:10px;margin-bottom:0",
            text: t("oauthModalSelectHint"),
          })
        : null,
    ];
    footer = [
      el("button", {
        className: "mh-btn",
        disabled: state.syncing,
        text: m.fromLogin ? t("oauthModalSkipBtn") : t("btnCancel"),
        onClick: close,
      }),
      el("button", {
        className: `mh-btn mh-btn-primary ${state.syncing ? "is-busy" : ""}`,
        "aria-busy": String(state.syncing),
        disabled: state.syncing || m.targets.size === 0,
        text: t("oauthModalApplyBtn", { count: m.targets.size }),
        onClick: () => ctx.applyOAuthHeaderToTargets(m.serverId, m.serverName, [...m.targets]),
      }),
    ];
  } else if (m.type === "confirm-delete") {
    title = t("btnDelete");
    m.removeFromTargets ??= true;
    body = [
      el("p", { text: t("confirmDelete", { name: m.server.name }) }),
      el("label", { className: "mh-switch" }, [
        el("input", { type: "checkbox", checked: m.removeFromTargets, disabled: m.busy,
          onChange: (e) => { m.removeFromTargets = e.target.checked; } }),
        t("removeFromTargets"),
      ]),
    ];
    footer = [
      el("button", { className: "mh-btn", text: t("btnCancel"), disabled: m.busy, onClick: close }),
      el("button", {
        className: `mh-btn mh-btn-danger ${m.busy ? "is-busy" : ""}`,
        text: t("btnDelete"),
        disabled: m.busy,
        "aria-busy": String(Boolean(m.busy)),
        onClick: async () => {
          if (m.busy) return;
          m.busy = true;
          render();
          try {
            acceptOverview(state, await api.backend.invoke("servers/delete", { id: m.server.id, removeFromTargets: m.removeFromTargets }));
            showToast(t("toastDeleted", { name: m.server.name }));
            if (state.modal === m) state.modal = null;
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), true);
          } finally {
            m.busy = false;
            render();
          }
        },
      }),
    ];
  } else if (m.type === "edit-config") {
    const fmtLabel =
      m.format === "codex-toml" ? "TOML" : m.format?.endsWith("-yaml") ? "YAML" : m.supportsJsonc || /vscode|zed|jsonc/.test(m.format || "") ? "JSONC" : "JSON";
    title = t("nativeEditorTitle");
    const editError = (res) => res.code === "CONFIG_CONFLICT" ? t("configEditConflict")
      : res.code === "CONFIG_PROTECTED" ? t("configEditProtected") : res.error;
    const saveButton = el("button", {
      className: `mh-btn mh-btn-primary ${m.busy ? "is-busy" : ""}`,
      text: t("btnSave"), "aria-busy": String(Boolean(m.busy)),
      disabled: m.busy || m.draft === m.rawText,
      onClick: async () => {
        if (m.busy || state.syncing) return;
        m.busy = true;
        m.error = null;
        render();
        try {
          const res = await api.backend.invoke("targets/save-raw", {
            targetId: m.targetId, rawText: m.draft, expectedRevision: m.configRevision,
          });
          if (!res.ok) { m.error = editError(res); return; }
          acceptOverview(state, res.overview);
          ctx.invalidateTargetRawPreview?.();
          if (res.changes.length) {
            state.modal = { type: "confirm-config-sync", sourceName: m.targetName || m.targetId,
              changes: res.changes, targets: res.targets, syncToken: res.syncToken,
              selected: new Set(res.targets.filter((tg) => tg.changeCount > 0).map((tg) => tg.id)) };
          } else {
            state.modal = null;
            showToast(t("configEditSavedOnly"));
          }
        } catch (err) {
          m.error = err instanceof Error ? err.message : String(err);
        } finally {
          m.busy = false;
          render();
        }
      },
    });
    body = [
      el("div", { className: "mh-path-readonly" }, [
        el("span", { className: "mh-path-label", text: t("configFile") }),
        el("span", { className: "mh-path-readonly-text", title: m.configPath }, pathText(m.configPath)),
      ]),
      m.error ? el("div", { className: "mh-probe-bar is-err", style: "margin:0 0 10px", text: m.error }) : null,
      !m.exists ? el("p", { className: "mh-desc", text: t("targetConfigEmpty") }) : null,
      el("div", { className: "mh-config-editor-panel" }, [
        el("div", { className: "mh-config-editor-toolbar" }, [
          el("strong", { text: t("fullConfig") }),
          el("div", { className: "mh-config-editor-tools" }, [
            el("button", { className: "mh-btn-link mh-config-copy", onClick: async () => {
              try {
                await navigator.clipboard.writeText(m.draft);
                showToast(t("btnCopied"));
              } catch (err) {
                showToast(err instanceof Error ? err.message : String(err), true);
              }
            } }, [icon("copy", 14), el("span", { text: t("btnCopyContent") })]),
            el("span", { className: "mh-tag", text: fmtLabel }),
          ]),
        ]),
        codeEditor({
          value: m.draft, disabled: m.busy,
          spellcheck: "false", wrap: "off", "aria-label": t("targetEditConfig"),
          "data-keep-focus": `config-editor-${m.targetId}`,
          onInput: (event) => {
            m.draft = event.target.value;
            saveButton.disabled = m.busy || m.draft === m.rawText;
          },
        }),
      ]),
      el("div", { className: "mh-notice mh-config-edit-notice" }, [icon("shield", 16), el("div", {}, [el("span", { text: t("saveSyncNotice") }), el("small", { text: t("configEditHint") })])]),
    ];
    footer = [
      el("button", { className: "mh-btn", text: t("btnCancel"), disabled: m.busy, onClick: close }),
      saveButton,
    ];
  } else if (m.type === "confirm-config-sync") {
    const results = m.results ?? [];
    title = m.finished ? t("configEditSyncResultTitle") : t("configEditSyncTitle");
    body = [
      el("div", { className: "mh-hint-box", text: m.finished
        ? t("configEditSyncResultLead", {
            synced: results.filter(result => result.status === "updated").length,
            conflicts: results.filter(isConfigSyncConflict).length,
            failed: results.filter(result => result.status === "error" && !isConfigSyncConflict(result)).length,
          })
        : t("configEditSyncLead", { name: m.sourceName, count: m.changes.length }) }),
      el("div", { className: "mh-chips mh-config-sync-changes" }, m.changes.map((change) =>
        el("span", { className: "mh-tag", text: `${change.action === "add" ? t("configEditAdd")
          : change.action === "remove" ? t("configEditRemove") : t("configEditUpdate")} · ${change.name}` }))),
      el("p", { className: "mh-desc", text: t("configEditSyncHint") }),
      !m.targets.some((tg) => tg.changeCount > 0)
        ? el("p", { className: "mh-desc", text: t("configEditNoTargets") }) : null,
      el("div", { className: "mh-config-sync-targets" }, m.targets.map((tg) => {
        const result = results.find(result => result.targetId === tg.id || result.id === tg.id);
        const selected = m.selected.has(tg.id);
        const succeeded = result?.status === "updated";
        return el("button", {
          className: `mh-ai-tile mh-config-sync-target ${selected ? "is-selected-solid" : ""} ${m.finished ? (result || selected ? "is-result" : "is-unselected") : ""}`,
          type: "button",
          "aria-pressed": String(m.finished ? succeeded : selected),
          disabled: m.busy || !tg.changeCount || m.finished,
          title: `${tg.name} · ${tg.error || t("configEditTargetCount", { count: tg.changeCount, skipped: tg.skippedCount })}`,
          onClick: () => {
            if (m.finished || m.busy || !tg.changeCount) return;
            if (m.selected.has(tg.id)) m.selected.delete(tg.id);
            else m.selected.add(tg.id);
            render();
          },
        }, [el("span", {}, [el("span", { className: "mh-config-sync-name", text: tg.name }),
          el("small", { className: "mh-config-sync-count", text: t("configEditTargetCount", { count: tg.changeCount, skipped: tg.skippedCount }) }),
          m.finished ? syncResultBadge(t, result, selected, tg.changeCount) : null]),
          el("span", { className: "mh-tile-mark", text: (m.finished ? succeeded : selected) ? "✓" : "" })]);
      })),
      m.error ? el("div", { className: "mh-probe-bar is-err", text: m.error }) : null,
      ...(m.results ?? []).filter((r) => r.status === "error").map((r) =>
        el("p", { className: "mh-probe-bar is-err", text: `${r.targetName}: ${r.error}` })),
    ];
    footer = [
      el("button", { className: "mh-btn", text: m.finished ? t("btnClose") : t("configEditOnlyCurrent"), disabled: m.busy, onClick: close }),
      !m.finished ? el("button", {
        className: `mh-btn mh-btn-primary ${m.busy ? "is-busy" : ""}`,
        text: t("configEditConfirmSync", { count: m.selected.size }), "aria-busy": String(Boolean(m.busy)),
        disabled: m.busy || !m.selected.size || !m.syncToken,
        onClick: async () => {
          if (m.busy || state.syncing) return;
          m.busy = true;
          m.error = null;
          render();
          try {
            const res = await api.backend.invoke("targets/sync-raw", { syncToken: m.syncToken, targetIds: [...m.selected] });
            if (!res.ok) {
              m.error = res.code === "CONFIG_CONFLICT" ? t("configEditConflict")
                : res.code === "CONFIG_SYNC_EXPIRED" ? t("configEditExpired") : res.error;
              return;
            }
            acceptOverview(state, res.overview);
            ctx.invalidateTargetRawPreview?.();
            showToast(t("configEditSynced", { count: res.updatedCount }), res.errorCount > 0);
            if (res.errorCount) { m.results = res.results; m.finished = true; }
            else state.modal = null;
          } catch (err) {
            m.error = err instanceof Error ? err.message : String(err);
          } finally { m.busy = false; render(); }
        },
      }) : null,
    ];
  } else if (m.type === "confirm-restore") {
    title = t("btnRestore");
    body = [
      el("p", { text: t("confirmRestore", { target: m.backup.targetName || m.backup.targetId }) }),
      el("div", { className: "mh-code-line", text: m.backup.configPath }),
    ];
    footer = [
      el("button", { className: "mh-btn", text: t("btnCancel"), disabled: m.busy, onClick: close }),
      el("button", {
        className: `mh-btn mh-btn-primary ${m.busy ? "is-busy" : ""}`,
        text: t("btnRestore"),
        disabled: m.busy,
        "aria-busy": String(Boolean(m.busy)),
        onClick: async () => {
          if (m.busy) return;
          m.busy = true;
          render();
          try {
            const res = await api.backend.invoke("backups/restore", { backupId: m.backup.id });
            acceptOverview(state, res.overview);
            if (Array.isArray(res.backups)) state.backups = res.backups;
            ctx.invalidateTargetRawPreview?.();
            showToast(t("toastRestored", { path: res.restored.configPath }));
            if (state.modal === m) state.modal = null;
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), true);
          } finally {
            m.busy = false;
            render();
          }
        },
      }),
    ];
  }

  let backdropPointerDown = true;
  return el(
    "div",
    {
      className: `mh-modal-backdrop ${isDrawer ? "is-drawer" : ""}`,
      onMousedown: (e) => {
        backdropPointerDown = e.target === e.currentTarget;
      },
      onClick: (e) => {
        const allowClose = backdropPointerDown;
        backdropPointerDown = true;
        const hasUnsavedConfigDraft = m.type === "edit-config" && m.draft !== m.rawText;
        if (allowClose && !hasUnsavedConfigDraft && e.target === e.currentTarget) close();
      },
    },
    [
      el("div", { className: `mh-modal mh-modal-${m.type} ${m.type === "batch-apply" && m.step === 1 ? "is-picking" : ""}`, role: "dialog", "aria-modal": "true", "aria-label": title, tabindex: "-1" }, [
        el("div", { className: "mh-modal-head" }, [
          el("div", { className: "mh-modal-heading" }, [
            el("span", { className: "mh-modal-title-wrap", id: "mh-dialog-title" }, [titleIcon, el("span", { text: title })]),
            el("p", { className: "mh-desc", text: m.type === "edit-server" ? t("editServerSubtitle") : m.type === "batch-apply" ? t("wizardSubtitle") : m.type === "add-unified" ? t("addSubtitle") : m.type === "edit-config" ? `${m.targetName || m.targetId} · ${t("backupBeforeWrite")}` : "" }),
          ]),
          !isDrawer ? el("button", { type: "button", className: "mh-modal-close", "aria-label": t("btnClose"), disabled: m.busy || state.syncing, onClick: close }, [icon("close", 18)]) : null,
        ]),
        modalTabs,
        el("div", { className: "mh-modal-body", "data-scroll-region": `${m.type}-${m.step || ""}` }, body),
        el("div", { className: `mh-modal-foot ${(m.type === "confirm-config-sync" && !m.finished) || (m.type === "batch-apply" && m.fromWizard && m.step === 2) ? "has-leading-action" : ""}` }, [
          m.type === "edit-server" ? el("span", { className: "mh-footer-note" }, [icon("shield"), el("span", { text: t("backupBeforeWrite") })]) : null,
          ...footer,
        ]),
      ]),
    ],
  );
}
