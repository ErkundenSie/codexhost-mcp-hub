import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyTargetMutations, getBuiltinTargets, readTargetConfig } from "../backend/adapters.mjs";
import { createHubController } from "../backend/index.mjs";
import { HubStore } from "../backend/store.mjs";
import { createTargetPathResolver, isWorkBuddyRuntimeActive } from "../backend/target-paths.mjs";
import { renderTargetsTab } from "../page/tabs/targets.mjs";
import { createTranslator } from "../shared/i18n.mjs";
import { installFixtureDom } from "./dom-fixture.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-paths-"));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "hub");
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const write = async (file, text) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text); };
  const targets = new Map(getBuiltinTargets(home, "win32").map((t) => [t.id, { ...t, configPath: t.defaultPath }]));
  const options = { home, platform: "win32", environment: {}, isRuntimeActive: async (_pid, marker) => marker.epochAddress === "live" };
  const hub = (settings, resolverOptions = {}) => {
    const controller = createHubController({ dataDir, home, platform: "win32", environment: {},
      readSettings: async () => ({ enableAutoSync: false, enableBuiltinOAuth: false, ...settings }),
      detectInstallation: async (target) => ({ installed: ["workbuddy", "codebuddy"].includes(target.id) }),
      resolveTargetPath: createTargetPathResolver({ ...options, ...resolverOptions }),
    });
    t.after(() => controller.dispose());
    return controller;
  };
  return { root, home, dataDir, write, targets, options, hub };
}

test("WorkBuddy desktop honors the effective directory but does not adopt CLI .mcp.json precedence", async (t) => {
  const f = await fixture(t);
  const root = path.join(f.home, ".codebuddy");
  const mcp = path.join(root, "mcp.json"), cli = path.join(root, ".mcp.json");
  await f.write(mcp, '{"mcpServers":{"playwright-extension":{"command":"playwright"}}}');
  await f.write(cli, '{"mcpServers":{"magpie-artifacts":{"command":"magpie"}}}');
  const resolve = createTargetPathResolver({ ...f.options, environment: { WORKBUDDY_CONFIG_DIR: root } });
  const result = await resolve(f.targets.get("workbuddy"));
  assert.equal(result.configPath, mcp);
  assert.equal(result.configPathSource, "environment");
  assert.equal(result.configPathVariable, "WORKBUDDY_CONFIG_DIR");
  assert.equal(result.configProfile, "workbuddy-desktop");
  assert.deepEqual(result.alternateConfigPaths, [cli]);
  assert.deepEqual(Object.keys((await readTargetConfig(result)).servers), ["playwright-extension"]);
});

test("CodeBuddy CLI selects the first existing file, reads JSONC, and preserves unrelated MCPs and settings", async (t) => {
  const f = await fixture(t);
  const first = path.join(f.home, ".codebuddy", ".mcp.json");
  const second = path.join(f.home, ".codebuddy", "mcp.json");
  const legacy = path.join(f.home, ".codebuddy.json");
  await f.write(first, '// comment\n{"keep":{"flag":true},"mcpServers":{"magpie-artifacts":{"command":"magpie"},},}\n');
  await f.write(second, '{"mcpServers":{"lower":{"command":"lower"}}}');
  await f.write(legacy, '{"mcpServers":{}}');
  const resolve = createTargetPathResolver(f.options);
  const result = await resolve(f.targets.get("codebuddy"));
  assert.equal(result.configPath, first);
  assert.equal(result.supportsJsonc, true);
  assert.deepEqual(result.alternateConfigPaths, [second, legacy]);
  assert.deepEqual(Object.keys((await readTargetConfig(result)).servers), ["magpie-artifacts"]);
  const beforeSecond = await readFile(second, "utf8");
  await applyTargetMutations(result, { selected: { transport: { type: "stdio", command: "selected" } } }, []);
  const after = JSON.parse(await readFile(first, "utf8"));
  assert.ok(after.mcpServers["magpie-artifacts"]);
  assert.ok(after.mcpServers.selected);
  assert.equal(after.keep.flag, true);
  assert.equal(await readFile(second, "utf8"), beforeSecond);
});

