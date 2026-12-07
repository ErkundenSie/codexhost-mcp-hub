/**
 * "Auto-Sync" tab renderer: modular status hero, 2-column strategy & triggers bento,
 * fluid AI pill chips + MCP filter scope card, and live activity logs.
 */

import { el } from "../dom.mjs";

function formatShortTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString([], { hour12: false });
  } catch {
    return iso;
  }
}

export function renderAutoSyncTab(ctx) {
  const { state, api, t, render, showToast, managedTargets } = ctx;
  const managed = managedTargets();
  const cfg = state.overview?.autoSync ?? {
    enabled: false,
    mode: "bidirectional",
    primaryTargetId: managed[0]?.id || "",
    updateScope: "existing-only",
    mcpScope: "all",
    selectedMcpNames: [],
    targetIds: managed.map((x) => x.id),
    syncAdditions: true,
    syncUpdates: true,
    syncRemovals: false,
  };
  const logs = state.overview?.autoSyncLogs ?? [];

  const uniqueMcpNames = [...new Set((state.overview?.servers ?? []).map((s) => s.name))].sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  );
  const selectedMcpSet = new Set(cfg.selectedMcpNames ?? []);
  const selectedTargetSet = new Set(cfg.targetIds ?? []);
  const primaryTarget = managed.find((x) => x.id === cfg.primaryTargetId) || managed[0];

  function patchConfig(patch) {
    if (state.overview?.features?.autoSyncEnabled === false) return Promise.resolve();
    if (state.overview) {
      state.overview = {
        ...state.overview,
        autoSync: {
          ...(state.overview.autoSync ?? cfg),
          ...patch,
        },
      };
      render();
    }
    const seq = (state._autoSyncSeq = (state._autoSyncSeq || 0) + 1);
    const prevQueue = state._autoSyncQueue || Promise.resolve();
    const run = prevQueue
      .catch(() => {})
      .then(async () => {
        try {
          const nextOverview = await api.backend.invoke("autosync/set-config", patch);
          if (state._autoSyncSeq === seq) {
            state.overview = nextOverview;
            render();
          }
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), true);
          if (state._autoSyncSeq === seq) {
            await ctx.refreshOverview?.().catch(() => {});
          }
        }
      });
    state._autoSyncQueue = run;
    return run;
  }

  const featureDisabledBySetting = state.overview?.features?.autoSyncEnabled === false;
  const statusText = featureDisabledBySetting
    ? t("autoSyncStatusDisabledBySetting")
    : !cfg.enabled
      ? t("autoSyncStatusOff")
      : cfg.mcpScope === "selected"
        ? t("autoSyncStatusOnScoped", { mcps: selectedMcpSet.size, count: selectedTargetSet.size })
        : t("autoSyncStatusOn", { count: selectedTargetSet.size });

  // 1. Hero Status Card
  const heroCard = el("div", { className: "mh-as-card mh-as-hero" }, [
    el("div", { className: "mh-as-hero-copy" }, [
      el("h3", {}, [el("span", { className: `mh-live-dot ${cfg.enabled && !featureDisabledBySetting ? "" : "is-off"}` }), el("span", { text: statusText })]),
      el("p", { text: featureDisabledBySetting ? t("autoSyncDisabledBySettingDesc") : t("autoSyncSafetyDescription") }),
    ]),
    el("div", { className: "mh-as-enable" }, [el("span", { text: t("autoSyncEnable") }),
      el("button", { className: `mh-toggle-btn ${cfg.enabled && !featureDisabledBySetting ? "is-on" : ""}`, role: "switch", disabled: featureDisabledBySetting,
        "aria-checked": String(Boolean(cfg.enabled && !featureDisabledBySetting)), "aria-label": t("autoSyncEnable"),
        onClick: () => void patchConfig({ enabled: !cfg.enabled }) }, [el("span", { className: "mh-toggle-thumb" })]),
    ]),
  ]);

  // 2A. Strategy Card (Left of Bento)
  const strategyCard = el("div", { className: "mh-as-card" }, [
    el("div", { className: "mh-as-card-head" }, [
      el("span", { className: "mh-as-card-title", text: t("autoSyncStrategyTitle") }),
      el("span", { className: "mh-as-card-sub", text: t("autoSyncStrategySub") }),
    ]),
    el("div", { className: "mh-as-card-body" }, [
      el("div", { className: "mh-as-field-group" }, [
        el("div", { className: "mh-as-field-label", text: t("autoSyncModeLabel") }),
        el("div", { className: "mh-as-opt-grid" }, [
          el(
            "button",
            {
              className: `mh-as-opt ${cfg.mode === "bidirectional" ? "is-active" : ""}`,
              onClick: () => patchConfig({ mode: "bidirectional" }),
            },
            [
              el("div", { className: "mh-as-opt-top" }, [
                el("span", { className: "mh-as-opt-title", text: t("autoSyncModeBiTitle") }),
                el("span", { className: "mh-as-radio-dot" }),
              ]),
              el("div", { className: "mh-as-opt-desc", text: t("autoSyncModeBiDesc") }),
            ],
          ),
          el(
            "button",
            {
              className: `mh-as-opt ${cfg.mode === "primary" ? "is-active" : ""}`,
              onClick: () =>
                patchConfig({
                  mode: "primary",
                  primaryTargetId: cfg.primaryTargetId || managed[0]?.id || "",
                }),
            },
            [
              el("div", { className: "mh-as-opt-top" }, [
                el("span", { className: "mh-as-opt-title", text: t("autoSyncModePrimaryTitle") }),
                el("span", { className: "mh-as-radio-dot" }),
              ]),
              el("div", { className: "mh-as-opt-desc", text: t("autoSyncModePrimaryDesc") }),
            ],
          ),
        ]),
        cfg.mode === "primary" && managed.length > 0
          ? el("div", { className: "mh-primary-select-row" }, [
              el("strong", { text: t("autoSyncPrimarySelectLabel") }),
              el(
                "select",
                {
                  className: "mh-select",
                  value: cfg.primaryTargetId || managed[0].id,
                  onChange: (e) => patchConfig({ primaryTargetId: e.target.value }),
                },
                managed.map((tg) => el("option", { value: tg.id, text: tg.name })),
              ),
            ])
          : null,
      ]),
      el("div", { className: "mh-as-field-group" }, [
        el("div", { className: "mh-as-field-label mh-field-with-help" }, [
          el("span", { text: t("autoSyncScopeLabel") }),
          el("details", { className: "mh-scope-help", onKeydown: e => { if (e.key === "Escape") e.currentTarget.open = false; } }, [
            el("summary", { "aria-label": t("autoSyncScopeLabel"), title: t("autoSyncScopeHelp"), text: "?" }),
            el("div", { className: "mh-scope-help-text", text: t("autoSyncScopeHelp") }),
          ]),
        ]),
        el("div", { className: "mh-as-opt-grid" }, [
          el(
            "button",
            {
              className: `mh-as-opt ${cfg.updateScope === "existing-only" ? "is-active" : ""}`,
              onClick: () => patchConfig({ updateScope: "existing-only" }),
            },
            [
              el("div", { className: "mh-as-opt-top" }, [
                el("span", { className: "mh-as-opt-title" }, [
                  el("span", { text: t("autoSyncScopeExistingTitle") }),
                  el("span", { className: "mh-as-badge-rec", text: t("autoSyncScopeExistingBadge") }),
                ]),
                el("span", { className: "mh-as-radio-dot" }),
              ]),
              el("div", { className: "mh-as-opt-desc", text: t("autoSyncScopeExistingDesc") }),
            ],
          ),
          el(
            "button",
            {
              className: `mh-as-opt ${cfg.updateScope === "all-selected" ? "is-active" : ""}`,
              onClick: () => patchConfig({ updateScope: "all-selected" }),
            },
            [
              el("div", { className: "mh-as-opt-top" }, [
                el("span", { className: "mh-as-opt-title", text: t("autoSyncScopeAllTitle") }),
                el("span", { className: "mh-as-radio-dot" }),
              ]),
              el("div", { className: "mh-as-opt-desc", text: t("autoSyncScopeAllDesc") }),
            ],
          ),
        ]),
      ]),
    ]),
  ]);

  // 2B. Trigger Actions Card (Right of Bento)
  function renderActionRow({ title, desc, warnDescription = false, checked, onToggle }) {
    return el(
      "div",
      {
        className: "mh-as-action-row",
        onClick: onToggle,
      },
      [
        el("div", { className: "mh-as-action-info" }, [
          el("div", { className: "mh-as-action-title" }, [
            el("span", { text: title }),
          ]),
          el("div", { className: `mh-as-action-desc ${warnDescription ? "is-warning" : ""}`, text: desc }),
        ]),
        el(
          "button",
          {
            className: `mh-toggle-btn mh-toggle-sm ${checked ? "is-on" : ""}`,
            role: "switch",
            "aria-checked": String(Boolean(checked)),
            "aria-label": title,
            onClick: (e) => {
              e.stopPropagation();
              onToggle();
            },
          },
          [el("span", { className: "mh-toggle-thumb" })],
        ),
      ],
    );
  }

  const actionsCard = el("div", { className: "mh-as-card mh-as-card-stretch" }, [
    el("div", { className: "mh-as-card-head" }, [
      el("span", { className: "mh-as-card-title", text: t("autoSyncRulesLabel") }),
      el("span", { className: "mh-as-card-sub", text: t("autoSyncRulesSub") }),
    ]),
    el("div", { className: "mh-as-action-rows" }, [
      renderActionRow({
        title: t("autoSyncRuleAddTitle"),
        desc: t("autoSyncRuleAddDesc"),
        checked: cfg.syncAdditions,
        onToggle: () => patchConfig({ syncAdditions: !cfg.syncAdditions }),
      }),
      renderActionRow({
        title: t("autoSyncRuleUpdateTitle"),
        desc: t("autoSyncRuleUpdateDesc"),
        checked: cfg.syncUpdates,
        onToggle: () => patchConfig({ syncUpdates: !cfg.syncUpdates }),
      }),
      renderActionRow({
        title: t("autoSyncRuleRemoveTitle"),
        desc: t("autoSyncRuleRemoveDesc"),
        warnDescription: true,
        checked: cfg.syncRemovals,
        onToggle: () => patchConfig({ syncRemovals: !cfg.syncRemovals }),
      }),
    ]),
  ]);

  // 3. Scope Card (AI Pill Chips + MCP Scope Filter)
  const scopeCard = el("div", { className: `mh-as-card ${cfg.enabled ? "" : "is-paused"}`, "aria-label": t("autoSyncScopeTitle") }, [
    el("div", { className: "mh-as-card-head" }, [
      el("span", { className: "mh-as-card-title", text: t("autoSyncScopeTitle") }),
    ]),
    el("div", { className: "mh-as-scope-section" }, [
      el("div", { className: "mh-as-scope-head" }, [
        el("div", { className: "mh-as-card-title" }, [
          el("span", { text: t("autoSyncTargetsTitle") }),
          el("span", { className: "mh-as-count-pill", text: `${selectedTargetSet.size} / ${managed.length}` }),
        ]),
        el("div", { className: "mh-actions" }, [
          el("button", {
            className: "mh-btn-link",
            text: t("btnSelectAll"),
            onClick: () => patchConfig({ targetIds: managed.map((x) => x.id) }),
          }),
          el("button", {
            className: "mh-btn-link",
            text: t("btnSelectNone"),
            onClick: () => patchConfig({ targetIds: [] }),
          }),
        ]),
      ]),
      el(
        "div",
        { className: "mh-as-ai-pills" },
        managed.map((tg) => {
          const on = selectedTargetSet.has(tg.id);
          return el(
            "button",
            {
              className: `mh-as-ai-pill ${on ? "is-on" : ""}`,
              "aria-pressed": String(on),
              onClick: () => {
                const liveIds = state.overview?.autoSync?.targetIds ?? [...selectedTargetSet];
                const liveSet = new Set(liveIds);
                const next = liveSet.has(tg.id)
                  ? [...liveSet].filter((id) => id !== tg.id)
                  : [...liveSet, tg.id];
                void patchConfig({ targetIds: next });
              },
            },
            [
              el("span", { className: "mh-as-ai-dot" }),
              el("span", { text: tg.shortName || tg.name }),
              on ? el("span", { className: "mh-as-ai-chk", text: "✓" }) : null,
            ],
          );
        }),
      ),
    ]),
    el("div", { className: "mh-as-scope-section" }, [
      el("div", { className: "mh-as-scope-head mh-as-scope-head-tight" }, [
        el("div", {}, [
          el("div", { className: "mh-as-card-title", text: t("autoSyncMcpScopeLabel") }),
          el("div", { className: "mh-row-sub", text: t("autoSyncMcpScopeDesc") }),
        ]),
        el("div", { className: "mh-pill-seg" }, [
          el("button", {
            className: cfg.mcpScope === "all" ? "is-active" : "",
            text: t("autoSyncMcpAll", { count: uniqueMcpNames.length }),
            onClick: () => patchConfig({ mcpScope: "all" }),
          }),
          el("button", {
            className: cfg.mcpScope === "selected" ? "is-active" : "",
            text: t("autoSyncMcpSelected", { count: selectedMcpSet.size }),
            onClick: () =>
              patchConfig({
                mcpScope: "selected",
                selectedMcpNames:
                  selectedMcpSet.size > 0 ? [...selectedMcpSet] : uniqueMcpNames.slice(0, uniqueMcpNames.length),
              }),
          }),
        ]),
      ]),
      cfg.mcpScope === "selected"
        ? uniqueMcpNames.length === 0
          ? el("div", { className: "mh-row-sub", style: "margin-top:8px", text: t("autoSyncMcpEmpty") })
          : el("div", { className: "mh-mcp-picker" }, [
              el("div", { className: "mh-mcp-scope-bar" }, [
                el("span", {
                  className: "mh-mcp-scope-count",
                  text: t("selectedTargetCount", {
                    count: uniqueMcpNames.filter((n) => selectedMcpSet.has(n)).length,
                    total: uniqueMcpNames.length,
                  }),
                }),
                el("div", { className: "mh-actions" }, [
                  el("button", {
                    className: "mh-btn-link",
                    text: t("btnSelectAll"),
                    onClick: () => patchConfig({ selectedMcpNames: [...uniqueMcpNames] }),
                  }),
                  el("button", {
                    className: "mh-btn-link",
                    text: t("btnSelectNone"),
                    onClick: () => patchConfig({ selectedMcpNames: [] }),
                  }),
                ]),
              ]),
              el(
                "div",
                { className: "mh-mcp-chips" },
                uniqueMcpNames.map((name) => {
                  const active = selectedMcpSet.has(name);
                  return el(
                    "button",
                    {
                      className: `mh-mcp-chip ${active ? "is-on" : ""}`,
                      "aria-pressed": String(active),
                      title: name,
                      onClick: () => {
                        const liveNames = state.overview?.autoSync?.selectedMcpNames ?? [...selectedMcpSet];
                        const liveSet = new Set(liveNames);
                        const next = liveSet.has(name)
                          ? [...liveSet].filter((x) => x !== name)
                          : [...liveSet, name];
                        void patchConfig({ selectedMcpNames: next });
                      },
                    },
                    [
                      el("span", { className: "mh-mcp-chip-box", "aria-hidden": "true", text: active ? "✓" : "" }),
                      el("span", { className: "mh-mcp-chip-label", text: name }),
                    ],
                  );
                }),
              ),
            ])
        : null,
    ]),
  ]);

  const bentoGrid = el("fieldset", { className: "mh-as-bento", disabled: featureDisabledBySetting }, [
    el("div", { className: "mh-as-strategy" }, [strategyCard, actionsCard]), scopeCard,
  ]);

  // 4. Recent Activity Logs Card
  const logsCard = el("div", { className: "mh-as-card" }, [
    el("div", { className: "mh-as-card-head" }, [
      el("div", { className: "mh-as-card-title" }, [
        el("span", { text: t("autoSyncLogsTitle") }),
        el("span", { className: "mh-as-count-pill", text: String(logs.length) }),
      ]),
      el("div", { className: "mh-actions" }, [
        el("span", { className: "mh-as-card-sub", text: t("autoSyncLogsDesc") }),
        el("button", {
              className: "mh-btn-link",
              text: t("clearLogs"),
              disabled: logs.length === 0,
              onClick: async () => {
                try {
                  await api.backend.invoke("autosync/clear-logs");
                  if (state.overview) state.overview.autoSyncLogs = [];
                  render();
                } catch (err) {
                  showToast(err instanceof Error ? err.message : String(err), true);
                }
              },
            }),
      ]),
    ]),
    logs.length === 0
      ? el("div", { className: "mh-as-log-empty", text: t("autoSyncLogsEmpty") })
      : el(
          "div",
          { className: "mh-as-log-list" },
          logs.map((entry) => {
            const actionLabel =
              entry.action === "add"
                ? t("autoSyncActionAdd")
                : entry.action === "update"
                  ? t("autoSyncActionUpdate")
                  : entry.action === "remove"
                    ? t("autoSyncActionRemove")
                    : entry.action === "skip"
                      ? t("autoSyncActionSkip")
                      : t("autoSyncActionBlocked");
            const actionCls =
              entry.action === "add"
                ? "mh-tag-ok"
                : entry.action === "update"
                  ? "mh-tag-accent"
                  : entry.action === "remove" || entry.action === "blocked"
                    ? "mh-tag-danger"
                    : "mh-tag-mono";

            let routeText = entry.sourceName || entry.sourceTargetId || "";
            if (entry.action === "skip") {
              const reason =
                entry.detail === "builtin"
                  ? t("autoSyncDetailBuiltin")
                  : t("autoSyncDetailLoopback");
              routeText = `${routeText} · ${reason}`;
            } else if (entry.action === "blocked") {
              const reason =
                entry.detail === "mass-wipe-guard" ? t("autoSyncDetailMassWipe") : entry.detail;
              routeText = `${routeText} · ${reason}`;
            } else {
              const destStr = (entry.destNames ?? []).join("、");
              const suffix =
                entry.detail === "existing-only" ? ` ${t("autoSyncDetailExistingOnly")}` : "";
              routeText = `${routeText} → ${destStr}${suffix}`;
            }

            const statusBadgeText =
              entry.status === "protected"
                ? t("autoSyncBadgeProtected")
                : entry.status === "blocked"
                  ? t("autoSyncBadgeBlocked")
                  : t("autoSyncBadgeSynced");
            const statusBadgeCls =
              entry.status === "blocked"
                ? "mh-tag-danger"
                : entry.status === "synced"
                  ? "mh-tag-ok"
                  : "";

            return el("div", { className: "mh-log-row" }, [
              el("div", { className: "mh-log-left" }, [
                el("span", { className: "mh-log-time", text: formatShortTime(entry.at) }),
                el("span", { className: `mh-tag ${actionCls}`, text: actionLabel }),
                el("strong", { text: entry.mcpName }),
                el("span", { className: "mh-log-route", text: routeText }),
              ]),
              el("span", { className: `mh-tag ${statusBadgeCls}`, text: statusBadgeText }),
            ]);
          }),
        ),
  ]);

  return el("div", { className: "mh-as-stack" }, [heroCard, bentoGrid, logsCard]);
}
