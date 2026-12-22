import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HubStore } from "../backend/store.mjs";
import { BACKUPS_PER_CONFIG_FILE } from "../shared/backup-policy.mjs";
import { createTranslator } from "../shared/i18n.mjs";
import { backupPageItems, formatBackupPath, renderProjectAndBackupsTab } from "../page/tabs/project-backups.mjs";
import { findButton, installFixtureDom } from "./dom-fixture.mjs";

const backups = (count = 40) => Array.from({ length: count }, (_, i) => ({
  id: "backup-" + i, targetId: i % 2 ? "vscode" : "workbuddy", targetName: i % 2 ? "VS Code" : "WorkBuddy",
  configPath: i % 2 ? "C:\\Users\\Demo\\Code\\mcp.json" : "C:\\Users\\Demo\\.workbuddy\\mcp.json",
  createdAt: new Date(Date.parse("2026-12-14T02:16:42Z") - i * 1000).toISOString(), sizeBytes: 1536,
}));

function ui(t, patch = {}, invoke = async () => ({})) {
  installFixtureDom(t);
  const state = { locale: "zh-CN", projectDir: "", projectFormats: new Set(["project-mcp-json"]), backups: backups(),
    overview: { homeDir: "C:\\Users\\Demo", servers: [{ name: "demo", enabled: true }] }, ...patch };
  const calls = [], toasts = [];
  let tree;
  const ctx = { state, t: createTranslator(state.locale), showToast: (...args) => toasts.push(args),
    api: { backend: { invoke: async (method, params) => { calls.push({ method, params }); return invoke(method, params); } } },
    render: () => { tree = renderProjectAndBackupsTab(ctx); } };
  ctx.render();
  return { state, calls, toasts, render: ctx.render, get tree() { return tree; } };
}

test("Project V2 follows the Figma action hierarchy and paginates eight backups", async t => {
  const view = ui(t);
  const panel = view.tree.querySelector(".mh-project-panel");
  assert.equal(panel.querySelector(".mh-panel-head").querySelector("button"), null);
  assert.equal(panel.querySelector(".mh-project-format-actions").querySelector("button").textContent, "写入");
  assert.equal(panel.querySelector(".mh-project-dir-label").children[0].textContent, "项目目录");
  assert.equal(findButton(view.tree, "写入").disabled, true);
  assert.equal(view.tree.querySelectorAll(".mh-backup-row").length, 8);
  assert.equal(view.tree.querySelector(".mh-backup-page-summary").textContent, "显示 1–8 条，共 40 条");
  assert.deepEqual(view.tree.querySelectorAll('[role="columnheader"]').map(n => n.textContent), ["AI / 配置文件", "备份时间", "大小", "操作"]);
  await view.tree.querySelector('[aria-label="第 2 页"]').fire("click");
  assert.equal(view.state.backupPage, 2);
  assert.equal(view.tree.querySelector(".mh-backup-page-summary").textContent, "显示 9–16 条，共 40 条");
  await view.tree.querySelector('[aria-label="下一页"]').fire("click");
  assert.equal(view.state.backupPage, 3);
  await view.tree.querySelector('[aria-label="上一页"]').fire("click");
  assert.equal(view.state.backupPage, 2);
});

test("AI filters reset pagination, retain real row data, and restore only the selected backup", async t => {
  const data = backups();
  const view = ui(t, { backups: data, backupPage: 5 });
  const option = view.tree.querySelectorAll('[role="option"]').find(n => n.children[0].textContent === "VS Code");
  await option.fire("click");
  assert.equal(view.state.backupTargetFilter, "vscode");
  assert.equal(view.state.backupPage, 1);
  assert.equal(view.tree.querySelector(".mh-backup-count").textContent, "20 份");
  assert.ok(view.tree.querySelectorAll(".mh-backup-name").every(n => n.textContent === "VS Code"));
  assert.equal(view.tree.querySelector(".mh-backup-path").textContent, "~/Code/mcp.json");
  const wrapper = view.tree.querySelector(".mh-backup-path-wrap");
  assert.equal(wrapper.getAttribute("aria-describedby"), wrapper.querySelector('[role="tooltip"]').getAttribute("id"));
  assert.equal(wrapper.querySelector('[role="tooltip"]').textContent, data[1].configPath);
  await findButton(view.tree, "恢复").fire("click");
  assert.equal(view.state.modal.type, "confirm-restore");
  assert.equal(view.state.modal.backup, data[1]);
  assert.deepEqual(view.calls, [], "opening confirmation never restores a file");
  view.state.backups = data.filter(b => b.targetId === "workbuddy");
  view.render();
  assert.equal(view.state.backupTargetFilter, "all", "a removed filter cannot strand the UI");
});

