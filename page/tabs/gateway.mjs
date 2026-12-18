/**
 * "Local Gateway" tab renderer:
 *  - Semantic status Hero with live metrics, Copy URL, Sleep All, and master toggle
 *  - Pending sync callout to switch AI configs cleanly with automatic backup
 *  - Balanced 2-column mode grid: Runtime Mode (Built-in auto-start [Recommended] / Standalone CLI)
 *    & Routing Mode (Per-server endpoints [Recommended] / Unified endpoint)
 *  - Compact 3-column horizontal Runtime Settings grid (Port, Idle Sleep, Access Token)
 *    with progressive disclosure of CLI daemon script path & launch command
 *  - Managed local stdio MCP table with live status pills, tool counts, probe, and sleep actions
 */

import { acceptOverview, el, icon } from "../dom.mjs";
import { isValidGatewayPort } from "../../shared/models.mjs";

function formatMb(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "0 MB";
  const mb = n / (1024 * 1024);
  if (mb < 1) return "< 1 MB";
  return `${Math.round(mb)} MB`;
}

function formatIdleCountdown(sec, t) {
  if (sec === null || sec === undefined) return "";
  if (sec <= 0) return t("gatewaySleepSoon");
  const mins = Math.ceil(sec / 60);
  if (mins >= 2) return t("gatewaySleepInMin", { n: mins });
  return t("gatewaySleepInSec", { n: sec });
}

