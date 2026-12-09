/**
 * "Project & Backups" tab renderer: project-level MCP sync panel and backup/restore history panel.
 */

import { el, formatDate, icon } from "../dom.mjs";

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

export function renderProjectAndBackupsTab(ctx) {
  const { state, api, t, render, showToast } = ctx;

  async function runScan() {
    try {
      state.projectScan = await api.backend.invoke("project/scan", {
        projectDir: state.projectDir,
      });
      render();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  const dirInput = el("input", {
    className: "mh-input",
    placeholder: t("projectDirPlaceholder"),
    value: state.projectDir,
    "data-keep-focus": "project-dir",
    onInput: (e) => {
      state.projectDir = e.target.value;
      writeButton.disabled = Boolean(state.projectSyncing) || !state.projectDir.trim() || state.projectFormats.size === 0;
    },
    onKeydown: (e) => {
      if (e.key === "Enter" && !e.isComposing && state.projectDir.trim()) {
        e.preventDefault();
        return runScan();
      }
    },
  });

  const formatOptions = [
    ["project-mcp-json", ".mcp.json", t("projectFormatStandardSub")],
    ["project-cursor", ".cursor/mcp.json", "Cursor / Cursor CLI"],
    ["project-codex", ".codex/config.toml", "Codex CLI"],
    ["project-opencode", "opencode.json", "OpenCode"],
    ["project-vscode", ".vscode/mcp.json", "VS Code"],
  ];

  const scanRows = (state.projectScan?.items ?? []).map((item) =>
    el("div", { className: "mh-scan-row" }, [
      el("div", { className: "mh-backup-info" }, [
        el("div", { className: "mh-backup-meta" }, [
          el("strong", { text: item.name }),
          el("span", {
            className: `mh-tag ${item.exists ? "mh-tag-accent" : ""}`,
            text: item.exists ? t("badgeFileExists") : t("badgeNotFound"),
          }),
        ]),
        el("div", { className: "mh-cmd-inline", text: item.configPath }),
      ]),
      item.servers.length > 0
        ? el(
            "div",
            { className: "mh-chips", style: "margin-top:0" },
            item.servers.map((s) => el("span", { className: "mh-tag mh-tag-accent", text: s.name })),
          )
        : el("span", { className: "mh-backup-time", text: t("targetNativeCount", { count: 0 }) }),
    ]),
  );

  const enabledMcpCount = (state.overview?.servers ?? []).filter(
    (s) => s.enabled && !s.isLoopback && !s.isBuiltin,
  ).length;

  const writeButton = el("button", {
    className: `mh-btn mh-btn-primary mh-project-write mh-project-action ${state.projectSyncing ? "is-busy" : ""}`,
    disabled: Boolean(state.projectSyncing) || !state.projectDir.trim() || state.projectFormats.size === 0,
    "aria-busy": String(Boolean(state.projectSyncing)),
    onClick: async () => {
      if (state.projectSyncing) return;
      state.projectSyncing = true;
      render();
      try {
        const res = await api.backend.invoke("project/sync", {
          projectDir: state.projectDir,
          formatIds: [...state.projectFormats],
        });
        state.projectScan = res.scan;
        const results = res.results ?? [];
        const duplicateNames = res.duplicateNames ?? [];
        state.projectSyncResult = { results, duplicateNames };
        const okCount = results.filter((r) => r.status === "updated").length;
        const errors = results.filter((r) => r.status === "error");
        if (okCount > 0) {
          try {
            const b = await api.backend.invoke("backups/list");
            if (Array.isArray(b?.backups)) state.backups = b.backups;
          } catch {
            // Keep existing backups list if refresh fails
          }
        }
        if (errors.length > 0) {
          showToast(t("syncPartialErr", { count: errors.length }), true);
        } else {
          showToast(t("syncDone", { count: okCount }));
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      } finally {
        state.projectSyncing = false;
        render();
      }
    },
  }, [icon("fileCheck", 14), el("span", { text: t("projectSyncBtn") })]);

  const projectPanel = el("div", { className: "mh-panel mh-project-panel" }, [
    el("div", { className: "mh-panel-head" }, [
      el("div", { className: "mh-project-heading" }, [
        el("h3", { text: t("sectionProjectTitle") }),
        el("p", { text: t("projectHint") }),
      ]),
      writeButton,
    ]),
    el("div", { className: "mh-panel-body" }, [
      el("div", { className: "mh-path-row", style: "margin-top:0" }, [
        dirInput,
        el("button", {
          className: "mh-btn mh-project-action",
          onClick: () => runScan(),
        }, [icon("folderSearch", 14), el("span", { text: t("projectScanBtn") })]),
      ]),
      el("div", { className: "mh-field", style: "margin-top:20px" }, [
        el("div", { className: "mh-project-format-head" }, [
          el("label", { text: t("projectFormatLabel") }),
          el("span", { className: "mh-project-selection", text: t("projectSelectionSummary", { mcps: enabledMcpCount, formats: state.projectFormats.size }) }),
        ]),
        el(
          "div",
          { className: "mh-format-grid" },
          formatOptions.map(([id, fileLabel, subLabel]) => {
            const selected = state.projectFormats.has(id);
            return el(
              "button",
              {
                className: `mh-format-tile ${selected ? "is-selected" : ""}`,
                "aria-pressed": String(selected),
                onClick: () => {
                  if (selected) state.projectFormats.delete(id);
                  else state.projectFormats.add(id);
                  render();
                },
              },
              [
                el("div", { className: "mh-format-main" }, [
                  el("span", { className: "mh-format-file", text: fileLabel }),
                  el("span", { className: "mh-format-sub", text: subLabel }),
                ]),
                el("span", { className: "mh-format-check", text: selected ? "✓" : "" }),
              ],
            );
          }),
        ),
      ]),
      ...(state.projectSyncResult?.results ?? [])
        .filter((r) => r.status === "error")
        .map((r) =>
          el("div", {
            className: "mh-probe-bar is-err",
            role: "alert",
            style: "margin-top:10px",
            text: `${r.configPath || r.id}: ${r.error}`,
          }),
        ),
      (state.projectSyncResult?.duplicateNames?.length ?? 0) > 0
        ? el("div", {
            className: "mh-notice",
            style: "margin-top:10px",
            text: t("projectDuplicateNotice", { names: state.projectSyncResult.duplicateNames.join("、") }),
          })
        : null,
      scanRows.length > 0 ? el("div", { className: "mh-scan-list" }, scanRows) : null,
    ]),
  ]);

  const backupsPanel = el("div", { className: "mh-panel" }, [
    el("div", { className: "mh-panel-head" }, [
      el("div", {}, [
        el("h3", { text: t("sectionBackupsTitle") }),
        el("p", { text: t("backupsHint") }),
      ]),
      el("button", { className: "mh-btn mh-project-action", onClick: async () => {
        try { const res = await api.backend.invoke("backups/list"); state.backups = res.backups || []; render(); }
        catch (err) { showToast(err.message || String(err), true); }
      } }, [icon("refresh", 14), el("span", { text: t("refreshBackups") })]),
    ]),
    state.backups.length === 0
      ? el("div", { className: "mh-backup-empty", text: t("backupsEmpty") })
      : el(
          "div",
          { className: "mh-backup-rows" },
          [...state.backups].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map((b) =>
            el("div", { className: "mh-backup-row" }, [
              el("div", { className: "mh-backup-info" }, [
                el("div", { className: "mh-backup-meta" }, [
                  el("span", { className: "mh-tag mh-tag-mono", text: b.targetName || b.targetId }),
                  el("span", { className: "mh-backup-time", text: formatDate(b.createdAt) }),
                  el("span", { className: "mh-backup-time", text: `· ${formatBytes(b.sizeBytes)}` }),
                ]),
                el("div", { className: "mh-cmd-inline", text: b.configPath }),
              ]),
              el("button", {
                className: "mh-btn mh-btn-sm mh-project-action",
                onClick: () => {
                  state.modal = { type: "confirm-restore", backup: b };
                  render();
                },
              }, [icon("restore", 14), el("span", { text: t("btnRestore") })]),
            ]),
          ),
        ),
  ]);

  return el("div", {}, [projectPanel, backupsPanel]);
}