test("CodeBuddy legacy-only and empty installations follow documented read/write selection without creating shadow files", async (t) => {
  const f = await fixture(t);
  const resolve = createTargetPathResolver(f.options);
  const target = f.targets.get("codebuddy");
  const preferred = path.join(f.home, ".codebuddy", ".mcp.json");
  assert.equal((await resolve(target)).configPath, preferred);
  await f.write(target.defaultPath, '{"mcpServers":{}}');
  assert.equal((await resolve(target)).configPath, target.defaultPath);
  await assert.rejects(readFile(preferred), { code: "ENOENT" });
  await rm(target.defaultPath);
  const legacy = path.join(f.home, ".codebuddy.json");
  await f.write(legacy, '{"mcpServers":{}}');
  assert.equal((await resolve(target)).configPath, legacy);
});

test("manual file overrides outrank plugin directory settings, which outrank environment variables", async (t) => {
  const f = await fixture(t);
  const wbRoot = path.join(f.root, "wb"), cbRoot = path.join(f.root, "cb"), settingRoot = path.join(f.root, "setting");
  const resolve = createTargetPathResolver({ ...f.options, environment: { WORKBUDDY_CONFIG_DIR: wbRoot, CODEBUDDY_CONFIG_DIR: cbRoot } });
  const t1 = f.targets.get("workbuddy");
  assert.equal((await resolve(t1)).configPath, path.join(wbRoot, "mcp.json"));
  assert.equal((await resolve(f.targets.get("codebuddy"))).configPath, path.join(cbRoot, ".mcp.json"));
  const configured = await resolve(t1, { settings: { workbuddyConfigDir: settingRoot } });
  assert.equal(configured.configPath, path.join(settingRoot, "mcp.json"));
  assert.equal(configured.configPathSource, "plugin-setting");
  const manual = path.join(f.root, "manual.json");
  const overridden = await resolve({ ...t1, overridden: true, configPath: manual }, { settings: { workbuddyConfigDir: settingRoot } });
  assert.equal(overridden.configPath, manual);
  assert.equal(overridden.configPathSource, "user-path");
});

test("invalid directory overrides fail closed instead of writing a different default file", async (t) => {
  const f = await fixture(t);
  const target = f.targets.get("workbuddy");
  const original = '{"mcpServers":{"keep":{"command":"keep"}}}';
  await f.write(target.defaultPath, original);
  const resolve = createTargetPathResolver({ ...f.options, environment: { WORKBUDDY_CONFIG_DIR: "relative/path" } });
  const result = await resolve(target);
  assert.match(result.configPathError, /absolute/);
  assert.ok((await readTargetConfig(result)).error);
  await assert.rejects(applyTargetMutations(result, {}, ["keep"]), /absolute/);
  assert.equal(await readFile(target.defaultPath, "utf8"), original);
});

test("stale configuration folders and stale runtime markers do not override a live WorkBuddy instance", async (t) => {
  const f = await fixture(t);
  for (const dir of [".codebuddy", ".workbuddy-ai", ".workbuddy"]) {
    await f.write(path.join(f.home, dir, "mcp.json"), '{"mcpServers":{}}');
    await f.write(path.join(f.home, dir, "epoch-marker-42.json"), JSON.stringify({ epochAddress: dir === ".codebuddy" ? "live" : "stale" }));
  }
  const result = await createTargetPathResolver(f.options)(f.targets.get("workbuddy"));
  assert.equal(result.configPathSource, "runtime-marker");
  assert.equal(result.configPath, path.join(f.home, ".codebuddy", "mcp.json"));
});

test("multiple live WorkBuddy roots require explicit selection; an override resolves the ambiguity", async (t) => {
  const f = await fixture(t);
  for (const dir of [".codebuddy", ".workbuddy-ai"]) await f.write(path.join(f.home, dir, "epoch-marker-42.json"), '{"epochAddress":"live"}');
  const resolve = createTargetPathResolver(f.options);
  const result = await resolve(f.targets.get("workbuddy"));
  assert.match(result.configPathError, /Multiple WorkBuddy/);
  const chosen = await resolve(f.targets.get("workbuddy"), { settings: { workbuddyConfigDir: path.join(f.home, ".codebuddy") } });
  assert.equal(chosen.configPathError, undefined);
});