test("Refresh clamps a stale page, prevents duplicate requests, and retains history on failure", async t => {
  let resolve;
  const pending = new Promise(r => { resolve = r; });
  const view = ui(t, { backupPage: 5 }, () => pending);
  const refresh = findButton(view.tree, "刷新");
  const request = refresh.fire("click");
  await refresh.fire("click");
  assert.equal(view.calls.length, 1);
  assert.equal(findButton(view.tree, "刷新").disabled, true);
  resolve({ backups: backups(2) });
  await request;
  assert.equal(view.state.backupPage, 1);
  assert.equal(view.tree.querySelectorAll(".mh-backup-row").length, 2);
  const failure = ui(t, {}, async () => { throw new Error("fixture refresh failed"); });
  await findButton(failure.tree, "刷新").fire("click");
  assert.equal(failure.state.backups.length, 40);
  assert.equal(failure.toasts.at(-1)[1], true);
});

test("Filter keyboard navigation and Escape preserve a usable focus target", async t => {
  const view = ui(t);
  const filter = view.tree.querySelector(".mh-backup-filter");
  filter.querySelector("summary").focus();
  await filter.fire("keydown", { key: "ArrowUp" });
  assert.equal(document.activeElement, filter.querySelectorAll('[role="option"]').at(-1));
  await filter.fire("keydown", { key: "ArrowDown" });
  assert.equal(filter.open, true);
  assert.equal(document.activeElement.getAttribute("role"), "option");
  await filter.fire("keydown", { key: "End" });
  assert.equal(document.activeElement, filter.querySelectorAll('[role="option"]').at(-1));
  await filter.fire("keydown", { key: "Escape" });
  assert.equal(filter.open, false);
  assert.equal(document.activeElement, filter.querySelector("summary"));
});

test("Project backup filters do not label all projects as the most recent project", t => {
  const data = backups(2).map((b, i) => ({ ...b, targetId: "project-codex", targetName: "Codex (project-" + i + ")" }));
  const view = ui(t, { backups: data });
  const options = view.tree.querySelectorAll('[role="option"]');
  assert.equal(options.length, 2);
  assert.equal(options[1].children[0].textContent, "Codex");
  assert.equal(options[1].children[1].textContent, "2");
  assert.match(view.tree.querySelector(".mh-backup-name").textContent, /project-0/);
});

test("Empty and English backup states keep policy text and controls accurate", t => {
  const view = ui(t, { locale: "en", backups: [] });
  assert.match(view.tree.textContent, /latest 20 backups/);
  assert.ok(findButton(view.tree, "Write"));
  assert.equal(view.tree.querySelector(".mh-backup-footer"), null);
  assert.equal(view.tree.querySelector(".mh-backup-table"), null);
  assert.match(view.tree.querySelector(".mh-backup-empty").textContent, /No backups yet/);
  assert.equal(view.tree.querySelector(".mh-backup-count").textContent, "0 backups");
  assert.equal(view.tree.querySelector(".mh-project-selection").textContent, "Write 1 MCP · 1 selected format");

  const multi = ui(t, {
    locale: "en",
    backups: backups(1),
    projectFormats: new Set(["project-mcp-json", "project-cursor"]),
    overview: { homeDir: "C:\\Users\\Demo", servers: [{ name: "a", enabled: true }, { name: "b", enabled: true }] },
  });
  assert.equal(multi.tree.querySelector(".mh-backup-count").textContent, "1 backup");
  assert.equal(multi.tree.querySelector(".mh-project-selection").textContent, "Write 2 MCPs · 2 selected formats");
});

