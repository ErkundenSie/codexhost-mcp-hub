import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHubController } from "../backend/index.mjs";
import { applyTargetMutations, getBuiltinTargets, parseTargetConfigText, readTargetConfig } from "../backend/adapters.mjs";
import { HubStore } from "../backend/store.mjs";
import { parseCodexMcpServers } from "../backend/toml.mjs";
import { cleanStringMap, resolveTransportForTarget, transportSignature } from "../shared/models.mjs";
import { parseKvLines } from "../page/dom.mjs";
import { mount } from "../page/index.mjs";
import { FixtureElement, installFixtureDom } from "./dom-fixture.mjs";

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

async function fixture(t, { autoSync = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-regressions-"));
  const home = path.join(root, "home");
  await mkdir(home);
  const dataDir = path.join(root, "data");
  const hub = createHubController({ home, dataDir, platform: "win32", environment: {},
    watchDebounceMs: 60_000,
    detectInstallation: async () => ({ installed: false }),
    readSettings: async () => ({ enableAutoSync: autoSync, enableBuiltinOAuth: false }),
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