test("WorkBuddy uses its documented creation path when no candidate exists, regardless of product edition", async (t) => {
  const f = await fixture(t);
  const exe = path.join(f.root, "WorkBuddy", "versions", "5.12.4", "WorkBuddyAI-app.exe");
  await f.write(path.join(path.dirname(exe), "resources", "app.asar.unpacked", "cli", "product.json"), '{"config":{"customUserDataDir":".workbuddy-ai"}}');
  const result = await createTargetPathResolver({ ...f.options, detectInstallation: async () => ({ installed: true, executablePath: exe }) })(f.targets.get("workbuddy"));
  assert.equal(result.configPath, path.join(f.home, ".workbuddy", "mcp.json"));
  assert.equal(result.configPathSource, "default");
  assert.equal(result.configPathNeedsConfirmation, false);
  await assert.rejects(readFile(result.configPath), { code: "ENOENT" });
  const previous = path.join(f.root, "custom", ".mcp.json");
  const confirmed = await createTargetPathResolver(f.options)(f.targets.get("workbuddy"), { confirmedConfigPath: previous });
  assert.equal(confirmed.configPath, previous);
  assert.equal(confirmed.configPathSource, "confirmed-path");
  assert.equal(confirmed.supportsJsonc, true);
});

test("WorkBuddy candidate search follows the requested file order without merging or writing any file", async (t) => {
  const f = await fixture(t);
  const files = [path.join(f.home, ".workbuddy", "mcp.json"), path.join(f.home, ".codebuddy", ".mcp.json"),
    path.join(f.home, ".codebuddy", "mcp.json"), path.join(f.home, ".codebuddy.json")];
  const texts = files.map((_file, i) => JSON.stringify({ mcpServers: { [`candidate${i}`]: { command: `tool${i}` } } }));
  for (let i = 0; i < files.length; i++) await f.write(files[i], texts[i]);
  const resolve = createTargetPathResolver(f.options);
  for (let i = 0; i < files.length; i++) {
    const result = await resolve(f.targets.get("workbuddy"));
    assert.equal(result.configPath, files[i]);
    assert.equal(result.configPathSource, "candidate-file");
    assert.equal(result.configPathNeedsConfirmation, true);
    assert.equal(result.supportsJsonc, i > 0);
    assert.deepEqual(result.alternateConfigPaths, files.slice(i + 1));
    assert.deepEqual(Object.keys((await readTargetConfig(result)).servers), [`candidate${i}`]);
    for (let j = i; j < files.length; j++) assert.equal(await readFile(files[j], "utf8"), texts[j]);
    await rm(files[i]);
  }
  assert.equal((await resolve(f.targets.get("workbuddy"))).configPath, files[0]);
});