test("AI filter chevron, selected ARIA state, tooltip boundary flip, and V2 CSS parity rules stay intact", async t => {
  const view = ui(t);
  const filter = view.tree.querySelector(".mh-backup-filter");
  const summary = filter.querySelector("summary");
  const chevron = summary.querySelector("svg");
  assert.equal(chevron.getAttribute("viewBox"), "0 0 10 6");
  assert.equal(chevron.getAttribute("stroke-width"), "1.3");
  assert.equal(chevron.querySelector("path").getAttribute("d"), "M1 1l4 4 4-4");
  const selectedOptions = filter.querySelectorAll('[role="option"]').filter(n => n.getAttribute("aria-selected") === "true");
  assert.equal(selectedOptions.length, 1);
  assert.equal(selectedOptions[0].children[0].textContent, "全部 AI");

  const panel = view.tree.querySelector(".mh-backups-panel");
  const footer = panel.querySelector(".mh-backup-footer");
  footer.getBoundingClientRect = () => ({ top: 921 });
  const wrap = view.tree.querySelector(".mh-backup-path-wrap");
  const tip = wrap.querySelector(".mh-backup-path-tooltip");
  const classes = new Set(String(wrap.className || "").split(/\s+/).filter(Boolean));
  Object.defineProperty(wrap, "classList", {
    value: {
      add: c => classes.add(c),
      remove: c => classes.delete(c),
      contains: c => classes.has(c),
    },
  });
  wrap.closest = sel => (sel === ".mh-backups-panel" ? panel : null);
  wrap.matches = () => false;
  wrap.getBoundingClientRect = () => ({ bottom: 900 });
  tip.getBoundingClientRect = () => ({ height: 40 });
  await wrap.fire("focus");
  assert.equal(wrap.classList.contains("is-tooltip-above"), true);
  await wrap.fire("blur");
  assert.equal(wrap.classList.contains("is-tooltip-above"), false);
  wrap.getBoundingClientRect = () => ({ bottom: 600 });
  await wrap.fire("mouseenter");
  assert.equal(wrap.classList.contains("is-tooltip-above"), false);

  const pageCss = await readFile(new URL("../page/style.css", import.meta.url), "utf8");
  const webCss = await readFile(new URL("../web/style.css", import.meta.url), "utf8");
  assert.equal(webCss, pageCss, "web/style.css must stay byte-identical to page/style.css");
  assert.match(pageCss, /\.mh-projects-tab \.mh-backup-table\s*\{[^}]*minmax\(96px,max-content\)/);
  assert.match(pageCss, /\.mh-projects-tab \.mh-backup-row>\.mh-backup-info\s*\{[^}]*flex-direction:column/);
  assert.match(pageCss, /\.mh-projects-tab \.mh-backup-filter>summary\s*\{[^}]*border-radius:8px/);
  // Increasing line-height alone cannot undo Latin cap-height trimming on an overflow-hidden CJK label.
  assert.match(pageCss, /\.mh-projects-tab \.mh-backup-filter>summary\s*\{[^}]*line-height:1\.4;[^}]*text-box:normal;/);
  assert.match(pageCss, /\.mh-projects-tab \.mh-backup-filter>summary>span\s*\{[^}]*line-height:1\.4;[^}]*text-box:normal;[^}]*overflow:hidden;[^}]*text-overflow:ellipsis;[^}]*white-space:nowrap/);
  assert.match(pageCss, /\.mh-backup-filter-menu>button\[aria-selected="true"\]/);
  assert.match(pageCss, /\.mh-backup-page\.is-current\s*\{[^}]*background:var\(--mh-info-bg\)[^}]*border-color:var\(--mh-info-border\)[^}]*font-weight:700/);
  assert.match(pageCss, /\.mh-projects-tab \.mh-backup-page:disabled\s*\{\s*opacity:\.4\s*\}/);
  assert.match(pageCss, /\.mh-backup-path-tooltip\s*\{[^}]*top:calc\(100% \+ 2px\)/);
  assert.match(pageCss, /\.mh-backup-row:nth-last-child\(-n\+2\) \.mh-backup-path-tooltip/);
  assert.match(pageCss, /\.mh-projects-tab \.mh-project-action\s*\{[^}]*box-shadow:none/);
});

test("Stale scans cannot replace a newer project directory", async t => {
  let resolve;
  const pending = new Promise(r => { resolve = r; });
  const view = ui(t, { projectDir: "/fixture/a" }, () => pending);
  const request = findButton(view.tree, "扫描").fire("click");
  await findButton(view.tree, "扫描").fire("click");
  assert.equal(view.calls.length, 1);
  view.state.projectDir = "/fixture/b";
  resolve({ projectDir: "/fixture/a", items: [] });
  await request;
  assert.equal(view.state.projectScan, undefined);
  assert.equal(view.state.projectScanning, false);
});

