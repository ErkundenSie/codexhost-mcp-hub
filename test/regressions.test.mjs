import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHubController } from "../backend/index.mjs";
import { applyTargetMutations, getBuiltinTargets, parseJsonc, parseTargetConfigText, readTargetConfig } from "../backend/adapters.mjs";
import { parseDshCordisMcpServers, updateDshCordisYaml } from "../backend/dsh-yaml.mjs";
import { parseHermesMcpServers, updateHermesYaml } from "../backend/hermes-yaml.mjs";
import { HubStore } from "../backend/store.mjs";
import { McpFileWatcher } from "../backend/watcher.mjs";
import { parseCodexMcpServers } from "../backend/toml.mjs";
import { cleanStringMap, resolveTransportForTarget, transportSignature } from "../shared/models.mjs";
import { createTranslator } from "../shared/i18n.mjs";
import { acceptOverview, parseKvLines } from "../page/dom.mjs";
import { mount } from "../page/index.mjs";
import { renderTargetsTab } from "../page/tabs/targets.mjs";
import { renderServersTab } from "../page/tabs/servers.mjs";
import { FixtureElement, installFixtureDom } from "./dom-fixture.mjs";
import { diffConfigServers, planConfigEditTarget } from "../backend/config-edit.mjs";
import { OAuthManager } from "../backend/oauth.mjs";
import { probeMcpServer } from "../backend/probe.mjs";
import { renderModal } from "../page/modals.mjs";
import http from "node:http";
import { spawnSync } from "node:child_process";

test("JSONC block comments separate tokens rather than joining invalid values", () => {
  for (const value of ['1/* comment */2', 'tr/**/ue', '-/**/1', '1e/**/2']) {
    assert.throws(() => parseJsonc(`{"value":${value}}`), SyntaxError, value);
  }
  assert.deepEqual(parseJsonc('{"value"/* key */:/* value */12,/* trailing */}'), { value: 12 });
  assert.deepEqual(parseJsonc('{"url":"https://example.com/*literal*/"}'), { url: "https://example.com/*literal*/" });
});

test("config edit treats prototype-named MCP additions and removals as own entries", () => {
  const target = { id: "test", name: "test", format: "mcp-json", configPath: "/fixture.json" };
  const server = { enabled: true, transport: { type: "stdio", command: "node", args: [] } };
  for (const name of ["constructor", "toString", "__proto__"]) {
    const entries = Object.fromEntries([[name, server]]);
    const [added] = diffConfigServers({}, entries);
    assert.equal(added.action, "add", name);
    assert.equal(added.before, null);
    const [removed] = diffConfigServers(entries, {});
    assert.equal(removed.action, "remove", name);
    assert.equal(removed.after, null);
    const plan = planConfigEditTarget([{ ...added, name }], target,
      { exists: true, rawText: "{}", servers: {} }, () => null, os.homedir());
    assert.equal(Object.hasOwn(plan.upserts, name), true, name);
    assert.equal(plan.skippedCount, 0);
  }
});

