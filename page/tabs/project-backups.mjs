/**
 * "Project & Backups" tab renderer: project-level MCP sync panel and backup/restore history panel.
 */

import { el, icon, pathText, svgEl } from "../dom.mjs";
import { BACKUPS_PER_CONFIG_FILE } from "../../shared/backup-policy.mjs";

export const BACKUP_PAGE_SIZE = 8;
let tooltipSequence = 0;

function filterChevron() {
  return svgEl("svg", {
    width: 10, height: 6, viewBox: "0 0 10 6", fill: "none",
    stroke: "currentColor", "stroke-width": 1.3, "stroke-linecap": "round",
    "stroke-linejoin": "round", "aria-hidden": "true",
  }, [svgEl("path", { d: "M1 1l4 4 4-4" })]);
}

function placePathTooltip(wrap) {
  if (typeof wrap?.getBoundingClientRect !== "function" || typeof wrap.classList?.add !== "function") return;
  const tip = wrap.querySelector?.(".mh-backup-path-tooltip");
  if (!tip || typeof tip.getBoundingClientRect !== "function") return;
  wrap.classList.remove("is-tooltip-above");
  const wrapRect = wrap.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  if (!tipRect.height) return;
  const panel = wrap.closest?.(".mh-backups-panel");
  const footer = panel?.querySelector?.(".mh-backup-footer");
  const footerTop = footer && typeof footer.getBoundingClientRect === "function"
    ? footer.getBoundingClientRect().top : Infinity;
  const viewportBottom = typeof window !== "undefined" && Number.isFinite(window.innerHeight)
    ? window.innerHeight : Infinity;
  if (wrapRect.bottom + 2 + tipRect.height > Math.min(footerTop, viewportBottom)) {
    wrap.classList.add("is-tooltip-above");
  }
}

function clearPathTooltip(wrap) {
  if (typeof wrap?.classList?.remove !== "function") return;
  if (!wrap.matches?.(":hover, :focus")) wrap.classList.remove("is-tooltip-above");
}

export function formatBackupPath(value, home = "") {
  const full = String(value ?? "").replace(/\\/g, "/");
  const base = String(home ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!base) return full;
  const windows = /^[a-z]:\//i.test(base) || base.startsWith("//");
  const a = windows ? full.toLowerCase() : full, b = windows ? base.toLowerCase() : base;
  return a === b || a.startsWith(`${b}/`) ? `~${full.slice(base.length)}` : full;
}

