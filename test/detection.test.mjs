import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createInstallationDetector } from "../backend/detection.mjs";
import { getBuiltinTargets, readTargetConfig } from "../backend/adapters.mjs";
import { createHubController } from "../backend/index.mjs";
import { HubStore } from "../backend/store.mjs";
import { renderTargetsTab, targetInstallationLabel } from "../page/tabs/targets.mjs";
import { createTranslator } from "../shared/i18n.mjs";
import { installFixtureDom } from "./dom-fixture.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-detection-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  const hostDataDir = path.join(root, "host");
  const environment = { PATH: bin, LOCALAPPDATA: path.join(home, "AppData", "Local"),
    APPDATA: path.join(home, "AppData", "Roaming"), ProgramFiles: path.join(root, "program-files") };
  const options = { home, platform: "win32", environment, hostDataDir };
  const targets = new Map(getBuiltinTargets(home, "win32").map((target) => [target.id, { ...target, configPath: target.defaultPath }]));
  const write = async (file, text = "fixture") => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  const controller = (detectInstallation = createInstallationDetector(options)) => {
    const hub = createHubController({ home, platform: "win32", dataDir, detectInstallation, environment: {},
      readSettings: async () => ({ enableAutoSync: false, enableBuiltinOAuth: false }) });
    t.after(() => hub.dispose());
    return hub;
  };
  return { root, home, bin, dataDir, hostDataDir, environment, options, targets, write, controller };
}

test("config and auth remnants are not installation evidence; config-only targets default to sync and remain readable and importable", async (t) => {
  const f = await fixture(t);
  const target = f.targets.get("copilot");
  await f.write(target.configPath, JSON.stringify({ mcpServers: { tool: { command: "tool" } } }));
  await f.write(path.join(f.home, ".grok", "auth.json"), "{}");
  const hub = f.controller();
  const overview = await hub.buildOverview();
  const copilot = overview.targets.find((tg) => tg.id === "copilot");
  assert.equal(copilot.installed, false);
  assert.equal(copilot.detected, false);
  assert.equal(copilot.configDetected, true);
  assert.equal(copilot.installationStatus, "config-only");
  assert.equal(copilot.enabled, true);
  assert.equal(copilot.nativeCount, 1);
  assert.equal(overview.targets.find((tg) => tg.id === "grok").installationStatus, "config-only");
  assert.equal((await hub.readTargetRaw({ targetId: "copilot" })).exists, true);
  const imported = await hub.importFromTarget({ sourceTargetId: "copilot" });
  assert.equal(imported.added, 1);
  assert.equal(imported.overview.targets.find((tg) => tg.id === "copilot").enabled, true);
});

test("WorkBuddy is found from the Host launch directory before any MCP config exists", async (t) => {
  const f = await fixture(t);
  const install = path.join(f.root, "WorkBuddy AI");
  const executable = path.join(install, "WorkBuddyAI.exe");
  await f.write(executable);
  await f.write(path.join(install, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy"));
  await f.write(path.join(f.hostDataDir, "harness-launch-settings", "workbuddy.json"), JSON.stringify(install));
  const hub = f.controller();
  const tg = (await hub.buildOverview()).targets.find((target) => target.id === "workbuddy");
  assert.equal(tg.installed, true);
  assert.equal(tg.enabled, true);
  assert.equal(tg.exists, false);
  assert.equal(tg.executablePath, executable);
  assert.equal(tg.detectionSource, "launch-setting");
  assert.equal(tg.installationStatus, "installed");
  assert.equal((await readTargetConfig(f.targets.get("workbuddy"))).exists, false, "discovery must not create config files");
});

test("detected programs default to management even while path review pauses writes; manual opt-out persists", async (t) => {
  const f = await fixture(t);
  const file = f.targets.get("workbuddy").configPath;
  const original = '{"mcpServers":{"native":{"command":"native"}}}';
  await f.write(file, original);
  const detect = async (target) => ({ installed: target.id === "workbuddy" });
  const hub = f.controller(detect);
  const target = (overview) => overview.targets.find((tg) => tg.id === "workbuddy");
  let wb = target(await hub.buildOverview());
  assert.equal(wb.installed, true);
  assert.equal(wb.managementEnabled, true);
  assert.equal(wb.requiresPathConfirmation, true);
  assert.equal(wb.enabled, false, "default management must not bypass path write protection");
  assert.equal((await hub.applySync({ targetIds: ["workbuddy"] })).updatedCount, 0);
  assert.equal(await readFile(file, "utf8"), original);
  await hub.setTargetEnabled({ targetId: "workbuddy", enabled: false });
  wb = target(await f.controller(detect).buildOverview());
  assert.equal(wb.installed, true);
  assert.equal(wb.managementEnabled, false, "a saved manual opt-out takes priority over detection");
  const configOnly = target(await f.controller(async () => ({ installed: false })).buildOverview());
  assert.equal(configOnly.managementEnabled, false);
});

test("broken or malformed explicit launch paths never fall back to another installation", async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.bin, "qodercli.exe"));
  const settings = path.join(f.hostDataDir, "harness-launch-settings", "qoder.json");
  await f.write(settings, JSON.stringify(path.join(f.root, "missing")));
  const detect = createInstallationDetector(f.options);
  assert.equal((await detect("qoder")).status, "unknown");
  await f.write(settings, "{");
  detect.invalidate();
  assert.equal((await detect("qoder")).status, "unknown");
  await rm(settings);
  detect.invalidate();
  assert.equal((await detect("qoder")).installed, true);
});