test("OAuth auto refresh survives token load errors and retries without unhandled rejections", () => {
  const moduleUrl = new URL("../backend/oauth.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { OAuthManager } from ${JSON.stringify(moduleUrl)};
    const manager = new OAuthManager({ dataDir: '.' });
    let calls = 0;
    manager.refreshDueTokens = async () => { if (++calls === 1) throw new Error('disk unavailable'); return []; };
    manager.startAutoRefresh({ intervalMs: 10 });
    await new Promise(resolve => setTimeout(resolve, 80));
    manager.dispose();
    assert.ok(calls >= 2);
    assert.equal(manager._autoRefreshRunning, false);
  `], { encoding: "utf8", timeout: 5000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
});

const recordNames = ["constructor", "toString", "__proto__"];

test("Native format round-trips retain MCP names that overlap Object prototype keys", async t => {
  const { targets } = await fixture(t);
  const upserts = Object.fromEntries(recordNames.map(name => [name, { name, enabled: true,
    transport: { type: "stdio", command: "node", args: ["fixture.mjs"], env: JSON.parse('{"__proto__":"fixture-value","toString":"retained"}') } }]));
  for (const id of ["pi", "codex", "hermes", "deepseek-web", "zcode", "vscode", "opencode"]) {
    const target = targets.get(id);
    await applyTargetMutations(target, upserts, []);
    const parsed = await readTargetConfig(target);
    assert.equal(parsed.error, null, id);
    assert.deepEqual(Object.keys(parsed.servers).sort(), [...recordNames].sort(), id);
    for (const name of recordNames) {
      assert.equal(parsed.servers[name].transport.command, "node", `${id}/${name}`);
      assert.equal(Object.hasOwn(parsed.servers[name].transport.env, "__proto__"), true, `${id}/${name}/env`);
      assert.equal(parsed.servers[name].transport.env.__proto__, "fixture-value");
    }
  }
});

test("TOML dictionaries never assign MCP fields to global prototypes", () => {
  const before = Object.getOwnPropertyDescriptor(Object.prototype, "fixtureMarker");
  const commandBefore = Object.getOwnPropertyDescriptor(Object.prototype, "command");
  try {
    parseCodexMcpServers('[mcp_servers.__proto__]\nfixtureMarker = "fixture-only"\ncommand = "node"\n', { strict: true });
    assert.deepEqual(Object.getOwnPropertyDescriptor(Object.prototype, "fixtureMarker"), before);
  } finally {
    if (before) Object.defineProperty(Object.prototype, "fixtureMarker", before);
    else delete Object.prototype.fixtureMarker;
    // The original parser may also have assigned this field before the assertion.
    if (commandBefore) Object.defineProperty(Object.prototype, "command", commandBefore);
    else delete Object.prototype.command;
  }
});

test("Environment dictionaries and fingerprints preserve special own keys without aliasing accounts", () => {
  const env = JSON.parse('{"__proto__":"${userHome}/fixture","constructor":"value"}');
  assert.equal(cleanStringMap(env).__proto__, "${userHome}/fixture");
  assert.equal(parseKvLines("__proto__=fixture\nconstructor=value", "=").__proto__, "fixture");
  const a = { type: "stdio", command: "node", env };
  const b = { ...a, env: { ...env, ["__proto__"]: "other" } };
  assert.notEqual(transportSignature(a), transportSignature(b));
  assert.equal(resolveTransportForTarget(a, { format: "standard-json" }, "/fixture/home").env.__proto__, "/fixture/home/fixture");
  assert.equal(Object.getPrototypeOf(cleanStringMap(env)), Object.prototype);
});

test("Project export and managed ownership support prototype-key MCP names", async t => {
  const { hub, home, store, targets } = await fixture(t);
  await hub.setTargetEnabled({ targetId: "pi", enabled: true });
  for (const name of recordNames) {
    const overview = await hub.saveServer({ name, enabled: true, transport: { command: "node" }, targets: ["pi"] });
    const server = overview.servers.find(s => s.name === name);
    const applied = await hub.applySingleServer({ id: server.id, targetIds: ["pi"] });
    assert.equal(applied.errorCount, 0, name);
  }
  const state = await store.load();
  for (const name of recordNames) assert.equal(typeof state.managedOwnersByTarget.pi[name], "string", name);
  assert.deepEqual(Object.keys((await readTargetConfig(targets.get("pi"))).servers).sort(), [...recordNames].sort());
  const projectDir = path.join(home, "project-export");
  const exported = await hub.syncProject({ projectDir, formatIds: ["project-mcp-json", "project-codex"] });
  assert.ok(exported.results.every(r => r.status === "updated"));
  const json = JSON.parse(await readFile(path.join(projectDir, ".mcp.json"), "utf8"));
  assert.deepEqual(Object.keys(json.mcpServers).sort(), [...recordNames].sort());
  const toml = parseCodexMcpServers(await readFile(path.join(projectDir, ".codex", "config.toml"), "utf8"));
  assert.deepEqual(Object.keys(toml).sort(), [...recordNames].sort());
});

test("Restoring a backup first preserves the current file and supports undo without changing other paths", async t => {
  const { hub, store, targets } = await fixture(t);
  const target = targets.get("pi"), original = accountConfig("before"), current = accountConfig("current");
  await writeConfig(target.configPath, original);
  const backup = await store.createBackup({ targetId: target.id, targetName: "Pi", configPath: target.configPath, content: original });
  await writeFile(target.configPath, current);
  await hub.restoreBackup({ backupId: backup.id });
  assert.equal(await readFile(target.configPath, "utf8"), original);
  const after = (await hub.listBackups()).backups;
  const undo = after.find(b => b.id !== backup.id);
  assert.ok(undo, "the version being overwritten must be backed up before restoration");
  assert.equal(await readFile(path.join(store.backupsDir, undo.payloadFile), "utf8"), current);
  await hub.restoreBackup({ backupId: undo.id });
  assert.equal(await readFile(target.configPath, "utf8"), current);
});

test("Restore aborts without overwriting if the safety backup fails", async t => {
  const { hub, store, targets } = await fixture(t);
  const target = targets.get("pi"), original = accountConfig("before"), current = accountConfig("current");
  await writeConfig(target.configPath, current);
  const backup = await store.createBackup({ targetId: target.id, targetName: "Pi", configPath: target.configPath, content: original });
  t.mock.method(HubStore.prototype, "createBackup", async () => { throw new Error("fixture backup failure"); });
  await assert.rejects(hub.restoreBackup({ backupId: backup.id }), /fixture backup failure/);
  assert.equal(await readFile(target.configPath, "utf8"), current);
});

test("Confirmed raw config edits preserve prototype-key MCP names across targets", async t => {
  const { hub, targets } = await fixture(t);
  const source = targets.get("pi"), dest = targets.get("claude-code");
  const original = JSON.stringify({ mcpServers: Object.fromEntries(recordNames.map(name => [name, { command: "node" }])) });
  for (const target of [source, dest]) {
    await writeConfig(target.configPath, original);
    await hub.setTargetEnabled({ targetId: target.id, enabled: true });
  }
  await hub.importFromTarget({ sourceTargetId: source.id });
  const raw = await hub.readTargetRaw({ targetId: source.id });
  const draft = JSON.parse(original);
  draft.mcpServers.__proto__.command = "updated-fixture";
  const saved = await hub.saveTargetRaw({ targetId: source.id, rawText: JSON.stringify(draft), expectedRevision: raw.configRevision });
  assert.ok(saved.syncToken);
  const result = await hub.syncTargetRaw({ syncToken: saved.syncToken, targetIds: [dest.id] });
  assert.equal(result.errorCount, 0);
  assert.equal(JSON.parse(await readFile(dest.configPath, "utf8")).mcpServers.__proto__.command, "updated-fixture");
});

async function fixture(t, { autoSync = false, detectInstallation = async () => ({ installed: false }) } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-regressions-"));
  const home = path.join(root, "home");
  await mkdir(home);
  const dataDir = path.join(root, "data");
  const hub = createHubController({ home, dataDir, platform: "win32", environment: {},
    watchDebounceMs: 60_000,
    detectInstallation,
    readSettings: async () => ({ enableAutoSync: typeof autoSync === "function" ? autoSync() : autoSync, enableBuiltinOAuth: false }),
  });
  t.after(async () => {
    hub.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { hub, home, store: new HubStore(dataDir),
    targets: new Map(getBuiltinTargets(home, "win32").map(tg => [tg.id, { ...tg, configPath: tg.defaultPath }])) };
}

async function writeConfig(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
}

const accountConfig = account => JSON.stringify({ mcpServers: { shared: {
  url: "https://fixture.example/mcp", headers: { Authorization: `Bearer fixture-${account}` },
} } });

for (const action of ["add", "update"]) {
  test(`Auto-Sync ${action} isolates an unimported same-name account instead of reusing another account`, async t => {
    const { hub, targets } = await fixture(t, { autoSync: true });
    const a = targets.get("claude-code"), b = targets.get("pi");
    await writeConfig(a.configPath, accountConfig("A"));
    await writeConfig(b.configPath, action === "add" ? '{"mcpServers":{}}' : accountConfig("B"));
    await hub.importFromTarget({ sourceTargetId: a.id });
    await hub.setAutoSyncConfig({ enabled: true, targetIds: [a.id, b.id], updateScope: "existing-only" });
    const originalA = await readFile(a.configPath, "utf8");
    await writeFile(b.configPath, accountConfig("B2"));
    const result = await hub.handleWatchedTargetChange(b.id);
    assert.equal(result.propagated, 0);
    assert.equal(await readFile(a.configPath, "utf8"), originalA);
    const overview = await hub.buildOverview();
    const variants = overview.servers.filter(s => s.name === "shared");
    assert.equal(variants.length, 2);
    const old = variants.find(s => s.transport.headers.Authorization === "Bearer fixture-A");
    const next = variants.find(s => s.transport.headers.Authorization === "Bearer fixture-B2");
    assert.deepEqual(old.targets, [a.id]);
    assert.deepEqual(next.targets, [b.id]);
    assert.ok(old.alias && next.alias && old.alias !== next.alias, "isolated accounts have distinct labels");
    assert.equal(old.targetStatuses[a.id], "synced");
  });
}

test("Auto-Sync reuses an identical newly discovered configuration, not a duplicate variant", async t => {
  const { hub, targets } = await fixture(t, { autoSync: true });
  const a = targets.get("claude-code"), b = targets.get("pi");
  await writeConfig(a.configPath, accountConfig("A"));
  await writeConfig(b.configPath, '{"mcpServers":{}}');
  await hub.importFromTarget({ sourceTargetId: a.id });
  await hub.setAutoSyncConfig({ enabled: true, targetIds: [a.id, b.id] });
  await writeFile(b.configPath, accountConfig("A"));
  await hub.handleWatchedTargetChange(b.id);
  const overview = await hub.buildOverview();
  assert.equal(overview.servers.length, 1);
  assert.deepEqual(overview.servers[0].targets.sort(), [a.id, b.id].sort());
});

for (const action of ["update", "remove"]) {
  test(`Auto-Sync ${action} preserves a different unclaimed destination account`, async t => {
    const { hub, targets } = await fixture(t, { autoSync: true });
    const a = targets.get("claude-code"), b = targets.get("pi");
    await writeConfig(a.configPath, accountConfig("A"));
    await writeConfig(b.configPath, accountConfig("B"));
    await hub.importFromTarget({ sourceTargetId: a.id });
    await hub.setAutoSyncConfig({ enabled: true, targetIds: [a.id, b.id], syncRemovals: true });
    const originalB = await readFile(b.configPath, "utf8");
    await writeFile(a.configPath, action === "remove" ? '{"mcpServers":{}}' : accountConfig("A2"));
    const result = await hub.handleWatchedTargetChange(a.id);
    assert.equal(result.propagated, 0);
    assert.equal(await readFile(b.configPath, "utf8"), originalB);
  });
}

test("Custom target path edits switch reads and writes, detach old ownership, and retain both files", async t => {
  const { hub, home, store } = await fixture(t);
  const oldPath = path.join(home, "old.json"), newPath = path.join(home, "new.json");
  await writeConfig(oldPath, accountConfig("A"));
  await writeConfig(newPath, accountConfig("B"));
  const added = await hub.addCustomTarget({ name: "fixture", configPath: oldPath });
  const id = added.targets.find(tg => tg.custom).id;
  await hub.importFromTarget({ sourceTargetId: id });
  const oldText = await readFile(oldPath, "utf8"), newText = await readFile(newPath, "utf8");
  const changed = await hub.setTargetPath({ targetId: id, configPath: newPath });
  assert.equal(changed.targets.find(tg => tg.id === id).configPath, newPath);
  assert.equal((await hub.readTargetRaw({ targetId: id })).rawText, newText);
  assert.equal(await readFile(oldPath, "utf8"), oldText);
  assert.equal(await readFile(newPath, "utf8"), newText);
  const state = await store.load();
  assert.equal(state.managedOwnersByTarget[id], undefined);
  assert.equal(state.managedKeysByTarget[id], undefined);
  assert.ok(state.servers.every(s => !s.targets.includes(id)));
  assert.equal((await hub.buildOverview()).targets.find(tg => tg.id === id).configPath, newPath);
  const raw = await hub.readTargetRaw({ targetId: id });
  await hub.saveTargetRaw({ targetId: id, rawText: accountConfig("B2"), expectedRevision: raw.configRevision });
  assert.equal(await readFile(newPath, "utf8"), accountConfig("B2"));
  assert.equal(await readFile(oldPath, "utf8"), oldText);
  await assert.rejects(hub.setTargetPath({ targetId: id, configPath: "relative.json" }), /absolute/);
  await assert.rejects(hub.addCustomTarget({ name: "relative", configPath: "relative.json" }), /absolute/);
});

test("TOML rejects invalid basic-string escapes before saving and accepts Unicode and multiline continuations", async t => {
  const { hub, targets } = await fixture(t);
  const codex = targets.get("codex");
  const original = '[mcp_servers.demo]\ncommand = "node"\n';
  await writeConfig(codex.configPath, original);
  const raw = await hub.readTargetRaw({ targetId: codex.id });
  const badValues = ['"\\q"', '"\\uZZZZ"', '"\\uD800"', '"\\U00110000"', '"""bad\\q"""'];
  for (const value of badValues) {
    const draft = `model = ${value}\n${original}`;
    assert.ok(parseTargetConfigText(codex, draft, { strict: true }).error, value);
    await assert.rejects(hub.saveTargetRaw({ targetId: codex.id, rawText: draft, expectedRevision: raw.configRevision }), { code: "CONFIG_INVALID" });
    assert.equal(await readFile(codex.configPath, "utf8"), original);
  }
  assert.equal((await hub.listBackups()).backups.length, 0, "invalid drafts never create backups or write files");
  const valid = '[mcp_servers."\\u0064emo"]\ncommand = "node"\nargs = ["\\U0001F680", "\\u4e2d", "\\b\\f", "C:\\\\tools\\\\run.mjs"]\n' +
    'cwd = """\nhello\\  \n  \n  world"""\n';
  const parsed = parseCodexMcpServers(valid, { strict: true });
  assert.deepEqual(parsed.demo.transport.args, ["🚀", "中", "\b\f", "C:\\tools\\run.mjs"]);
  assert.equal(parsed.demo.transport.cwd, "helloworld");
  assert.equal(parseTargetConfigText(codex, '[mcp_servers."bad\\q"]\ncommand="node"', { strict: true }).error !== null, true);
});

test("Every persisted Hub edit advances revision; a rejected save does not", async t => {
  const { hub, home } = await fixture(t);
  let revision = (await hub.getRevision()).revision;
  async function changed(action) {
    const result = await action();
    const next = (await hub.getRevision()).revision;
    assert.ok(next > revision, `expected revision > ${revision}, got ${next}`);
    revision = next;
    return result;
  }
  const added = await changed(() => hub.saveServer({ name: "demo", transport: { command: "node" }, targets: [] }));
  const id = added.servers.find(s => s.name === "demo").id;
  await changed(() => hub.toggleServer({ id, enabled: false }));
  await changed(() => hub.setServerTargets({ id, targets: ["pi"] }));
  await changed(() => hub.deleteServer({ id }));
  const custom = await changed(() => hub.addCustomTarget({ name: "revision", configPath: path.join(home, "a.json") }));
  const targetId = custom.targets.find(tg => tg.custom).id;
  await changed(() => hub.setTargetPath({ targetId, configPath: path.join(home, "b.json") }));
  await changed(() => hub.removeCustomTarget({ targetId }));
  const save = HubStore.prototype.save;
  HubStore.prototype.save = async () => { throw new Error("fixture save failed"); };
  try {
    await assert.rejects(hub.saveServer({ name: "failed", transport: { command: "node" } }), /fixture save failed/);
    assert.equal((await hub.getRevision()).revision, revision);
  } finally { HubStore.prototype.save = save; }
});

test("Relative sync time updates without a new revision, backend overview fetch, or page replacement", async t => {
  installFixtureDom(t);
  const originalNow = Date.now, originalInterval = globalThis.setInterval, originalClear = globalThis.clearInterval;
  let now = Date.parse("2026-12-14T00:00:00Z");
  const timers = new Map();
  let timerId = 0;
  Date.now = () => now;
  globalThis.setInterval = (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; };
  globalThis.clearInterval = id => timers.delete(id);
  const root = new FixtureElement("root"), abort = new AbortController();
  let unmount, overviewReads = 0;
  const overview = { revision: 1, servers: [], targets: [], features: { autoSyncEnabled: true, oauthEnabled: false },
    autoSync: { enabled: true, targetIds: [] }, summary: { lastSyncedAt: new Date(now).toISOString() } };
  try {
    unmount = await mount(root, { locale: "zh-CN", signal: abort.signal,
      onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
      backend: { invoke: async method => {
        if (method === "overview") { overviewReads++; return overview; }
        if (method === "overview/revision") return { revision: overview.revision };
        if (method === "backups/list") return { backups: [] };
        throw new Error(`Unexpected method: ${method}`);
      } },
    });
    const time = root.querySelector(".mh-nav-sync").querySelector("time");
    const search = root.querySelector("input");
    assert.equal(time.textContent, "刚刚同步");
    now += 2 * 60_000;
    for (const timer of [...timers.values()]) await timer.fn();
    assert.equal(time.textContent, "2 分钟前同步");
    assert.equal(root.querySelector(".mh-nav-sync").querySelector("time"), time);
    assert.equal(root.querySelector("input"), search);
    assert.equal(overviewReads, 1);
    abort.abort();
    assert.equal(timers.size, 0, "abort clears every interval");
    unmount();
    assert.equal(timers.size, 0, "unmount remains idempotent");
  } finally {
    abort.abort(); unmount?.();
    Date.now = originalNow;
    globalThis.setInterval = originalInterval;
    globalThis.clearInterval = originalClear;
  }
});

test("DSH and Hermes YAML parsers handle multiline double-quoted escaped line breaks, backslash parity, and continuation comments", () => {
  const cordisYaml = [
    "- id: mcp-manager",
    '  name: "@deepseek-ai/dsh-mcp-manager"',
    "  config:",
    "    servers:",
    "      figma-console:",
    "        transport: stdio",
    '        command: "D:\\\\NVM\\\\.nodejs\\\\node.exe"',
    "        args:",
    '          - "C:\\\\Users\\\\Demo\\\\.codex\\\\mcp-servers\\\\figma-console\\\\node_modul\\',
    '            es\\\\figma-console-mcp\\\\dist\\\\local.js" # trailing comment',
    '          - "C:\\\\dir\\\\',
    '            after-even-backslash"',
    '          - "C:\\\\dir\\\\\\',
    '            after-odd-backslash"',
    '          - "https://example.com/\\',
    '            path #not-a-comment" # real comment',
    "        env:",
    '          MULTILINE: "line1',
    "",
    '            line2"',
    "        enabled: true",
    "      notion:",
    "        transport: streamable-http",
    '        url: "https://mcp.notion.com/mcp"',
    "        headers:",
    '          Authorization: "bearer',
    '            abc-123:def_456:MaUwhwwyDD9oq\\',
    '            F6vy6oMz-zFQ5qhlHQI"',
    "        enabled: true",
    "      cua-driver:",
    "        transport: stdio",
    '        command: "C:\\\\Users\\\\Demo\\\\AppData\\\\Local\\\\Programs\\\\Cua\\\\cua-driver\\\\bin\\\\c\\',
    '          ua-driver.exe"',
    "        args:",
    "          - mcp",
    "        enabled: true",
    "",
  ].join("\n");

  const parsed = parseDshCordisMcpServers(cordisYaml, { strict: true });
  assert.deepEqual(parsed["figma-console"].transport.args, [
    "C:\\Users\\Demo\\.codex\\mcp-servers\\figma-console\\node_modules\\figma-console-mcp\\dist\\local.js",
    "C:\\dir\\ after-even-backslash",
    "C:\\dir\\after-odd-backslash",
    "https://example.com/path #not-a-comment",
  ]);
  assert.equal(parsed["figma-console"].transport.env.MULTILINE, "line1\nline2");
  assert.equal(parsed.notion.transport.headers.Authorization, "bearer abc-123:def_456:MaUwhwwyDD9oqF6vy6oMz-zFQ5qhlHQI");
  assert.equal(parsed["cua-driver"].transport.command, "C:\\Users\\Demo\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe");

  const hermesYaml = [
    "mcp_servers:",
    "  longpath:",
    '    command: "C:\\\\Tools\\\\very_long_dir\\\\bin\\\\my_\\',
    '      server.exe"',
    "    args:",
    '      - "--flag"',
    "",
  ].join("\n");
  const hermesParsed = parseHermesMcpServers(hermesYaml, { strict: true });
  assert.equal(hermesParsed.longpath.transport.command, "C:\\Tools\\very_long_dir\\bin\\my_server.exe");
});

test("DSH default toolLoading: on-demand toggle defaults ON, persists per target, and respects explicit per-server values", async t => {
  const { hub, store, targets } = await fixture(t);
  const desktop = targets.get("deepseek-desktop");
  const web = targets.get("deepseek-web");

  // Pre-seed desktop with one explicit `toolLoading: eager` server
  await writeConfig(
    desktop.configPath,
    [
      "- id: mcp-manager",
      '  name: "@deepseek-ai/dsh-mcp-manager"',
      "  config:",
      "    servers:",
      "      pinned-eager:",
      "        transport: stdio",
      '        command: "node"',
      "        enabled: true",
      "        toolLoading: eager",
      "",
    ].join("\n"),
  );
  await writeConfig(web.configPath, "[]\n");

  const initial = await hub.buildOverview();
  assert.equal(initial.targets.find(tg => tg.id === "deepseek-desktop").dshToolLoadingOnDemand, true);
  assert.equal(initial.targets.find(tg => tg.id === "deepseek-web").dshToolLoadingOnDemand, true);
  assert.equal(initial.targets.find(tg => tg.id === "codex").dshToolLoadingOnDemand, undefined);

  // Sync new server & update existing eager server -> new gets on-demand, existing keeps eager
  const savedNew = await hub.saveServer({
    name: "lazy-demo",
    transport: { type: "http", url: "https://mcp.example.com/mcp" },
    targets: ["deepseek-desktop", "deepseek-web"],
  });
  const newId = savedNew.servers.find(s => s.name === "lazy-demo").id;
  await hub.applySingleServer({ id: newId, targetIds: ["deepseek-desktop", "deepseek-web"] });

  const desktopText1 = await readFile(desktop.configPath, "utf8");
  const webText1 = await readFile(web.configPath, "utf8");
  assert.match(desktopText1, /lazy-demo:[\s\S]*?toolLoading: on-demand/);
  assert.match(desktopText1, /pinned-eager:[\s\S]*?toolLoading: eager/);
  assert.match(webText1, /lazy-demo:[\s\S]*?toolLoading: on-demand/);

  // Updating pinned-eager must preserve its explicit `toolLoading: eager`
  const updatedExplicit = updateDshCordisYaml(
    desktopText1,
    { "pinned-eager": { name: "pinned-eager", enabled: true, transport: { type: "stdio", command: "node", args: ["--v2"] } } },
    [],
    { defaultToolLoading: "on-demand" },
  );
  assert.match(updatedExplicit, /pinned-eager:[\s\S]*?toolLoading: eager/);

  // Turn OFF default on-demand for deepseek-web only
  const revBefore = (await hub.getRevision()).revision;
  const afterToggle = await hub.setTargetToolLoading({ targetId: "deepseek-web", onDemand: false });
  assert.equal(afterToggle.targets.find(tg => tg.id === "deepseek-web").dshToolLoadingOnDemand, false);
  assert.equal(afterToggle.targets.find(tg => tg.id === "deepseek-desktop").dshToolLoadingOnDemand, true);
  assert.ok((await hub.getRevision()).revision > revBefore);
  assert.equal((await store.load()).targetToolLoadingOnDemand["deepseek-web"], false);

  const savedEager = await hub.saveServer({
    name: "no-lazy-demo",
    transport: { type: "http", url: "https://mcp2.example.com/mcp" },
    targets: ["deepseek-web"],
  });
  const eagerId = savedEager.servers.find(s => s.name === "no-lazy-demo").id;
  await hub.applySingleServer({ id: eagerId, targetIds: ["deepseek-web"] });
  const webText2 = await readFile(web.configPath, "utf8");
  const noLazyBlock = webText2.slice(webText2.indexOf("no-lazy-demo:"));
  assert.equal(noLazyBlock.includes("toolLoading"), false);

  // Reject non-DSH targets
  await assert.rejects(hub.setTargetToolLoading({ targetId: "codex", onDemand: true }), /DeepSeek Harness/);
});

test("AI Targets tab shows DSH lazy-loading switch only for DeepSeek targets and dispatches targets/set-tool-loading", async t => {
  installFixtureDom(t);
  const translator = createTranslator("zh-CN");
  const calls = [];
  const dshTarget = {
    id: "deepseek-desktop",
    name: "DeepSeek Desktop",
    format: "dsh-cordis-yaml",
    configPath: "/home/demo/.dsh/profiles/desktop/cordis.patch.yml",
    installed: true,
    detected: true,
    enabled: true,
    managementEnabled: true,
    dshToolLoadingOnDemand: true,
    nativeCount: 0,
    nativeServers: [],
  };
  const codexTarget = {
    id: "codex",
    name: "Codex",
    format: "codex-toml",
    configPath: "/home/demo/.codex/config.toml",
    installed: true,
    detected: true,
    enabled: true,
    managementEnabled: true,
    nativeCount: 0,
    nativeServers: [],
  };
  const baseCtx = (selectedTargetId) => ({
    state: {
      selectedTargetId,
      overview: { servers: [], targets: [dshTarget, codexTarget] },
      applyingServerIds: new Set(),
    },
    api: {
      backend: {
        invoke: async (method, params) => {
          calls.push({ method, params });
          return { servers: [], targets: [{ ...dshTarget, dshToolLoadingOnDemand: params.onDemand }, codexTarget] };
        },
      },
    },
    t: translator,
    render: () => {},
    showToast: () => {},
    sortedTargets: () => [dshTarget, codexTarget],
  });

  const dshView = renderTargetsTab(baseCtx("deepseek-desktop"));
  const optionBar = dshView.querySelector(".mh-target-option-bar");
  assert.ok(optionBar, "DeepSeek target should render the lazy-loading option bar");
  const toggleBtn = optionBar.querySelector("button");
  assert.equal(toggleBtn.getAttribute("aria-checked"), "true");
  await toggleBtn.fire("click");
  assert.deepEqual(calls, [{ method: "targets/set-tool-loading", params: { targetId: "deepseek-desktop", onDemand: false } }]);

  const codexView = renderTargetsTab(baseCtx("codex"));
  assert.equal(codexView.querySelector(".mh-target-option-bar"), null, "Non-DSH target should not render DSH lazy-loading option");
});
const yamlFixtureServer = { name: "added", enabled: true, transport: { type: "stdio", command: "node" } };

for (const format of ["DeepSeek Harness", "Hermes"]) {
  test(`${format} YAML preserves empty continuation lines, YAML escapes and literal quotes/anchors`, () => {
    const cordis = format === "DeepSeek Harness";
    const parse = cordis ? parseDshCordisMcpServers : parseHermesMcpServers;
    const update = cordis ? updateDshCordisYaml : updateHermesYaml;
    const prefix = cordis ? ["- id: mcp-manager", '  name: "@deepseek-ai/dsh-mcp-manager"', "  config:", "    servers:"] : ["mcp_servers:"];
    const body = [
      "test:",
      "  command: node",
      "  args:",
      '    - "first\\',
      "",
      "",
      '      second"',
      '    - "abc\\',
      '      # &literal *literal\" # comment',
      String.raw`    - "\x41\U0001F600\e\ "`,
      "    - that's [literal # comment",
    ];
    const doc = [...prefix, ...body.map(line => line && " ".repeat(cordis ? 6 : 2) + line), ""].join("\n");
    const expected = ["first\n\nsecond", "abc# &literal *literal", "A😀\x1b ", "that's [literal"];
    assert.deepEqual(parse(doc, { strict: true }).test.transport.args, expected);
    const rewritten = update(doc, { added: yamlFixtureServer }, []);
    assert.deepEqual(parse(rewritten, { strict: true }).test.transport.args, expected);
    assert.throws(() => parse(doc.replace("\\x41", "\\q"), { strict: true }), /invalid double-quoted/);
    const flow = [...prefix, ...["test:", "  command: node", '  args: [that\'s, "quoted # value", final] # comment']
      .map(line => " ".repeat(cordis ? 6 : 2) + line), ""].join("\n");
    assert.deepEqual(parse(flow, { strict: true }).test.transport.args, ["that's", "quoted # value", "final"]);
  });
}

test("YAML writes stay before the document terminator and Hermes leaves no-op files intact", () => {
  for (const root of ["{}", "unrelated: true"]) {
    const before = `---\r\n${root}\r\n... # end\r\n# trailing`;
    assert.equal(updateHermesYaml(before, {}, ["absent"]), before);
    const after = updateHermesYaml(before, { added: yamlFixtureServer }, []);
    assert.match(after, /mcp_servers:[\s\S]*\r\n\.\.\. # end\r\n# trailing/);
    assert.equal(parseHermesMcpServers(after, { strict: true }).added.transport.command, "node");
  }
  const malformed = "mcp_servers: invalid\n";
  assert.throws(() => updateHermesYaml(malformed, { added: yamlFixtureServer }, []), /must be a mapping/);
  const empty = "---\n[]\n... # end\n";
  const written = updateDshCordisYaml(empty, { added: yamlFixtureServer }, []);
  assert.match(written, /- id: mcp-manager[\s\S]*\n\.\.\. # end/);
  assert.deepEqual(parseDshCordisMcpServers(updateDshCordisYaml(written, {}, ["added"]), { strict: true }), {});
  const standalone = '---\n- name: "@deepseek-ai/dsh-mcp-client"\n  config: { serverName: added, command: node }\n... # end\n';
  assert.equal(updateDshCordisYaml(standalone, {}, ["added"]), empty);
  assert.equal(updateDshCordisYaml(standalone.trimEnd(), {}, ["absent"]), standalone.trimEnd());
  for (const parse of [parseDshCordisMcpServers, parseHermesMcpServers]) {
    const before = parse === parseDshCordisMcpServers ? written : "mcp_servers: {}\n... # end\n";
    assert.throws(() => parse(before + (parse === parseDshCordisMcpServers ? "- id: another\n" : "extra: true\n")), /after document end/);
  }
});

test("Overview does not label a pre-toggle snapshot with the post-toggle revision", async t => {
  const targetId = "deepseek-desktop";
  let intercept = false;
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const { hub } = await fixture(t, { detectInstallation: async () => {
    if (intercept) {
      intercept = false;
      entered.resolve();
      await proceed.promise;
    }
    return { installed: false };
  } });
  intercept = true;
  const beforeRequest = hub.buildOverview();
  await entered.promise;
  const toggleRequest = hub.setTargetToolLoading({ targetId, onDemand: false });
  // Let the mutation queue behind the blocked overview.
  await new Promise(resolve => setImmediate(resolve));
  proceed.resolve();
  const [before, after] = await Promise.all([beforeRequest, toggleRequest]);
  assert.equal(before.targets.find(tg => tg.id === targetId).dshToolLoadingOnDemand, true);
  assert.equal(after.targets.find(tg => tg.id === targetId).dshToolLoadingOnDemand, false);
  assert.ok(after.revision > before.revision);
  assert.equal(after.revisionEpoch, before.revisionEpoch);
});

test("Overview reconciliation during a locked RPC persists the plugin setting transition", async t => {
  let autoSync = false;
  const { hub, store } = await fixture(t, { autoSync: () => autoSync });
  await hub.initAutoSync();
  assert.equal((await store.load()).autoSync.lastPluginSetting, false);
  autoSync = true;
  const overview = await hub.setTargetToolLoading({ targetId: "deepseek-desktop", onDemand: false });
  assert.equal(overview.autoSync.enabled, true);
  assert.equal((await store.load()).autoSync.lastPluginSetting, true);
});

test("UI rejects out-of-order overview replies but accepts a restarted backend", () => {
  const current = { revisionEpoch: "session-a", revision: 7, targets: [] };
  const state = { overview: current };
  assert.equal(acceptOverview(state, { revisionEpoch: "session-a", revision: 6 }), false);
  assert.equal(state.overview, current);
  assert.equal(acceptOverview(state, { revisionEpoch: "session-b", revision: 1 }), true);
  assert.equal(state.overview.revisionEpoch, "session-b");
});

test("Watcher drops stale notifications and suppression when a target changes files", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-watcher-"));
  const oldFile = path.join(dir, "old.json");
  const newFile = path.join(dir, "new.json");
  const events = [];
  const watcher = new McpFileWatcher({ debounceMs: 200, onTargetChanged: id => events.push(id) });
  t.after(async () => { watcher.dispose(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(oldFile, "{}");
  await writeFile(newFile, "{}");
  watcher.setTargets([{ id: "test", configPath: oldFile }]);
  watcher.markSelfWrite("test", 10000, "{}");
  await writeFile(oldFile, '{"edit":1}');
  const deadline = Date.now() + 3000;
  while (!watcher.recheckTimers.has("test") && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(watcher.recheckTimers.has("test"));
  watcher.setTargets([{ id: "test", configPath: newFile }]);
  assert.equal(watcher.recheckTimers.has("test"), false);
  assert.equal(watcher.isSuppressed("test"), false);
  await writeFile(newFile, '{"edit":2}');
  const eventDeadline = Date.now() + 3000;
  while (!events.length && Date.now() < eventDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(events, ["test"]);
});

test("Watcher rechecks an external edit received before the Hub records its write hash", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-recheck-"));
  const file = path.join(dir, "config.json");
  const changed = Promise.withResolvers();
  const watcher = new McpFileWatcher({ debounceMs: 50, onTargetChanged: changed.resolve });
  t.after(async () => { watcher.dispose(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(file, "{}");
  watcher.setTargets([{ id: "test", configPath: file }]);
  watcher.markSelfWrite("test", 1000);
  await writeFile(file, '{"external":true}');
  const deadline = Date.now() + 3000;
  while (!watcher.recheckTimers.has("test") && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(watcher.recheckTimers.has("test"));
  watcher.markSelfWrite("test", 250, '{"hub":true}');
  assert.ok(watcher.recheckTimers.has("test"));
  const timeout = setTimeout(() => changed.reject(new Error("watch notification timed out")), 3000);
  try { assert.equal(await changed.promise, "test"); }
  finally { clearTimeout(timeout); }
});

test("OAuth auto refresh does not invoke callbacks or start timers after dispose", async () => {
  const manager = new OAuthManager({ dataDir: "." });
  let resolveRefresh;
  let onRefreshedCalls = 0;
  manager.refreshDueTokens = () => new Promise((resolve) => { resolveRefresh = resolve; });
  manager.startAutoRefresh({
    intervalMs: 10,
    onRefreshed: async () => { onRefreshedCalls++; },
  });
  assert.equal(typeof resolveRefresh, "function");
  manager.dispose();
  resolveRefresh([{ serverKey: "https://example.com/mcp", accessToken: "tok" }]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(onRefreshedCalls, 0);
  manager.startAutoRefresh({ intervalMs: 10 });
  assert.equal(manager._autoRefreshTimer, null);
});

test("Raw config edit assigns unique aliases when another AI already owns a same-name MCP variant", async t => {
  const { hub } = await fixture(t);
  await hub.setTargetEnabled({ targetId: "pi", enabled: true });
  await hub.setTargetEnabled({ targetId: "codex", enabled: true });

  await hub.saveServer({
    name: "github",
    transport: { type: "http", url: "https://account-a.example/mcp" },
    targets: ["pi"],
    enabled: true,
  });
  await hub.applySync({ targetIds: ["pi"] });

  const raw = await hub.readTargetRaw({ targetId: "codex" });
  const saved = await hub.saveTargetRaw({
    targetId: "codex",
    expectedRevision: raw.configRevision,
    rawText: '[mcp_servers.github]\nurl = "https://account-b.example/mcp"\n',
  });
  const githubCards = saved.overview.servers.filter((s) => s.name === "github");
  assert.equal(githubCards.length, 2);
  assert.notEqual(githubCards[0].alias, githubCards[1].alias);
  assert.ok(githubCards[0].alias && githubCards[1].alias);

  // Editing either card via saveServer must succeed without duplicate (name, alias) failure.
  for (const card of githubCards) {
    await assert.doesNotReject(hub.saveServer({
      id: card.id,
      name: card.name,
      alias: card.alias,
      description: `edited-${card.alias}`,
      enabled: card.enabled,
      transport: card.transport,
      targets: card.targets,
    }));
  }
});

for (const mode of ["raw", "auto-sync", "import"]) test(`${mode} generated aliases remain unique within the saveServer 64-character limit`, async t => {
  const { hub, home } = await fixture(t, { autoSync: mode === "auto-sync" });
  const prefix64 = "A".repeat(64);
  const prefix63 = "B".repeat(63);
  await hub.saveServer({ name: "github", alias: prefix64, enabled: true, targets: [],
    transport: { type: "http", url: "https://account-a.example/mcp" } });
  await hub.saveServer({ name: "slack", alias: prefix63, enabled: true, targets: [],
    transport: { type: "http", url: "https://slack-a.example/mcp" } });
  const configPath = path.join(home, "long-agent.json");
  const spaceCutPath = path.join(home, "space-cut-agent.json");
  await writeConfig(configPath, '{"mcpServers":{}}');
  await writeConfig(spaceCutPath, '{"mcpServers":{}}');
  await hub.addCustomTarget({ name: `${prefix64} agent`, configPath });
  await hub.addCustomTarget({ name: `${prefix63} agent`, configPath: spaceCutPath });
  const targetId = `custom-${prefix64.toLowerCase()}-agent`;
  const spaceCutTargetId = `custom-${prefix63.toLowerCase()}-agent`;
  const raw = await hub.readTargetRaw({ targetId });
  const rawSpace = await hub.readTargetRaw({ targetId: spaceCutTargetId });
  const rawText = JSON.stringify({ mcpServers: { github: { url: "https://account-b.example/mcp" } } });
  const rawSpaceText = JSON.stringify({ mcpServers: { slack: { url: "https://slack-b.example/mcp" } } });
  if (mode === "raw") {
    await hub.saveTargetRaw({ targetId, expectedRevision: raw.configRevision, rawText });
    await hub.saveTargetRaw({ targetId: spaceCutTargetId, expectedRevision: rawSpace.configRevision, rawText: rawSpaceText });
  } else if (mode === "auto-sync") {
    await hub.setAutoSyncConfig({ enabled: true, targetIds: [targetId, spaceCutTargetId] });
    await writeFile(configPath, rawText);
    await hub.handleWatchedTargetChange(targetId);
    const updatedSpace = JSON.parse(await readFile(spaceCutPath, "utf8"));
    updatedSpace.mcpServers.slack = { url: "https://slack-b.example/mcp" };
    await writeFile(spaceCutPath, JSON.stringify(updatedSpace));
    await hub.handleWatchedTargetChange(spaceCutTargetId);
  } else {
    await writeFile(configPath, rawText);
    await writeFile(spaceCutPath, rawSpaceText);
    await hub.importFromTarget({ sourceTargetId: targetId });
    await hub.importFromTarget({ sourceTargetId: spaceCutTargetId });
  }
  const overview = await hub.buildOverview();
  for (const name of ["github", "slack"]) {
    const cards = overview.servers.filter(s => s.name === name);
    assert.equal(cards.length, 2, name);
    for (const card of cards) {
      await assert.doesNotReject(hub.saveServer({ ...card, description: "edited" }), `${name}:${card.alias}`);
      assert.ok(card.alias.length <= 64, card.alias);
      assert.equal(card.alias, card.alias.trim(), card.alias);
    }
    assert.equal(new Set(cards.map(s => s.alias)).size, cards.length, name);
  }
});

test("probeMcpServer merges headers case-insensitively without corrupting Authorization or Content-Type", async t => {
  let seenInit = null;
  let seenGet = null;
  const server = http.createServer((req, res) => {
    if (req.method === "POST") {
      seenInit = { ...req.headers };
      if (req.url === "/sse-fallback") {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { capabilities: {} } }));
      return;
    }
    seenGet = { ...req.headers };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(": ok\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const res1 = await probeMcpServer(
    {
      transport: {
        type: "http",
        url: `http://127.0.0.1:${port}/mcp`,
        headers: { "content-type": "application/json", authorization: "" },
      },
    },
    3000,
    { Authorization: "Bearer fresh-token" },
  );
  assert.equal(res1.ok, true);
  assert.equal(seenInit.authorization, "Bearer fresh-token");
  assert.equal(seenInit["content-type"], "application/json");

  const res2 = await probeMcpServer(
    {
      transport: {
        type: "http",
        url: `http://127.0.0.1:${port}/sse-fallback`,
        headers: { "content-type": "application/json" },
      },
    },
    3000,
  );
  assert.equal(res2.ok, true);
  assert.equal(res2.kind, "sse");
  assert.equal(seenGet["content-type"], undefined);
});

test("removeCustomTarget clears stale unified gateway membership before a same-name target is recreated", async t => {
  const { hub, home, store } = await fixture(t);
  const customPath = path.join(home, "custom-agent.json");
  await hub.addCustomTarget({ name: "MyAgent", configPath: customPath });
  const state = await store.load();
  state.gatewayMembersByTarget["custom-myagent"] = ["stale-server-id"];
  await store.save(state);

  await hub.removeCustomTarget({ targetId: "custom-myagent" });
  const after = await store.load();
  assert.equal(after.gatewayMembersByTarget["custom-myagent"], undefined);
});

test("Native config editor modal labels supportsJsonc targets as JSONC and targets tab ignores disabled targets when disabling an MCP", async t => {
  installFixtureDom(t);
  const modal = renderModal({
    state: {
      modal: {
        type: "edit-config",
        targetId: "codebuddy",
        targetName: "CodeBuddy",
        configPath: "/tmp/mcp.json",
        format: "standard-json",
        supportsJsonc: true,
        exists: true,
        rawText: "{}",
        draft: "{}",
      },
      syncing: false,
    },
    api: { backend: { invoke: async () => ({}) } },
    t: createTranslator("en"),
    render() {},
    showToast() {},
    managedTargets: () => [],
  });
  assert.ok([...modal.querySelectorAll(".mh-tag")].some((node) => node.textContent === "JSONC"));

  const calls = [];
  const enabledTarget = { id: "codex", name: "Codex", enabled: true, installed: true, format: "codex-toml", configPath: "/a", nativeServers: [] };
  const disabledTarget = { id: "pi", name: "Pi", enabled: false, detected: true, format: "standard-json", configPath: "/b", nativeServers: [] };
  const server = {
    id: "srv-1",
    name: "demo",
    enabled: true,
    targets: ["codex", "pi"],
    targetStatuses: { codex: "synced", pi: "off" },
    transport: { type: "stdio", command: "node", args: [] },
  };
  const tree = renderTargetsTab({
    state: { selectedTargetId: "codex", applyingServerIds: new Set(), overview: { servers: [server], targets: [enabledTarget, disabledTarget] } },
    api: {
      backend: {
        invoke: async (method, params) => {
          calls.push([method, params]);
          if (method === "servers/apply-single") return { updatedCount: 1, errorCount: 0, overview: { revision: 2, servers: [], targets: [enabledTarget, disabledTarget] } };
          return { revision: 1, servers: [server], targets: [enabledTarget, disabledTarget] };
        },
      },
    },
    t: createTranslator("en"),
    render() {},
    showToast() {},
    sortedTargets: () => [enabledTarget, disabledTarget],
    managedTargets: () => [enabledTarget],
  });
  const mcpSwitch = tree.querySelector(".mh-target-mcp-card").querySelector('[role="switch"]');
  await mcpSwitch.fire("click");
  const setTargetsCall = calls.find(([m]) => m === "servers/set-targets");
  assert.ok(setTargetsCall);
  assert.equal(setTargetsCall[1].enabled, false);
});

test("Tab switch resets IME composing flags so revision polling keeps running, and late oauth/start after unmount does not open browser", async t => {
  installFixtureDom(t);
  let revCalls = 0;
  let resolveOAuthStart;
  let windowOpened = 0;
  globalThis.window.open = () => { windowOpened++; };
  const intervals = new Set();
  t.mock.method(globalThis, "setInterval", (fn, delay) => { const h = { fn, delay }; intervals.add(h); return h; });
  t.mock.method(globalThis, "clearInterval", (h) => intervals.delete(h));

  const overview = {
    revision: 1,
    revisionEpoch: "e1",
    homeDir: "/home/u",
    features: { autoSyncEnabled: true, oauthEnabled: true, gatewayEnabled: false },
    servers: [{
      id: "s1",
      name: "remote",
      enabled: true,
      targets: [],
      targetStatuses: {},
      transport: { type: "http", url: "https://remote.example/mcp" },
      oauthAuthHint: { needsAuth: true, status: 401 },
    }],
    targets: [],
    diffs: [],
    importCandidates: [],
    excludedBuiltins: [],
    autoSync: { enabled: false, targetIds: [] },
    autoSyncLogs: [],
    gateway: { enabled: false, runtime: { listening: false, upstreams: [] } },
    summary: { lastSyncedAt: null },
  };
  const ac = new AbortController();
  const root = new FixtureElement("root");
  const unmount = await mount(root, {
    locale: "en",
    colorScheme: "light",
    signal: ac.signal,
    onLocaleChange: () => () => {},
    onColorSchemeChange: () => () => {},
    backend: {
      invoke: async (method) => {
        if (method === "overview") return overview;
        if (method === "overview/revision") { revCalls++; return { revision: 1, revisionEpoch: "e1" }; }
        if (method === "oauth/start") return new Promise((resolve) => { resolveOAuthStart = resolve; });
        return {};
      },
    },
  });
  t.after(() => { ac.abort(); unmount(); });

  // Start IME composition in server search, then switch to AI Targets tab without firing compositionend.
  await root.querySelector(".mh-search").fire("compositionstart");
  const targetsTab = [...root.querySelectorAll('[role="tab"]')].find((b) => b.textContent.includes("AI Targets"));
  await targetsTab.fire("click");
  const poll = [...intervals].find((h) => h.delay === 2500);
  await poll.fn();
  assert.equal(revCalls, 1, "revision polling must not remain frozen after tab switch mid-IME");

  // Trigger OAuth login, unmount while oauth/start is pending, then resolve late.
  const serversTab = [...root.querySelectorAll('[role="tab"]')].find((b) => b.textContent.includes("MCP Services"));
  await serversTab.fire("click");
  const signInBtn = [...root.querySelectorAll("button")].find((b) => b.textContent.trim() === "Sign in");
  await signInBtn.fire("click");
  const proceedBtn = [...root.querySelectorAll("button")].find((b) => b.textContent.includes("Continue to Browser"));
  const startClick = proceedBtn.fire("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof resolveOAuthStart, "function");
  unmount();
  resolveOAuthStart({ ok: true, sessionId: "sess-1", authUrl: "https://auth.example/authorize", expiresAt: Date.now() + 60_000 });
  await startClick;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(windowOpened, 0);
});

test("Expanded multi-config group keeps parent and first child More menus and checked highlights isolated", async t => {
  installFixtureDom(t);
  const v1 = {
    id: "gh-1",
    name: "github",
    alias: "Codex/Antigravity",
    enabled: true,
    transport: { type: "http", url: "https://api.githubcopilot.com/mcp/" },
    targets: ["codex"],
    targetStatuses: { codex: "pending-update" },
  };
  const v2 = {
    id: "gh-2",
    name: "github",
    alias: "Codex",
    enabled: true,
    transport: { type: "http", url: "https://api.githubcopilot.com/mcp/" },
    targets: ["codex"],
    targetStatuses: { codex: "synced" },
  };
  const state = {
    overview: { features: { oauthEnabled: true }, servers: [v1, v2] },
    selectedServerIds: new Set(),
    expandedGroups: new Set(["github"]),
    statusFilter: "all",
    transportFilter: "all",
    search: "",
    probes: {},
    probingIds: new Set(),
    applyingServerIds: new Set(),
    oauthPendingById: {},
    openMoreId: null,
  };
  let tree;
  const ctx = {
    state,
    t: createTranslator("zh-CN"),
    managedTargets: () => [{ id: "codex", name: "Codex", shortName: "Codex" }],
    render: () => { tree = renderServersTab(ctx); },
    probeServer: () => {},
    openOAuthConfirmModal: () => {},
    openServerEditor: () => {},
    openCloneServerModal: () => {},
    applySingleServer: () => {},
    revertSingleServer: () => {},
    copyServerJson: () => {},
  };
  ctx.render();

  const rows = tree.querySelectorAll(".mh-server-row");
  assert.equal(rows.length, 3, "parent group row + 2 child variant rows");
  assert.ok(rows[0].classList.contains("is-group"));
  assert.ok(rows[1].classList.contains("is-child"));
  assert.ok(rows[2].classList.contains("is-child"));

  // Clicking first child's More button must open ONLY the first child's menu, not the parent group's menu.
  await rows[1].querySelector(".mh-more-trigger").fire("click");
  let updatedRows = tree.querySelectorAll(".mh-server-row");
  assert.equal(tree.querySelectorAll(".mh-more-menu").length, 1);
  assert.equal(updatedRows[0].querySelector(".mh-more-menu"), null);
  assert.equal(updatedRows[0].querySelector(".mh-more-trigger").getAttribute("aria-expanded"), "false");
  assert.ok(updatedRows[1].querySelector(".mh-more-menu"));
  assert.equal(updatedRows[1].querySelector(".mh-more-trigger").getAttribute("aria-expanded"), "true");

  // Clicking parent group's More button must open ONLY the parent group's menu, not the first child's menu.
  await updatedRows[0].querySelector(".mh-more-trigger").fire("click");
  updatedRows = tree.querySelectorAll(".mh-server-row");
  assert.equal(tree.querySelectorAll(".mh-more-menu").length, 1);
  assert.ok(updatedRows[0].querySelector(".mh-more-menu"));
  assert.equal(updatedRows[0].querySelector(".mh-more-trigger").getAttribute("aria-expanded"), "true");
  assert.equal(updatedRows[1].querySelector(".mh-more-menu"), null);
  assert.equal(updatedRows[1].querySelector(".mh-more-trigger").getAttribute("aria-expanded"), "false");

  // Selecting only the first child must not mark the parent group row as checked until all variants are selected.
  state.selectedServerIds.add("gh-1");
  ctx.render();
  updatedRows = tree.querySelectorAll(".mh-server-row");
  assert.equal(updatedRows[0].classList.contains("is-checked"), false);
  assert.equal(updatedRows[1].classList.contains("is-checked"), true);
  state.selectedServerIds.add("gh-2");
  ctx.render();
  updatedRows = tree.querySelectorAll(".mh-server-row");
  assert.equal(updatedRows[0].classList.contains("is-checked"), true);
});