export function backupPageItems(current, total) {
  const pages = [...new Set([1, total, ...Array.from({ length: 5 }, (_, i) => current + i - 2)])]
    .filter(n => n >= 1 && n <= total).sort((a, b) => a - b);
  const result = [];
  for (const page of pages) {
    const prev = result.at(-1);
    if (typeof prev === "number" && page - prev === 2) result.push(prev + 1);
    else if (typeof prev === "number" && page - prev > 2) result.push("…");
    result.push(page);
  }
  return result;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

export function renderProjectAndBackupsTab(ctx) {
  const { state, api, t, render, showToast } = ctx;
  const displayTime = value => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value ?? "") : date.toLocaleString(state.locale || "zh-CN", {
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
  };

  const backups = [...(state.backups ?? [])].sort((a, b) =>
    (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || String(b.id).localeCompare(String(a.id)));
  const groups = new Map();
  for (const b of backups) {
    const id = b.targetId || b.targetName || "unknown";
    const name = b.targetName || b.targetId || "AI";
    if (!groups.has(id)) groups.set(id, { id, name: id.startsWith("project-") ? name.replace(/ \([^()]*\)$/, "") : name, count: 0 });
    groups.get(id).count++;
  }
  if (!groups.has(state.backupTargetFilter)) state.backupTargetFilter = "all";
  const filtered = state.backupTargetFilter === "all" ? backups
    : backups.filter(b => (b.targetId || b.targetName || "unknown") === state.backupTargetFilter);
  const totalPages = Math.max(1, Math.ceil(filtered.length / BACKUP_PAGE_SIZE));
  state.backupPage = Math.min(totalPages, Math.max(1, Math.floor(Number(state.backupPage) || 1)));
  const start = (state.backupPage - 1) * BACKUP_PAGE_SIZE;
  const visible = filtered.slice(start, start + BACKUP_PAGE_SIZE);
  const goPage = page => {
    state.backupPage = Math.min(totalPages, Math.max(1, page));
    state.pendingFocusKey = "backup-page-" + state.backupPage;
    render();
  };

  async function runScan() {
    const projectDir = state.projectDir.trim();
    if (state.projectScanning || state.projectSyncing) return;
    if (!projectDir) { dirInput.focus(); showToast(t("projectDirRequired"), true); return; }
    state.projectScanning = true;
    render();
    try {
      const scan = await api.backend.invoke("project/scan", { projectDir });
      if (state.projectDir.trim() === projectDir) state.projectScan = scan;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.projectScanning = false;
      render();
    }
  }

  const dirInput = el("input", {
    className: "mh-input",
    placeholder: t("projectDirPlaceholder"),
    value: state.projectDir,
    "data-keep-focus": "project-dir",
    "aria-label": t("projectDirLabel"),
    disabled: Boolean(state.projectSyncing),
    onCompositionstart: () => { state.projectDirComposing = true; },
    onCompositionend: () => { state.projectDirComposing = false; render(); },
    onInput: (e) => {
      const changed = state.projectDir.trim() !== e.target.value.trim();
      state.projectDir = e.target.value;
      if (changed && (state.projectScan || state.projectSyncResult)) {
        state.projectScan = null;
        state.projectSyncResult = null;
        if (!state.projectDirComposing && !e.isComposing) render();
      }
      writeButton.disabled = Boolean(state.projectSyncing || state.projectScanning) || !state.projectDir.trim() || state.projectFormats.size === 0;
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

  const enabledMcpCount = new Set((state.overview?.servers ?? []).filter(
    (s) => s.enabled && !s.isLoopback && !s.isBuiltin,
  ).map(s => s.name)).size;

  const writeButton = el("button", {
    className: `mh-btn mh-btn-primary mh-project-write mh-project-action ${state.projectSyncing ? "is-busy" : ""}`,
    type: "button",
    disabled: Boolean(state.projectSyncing || state.projectScanning) || !state.projectDir.trim() || state.projectFormats.size === 0,
    "aria-busy": String(Boolean(state.projectSyncing)),
    onClick: async () => {
      if (state.projectSyncing || state.projectScanning || !state.projectDir.trim() || state.projectFormats.size === 0) return;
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
    ]),
    el("div", { className: "mh-panel-body" }, [
      el("div", { className: "mh-path-row" }, [
        el("label", { className: "mh-project-dir-label" }, [el("span", { text: t("projectDirLabel") }), dirInput]),
        el("button", {
          type: "button",
          className: `mh-btn mh-project-action ${state.projectScanning ? "is-busy" : ""}`,
          disabled: Boolean(state.projectSyncing || state.projectScanning),
          "aria-busy": String(Boolean(state.projectScanning)),
          onClick: () => runScan(),
        }, [icon("folderSearch", 14), el("span", { text: t("projectScanBtn") })]),
      ]),
      el("div", { className: "mh-project-formats" }, [
        el("div", { className: "mh-project-format-head" }, [
          el("span", { className: "mh-project-format-label", text: t("projectFormatLabel") }),
          el("div", { className: "mh-project-format-actions" }, [
            el("span", { className: "mh-project-selection", text: t("projectSelectionSummary", { mcps: enabledMcpCount, formats: state.projectFormats.size }) }), writeButton,
          ]),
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
                type: "button",
                disabled: Boolean(state.projectSyncing),
                "aria-pressed": String(selected),
                onClick: () => {
                  if (state.projectSyncing) return;
                  if (selected) state.projectFormats.delete(id);
                  else state.projectFormats.add(id);
                  render();
                },
              },
              [
                el("div", { className: "mh-format-main" }, [
                  el("span", { className: "mh-format-file" }, pathText(fileLabel)),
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

  const filterName = state.backupTargetFilter === "all" ? t("backupFilterAll") : groups.get(state.backupTargetFilter).name;
  const filterOptions = [{ id: "all", name: t("backupFilterAll"), count: backups.length }, ...groups.values()];
  const filter = el("details", {
    className: "mh-backup-filter" + (state.backupTargetFilter !== "all" ? " is-filtered" : ""),
    onFocusout: e => { if (!e.currentTarget.contains?.(e.relatedTarget)) e.currentTarget.open = false; },
    onKeydown: e => {
      if (e.isComposing) return;
      const container = e.currentTarget, items = [...container.querySelectorAll('[role="option"]')];
      if (e.key === "Escape") {
        e.preventDefault(); e.stopPropagation(); container.open = false; container.querySelector("summary").focus();
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
        e.preventDefault(); container.open = true;
        const i = items.indexOf(document.activeElement);
        const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
          : i < 0 ? (e.key === "ArrowDown" ? 0 : items.length - 1)
            : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }
    },
  }, [
    el("summary", { className: "mh-btn mh-project-action", title: filterName, "data-keep-focus": "backup-filter", "aria-label": t("backupFilterLabel") + " · " + filterName }, [
      el("span", { text: filterName }), filterChevron(),
    ]),
    el("div", { className: "mh-backup-filter-menu", role: "listbox", "aria-label": t("backupFilterLabel") }, filterOptions.map(g =>
      el("button", { type: "button", role: "option", "aria-selected": String(state.backupTargetFilter === g.id),
        onClick: () => { state.backupTargetFilter = g.id; state.backupPage = 1; state.pendingFocusKey = "backup-filter"; render(); },
      }, [el("span", { text: g.name }), el("span", { className: "mh-backup-filter-count", text: g.count })]))),
  ]);
  const columns = [t("backupColumnFile"), t("backupColumnTime"), t("backupColumnSize"), t("backupColumnActions")];
  const backupRows = visible.map(b => {
    const tooltipId = "mh-backup-path-" + (++tooltipSequence);
    const info = el("div", { className: "mh-backup-info", role: "cell" }, [
      el("strong", { className: "mh-backup-name", text: b.targetName || b.targetId }),
      el("span", {
        className: "mh-backup-path-wrap",
        tabindex: "0",
        "aria-describedby": tooltipId,
        onMouseenter: e => placePathTooltip(e.currentTarget),
        onFocus: e => placePathTooltip(e.currentTarget),
        onMouseleave: e => clearPathTooltip(e.currentTarget),
        onBlur: e => clearPathTooltip(e.currentTarget),
      }, [
        el("span", { className: "mh-backup-path", text: formatBackupPath(b.configPath, state.overview?.homeDir) }),
        el("span", { id: tooltipId, className: "mh-backup-path-tooltip", role: "tooltip", text: b.configPath }),
      ]),
    ]);
    const restore = el("button", { type: "button", className: "mh-btn mh-btn-sm mh-project-action",
      "aria-label": t("btnRestore") + " · " + (b.targetName || b.targetId) + " · " + displayTime(b.createdAt),
      onClick: () => { state.modal = { type: "confirm-restore", backup: b }; render(); },
    }, [icon("restore", 14), el("span", { text: t("btnRestore") })]);
    return el("div", { className: "mh-backup-row", role: "row" }, [
      info,
      el("time", { className: "mh-backup-time", role: "cell", datetime: b.createdAt, text: displayTime(b.createdAt) }),
      el("span", { className: "mh-backup-size", role: "cell", text: formatBytes(b.sizeBytes) }),
      el("div", { className: "mh-backup-actions", role: "cell" }, [restore]),
    ]);
  });
  const pageButton = (text, page, disabled, glyph) => el("button", {
    type: "button", className: "mh-backup-page", disabled, title: text, "aria-label": text, onClick: () => goPage(page),
  }, [icon(glyph, 12)]);
  const backupsPanel = el("div", { className: "mh-panel mh-backups-panel" }, [
    el("div", { className: "mh-panel-head" }, [
      el("div", { className: "mh-backup-heading" }, [
        el("div", { className: "mh-backup-title" }, [
          el("h3", { text: t("sectionBackupsTitle") }), el("span", { className: "mh-backup-count", text: t("backupCount", { count: filtered.length }) }),
        ]),
        el("p", { text: t("backupsHint", { count: BACKUPS_PER_CONFIG_FILE }) }),
      ]),
      el("div", { className: "mh-backup-toolbar" }, [filter, el("button", {
        type: "button", className: "mh-btn mh-project-action" + (state.refreshingBackups ? " is-busy" : ""),
        "data-keep-focus": "backup-refresh",
        disabled: Boolean(state.refreshingBackups), "aria-busy": String(Boolean(state.refreshingBackups)),
        onClick: async () => {
          if (state.refreshingBackups) return;
          state.refreshingBackups = true; render();
          try { const res = await api.backend.invoke("backups/list"); state.backups = res.backups || []; }
          catch (err) { showToast(err instanceof Error ? err.message : String(err), true); }
          finally { state.refreshingBackups = false; state.pendingFocusKey = "backup-refresh"; render(); }
        },
      }, [icon("refresh", 14), el("span", { text: t("refreshBackups") })])]),
    ]),
    backups.length ? el("div", { className: "mh-backup-table", role: "table", "aria-label": t("sectionBackupsTitle") }, [
      el("div", { className: "mh-backup-table-head", role: "row" }, columns.map(text => el("span", { role: "columnheader", text }))),
      el("div", { className: "mh-backup-rows", role: "rowgroup" }, backupRows),
    ]) : el("div", { className: "mh-backup-empty", text: t("backupsEmpty") }),
    filtered.length ? el("div", { className: "mh-backup-footer" }, [
      el("span", { className: "mh-backup-page-summary", "aria-live": "polite", text: t("backupPageSummary", { start: start + 1, end: start + visible.length, total: filtered.length }) }),
      el("nav", { className: "mh-backup-pagination", "aria-label": t("backupPagesLabel") }, [
        pageButton(t("backupPrevious"), state.backupPage - 1, state.backupPage === 1, "chevronLeft"),
        ...backupPageItems(state.backupPage, totalPages).map(n => n === "…" ? el("span", { className: "mh-backup-page-gap", "aria-hidden": "true", text: n })
          : el("button", { type: "button", className: "mh-backup-page" + (n === state.backupPage ? " is-current" : ""),
            "data-keep-focus": "backup-page-" + n,
            "aria-label": t("backupPage", { page: n }), "aria-current": n === state.backupPage ? "page" : undefined, onClick: () => goPage(n), text: n })),
        pageButton(t("backupNext"), state.backupPage + 1, state.backupPage === totalPages, "chevron"),
      ]),
    ]) : null,
  ]);
  return el("div", { className: "mh-projects-tab" }, [projectPanel, backupsPanel]);
}