test("WorkBuddy candidates stay paused through import and sync until the exact file is reviewed, then stay pinned", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.home, ".codebuddy", ".mcp.json");
  const text = '// keep comment\n{"mcpServers":{"native":{"command":"native"}},}\n';
  await f.write(file, text);
  const hub = f.hub({});
  const target = (overview) => overview.targets.find((tg) => tg.id === "workbuddy");
  let wb = target(await hub.buildOverview());
  assert.equal(wb.installed, true);
  assert.equal(wb.requiresPathConfirmation, true);
  assert.equal(wb.bindingsPathChanged, false);
  assert.equal(wb.enabled, false);
  assert.equal(wb.nativeCount, 1);
  await assert.rejects(hub.setTargetEnabled({ targetIds: ["workbuddy"] }), /Confirm/);
  await assert.rejects(hub.setTargetEnabled({ targetId: "workbuddy", enabled: true }), /review/);
  await assert.rejects(hub.setTargetEnabled({ targetId: "workbuddy", enabled: true, configPath: path.join(f.home, "wrong.json") }), /review/);
  const imported = await hub.importFromTarget({ sourceTargetId: "all", selectedNames: ["native"] });
  assert.equal(target(imported.overview).requiresPathConfirmation, true, "global import is not path confirmation");
  assert.ok(imported.overview.servers.every((s) => !s.targets.includes("workbuddy")));
  assert.equal((await hub.applySync({ targetIds: ["workbuddy"] })).updatedCount, 0);
  assert.deepEqual(await hub.handleWatchedTargetChange("workbuddy"), { propagated: 0 });
  const raw = await hub.readTargetRaw({ targetId: "workbuddy" });
  await assert.rejects(hub.saveTargetRaw({ targetId: "workbuddy", rawText: '{"mcpServers":{}}', expectedRevision: raw.configRevision }), /confirm/i);
  assert.equal(await readFile(file, "utf8"), text);
  await hub.setTargetEnabled({ targetId: "codebuddy", enabled: false });
  wb = target(await hub.setTargetEnabled({ targetId: "workbuddy", enabled: true, configPath: file }));
  assert.equal(wb.requiresPathConfirmation, false);
  assert.equal(wb.configPathSource, "confirmed-path");
  assert.equal(wb.enabled, true);
  const higher = path.join(f.home, ".workbuddy", "mcp.json");
  await f.write(higher, '{"mcpServers":{"other":{"command":"other"}}}');
  assert.equal(target(await f.hub({}).buildOverview()).configPath, file, "restart and new higher candidates must not move a confirmed file");
  await rm(file);
  wb = target(await hub.buildOverview());
  assert.equal(wb.configPath, file, "a missing confirmed file must not silently switch to a different candidate");
  assert.equal(wb.configPathSource, "confirmed-path");
});

test("reviewing an unchanged legacy WorkBuddy candidate preserves its existing same-file ownership", async (t) => {
  const f = await fixture(t);
  const file = f.targets.get("workbuddy").configPath;
  const text = '{"mcpServers":{"native":{"command":"native"}}}';
  await f.write(file, text);
  const store = new HubStore(f.dataDir), state = await store.load();
  state.servers.push({ id: "selected", name: "native", enabled: true, transport: { type: "stdio", command: "native" }, targets: ["workbuddy"] });
  state.managedKeysByTarget.workbuddy = ["native"];
  state.managedOwnersByTarget.workbuddy = { native: "selected" };
  await store.save(state);
  const hub = f.hub({});
  let wb = (await hub.buildOverview()).targets.find((tg) => tg.id === "workbuddy");
  assert.equal(wb.requiresPathConfirmation, true);
  assert.equal(wb.bindingsPathChanged, false);
  await hub.setTargetEnabled({ targetId: "workbuddy", enabled: true, configPath: file });
  const after = await store.load();
  assert.deepEqual(after.servers[0].targets, ["workbuddy"]);
  assert.deepEqual(after.managedOwnersByTarget.workbuddy, { native: "selected" });
  assert.equal(after.targetConfigPaths.workbuddy, file);
  assert.equal(await readFile(file, "utf8"), text);
});

test("explicit WorkBuddy directories are not overridden by existing candidates and malformed candidates do not fall through", async (t) => {
  const f = await fixture(t);
  const defaultFile = f.targets.get("workbuddy").configPath;
  await f.write(defaultFile, '{"mcpServers":{}}');
  const root = path.join(f.root, "explicit");
  const result = await createTargetPathResolver({ ...f.options, environment: { WORKBUDDY_CONFIG_DIR: root } })(f.targets.get("workbuddy"));
  assert.equal(result.configPath, path.join(root, "mcp.json"));
  assert.equal(result.configPathNeedsConfirmation, false);
  await rm(defaultFile);
  await mkdir(defaultFile);
  await f.write(path.join(f.home, ".codebuddy", ".mcp.json"), '{"mcpServers":{}}');
  const invalid = await createTargetPathResolver(f.options)(f.targets.get("workbuddy"));
  assert.match(invalid.configPathError, /not a file/);
});