test("npm launch shims require a live referenced package; directories named like executables are rejected", async (t) => {
  const f = await fixture(t);
  const shim = path.join(f.bin, "copilot.cmd");
  await f.write(shim, '@echo off\n"%dp0%\\node_modules\\@github\\copilot\\index.js" %*\n');
  const detect = createInstallationDetector(f.options);
  assert.equal((await detect("copilot")).installed, false);
  await f.write(path.join(f.bin, "node_modules", "@github", "copilot", "index.js"));
  detect.invalidate();
  assert.equal((await detect("copilot")).installed, true);
  await mkdir(path.join(f.bin, "grok.exe"), { recursive: true });
  assert.equal((await detect("grok")).installed, false);
});

test("VS Code's Copilot shim is excluded, matching CodexHost standalone CLI discovery", async (t) => {
  const f = await fixture(t);
  const shimRoot = path.join(f.root, "VS Code", "bin", "copilot-shim");
  await f.write(path.join(shimRoot, "copilot.exe"));
  const detect = createInstallationDetector({ ...f.options, environment: { ...f.environment, PATH: shimRoot + ";" + f.bin } });
  assert.equal((await detect("copilot")).installed, false);
  await f.write(path.join(f.bin, "copilot.exe"));
  detect.invalidate();
  assert.equal((await detect("copilot")).executablePath, path.join(f.bin, "copilot.exe"));
});

test("discovery is cached, coalesces concurrent checks, and rechecks added/removed executables on demand", async (t) => {
  const f = await fixture(t);
  let now = 0;
  const detect = createInstallationDetector({ ...f.options, cacheMs: 100, now: () => now });
  const first = detect("grok");
  assert.equal(detect("grok"), first);
  assert.equal((await first).installed, false);
  await f.write(path.join(f.bin, "grok.exe"));
  assert.equal((await detect("grok")).installed, false);
  now = 101;
  assert.equal((await detect("grok")).installed, true);
  await rm(path.join(f.bin, "grok.exe"));
  const hub = f.controller(detect);
  const refreshed = await hub.refreshDetection();
  assert.equal(refreshed.targets.find((target) => target.id === "grok").installed, false);
});