test("Changing project directory immediately clears results belonging to the previous directory", async t => {
  const view = ui(t, { projectDir: "/fixture/a", projectScan: { projectDir: "/fixture/a", items: [
    { name: "old-project", configPath: "/fixture/a/.mcp.json", exists: true, servers: [] },
  ] }, projectSyncResult: { results: [{ status: "error", configPath: "/fixture/a/.mcp.json", error: "old-error" }], duplicateNames: ["old-account"] } });
  const input = view.tree.querySelector(".mh-path-row").querySelector("input");
  input.value = "/fixture/b";
  await input.fire("input");
  assert.equal(view.state.projectScan, null);
  assert.equal(view.state.projectSyncResult, null);
  assert.doesNotMatch(view.tree.textContent, /old-project|old-error|old-account/);
  assert.equal(view.state.projectDir, "/fixture/b");
});

test("Clearing stale project results does not replace a composing directory input", async t => {
  const view = ui(t, { projectDir: "/fixture/a", projectScan: { items: [] } });
  const input = view.tree.querySelector(".mh-path-row").querySelector("input");
  await input.fire("compositionstart");
  input.value = "/fixture/中文";
  await input.fire("input", { isComposing: true });
  assert.equal(view.tree.querySelector(".mh-path-row").querySelector("input"), input);
  assert.equal(view.state.projectScan, null);
  await input.fire("compositionend");
  assert.equal(view.state.projectDirComposing, false);
  assert.equal(view.state.projectDir, "/fixture/中文");
});

test("Backup path shortening respects directory boundaries and pager size stays bounded", () => {
  assert.equal(formatBackupPath("C:\\USERS\\Demo\\a.json", "c:\\users\\demo"), "~/a.json");
  assert.equal(formatBackupPath("C:\\Users\\Demo2\\a.json", "C:\\Users\\Demo"), "C:/Users/Demo2/a.json");
  assert.equal(formatBackupPath("/home/Demo/a", "/home/demo"), "/home/Demo/a");
  assert.equal(formatBackupPath("/home/demo/a", "/home/demo/"), "~/a");
  assert.deepEqual(backupPageItems(1, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(backupPageItems(50, 100), [1, "…", 48, 49, 50, 51, 52, "…", 100]);
});

async function storeFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-backup-policy-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { root, store: new HubStore(path.join(root, "data")) };
}

for (const sameAi of [false, true]) {
  test("Retention keeps 20 versions independently for " + (sameAi ? "different projects of the same AI" : "different AIs"), async t => {
    const { root, store } = await storeFixture(t);
    for (const group of ["a", "b"]) {
      for (let i = 0; i < 25; i++) {
        await store.createBackup({ targetId: sameAi ? "project-mcp-json" : group, targetName: group,
          configPath: path.join(root, group, "mcp.json"), content: group + ":" + i });
        await new Promise(r => setTimeout(r, 2));
      }
    }
    const all = await store.listBackups();
    assert.equal(BACKUPS_PER_CONFIG_FILE, 20);
    assert.equal(all.length, 40);
    for (const group of ["a", "b"]) {
      const items = all.filter(b => b.targetName === group);
      assert.equal(items.length, 20);
      assert.equal(await readFile(path.join(store.backupsDir, items[0].payloadFile), "utf8"), group + ":24");
      assert.equal(await readFile(path.join(store.backupsDir, items.at(-1).payloadFile), "utf8"), group + ":5");
    }
    assert.equal((await store.listBackups()).filter(b => b.targetName === "a").length, 20);
  });
}

test("Windows path spelling and AI aliases share one file retention budget", async t => {
  const { store } = await storeFixture(t);
  for (let i = 0; i < 25; i++) {
    await store.createBackup({ targetId: i % 2 ? "claude" : "cursor", targetName: "fixture",
      configPath: i % 2 ? "C:/Fixture/AI/mcp.json" : "c:\\fixture\\ai\\MCP.json", content: String(i) });
  }
  assert.equal((await store.listBackups()).length, 20);
});

test("Rapid same-tick backups retain the newest 20 versions in creation order", async t => {
  const { store, root } = await storeFixture(t);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const created = [];
  for (let i = 0; i < 25; i++) {
    created.push(await store.createBackup({ targetId: "pi", targetName: "Pi",
      configPath: path.join(root, "mcp.json"), content: String(i) }));
  }
  const all = await store.listBackups();
  assert.deepEqual(all.map(b => b.id), created.slice(5).reverse().map(b => b.id));
  assert.equal(await readFile(path.join(store.backupsDir, all[0].payloadFile), "utf8"), "24");
});