test("path changes pause syncing until explicitly reviewed, detach old ownership, and never migrate files automatically", async (t) => {
  const f = await fixture(t);
  const old = f.targets.get("workbuddy").defaultPath;
  const root = path.join(f.home, ".codebuddy"), current = path.join(root, "mcp.json"), cli = path.join(root, ".mcp.json");
  const oldText = '{"mcpServers":{"playwright-extension":{"command":"playwright"}}}';
  const currentText = '{"settings":{"keep":true},"mcpServers":{"native-only":{"command":"native"}}}';
  const cliText = '{"mcpServers":{"magpie-artifacts":{"command":"magpie"}}}';
  await f.write(old, oldText); await f.write(current, currentText); await f.write(cli, cliText);
  const store = new HubStore(f.dataDir), state = await store.load();
  state.servers.push({ id: "selected", name: "playwright-extension", enabled: true, transport: { type: "stdio", command: "playwright" }, targets: ["workbuddy"] });
  state.managedKeysByTarget.workbuddy = ["playwright-extension"];
  state.managedOwnersByTarget.workbuddy = { "playwright-extension": "selected" };
  await store.save(state);
  const hub = f.hub({ workbuddyConfigDir: root });
  let wb = (await hub.buildOverview()).targets.find((t) => t.id === "workbuddy");
  assert.equal(wb.configPath, current);
  assert.equal(wb.requiresPathConfirmation, true);
  assert.equal(wb.enabled, false);
  await hub.importFromTarget({ sourceTargetId: "all", selectedNames: ["does-not-exist"] });
  assert.deepEqual((await store.load()).servers[0].targets, ["workbuddy"], "an unrelated import must not accept a changed path");
  assert.equal((await hub.buildOverview()).targets.find((t) => t.id === "workbuddy").requiresPathConfirmation, true);
  assert.equal((await hub.applySync({ targetIds: ["workbuddy"] })).updatedCount, 0);
  await assert.rejects(hub.setTargetEnabled({ targetId: "workbuddy", enabled: true }), /review|Review/);
  await hub.setTargetEnabled({ targetId: "workbuddy", enabled: true, configPath: current });
  wb = (await hub.buildOverview()).targets.find((t) => t.id === "workbuddy");
  assert.equal(wb.requiresPathConfirmation, false);
  assert.equal(wb.enabled, true);
  assert.deepEqual((await store.load()).servers[0].targets, []);
  assert.equal(await readFile(current, "utf8"), currentText);
  await hub.setServerTargets({ id: "selected", targets: ["workbuddy"] });
  await hub.applySingleServer({ id: "selected" });
  const written = JSON.parse(await readFile(current, "utf8"));
  assert.ok(written.mcpServers["native-only"]);
  assert.ok(written.mcpServers["playwright-extension"]);
  assert.equal(written.settings.keep, true);
  assert.equal(await readFile(old, "utf8"), oldText);
  assert.equal(await readFile(cli, "utf8"), cliText);
  assert.equal((await store.load()).targetConfigPaths.workbuddy, current);
});

test("two enabled targets sharing a file block sync until one participant is disabled", async (t) => {
  const f = await fixture(t);
  const root = path.join(f.home, ".codebuddy"), file = path.join(root, "mcp.json");
  const original = '{"mcpServers":{"native":{"command":"native"}}}';
  await f.write(file, original);
  const store = new HubStore(f.dataDir), state = await store.load();
  state.targetConfigPaths = { workbuddy: file, codebuddy: file };
  await store.save(state);
  const hub = f.hub({ workbuddyConfigDir: root });
  const saved = await hub.saveServer({ name: "selected", transport: { type: "stdio", command: "selected" }, targets: ["workbuddy"] });
  for (const id of ["workbuddy", "codebuddy"]) assert.match(saved.targets.find((t) => t.id === id).error, /share/);
  await hub.applySync();
  assert.equal(await readFile(file, "utf8"), original);
  await hub.setTargetEnabled({ targetId: "codebuddy", enabled: false });
  const applied = await hub.applySync({ targetIds: ["workbuddy"] });
  assert.equal(applied.errorCount, 0);
  assert.ok(JSON.parse(await readFile(file, "utf8")).mcpServers.selected);
});