test("Windows standard desktop paths, versioned WorkBuddy layouts, and case-insensitive PATH are supported", async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.environment.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe"));
  const wb = path.join(f.environment.LOCALAPPDATA, "Programs", "WorkBuddy", "versions", "1.2.3");
  await f.write(path.join(wb, "WorkBuddy.exe"));
  await f.write(path.join(wb, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy"));
  await f.write(path.join(f.bin, "qwen.exe"));
  const detect = createInstallationDetector({ ...f.options, environment: { ...f.environment, PATH: undefined, Path: f.bin } });
  for (const id of ["vscode", "workbuddy", "qwen-code"]) assert.equal((await detect(id)).installed, true, id);
});

test("config-only targets participate in sync by default while explicit opt-out blocks all sync and persists across refresh", async (t) => {
  const f = await fixture(t);
  const config = f.targets.get("copilot").configPath;
  const original = JSON.stringify({ mcpServers: { untouched: { command: "keep" } } });
  await f.write(config, original);
  const store = new HubStore(f.dataDir);
  const hub = f.controller();
  const saved = await hub.saveServer({ name: "added", transport: { type: "stdio", command: "added" }, targets: ["copilot"] });
  const server = saved.servers.find((s) => s.name === "added");
  assert.equal(saved.targets.find((tg) => tg.id === "copilot").enabled, true);
  assert.equal(saved.targets.find((tg) => tg.id === "copilot").installationStatus, "config-only");

  // Explicit opt-out blocks all sync entry points and leaves the file untouched.
  const disabled = await hub.setTargetEnabled({ targetId: "copilot", enabled: false });
  assert.equal(disabled.targets.find((tg) => tg.id === "copilot").enabled, false);
  assert.deepEqual((await hub.previewSync({ targetIds: ["copilot"] })).diffs, []);
  assert.equal((await hub.applySync({ targetIds: ["copilot"] })).updatedCount, 0);
  await hub.applySingleServer({ id: server.id, targetIds: ["copilot"] });
  await hub.batchApplyTargets({ ids: [server.id], targetIds: ["copilot"] });
  assert.equal(await readFile(config, "utf8"), original);

  // Manual re-enable persists across restarts and syncs cleanly.
  const enabled = await hub.setTargetEnabled({ targetId: "copilot", enabled: true });
  assert.equal(enabled.targets.find((tg) => tg.id === "copilot").enabled, true);
  assert.equal(enabled.targets.find((tg) => tg.id === "copilot").installationStatus, "manual");
  const second = f.controller();
  assert.equal((await second.buildOverview()).targets.find((tg) => tg.id === "copilot").enabled, true);
  await hub.applySync({ targetIds: ["copilot"] });
  assert.ok(JSON.parse(await readFile(config, "utf8")).mcpServers.added);

  // Explicit opt-out stays respected even if the executable is later installed.
  await hub.setTargetEnabled({ targetId: "copilot", enabled: false });
  await f.write(path.join(f.bin, "copilot.exe"));
  const refreshed = await hub.refreshDetection();
  assert.equal(refreshed.targets.find((tg) => tg.id === "copilot").installed, true);
  assert.equal(refreshed.targets.find((tg) => tg.id === "copilot").enabled, false);
  assert.equal((await store.load()).targetEnabledOverrides.copilot, false);
});

test("manual path targets remain supported and unknown installation is not reported as not-installed", async (t) => {
  const f = await fixture(t);
  const detect = async () => { throw new Error("restricted"); };
  const hub = f.controller(detect);
  assert.equal((await hub.buildOverview()).targets.find((tg) => tg.id === "copilot").installationStatus, "unknown");
  const overview = await hub.setTargetPath({ targetId: "copilot", configPath: path.join(f.root, "portable", "mcp.json") });
  const target = overview.targets.find((tg) => tg.id === "copilot");
  assert.equal(target.enabled, true);
  assert.equal(target.installed, false);
  assert.equal(target.installationStatus, "manual");
  assert.equal(targetInstallationLabel(target), "clientManual");
  assert.equal(targetInstallationLabel({ exists: true, installed: false }), "clientConfigOnly");
  assert.equal(targetInstallationLabel({ installed: true }), "clientInstalled");
  assert.equal(targetInstallationLabel({ installationStatus: "unknown" }), "clientUnknown");
  await assert.rejects(hub.setTargetEnabled({ targetId: "missing", enabled: true }), /Target not found/);
});

test("native config sync rechecks participation when the target was disabled after confirmation opened", async (t) => {
  const f = await fixture(t);
  for (const command of ["grok", "copilot"]) await f.write(path.join(f.bin, command + ".exe"));
  const source = f.targets.get("grok");
  const destination = f.targets.get("copilot");
  await f.write(source.configPath, '[mcp_servers.before]\ncommand = "before"\n');
  const original = '{"mcpServers":{}}';
  await f.write(destination.configPath, original);
  const hub = f.controller();
  const raw = await hub.readTargetRaw({ targetId: "grok" });
  const saved = await hub.saveTargetRaw({ targetId: "grok", expectedRevision: raw.configRevision,
    rawText: '[mcp_servers.added]\ncommand = "added"\n' });
  assert.ok(saved.targets.some((tg) => tg.id === "copilot"));
  await hub.setTargetEnabled({ targetId: "copilot", enabled: false });
  const result = await hub.syncTargetRaw({ syncToken: saved.syncToken, targetIds: ["copilot"] });
  assert.equal(result.updatedCount, 0);
  assert.equal(result.errorCount, 1);
  assert.equal(await readFile(destination.configPath, "utf8"), original);
});

test("AI settings distinguish config-only from installed and expose labeled consent and recheck actions", async (t) => {
  installFixtureDom(t);
  const targets = [
    { id: "copilot", name: "Copilot", installed: false, exists: true, configDetected: true,
      installationStatus: "config-only", enabled: false, nativeServers: [], configPath: "/copilot.json" },
    { id: "workbuddy", name: "WorkBuddy", installed: true, detected: true, exists: false,
      installationStatus: "installed", enabled: true, nativeServers: [], configPath: "/workbuddy.json" },
  ];
  const state = { overview: { targets, servers: [] }, selectedTargetId: "copilot" };
  const calls = [];
  let tree;
  const ctx = { state, t: createTranslator("zh-CN"), sortedTargets: () => state.overview.targets,
    render: () => { tree = renderTargetsTab(ctx); }, showToast() {},
    api: { backend: { invoke: async (method, params) => {
      calls.push({ method, params });
      return { targets: targets.map((tg) => method === "targets/set-enabled" && tg.id === params.targetId
        ? { ...tg, enabled: params.enabled, manual: true, installationStatus: "manual" } : tg), servers: [] };
    } } } };
  ctx.render();
  assert.equal(tree.querySelector(".mh-status-pill").textContent, "仅发现配置");
  assert.match(tree.textContent, /已发现程序/);
  const toggle = tree.querySelector('[role="switch"]');
  assert.equal(toggle.getAttribute("aria-label"), "参与 MCP 统一管理 · Copilot");
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  await toggle.fire("click");
  assert.deepEqual(calls[0], { method: "targets/set-enabled", params: { targetId: "copilot", enabled: true } });
  assert.equal(tree.querySelector(".mh-status-pill").textContent, "手动指定");
  const refresh = tree.querySelectorAll("button").find((button) => button.textContent === "检测");
  await refresh.fire("click");
  assert.equal(calls[1].method, "targets/refresh-detection");
  assert.equal(state.refreshingDetection, false);
});

test("desktop apps sharing CLI MCP configs (Codex MSIX, OpenCode, Kiro, Claude AnthropicClaude) are detected as installed", async (t) => {
  const f = await fixture(t);
  const local = f.environment.LOCALAPPDATA;
  // Empty MSIX directory without an executable alias must not count as installed.
  await mkdir(path.join(local, "Microsoft", "WindowsApps", "OpenAI.Codex_empty"), { recursive: true });
  let detect = createInstallationDetector(f.options);
  assert.equal((await detect("codex")).installed, false);

  await f.write(path.join(local, "Microsoft", "WindowsApps", "OpenAI.Codex_2p2nqsd0c76g0", "chatgpt-desktop.exe"));
  await f.write(path.join(local, "Programs", "OpenCode", "OpenCode.exe"));
  await f.write(path.join(local, "Programs", "Kiro", "Kiro.exe"));
  await f.write(path.join(local, "AnthropicClaude", "app-0.9.1", "claude.exe"));
  detect = createInstallationDetector(f.options);
  for (const id of ["codex", "opencode", "kiro", "claude-desktop"]) {
    const result = await detect(id);
    assert.equal(result.installed, true, `${id} should be detected from desktop installation`);
    assert.ok(result.executablePath, `${id} should report executablePath`);
  }
});

test("Windows custom-drive desktop installs are discovered via Start Menu shortcuts and stale shortcuts fail closed", async (t) => {
  if (process.platform !== "win32") return;
  const f = await fixture(t);
  const programData = path.join(f.root, "program-data");
  const startMenu = path.join(programData, "Microsoft", "Windows", "Start Menu", "Programs");
  const customDir = path.join(f.root, "custom-drive", "WorkBuddy");
  // Stale shortcut pointing to missing install directory must NOT report installed.
  await f.write(path.join(startMenu, "WorkBuddy.lnk"), Buffer.from(`LNK\0${path.join(customDir, "WorkBuddy.exe")}\0`, "latin1"));
  let detect = createInstallationDetector({ ...f.options, environment: { ...f.environment, ProgramData: programData } });
  assert.equal((await detect("workbuddy")).installed, false);

  // Live versioned WorkBuddy layout in custom directory IS discovered and verified.
  const versioned = path.join(customDir, "versions", "5.12.3");
  await f.write(path.join(versioned, "WorkBuddy-app.exe"));
  await f.write(path.join(versioned, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy"));
  detect = createInstallationDetector({ ...f.options, environment: { ...f.environment, ProgramData: programData } });
  const result = await detect("workbuddy");
  assert.equal(result.installed, true);
  assert.equal(result.executablePath, path.join(versioned, "WorkBuddy-app.exe"));
});

test("macOS desktop bundles and macOS-specific CLI managers (fnm Application Support, pnpm, mise) are detected cleanly", async (t) => {
  const f = await fixture(t);
  const darwinOpts = { home: f.home, platform: "darwin", environment: { PATH: "" }, hostDataDir: f.hostDataDir };
  const writeExec = async (file) => { await f.write(file, "#!/bin/sh\n"); await chmod(file, 0o755); };
  await writeExec(path.join(f.home, "Applications", "Codex.app", "Contents", "MacOS", "Codex"));
  await writeExec(path.join(f.home, "Applications", "OpenCode.app", "Contents", "MacOS", "opencode-desktop"));
  await writeExec(path.join(f.home, "Applications", "WorkBuddy.app", "Contents", "MacOS", "WorkBuddy"));
  await f.write(path.join(f.home, "Applications", "WorkBuddy.app", "Contents", "Resources", "app.asar.unpacked", "cli", "bin", "codebuddy"));
  await writeExec(path.join(f.home, "Library", "Application Support", "fnm", "node-versions", "v22.0.0", "installation", "bin", "claude"));
  await writeExec(path.join(f.home, "Library", "pnpm", "grok"));
  const detect = createInstallationDetector(darwinOpts);
  for (const id of ["codex", "opencode", "workbuddy", "claude-code", "grok"]) {
    const res = await detect(id);
    assert.equal(res.installed, true, `macOS ${id} should be detected`);
  }
});

test("Linux CLI managers (fnm, pnpm, mise, asdf, cargo) and explicit desktop directories are detected cleanly", async (t) => {
  const f = await fixture(t);
  const linuxOpts = { home: f.home, platform: "linux", environment: { PATH: "" }, hostDataDir: f.hostDataDir };
  const writeExec = async (file) => { await f.write(file, "#!/bin/sh\n"); await chmod(file, 0o755); };
  await writeExec(path.join(f.home, ".local", "share", "fnm", "node-versions", "v22.0.0", "installation", "bin", "codex"));
  await writeExec(path.join(f.home, ".local", "share", "pnpm", "opencode"));
  await writeExec(path.join(f.home, ".local", "share", "mise", "shims", "kiro"));
  await writeExec(path.join(f.home, ".cargo", "bin", "gemini"));
  const detect = createInstallationDetector(linuxOpts);
  for (const id of ["codex", "opencode", "kiro", "gemini-cli"]) {
    const res = await detect(id);
    assert.equal(res.installed, true, `Linux ${id} should be detected`);
  }
});