export function renderGatewayTab(ctx) {
  const { state, api, t, render, showToast, refreshOverview } = ctx;
  const gw = state.overview?.gateway ?? {
    enabled: false,
    featureEnabled: true,
    runtimeMode: "builtin",
    port: 18766,
    idleSleepSeconds: 300,
    routingMode: "per-server",
    endpointName: "mcp-sync-hub",
    token: "",
    daemonScriptPath: "",
    hostedServerIds: [],
    runtime: {
      listening: false,
      activeRuntime: null,
      port: 18766,
      url: "http://127.0.0.1:18766/mcp",
      listenError: null,
      activeProcesses: 0,
      hostedCount: 0,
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
  const routingMode = gw.routingMode === "unified" ? "unified" : "per-server";
  const daemonOffline = Boolean(!featureDisabled && gw.enabled && runtimeMode === "daemon" && !isLive && !hasListenError);
  const activeRuntimeKind = runtime.activeRuntime || (isLive ? runtimeMode : null);

  const dataDir = state.overview?.dataDir || "";
  const daemonScript = gw.daemonScript ?? {
    path: gw.daemonScriptPath || "scripts/gateway-daemon.mjs",
    source: gw.daemonScriptPath ? "custom" : "fallback",
    exists: false,
  };
  const launchCmd =
    gw.launchCommand ||
    (dataDir
      ? `node "${daemonScript.path}" --data-dir "${dataDir}"`
      : `node "${daemonScript.path}"`);

  const stdioServers = (state.overview?.servers ?? []).filter(
    (s) => s.transport?.type === "stdio" && !s.isBuiltin,
  );
  const hostedSet = new Set(gw.hostedServerIds ?? []);
  const hostedStdioCount = stdioServers.filter((s) => hostedSet.has(s.id)).length;
  const applyErrors = gw.connectionErrors || state.gatewayApply?.results?.filter((entry) => entry.status === "error") || [];
  const gatewayConflicts = (state.overview?.diffs || []).filter((diff) => diff.gatewayConflict);

  function patchGateway(patch) {
    if (featureDisabled) return Promise.resolve();
    const seq = (state._gwSeq = (state._gwSeq || 0) + 1);
    state.gatewayConfigBusy = true;
    const prevQueue = state._gwQueue || Promise.resolve();
    const run = prevQueue
      .catch(() => {})
      .then(async () => {
        try {
          const nextOverview = await api.backend.invoke("gateway/set-config", { ...patch, applyImmediately: true });
          if (state._gwSeq === seq) {
            acceptOverview(state, nextOverview);
            state.gatewayApply = nextOverview.gatewayApply || null;
            showToast(t(nextOverview.gatewayApply?.errorCount ? "gatewayAutoApplyPartial" : "gatewayAutoApplied"),
              Boolean(nextOverview.gatewayApply?.errorCount));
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
      });
    state._gwQueue = run;
    render();
    return run;
  }

  async function refreshRuntime() {
    state.gatewayBusy = true;
    const overview = state.overview;
    render();
    try {
      const runtime = await api.backend.invoke("gateway/runtime", { includeMemory: true });
      if (overview === state.overview && !state.gatewayConfigBusy) state.gatewayRuntime = runtime;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusy = false;
      render();
    }
  }

  async function sleepAll() {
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

  async function sleepOne(server) {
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
    state.gatewayBusyIds ??= new Set();
    state.gatewayBusyIds.add(server.id);
    render();
    try {
      const res = await api.backend.invoke("gateway/probe-upstream", {
        id: server.id,
        force: true,
        sleepAfterProbe: true,
      });
      if (res?.overview) acceptOverview(state, res.overview);
      showToast(t("gatewayToastProbed", { name: server.name, count: res?.toolCount ?? 0 }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusyIds.delete(server.id);
      render();
    }
  }

  async function rotateToken() {
    state.gatewayConfirmRotate = false;
    state.gatewayBusy = true;
    render();
    try {
      const nextOverview = await api.backend.invoke("gateway/rotate-token", { applyImmediately: true });
      acceptOverview(state, nextOverview);
      state.gatewayApply = nextOverview.gatewayApply || null;
      state.gatewayTokenVisible = false;
      showToast(t(nextOverview.gatewayApply?.errorCount ? "gatewayAutoApplyPartial" : "gatewayToastTokenRotated"),
        Boolean(nextOverview.gatewayApply?.errorCount));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.gatewayBusy = false;
      render();
    }
  }

  async function copyText(value) {
    try {
      await navigator.clipboard.writeText(value);
      showToast(t("btnCopied"));
    } catch {
      showToast(t("gatewayCopyFailed"), true);
    }
  }

  const heroTitle = featureDisabled
    ? t("gatewayStatusDisabledBySetting")
    : hasListenError
      ? t("gatewayStatusError", { error: runtime.listenError })
      : daemonOffline
        ? t("gatewayStatusDaemonOffline", { port: runtime.port || gw.port })
        : isLive
          ? t("gatewayStatusOn", { port: runtime.port || gw.port })
          : t("gatewayStatusOff");

  const heroIconTone = isLive
    ? "is-live"
    : hasListenError
      ? "is-danger"
      : daemonOffline
        ? "is-warn"
        : "is-off";

  // 1. Hero Status Card
  const heroCard = el("div", { className: "mh-as-card mh-gw-hero" }, [
    el("div", { className: "mh-gw-hero-lead", "aria-live": "polite" }, [
      el("span", { className: `mh-gw-hero-icon ${heroIconTone}`, "aria-hidden": "true" }, [
        icon("server", 18),
      ]),
      el("div", { className: "mh-gw-hero-copy" }, [
        el("div", { className: "mh-gw-row-title" }, [
          el("h3", { className: "mh-gw-hero-title", text: t("gatewayTitle") }),
          el("span", { className: `mh-gw-pill ${isLive ? "is-ok" : hasListenError ? "is-danger" : "is-muted"}`,
            text: t(configBusy ? "gatewayApplying" : isLive ? "gatewayReady" : gw.enabled ? "gatewayWaiting" : "gatewayInactive"),
            title: heroTitle }),
        ]),
        el("p", { className: "mh-gw-hero-desc", text: t("gatewayHeroDesc") }),
        isLive
          ? el("div", { className: "mh-gw-kpi-strip" }, [
              el("span", {
                className: "mh-gw-kpi-chip is-ok",
                text: t(activeRuntimeKind === "daemon" ? "gatewayMetricRuntimeDaemon" : "gatewayMetricRuntimeBuiltin"),
              }),
              el("span", {
                className: "mh-gw-kpi-chip",
                text: t("gatewayMetricActive", {
                  active: runtime.activeProcesses ?? 0,
                  hosted: runtime.hostedCount ?? hostedStdioCount,
                }),
              }),
              el("span", {
                className: "mh-gw-kpi-chip",
                text: t("gatewayMetricMemory", { mem: formatMb(runtime.upstreamsMemoryBytes ?? 0) }),
              }),
              el("code", { className: "mh-gw-meta-chip", text: `127.0.0.1:${runtime.port || gw.port}` }),
            ])
          : (featureDisabled || daemonOffline || hasListenError) ? el("p", {
              className: "mh-gw-hero-desc",
              text: featureDisabled
                ? t("gatewayDisabledBySettingDesc")
                : daemonOffline
                  ? t("gatewayDaemonOfflineDesc")
                  : heroTitle,
            }) : null,
      ]),
    ]),
    el("div", { className: "mh-gw-hero-actions" }, [
      isLive && routingMode === "unified"
        ? el("button", {
            type: "button",
            className: "mh-gw-action",
            title: runtime.url || `http://127.0.0.1:${gw.port}/mcp`,
            onClick: () => void copyText(runtime.url || `http://127.0.0.1:${gw.port}/mcp`),
          }, [el("span", { text: t("gatewayCopyUrl") })])
        : null,
      isLive
        ? el("button", {
            type: "button",
            className: "mh-gw-action",
            title: t("gatewaySleepAllTip"),
            disabled: configBusy || state.gatewayBusy || (runtime.activeProcesses ?? 0) === 0,
            onClick: () => void sleepAll(),
          }, [el("span", { text: t("gatewaySleepAll") })])
        : null,
      isLive ? el("span", { className: "mh-gw-divider", "aria-hidden": "true" }) : null,
      el("div", { className: "mh-as-enable" }, [
        el("span", { text: t("gatewayEnable") }),
        el(
          "button",
          {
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
  ]);

  // 2. Sync Callout Banner (only when AI configs differ from desired gateway/direct state)
  const applyBanner =
    applyErrors.length > 0
      ? el("div", { className: "mh-gw-callout is-info" }, [
          el("div", { className: "mh-gw-callout-copy" }, [
            icon("info", 15),
            el("span", {
              text: t("gatewayAutoApplyPartial") + " " + applyErrors.map((entry) => `${entry.targetName}: ${entry.error}`).join("; "),
            }),
          ]),
          el(
            "button",
            {
              type: "button",
              className: "mh-gw-action",
              disabled: state.syncing || configBusy,
              onClick: () => void patchGateway({}),
            },
            [el("span", { text: t("gatewayRetry") })],
          ),
        ])
      : null;

  // Helper for crisp option cards with optional Recommended pill
  function optionCard({ active, title, recommended = false, desc, onClick }) {
    return el(
      "button",
      {
        type: "button",
        className: `mh-gw-choice ${active ? "is-active" : ""}`,
        disabled: featureDisabled || configBusy,
        "aria-pressed": String(active),
        onClick,
      },
      [
        el("div", { className: "mh-gw-choice-top" }, [
          el("div", { className: "mh-gw-choice-head" }, [
            el("span", { className: "mh-gw-choice-title", text: title }),
            recommended ? el("span", { className: "mh-gw-rec-pill", text: t("gatewayRecommended") }) : null,
          ]),
          el("span", { className: "mh-as-radio-dot", "aria-hidden": "true" }),
        ]),
        el("p", { className: "mh-gw-choice-desc", text: desc }),
      ],
    );
  }

  // 3A. Runtime Mode Card (Built-in auto-start [Recommended] vs Standalone CLI daemon)
  const scriptBadge = daemonScript.exists
    ? el("span", {
        className: "mh-gw-pill is-ok",
        text: daemonScript.source === "custom" ? t("gatewayScriptCustomOk") : t("gatewayScriptAutoOk"),
      })
    : el("span", { className: "mh-gw-pill is-warn", text: t("gatewayScriptMissing") });

  const daemonCliPanel =
    runtimeMode === "daemon"
      ? el("div", { className: "mh-gw-cli-panel" }, [
          el("div", { className: "mh-gw-cli-head" }, [
            el("div", { className: "mh-gw-row-title" }, [
              el("span", { className: "mh-gw-cli-label", text: t("gatewayDaemonStartTitle") }),
              scriptBadge,
            ]),
            el("div", { className: "mh-gw-row-actions" }, [
              el("button", {
                type: "button",
                className: "mh-gw-action",
                onClick: () => void copyText(launchCmd),
              }, [el("span", { text: t("gatewayCopyCmd") })]),
              el("button", {
                type: "button",
                className: "mh-gw-action",
                disabled: state.gatewayBusy,
                onClick: () => void refreshRuntime(),
              }, [el("span", { text: t("gatewayRecheckDaemon") })]),
            ]),
          ]),
          el("code", { className: "mh-gw-cmd-code", text: launchCmd }),
          el("div", { className: "mh-gw-script-row" }, [
            el("label", {
              className: "mh-gw-field-label",
              for: "mh-gw-script-input",
              text: t("gatewayScriptPathLabel"),
            }),
            el("div", { className: "mh-gw-script-input-wrap" }, [
              el("input", {
                id: "mh-gw-script-input",
                type: "text",
                className: "mh-input mh-gw-script-input",
                "data-keep-focus": "gateway-script-path",
                disabled: featureDisabled,
                placeholder: daemonScript.exists ? daemonScript.path : t("gatewayScriptPathPlaceholder"),
                value: gw.daemonScriptPath || "",
                onChange: (e) => void patchGateway({ daemonScriptPath: e.target.value.trim() }),
              }),
              gw.daemonScriptPath
                ? el("button", {
                    type: "button",
                    className: "mh-gw-action",
                    disabled: featureDisabled,
                    text: t("gatewayScriptResetAuto"),
                    onClick: () => void patchGateway({ daemonScriptPath: "" }),
                  })
                : null,
            ]),
          ]),
        ])
      : null;

  const runtimeModeCard = el("div", { className: "mh-as-card mh-gw-card" }, [
    el("div", { className: "mh-gw-card-head" }, [
      el("span", { className: "mh-as-card-title", text: t("gatewayRuntimeModeTitle") }),
      el("span", { className: "mh-as-card-sub", text: t("gatewayRuntimeModeSub") }),
    ]),
    el("div", { className: "mh-gw-card-body" }, [
      el("div", { className: "mh-gw-choice-grid" }, [
        optionCard({
          active: runtimeMode === "builtin",
          title: t("gatewayModeBuiltinTitle"),
          recommended: true,
          desc: t("gatewayModeBuiltinDesc"),
          onClick: () => void patchGateway({ runtimeMode: "builtin" }),
        }),
        optionCard({
          active: runtimeMode === "daemon",
          title: t("gatewayModeDaemonTitle"),
          desc: t("gatewayModeDaemonDesc"),
          onClick: () => void patchGateway({ runtimeMode: "daemon" }),
        }),
      ]),
    ]),
  ]);

  // 3B. Routing Mode Card (Per-server recommended, Unified second)
  const routingModeCard = el("div", { className: "mh-as-card mh-gw-card" }, [
    el("div", { className: "mh-gw-card-head" }, [
      el("span", { className: "mh-as-card-title", text: t("gatewayRoutingTitle") }),
      el("span", { className: "mh-as-card-sub", text: t("gatewayRoutingSub") }),
    ]),
    el("div", { className: "mh-gw-card-body" }, [
      el("div", { className: "mh-gw-choice-grid" }, [
        optionCard({
          active: routingMode === "per-server",
          title: t("gatewayModePerServerTitle"),
          recommended: true,
          desc: t("gatewayModePerServerDesc"),
          onClick: () => void patchGateway({ routingMode: "per-server" }),
        }),
        optionCard({
          active: routingMode === "unified",
          title: t("gatewayModeUnifiedTitle"),
          desc: t("gatewayModeUnifiedDesc"),
          onClick: () => void patchGateway({ routingMode: "unified" }),
        }),
      ]),
    ]),
  ]);

  // 4. Compact Horizontal 3-Column Runtime Parameters Card
  const sleepOptions = [
    [60, t("gatewayIdle1m")],
    [300, t("gatewayIdle5m")],
    [900, t("gatewayIdle15m")],
    [1800, t("gatewayIdle30m")],
    [0, t("gatewayIdleNever")],
  ];
  const tokenRevealed = Boolean(state.gatewayTokenVisible && gw.token);
  const tokenDisplay = !gw.token
    ? t("gatewayTokenNotGenerated")
    : tokenRevealed
      ? gw.token
      : `${gw.token.slice(0, 6)}••••••${gw.token.slice(-4)}`;

  const paramsCard = el("div", { className: "mh-as-card mh-gw-card" }, [
    el("div", { className: "mh-gw-card-head" }, [
      el("span", { className: "mh-as-card-title", text: t("gatewayRuntimeTitle") }),
      el("span", { className: "mh-as-card-sub", text: t("gatewayRuntimeSub") }),
    ]),
    el("div", { className: "mh-gw-card-body" }, [
      el("div", { className: "mh-gw-params-grid" }, [
        el("div", { className: "mh-gw-field" }, [
          el("label", { className: "mh-gw-field-label", for: "mh-gw-port-input", text: t("gatewayPortLabel") }),
          el("input", {
            id: "mh-gw-port-input",
            type: "number",
            min: 1024,
            max: 65535,
            className: "mh-input mh-gw-port-input",
            "data-keep-focus": "gateway-port",
            disabled: featureDisabled,
            value: String(gw.port ?? 18766),
            onChange: (e) => {
              const p = Number(e.target.value);
              if (isValidGatewayPort(p)) {
                void patchGateway({ port: p });
              } else {
                showToast(t("gatewayPortInvalid"), true);
                render();
              }
            },
          }),
        ]),
        el("div", { className: "mh-gw-field" }, [
          el("label", { className: "mh-gw-field-label", for: "mh-gw-idle-select", text: t("gatewayIdleLabel") }),
          el(
            "select",
            {
              id: "mh-gw-idle-select",
              className: "mh-select mh-gw-select",
              disabled: featureDisabled,
              value: String(gw.idleSleepSeconds ?? 300),
              onChange: (e) => void patchGateway({ idleSleepSeconds: Number(e.target.value) }),
            },
            sleepOptions.map(([val, label]) => el("option", { value: String(val), text: label })),
          ),
        ]),
        el("div", { className: "mh-gw-field" }, [
          el("span", { className: "mh-gw-field-label", text: t("gatewayTokenLabel") }),
          el("div", { className: "mh-gw-token-wrap" }, [
            el("div", { className: "mh-gw-token-box" }, [
              el("code", {
                className: "mh-gw-token-code",
                title: tokenRevealed ? gw.token : t("gatewayTokenTip"),
                text: tokenDisplay,
              }),
              gw.token
                ? el("button", {
                    type: "button",
                    className: "mh-gw-icon-btn",
                    title: tokenRevealed ? t("gatewayHideToken") : t("gatewayShowToken"),
                    "aria-label": tokenRevealed ? t("gatewayHideToken") : t("gatewayShowToken"),
                    "aria-pressed": String(tokenRevealed),
                    onClick: () => {
                      state.gatewayTokenVisible = !state.gatewayTokenVisible;
                      render();
                    },
                  }, [icon(tokenRevealed ? "eyeOff" : "eye", 14)])
                : null,
              gw.token ? el("button", {
                type: "button",
                className: "mh-gw-icon-btn",
                title: t("gatewayCopyTokenTip"),
                "aria-label": t("gatewayCopyTokenTip"),
                onClick: () => void copyText(gw.token),
              }, [icon("copy", 14)]) : null,
            ]),
            el(
              "button",
              {
                type: "button",
                className: "mh-gw-action",
                disabled: featureDisabled || state.gatewayBusy || !gw.token,
                title: t("gatewayRotateTokenTip"),
                "aria-expanded": String(Boolean(state.gatewayConfirmRotate)),
                onClick: () => {
                  state.gatewayConfirmRotate = !state.gatewayConfirmRotate;
                  render();
                },
              },
              [el("span", { text: t("gatewayRotateToken") })],
            ),
          ]),
          state.gatewayConfirmRotate && gw.token ? el("div", { className: "mh-gw-token-confirm" }, [
            el("span", { role: "status", text: t("gatewayRotateConfirm") }),
            el("div", { className: "mh-gw-confirm-actions" }, [
              el("button", { type: "button", className: "mh-gw-action", text: t("btnCancel"), onClick: () => {
                state.gatewayConfirmRotate = false;
                render();
              } }),
              el("button", { type: "button", className: "mh-gw-action", text: t("gatewayRotateConfirmAction"),
                disabled: configBusy || featureDisabled || state.gatewayBusy, onClick: () => void rotateToken() }),
            ]),
          ]) : null,
        ]),
      ]),
    ]),
  ]);

  // 5. Hosted Upstreams List Card
  const toggleHosted = (serverId) => {
    const next = new Set(gw.enabled ? hostedSet : []);
    if (gw.enabled && next.has(serverId)) next.delete(serverId);
    else next.add(serverId);
    void patchGateway({ enabled: true, hostedServerIds: [...next] });
  };

  const selectAllStdio = () => void patchGateway({ enabled: true, hostedServerIds: stdioServers.map((s) => s.id) });
  const clearAllStdio = () => void patchGateway({ hostedServerIds: [] });

  const upstreamsCard = el("div", { className: "mh-as-card mh-gw-card" }, [
    el("div", { className: "mh-gw-card-head mh-gw-list-head" }, [
      el("div", { className: "mh-gw-list-title-wrap" }, [
        el("span", { className: "mh-as-card-title", text: t("gatewayUpstreamsTitle") }),
        el("span", { className: "mh-gw-count-pill", text: `${gw.enabled ? hostedStdioCount : 0}/${stdioServers.length}` }),
      ]),
      el("div", { className: "mh-gw-list-actions" }, [
        stdioServers.length > 0
          ? el("div", { className: "mh-gw-text-group" }, [
              el("button", { type: "button", className: "mh-gw-action", disabled: featureDisabled || configBusy || (gw.enabled && hostedStdioCount === stdioServers.length), onClick: selectAllStdio, text: t("gatewayHostAll") }),
              el("button", { type: "button", className: "mh-gw-action", disabled: featureDisabled || configBusy || !gw.enabled || hostedStdioCount === 0, onClick: clearAllStdio, text: t("gatewayDirectAll") }),
            ])
          : null,
        isLive
          ? el("button", {
              type: "button",
              className: "mh-gw-action",
              title: t("gatewayRefreshMemTip"),
              disabled: state.gatewayBusy,
              onClick: () => void refreshRuntime(),
            }, [el("span", { text: t("gatewayRefreshMem") })])
          : null,
      ]),
    ]),
    el("p", { className: "mh-gw-hosting-help", text: t("gatewayHostingHelp") }),
    stdioServers.length === 0
      ? el("div", { className: "mh-gw-empty", text: t("gatewayNoStdioServers") })
      : el(
          "div",
          { className: "mh-gw-list" },
          stdioServers.map((s) => {
            const hosted = hostedSet.has(s.id);
            const rt = runtimeById.get(s.id);
            const busy = Boolean(state.gatewayBusyIds?.has(s.id));
            const status = rt?.status || "sleeping";
            const isRunning = status === "running";
            const isStarting = status === "starting";
            const isError = status === "error";

            let statusLabel = t("gatewayStateSleeping");
            let statusClass = "is-muted";
            if (!s.enabled || !hosted || !gw.enabled || !isLive) {
              statusLabel = t(!s.enabled ? "gatewayServiceDisabled" : !hosted || !gw.enabled ? "gatewayStateDirect" : "gatewayWaiting");
              statusClass = "is-muted";
            } else if (isRunning) {
              const memPart = (rt?.memoryBytes ?? 0) > 0 ? ` · ${formatMb(rt.memoryBytes)}` : "";
              const idleTxt = formatIdleCountdown(rt?.idleRemainingSec, t);
              statusLabel = `${t("gatewayStateRunning")}${memPart}${idleTxt ? ` · ${idleTxt}` : ""}`;
              statusClass = "is-ok";
            } else if (isStarting) {
              statusLabel = t("gatewayStateStarting");
              statusClass = "is-warn";
            } else if (isError) {
              statusLabel = t("gatewayStateError");
              statusClass = "is-danger";
            }

            const toolSummary =
              typeof rt?.cachedToolCount === "number"
                ? t("toolCount", { count: rt.cachedToolCount })
                : t("gatewayToolsUncached");

            const routeHint = hosted && isLive
              ? routingMode === "per-server"
                ? `/mcp/${rt?.slug || s.gatewaySlug || s.name}`
                : `/mcp (${rt?.slug || s.gatewaySlug || s.name}__*)`
              : `${s.transport.command}${s.transport.args?.length ? ` ${s.transport.args[0]}` : ""}`;

            return el("div", { className: `mh-gw-row ${hosted ? "is-hosted" : ""}` }, [
              el("div", { className: "mh-gw-row-main" }, [
                el("button", {
                  type: "button",
                  role: "switch",
                  className: `mh-toggle-btn mh-gw-service-toggle ${hosted && gw.enabled ? "is-on" : ""}`,
                  "aria-checked": String(Boolean(hosted && gw.enabled)),
                  disabled: featureDisabled || configBusy,
                  "aria-label": `${t("gatewayHostServer")} ${s.name}`,
                  onClick: () => toggleHosted(s.id),
                }, [el("span", { className: "mh-toggle-thumb" })]),
                el("div", { className: "mh-gw-row-info" }, [
                  el("div", { className: "mh-gw-row-title" }, [
                    el("strong", { className: "mh-gw-srv-name", text: s.alias ? `${s.name} · ${s.alias}` : s.name }),
                    el("span", { className: `mh-gw-pill ${statusClass}`, text: statusLabel }),
                    hosted && isLive
                      ? el("span", { className: "mh-gw-meta-chip", text: toolSummary })
                      : null,
                    hosted && isLive && (rt?.callCount ?? 0) > 0
                      ? el("span", { className: "mh-gw-meta-chip", text: t("gatewayCallsCount", { count: rt.callCount }) })
                      : null,
                  ]),
                  el("div", { className: "mh-gw-row-route" }, [el("span", {
                    className: "mh-gw-row-sub",
                    title: rt?.lastError || routeHint,
                    text: isError && rt?.lastError ? rt.lastError : routeHint,
                  }), routingMode === "per-server" && hosted && isLive && s.enabled && rt?.slug && !(isError && rt.lastError)
                    ? el("button", {
                        type: "button",
                        className: "mh-gw-icon-btn mh-gw-route-copy",
                        title: t("gatewayCopyEndpoint"),
                        "aria-label": `${t("gatewayCopyEndpoint")} · ${s.name}`,
                        onClick: () => void copyText(`http://127.0.0.1:${runtime.port || gw.port}/mcp/${encodeURIComponent(rt.slug)}`),
                      }, [icon("copy", 14)])
                    : null]),
                ]),
              ]),
              hosted && isLive && s.enabled
                ? el("div", { className: "mh-gw-row-actions" }, [
                    isRunning
                      ? el(
                          "button",
                          {
                            type: "button",
                            className: "mh-gw-action",
                            disabled: busy,
                            onClick: () => void sleepOne(s),
                          },
                          [el("span", { text: t("gatewaySleepOne") })],
                        )
                      : null,
                    el(
                      "button",
                      {
                        type: "button",
                        className: "mh-gw-action",
                        disabled: busy,
                        "aria-busy": String(busy),
                        onClick: () => void probeOne(s),
                      },
                      [el("span", { text: busy ? t("gatewayProbing") : t("gatewayProbeTools") })],
                    ),
                  ])
                : null,
            ]);
          }),
        ),
  ]);

  return el("div", { className: "mh-gw-layout", "aria-busy": String(configBusy) }, [
    heroCard,
    gatewayConflicts.length
      ? el("div", { className: "mh-gw-callout", role: "status" }, [
          el("span", { text: t("gatewayEndpointConflict", { targets: gatewayConflicts.map((diff) => diff.targetName).join(", ") }) }),
        ])
      : null,
    applyBanner,
    el("div", { className: "mh-gw-mode-grid" }, [runtimeModeCard, routingModeCard]),
    daemonCliPanel,
    paramsCard,
    upstreamsCard,
  ]);
}