test("AI detail keeps one path, folds matching details into an accessible tooltip, and preserves path confirmation", async (t) => {
  installFixtureDom(t);
  const target = { id: "workbuddy", name: "WorkBuddy", installed: true, detected: true, enabled: false,
    configPath: "/custom/mcp.json", configPathSource: "environment", configPathVariable: "WORKBUDDY_CONFIG_DIR",
    configProfile: "workbuddy-desktop", alternateConfigPaths: ["/custom/.mcp.json"],
    requiresPathConfirmation: true, nativeServers: [] };
  const state = { overview: { targets: [target], servers: [] } }, calls = [];
  const ctx = { state, t: createTranslator("zh-CN"), sortedTargets: () => state.overview.targets,
    render() {}, showToast() {}, api: { backend: { invoke: async (method, params) => { calls.push({ method, params }); return state.overview; } } } };
  const tree = renderTargetsTab(ctx);
  assert.match(tree.textContent, /WORKBUDDY_CONFIG_DIR/);
  assert.match(tree.textContent, /不自动合并/);
  assert.doesNotMatch(tree.textContent, /\/custom\/.mcp.json/);
  assert.equal(tree.querySelector('[role="alert"]'), null);
  assert.equal(tree.querySelectorAll('.mh-detail-path').length, 1);
  assert.equal(tree.querySelectorAll('.mh-config-path-section')[0].querySelectorAll('p').length, 0);
  const tooltip = tree.querySelector('[role="tooltip"]');
  const help = tree.querySelector('.mh-path-help-button');
  assert.equal(tooltip.hidden, true);
  assert.equal(help.getAttribute('aria-describedby'), tooltip.getAttribute('id'));
  assert.equal(help.getAttribute('aria-label'), '配置路径匹配规则');
  assert.match(tooltip.textContent, /旧绑定会解除/);
  assert.match(tooltip.textContent, /~\/.workbuddy\/mcp.json → ~\/.codebuddy\/.mcp.json → ~\/.codebuddy\/mcp.json → ~\/.codebuddy.json/);
  assert.doesNotMatch(tree.querySelector('.mh-detail-heading').textContent, /已发现本机程序入口/);
  await tree.querySelector('.mh-path-help').fire('mouseenter');
  assert.equal(tooltip.hidden, false);
  await tree.querySelector('.mh-path-help').fire('mouseleave');
  assert.equal(tooltip.hidden, true);
  await help.fire('focus');
  assert.equal(tooltip.hidden, false);
  let stopped = false;
  await help.fire('keydown', { key: 'Escape', stopPropagation() { stopped = true; } });
  assert.equal(tooltip.hidden, true);
  assert.equal(stopped, true);
  await help.fire('click');
  assert.equal(tooltip.hidden, false);
  await help.fire('blur');
  assert.equal(tooltip.hidden, true);
  assert.notEqual(renderTargetsTab(ctx).querySelector('[role="tooltip"]').getAttribute('id'), tooltip.getAttribute('id'));
  await tree.querySelector('[role="switch"]').fire("click");
  assert.deepEqual(calls, [{ method: "targets/set-enabled", params: { targetId: "workbuddy", enabled: true, configPath: "/custom/mcp.json" } }]);
});

test("candidate UI clearly asks for review without claiming an existing binding changed", async (t) => {
  installFixtureDom(t);
  const target = { id: "workbuddy", name: "WorkBuddy", installed: true, detected: true, enabled: false,
    configPath: "/home/.codebuddy/.mcp.json", configPathSource: "candidate-file", configProfile: "workbuddy-desktop",
    requiresPathConfirmation: true, bindingsPathChanged: false, nativeServers: [] };
  const state = { overview: { targets: [target], servers: [] } }, calls = [];
  const ctx = { state, t: createTranslator("zh-CN"), sortedTargets: () => state.overview.targets,
    render() {}, showToast() {}, api: { backend: { invoke: async (method, params) => { calls.push({ method, params }); return state.overview; } } } };
  const tree = renderTargetsTab(ctx);
  const alert = tree.querySelector('[role="tooltip"]').textContent;
  assert.match(alert, /候选配置文件/);
  assert.match(alert, /尚未确认 WorkBuddy 正在使用/);
  assert.doesNotMatch(alert, /旧绑定会解除/);
  assert.match(tree.textContent, /候选文件（待确认）/);
  assert.equal(tree.querySelector('[role="tooltip"]').hidden, true);
  assert.match(tree.textContent, /参与 MCP 统一管理/);
  await tree.querySelector('[role="switch"]').fire("click");
  assert.deepEqual(calls, [{ method: "targets/set-enabled", params: { targetId: "workbuddy", enabled: true, configPath: target.configPath } }]);
  ctx.t = createTranslator("en");
  assert.match(renderTargetsTab(ctx).querySelector('[role="tooltip"]').textContent, /Verify the path in WorkBuddy/);
});

test("management toggle stays on for detected clients pending path review and can be explicitly turned off", async (t) => {
  installFixtureDom(t);
  const target = { id: "workbuddy", name: "WorkBuddy", installed: true, detected: true,
    managementEnabled: true, enabled: false, requiresPathConfirmation: true,
    configPath: "/custom/mcp.json", configProfile: "workbuddy-desktop", configPathSource: "candidate-file", nativeServers: [] };
  const state = { overview: { targets: [target], servers: [{ id: "tool", name: "tool", transport: { type: "stdio", command: "tool" }, targets: [] }] } };
  const calls = [];
  const ctx = { state, t: createTranslator("zh-CN"), sortedTargets: () => state.overview.targets,
    render() {}, showToast() {}, api: { backend: { invoke: async (method, params) => { calls.push({ method, params }); return state.overview; } } } };
  const tree = renderTargetsTab(ctx);
  const switches = tree.querySelectorAll('[role="switch"]');
  assert.equal(switches[0].getAttribute("aria-checked"), "true");
  assert.equal(switches[1].disabled, true, "pending path review must still block individual MCP writes");
  assert.match(switches[1].getAttribute("title"), /配置路径待确认/);
  assert.match(tree.querySelector('[role="tooltip"]').textContent, /修改路径/);
  await switches[0].fire("click");
  assert.deepEqual(calls, [{ method: "targets/set-enabled", params: { targetId: "workbuddy", enabled: false } }]);
});

test("compact AI cards retain full-name access, separate readonly cards, and have a meaningful empty state", async (t) => {
  installFixtureDom(t);
  const longName = "playwright-extension-with-a-distinct-account-configuration";
  const target = { id: "vscode", name: "VS Code", installed: true, detected: true, managementEnabled: true,
    enabled: true, configPath: "/config.json", nativeServers: [{ name: "native-only", transport: { type: "stdio" } }] };
  const state = { overview: { targets: [target], servers: [{ id: "tool", name: longName, transport: { type: "stdio", command: "tool" }, targets: [] }] } };
  const ctx = { state, t: createTranslator("zh-CN"), sortedTargets: () => state.overview.targets,
    render() {}, showToast() {}, api: { backend: { invoke: async () => state.overview } } };
  const tree = renderTargetsTab(ctx), cards = tree.querySelectorAll('.mh-target-mcp-card');
  assert.equal(cards[0].querySelector('.mh-target-mcp-name').textContent, longName);
  assert.equal(cards[0].getAttribute('title'), longName);
  assert.equal(cards[0].classList.contains('is-interactive'), true);
  assert.equal(cards[1].classList.contains('is-readonly'), true);
  assert.equal(cards[1].querySelector('[role="switch"]').disabled, true);
  assert.equal(tree.querySelector('.mh-target-mcp-head').querySelector('.mh-tag').textContent, '2 项');
  state.overview.servers = []; target.nativeServers = [];
  assert.match(renderTargetsTab(ctx).querySelector('.mh-target-mcp-empty').textContent, /暂无可管理的 MCP/);
  ctx.t = createTranslator('en');
  assert.equal(renderTargetsTab(ctx).querySelector('.mh-target-mcp-empty').textContent, 'No MCPs to manage yet');
  const css = await readFile(new URL('../page/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.mh-targets-layout\s*\{[^}]*display:grid;[^}]*grid-template-columns:256px minmax\(0,1fr\)/, 'AI targets should use a Master-Detail layout with left client sidebar and right workspace');
  assert.match(css, /\.mh-clients-strip\s*\{[^}]*flex-direction:column/, 'desktop client sidebar should list clients vertically');
  assert.match(css, /@container mh-shell \(max-width:760px\)/, 'narrow embedded panels should collapse Master-Detail sidebar above the detail panel');
  const chips = css.match(/\.mh-target-chips\s*\{([^}]+)\}/)[1];
  assert.match(chips, /display:grid;[^}]*grid-template-columns:repeat\(auto-fill,minmax\(245px,1fr\)\)/, 'MCP items should align in a responsive multi-column grid wide enough for long service names');
  assert.doesNotMatch(chips, /max-height|overflow-y:auto/, 'MCP chips must not create a nested scroll area');
  assert.match(css, /@container mh-targets \(max-width:520px\)/);
  assert.match(css, /\.mh-target-mcp-name\s*\{[^}]*text-overflow:ellipsis;[^}]*white-space:nowrap/);
  const cardCss = css.match(/\.mh-target-mcp-card\s*\{([^}]+)\}/)[1];
  assert.match(cardCss, /min-height:38px/, 'desktop MCP cards should stay compact around 36-40px');
  assert.match(cardCss, /width:100%/, 'MCP cards should fill their responsive grid column cleanly');
  assert.match(cardCss, /max-width:100%/, 'MCP cards should never overflow their column');
  assert.match(css, /\.mh-target-mcp-card\.is-on\s*\{[^}]*background:var\(--mh-primary-soft\)/, 'enabled MCP cards should show a subtle primary tint alongside the toggle switch');
  const manageCss = css.match(/\.mh-detail-manage-control\s*\{([^}]+)\}/)[1];
  assert.match(manageCss, /border:0;[^}]*background:transparent/, 'management toggle row must not render a button-like outer box');
  assert.match(css.match(/\.mh-path-edit-trigger\s*\{([^}]+)\}/)[1], /border:1px solid var\(--mh-border-strong\);[^}]*color:var\(--mh-text-secondary\)/);
  assert.match(css.match(/\.mh-target-raw-copy\s*\{([^}]+)\}/)[1], /color:var\(--mh-text-secondary\)/);
  assert.match(css, /\.mh-path-edit-trigger:hover,\.mh-path-edit-trigger:focus-visible\s*\{[^}]*color:var\(--mh-text\)/);
  assert.match(css, /\.mh-target-raw-copy:hover,\.mh-target-raw-copy:focus-visible\s*\{[^}]*color:var\(--mh-primary\)/);
  assert.match(css.match(/\.mh-clients-list \.mh-panel-head \.mh-btn\s*\{([^}]+)\}/)[1], /background:var\(--mh-surface\);[^}]*border-color:var\(--mh-border-strong\);[^}]*color:var\(--mh-text-secondary\)/);
  assert.match(css.match(/\.mh-client-select\.is-selected\s*\{([^}]+)\}/)[1], /background:var\(--mh-primary-soft\);[^}]*border-color:var\(--mh-primary-border\)/);
  assert.doesNotMatch(css.match(/\.mh-target-mcp-meta\s*\{([^}]+)\}/)[1], /flex-direction:column/);
});

test("runtime detection rejects arbitrary endpoints and stale markers without issuing commands", async (t) => {
  assert.equal(await isWorkBuddyRuntimeActive(7, { epochAddress: "http://example.com" }, "win32"), false);
  assert.equal(await isWorkBuddyRuntimeActive(7, { epochAddress: "\\\\.\\pipe\\OtherProduct_7" }, "win32"), false);
  if (process.platform !== "win32") return;
  const address = `\\\\.\\pipe\\WorkBuddy_SandboxCenter_test${Date.now()}_${process.pid}`;
  let received = 0;
  const server = createServer((socket) => { socket.on("data", (data) => { received += data.length; }); socket.on("error", () => {}); });
  await new Promise((resolve) => server.listen(address, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.equal(await isWorkBuddyRuntimeActive(process.pid, { epochAddress: address }, "win32"), true);
  assert.equal(received, 0);
});
