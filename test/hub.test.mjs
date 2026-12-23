import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";

import { applyTargetMutations, atomicWriteText, getBuiltinTargets, parseJsonc, parseTargetConfigText, readTargetConfig } from "../backend/adapters.mjs";
import { parseDshCordisMcpServers, updateDshCordisYaml } from "../backend/dsh-yaml.mjs";
import { parseHermesMcpServers, updateHermesYaml } from "../backend/hermes-yaml.mjs";
import { activate, createHubController as createRealHubController } from "../backend/index.mjs";
import { discoverOAuthMetadata, OAuthManager } from "../backend/oauth.mjs";
import { probeMcpServer } from "../backend/probe.mjs";
import { HubStore } from "../backend/store.mjs";
import { parseCodexMcpServers, updateCodexToml } from "../backend/toml.mjs";
import { McpFileWatcher } from "../backend/watcher.mjs";
import { mount } from "../page/index.mjs";
import { MESSAGES } from "../shared/i18n.mjs";
import { detectBuiltinMcp, isCodexhostLoopbackServer, isValidGatewayPort, parseMcpJsonInput, resolveTransportForTarget, toVscodeUserHomePath } from "../shared/models.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

// Existing parser/sync fixtures model installed clients without depending on
// the developer's PATH or starting real agents. Real discovery is covered in
// detection.test.mjs; installation decisions are explicitly injected here.
const createHubController = (options) => createRealHubController({
  environment: {},
  detectInstallation: async (target) => ({ installed: (await readTargetConfig(target)).detected, source: "test-fixture" }),
  ...options,
});

// WHATWG Fetch / undici rejects restricted ports (e.g. 6000) with ERR_UNSAFE_PORT.
async function listenSafePort(server) {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    if (isValidGatewayPort(port)) return port;
    await new Promise((resolve) => server.close(resolve));
  }
  throw new Error("Could not allocate a Fetch-safe ephemeral port");
}

test("Config editor saves multiple MCP changes locally before confirmation, then syncs only selected AIs", async (t) => {
  const { hub, targets } = await createTemporaryHub(t);
  const source = targets.get("claude-code");
  const codex = targets.get("codex");
  const pi = targets.get("pi");
  const original = JSON.stringify({ history: { keep: true }, mcpServers: {
    alpha: { command: "old-alpha" }, beta: { command: "old-beta" },
    gone: { command: "gone" }, keep: { command: "untouched" },
  } }, null, 2);
  await writeConfig(source.configPath, original);
  await writeConfig(pi.configPath, original);
  await writeConfig(codex.configPath, '# preserve me\nmodel = "keep-model"\n' +
    '[mcp_servers.alpha]\ncommand = "old-alpha"\n[mcp_servers.beta]\ncommand = "old-beta"\n' +
    '[mcp_servers.gone]\ncommand = "gone"\n[mcp_servers.keep]\ncommand = "untouched"\n');
  const codexBefore = await readFile(codex.configPath, "utf8");
  await hub.importFromTarget({ sourceTargetId: "all" });
  await hub.setAutoSyncConfig({ enabled: true, targetIds: [source.id, codex.id, pi.id], syncRemovals: true });
  const raw = await hub.readTargetRaw({ targetId: source.id });
  const edited = JSON.parse(original);
  edited.mcpServers.alpha = { url: "https://new.example/mcp", headers: { Authorization: "Bearer test" } };
  edited.mcpServers.beta.command = "new-beta";
  delete edited.mcpServers.gone;
  edited.mcpServers.added = { command: "new-mcp" };
  const next = JSON.stringify(edited, null, 2);
  const saved = await hub.saveTargetRaw({ targetId: source.id, rawText: next, expectedRevision: raw.configRevision });
  assert.equal(saved.changes.length, 4);
  assert.ok(saved.syncToken);
  assert.equal(saved.targets.find((tg) => tg.id === "codex").changeCount, 4);
  assert.equal(await readFile(source.configPath, "utf8"), next);
  assert.equal(await readFile(codex.configPath, "utf8"), codexBefore);
  assert.equal(await readFile(pi.configPath, "utf8"), original);
  assert.deepEqual(await hub.handleWatchedTargetChange(source.id), { propagated: 0 });
  assert.equal(await readFile(pi.configPath, "utf8"), original, "auto-sync must not bypass confirmation");
  const confirmed = await hub.syncTargetRaw({ syncToken: saved.syncToken, targetIds: ["codex"] });
  assert.equal(confirmed.updatedCount, 1);
  assert.equal(confirmed.errorCount, 0);
  const written = await readTargetConfig(codex);
  assert.equal(written.servers.alpha.transport.url, "https://new.example/mcp");
  assert.deepEqual(written.servers.alpha.transport.headers, { Authorization: "Bearer test" });
  assert.equal(written.servers.beta.transport.command, "new-beta");
  assert.equal(written.servers.gone, undefined);
  assert.equal(written.servers.added.transport.command, "new-mcp");
  assert.equal(written.servers.keep.transport.command, "untouched");
  assert.match(written.rawText, /# preserve me\nmodel = "keep-model"/);
  assert.equal(await readFile(pi.configPath, "utf8"), original, "unselected AI stays untouched");
  assert.deepEqual(await hub.handleWatchedTargetChange("codex"), { propagated: 0 });
  assert.equal(await readFile(pi.configPath, "utf8"), original, "confirmation must not echo into unselected AIs");
  const backups = (await hub.listBackups()).backups;
  assert.deepEqual(backups.map((b) => b.targetId).sort(), ["claude-code", "codex"]);
  await assert.rejects(hub.syncTargetRaw({ syncToken: saved.syncToken, targetIds: ["pi"] }), { code: "CONFIG_SYNC_EXPIRED" });
});

test("Local-only edits move the current AI to a separate config, reuse matching configs, and avoid duplicate variants", async (t) => {
  const { hub, store, targets } = await createTemporaryHub(t);
  const original = '{"mcpServers":{"jina":{"url":"https://old.example/mcp"}}}';
  for (const id of ["claude-code", "pi", "cursor"]) await writeConfig(targets.get(id).configPath, original);
  const initial = await hub.importFromTarget({ sourceTargetId: "all" });
  const originalId = initial.overview.servers.find((s) => s.name === "jina").id;
  const sourceId = "claude-code";
  const raw = await hub.readTargetRaw({ targetId: sourceId });
  const saved = await hub.saveTargetRaw({ targetId: sourceId, rawText: original.replace("old.example", "new.example"), expectedRevision: raw.configRevision });
  const variants = saved.overview.servers.filter((s) => s.name === "jina");
  assert.equal(variants.length, 2);
  const previous = variants.find((s) => s.id === originalId);
  const current = variants.find((s) => s.id !== originalId);
  assert.deepEqual(previous.targets.sort(), ["cursor", "pi"]);
  assert.deepEqual(current.targets, [sourceId]);
  assert.equal(previous.targetStatuses[sourceId], "off");
  assert.equal(current.targetStatuses[sourceId], "synced");
  assert.equal(current.alias, "Claude Code");
  assert.equal((await store.load()).managedOwnersByTarget[sourceId].jina, current.id);
  for (const id of ["pi", "cursor"]) assert.equal(await readFile(targets.get(id).configPath, "utf8"), original);

  const secondRaw = await hub.readTargetRaw({ targetId: sourceId });
  const second = await hub.saveTargetRaw({ targetId: sourceId, rawText: original.replace("old.example", "newer.example"), expectedRevision: secondRaw.configRevision });
  assert.equal(second.overview.servers.filter((s) => s.name === "jina").length, 2);
  assert.equal(second.overview.servers.find((s) => s.targets.includes(sourceId)).id, current.id);

  const thirdRaw = await hub.readTargetRaw({ targetId: sourceId });
  const restored = await hub.saveTargetRaw({ targetId: sourceId, rawText: original, expectedRevision: thirdRaw.configRevision });
  assert.equal(restored.overview.servers.filter((s) => s.name === "jina").length, 1);
  const survivor = restored.overview.servers.find((s) => s.name === "jina");
  assert.equal(survivor.id, originalId);
  assert.deepEqual(survivor.targets.sort(), [sourceId, "cursor", "pi"]);

  const solo = await createTemporaryHub(t);
  await writeConfig(solo.targets.get(sourceId).configPath, original);
  const soloInitial = await solo.hub.importFromTarget({ sourceTargetId: sourceId });
  const soloId = soloInitial.overview.servers[0].id;
  const soloRaw = await solo.hub.readTargetRaw({ targetId: sourceId });
  const soloSaved = await solo.hub.saveTargetRaw({ targetId: sourceId, rawText: original.replace("old.example", "solo.example"), expectedRevision: soloRaw.configRevision });
  assert.equal(soloSaved.overview.servers.length, 1);
  assert.equal(soloSaved.overview.servers[0].id, soloId);
  assert.deepEqual(soloSaved.overview.servers[0].targets, [sourceId]);
});

test("Config editor rejects invalid drafts, protected MCPs, and stale source revisions without writing", async (t) => {
  const { hub, targets } = await createTemporaryHub(t);
  const source = targets.get("claude-code");
  const original = '{"mcpServers":{"tool":{"command":"old"}}}';
  await writeConfig(source.configPath, original);
  const raw = await hub.readTargetRaw({ targetId: source.id });
  for (const invalid of ["", "{", "[]", '{"mcpServers":[]}', '{"mcpServers":{"tool":{}}}', '{"mcpServers":{"tool":null}}']) {
    await assert.rejects(hub.saveTargetRaw({ targetId: source.id, rawText: invalid, expectedRevision: raw.configRevision }), { code: "CONFIG_INVALID" });
    assert.equal(await readFile(source.configPath, "utf8"), original);
  }
  await assert.rejects(hub.saveTargetRaw({ targetId: source.id, rawText: "{}", expectedRevision: "stale" }), { code: "CONFIG_CONFLICT" });
  await writeFile(source.configPath, original + "\n", "utf8");
  await assert.rejects(hub.saveTargetRaw({ targetId: source.id, rawText: "{}", expectedRevision: raw.configRevision }), { code: "CONFIG_CONFLICT" });
  const codex = targets.get("codex");
  await writeConfig(codex.configPath, '[mcp_servers.node_repl]\ncommand = "node_repl.exe"\n');
  const builtin = await hub.readTargetRaw({ targetId: codex.id });
  await assert.rejects(hub.saveTargetRaw({ targetId: codex.id, rawText: '# remove built-in\n', expectedRevision: builtin.configRevision }), { code: "CONFIG_PROTECTED" });
  assert.equal(await readFile(codex.configPath, "utf8"), builtin.rawText);
  assert.equal((await hub.listBackups()).backups.length, 0);
});

test("Config editor detects changes after saving and before confirmation, including path changes", async (t) => {
  const { hub, targets } = await createTemporaryHub(t);
  const source = targets.get("claude-code");
  const destination = targets.get("pi");
  const original = '{"mcpServers":{"tool":{"command":"old"}}}';
  await writeConfig(source.configPath, original);
  await writeConfig(destination.configPath, original);
  await hub.importFromTarget({ sourceTargetId: "all" });
  const raw = await hub.readTargetRaw({ targetId: source.id });
  const saved = await hub.saveTargetRaw({ targetId: source.id, rawText: original.replace("old", "new"), expectedRevision: raw.configRevision });
  await writeFile(source.configPath, original.replace("old", "external-source"), "utf8");
  await assert.rejects(hub.syncTargetRaw({ syncToken: saved.syncToken, targetIds: [destination.id] }), { code: "CONFIG_CONFLICT" });
  assert.equal(await readFile(destination.configPath, "utf8"), original);
  const fresh = await hub.readTargetRaw({ targetId: source.id });
  const second = await hub.saveTargetRaw({ targetId: source.id, rawText: original.replace("old", "second"), expectedRevision: fresh.configRevision });
  await writeFile(destination.configPath, original.replace("old", "external-destination"), "utf8");
  const result = await hub.syncTargetRaw({ syncToken: second.syncToken, targetIds: [destination.id] });
  assert.equal(result.updatedCount, 0);
  assert.equal(result.errorCount, 1);
  assert.equal(await readFile(destination.configPath, "utf8"), original.replace("old", "external-destination"));
  const thirdRaw = await hub.readTargetRaw({ targetId: source.id });
  const alternatePath = path.join(path.dirname(source.configPath), "alternate.json");
  await writeFile(alternatePath, thirdRaw.rawText, "utf8");
  await hub.setTargetPath({ targetId: source.id, configPath: alternatePath });
  await assert.rejects(hub.saveTargetRaw({ targetId: source.id, rawText: "{}", expectedRevision: thirdRaw.configRevision }), { code: "CONFIG_CONFLICT" });
  assert.equal(await readFile(alternatePath, "utf8"), thirdRaw.rawText);
});

test("Config editor preserves sibling accounts and maps VS Code names to native destination names", async (t) => {
  const { hub, store, targets } = await createTemporaryHub(t);
  const source = targets.get("vscode");
  const codex = targets.get("codex");
  const pi = targets.get("pi");
  await writeConfig(source.configPath, '// retain comment\n{"inputs":[{"id":"secret","type":"promptString"}],"servers":{"io.vendor/tool":{"type":"http","url":"https://account-a.example/mcp"}}}');
  await writeConfig(codex.configPath, '[mcp_servers.io-vendor-tool]\nurl = "https://account-a.example/mcp"\n');
  await writeConfig(pi.configPath, '{"mcpServers":{"io-vendor-tool":{"url":"https://account-b.example/mcp"}}}');
  await hub.importFromTarget({ sourceTargetId: "all" });
  const raw = await hub.readTargetRaw({ targetId: source.id });
  const saved = await hub.saveTargetRaw({ targetId: source.id, rawText: raw.rawText.replace("account-a", "account-new"), expectedRevision: raw.configRevision });
  assert.equal(saved.targets.find((tg) => tg.id === "codex").changeCount, 1);
  assert.equal(saved.targets.find((tg) => tg.id === "pi").changeCount, 0);
  assert.equal(saved.targets.find((tg) => tg.id === "pi").skippedCount, 1);
  const result = await hub.syncTargetRaw({ syncToken: saved.syncToken, targetIds: ["codex"] });
  assert.equal(result.updatedCount, 1);
  assert.equal((await readTargetConfig(codex)).servers["io-vendor-tool"].transport.url, "https://account-new.example/mcp");
  assert.equal((await readTargetConfig(pi)).servers["io-vendor-tool"].transport.url, "https://account-b.example/mcp");
  const state = await store.load();
  const owner = state.servers.find((s) => s.id === state.managedOwnersByTarget.codex["io-vendor-tool"]);
  assert.equal(owner.name, "io.vendor/tool");
  assert.deepEqual(owner.targets.sort(), ["codex", "vscode"]);
  assert.match(await readFile(source.configPath, "utf8"), /retain comment/);
});

test("Config editor validates TOML/YAML drafts and preserves exact source text including JSONC metadata", async (t) => {
  const { hub, targets } = await createTemporaryHub(t);
  const cases = [
    ["codex", '# keep\nmodel = "keep-model"\n[mcp_servers.tool]\ncommand = "old"\n', '[mcp_servers.tool\ncommand = "broken"'],
    ["hermes", '# keep\nmodel: keep-model\nmcp_servers:\n  tool:\n    command: old\n    timeout: 17\n', 'mcp_servers:\n\ttool: broken\n'],
    ["deepseek-desktop", '- id: ui-chat\n  name: "ui-chat"\n  config:\n    locale: zh-CN\n- id: mcp-manager\n  name: "@deepseek-ai/dsh-mcp-manager"\n  config:\n    servers:\n      tool:\n        command: old\n', '- id: mcp-manager\n\tconfig:\n    servers: {}\n'],
    ["vscode", '// keep\n{"inputs":[],"sandbox":{},"servers":{"tool":{"command":"old","gallery":{"id":"keep"}}},}', '{"servers":'],
    ["zcode", '{"model":"keep","mcp":{"keep":true,"servers":{"tool":{"command":"old"}}}}', '{"mcp":'],
  ];
  for (const [id, original, invalid] of cases) {
    const target = targets.get(id);
    await writeConfig(target.configPath, original);
    const raw = await hub.readTargetRaw({ targetId: id });
    assert.equal(raw.error, null, id);
    await assert.rejects(hub.saveTargetRaw({ targetId: id, rawText: invalid, expectedRevision: raw.configRevision }), { code: "CONFIG_INVALID" });
    const next = original.replace("old", "new");
    const saved = await hub.saveTargetRaw({ targetId: id, rawText: next, expectedRevision: raw.configRevision });
    assert.equal(saved.saved, true, id);
    assert.equal(await readFile(target.configPath, "utf8"), next, `${id}: preserve exact draft`);
    const parsed = await readTargetConfig(target);
    assert.equal(parsed.error, null, id);
    assert.equal(parsed.servers.tool.transport.command, "new", id);
  }
});

test("OAuth-managed probes use the current token instead of a stale header and preserve manual credentials", async (t) => {
  const { hub, store } = await createTemporaryHub(t, { enableBuiltinOAuth: true });
  const saved = await hub.saveServer({ name: "managed-oauth", transport: { type: "http",
    url: "https://oauth-probe.example/mcp", headers: { authorization: "Bearer stale", "X-Test": "keep" } }, targets: [] });
  const id = saved.servers.find((s) => s.name === "managed-oauth").id;
  const state = await store.load();
  state.servers.find((s) => s.id === id).oauthHeaderManaged = true;
  await store.save(state);
  const tokenLookup = t.mock.method(OAuthManager.prototype, "getValidAccessToken", async () =>
    ({ accessToken: "current-token", tokenType: "Bearer" }));
  const headersSeen = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const headers = new Headers(options.headers);
    headersSeen.push({ authorization: headers.get("Authorization"), extra: headers.get("X-Test") });
    const request = JSON.parse(options.body);
    if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: request.id, result: request.method === "initialize"
      ? { protocolVersion: "2024-11-05", capabilities: {} } : { tools: [{ name: "example", description: "test" }] } });
  });
  const result = await hub.probeServer({ id });
  assert.equal(result.usedOAuth, true);
  assert.equal(result.toolCount, 1);
  assert.ok(headersSeen.length >= 2);
  assert.ok(headersSeen.every((h) => h.authorization === "Bearer current-token" && h.extra === "keep"));
  assert.equal(tokenLookup.mock.callCount(), 1);
  assert.equal((await store.load()).servers.find((s) => s.id === id).transport.headers.authorization, "Bearer stale",
    "A probe does not silently rewrite native credentials");
  headersSeen.length = 0;
  const manualState = await store.load();
  manualState.servers.find((s) => s.id === id).oauthHeaderManaged = false;
  await store.save(manualState);
  await hub.probeServer({ id });
  assert.ok(headersSeen.every((h) => h.authorization === "Bearer stale"));
  assert.equal(tokenLookup.mock.callCount(), 1, "Explicit manual credentials must retain priority");
});

test("VS Code home variables remain portable across Windows profiles and preserve unrelated values", () => {
  const home = "C:\\Users\\ForWork";
  assert.equal(toVscodeUserHomePath("c:/users/forwork/.ssh-mcp/config.json", home), "${userHome}/.ssh-mcp/config.json");
  assert.equal(toVscodeUserHomePath("C:\\Users\\ForWork\\.ssh-mcp\\launch.mjs", home), "${userHome}/.ssh-mcp/launch.mjs");
  for (const value of ["C:/Users/ForWorker/config.json", "C:/Users/MyWin/config.json", "D:/tools/node.exe",
    "${userHome}/.ssh-mcp/config.json", "${env:APPDATA}/tools/config.json", "https://example.com/C:/Users/ForWork", "node"]) {
    assert.equal(toVscodeUserHomePath(value, home), value);
  }
  assert.equal(toVscodeUserHomePath("/home/alice/tool.mjs", "/home/alice"), "${userHome}/tool.mjs");
  assert.equal(toVscodeUserHomePath("/home/Alice/tool.mjs", "/home/alice"), "/home/Alice/tool.mjs");
  const transport = { type: "stdio", command: "node", args: ["C:\\Users\\ForWork\\.ssh-mcp\\launch.mjs", "--config-file", "C:\\Users\\ForWork\\.ssh-mcp\\ssh-config.json"],
    cwd: home, env: { LITERAL: "C:/Users/ForWork" } };
  const portable = resolveTransportForTarget(transport, { format: "vscode-json" }, home);
  assert.deepEqual(portable.args, ["${userHome}/.ssh-mcp/launch.mjs", "--config-file", "${userHome}/.ssh-mcp/ssh-config.json"]);
  assert.equal(portable.cwd, "${userHome}");
  assert.equal(portable.env.LITERAL, "C:/Users/ForWork", "Do not rewrite arbitrary environment values");
  const migrated = resolveTransportForTarget(portable, { format: "codex-toml" }, "C:\\Users\\AnotherUser");
  assert.equal(migrated.args[0], "C:/Users/AnotherUser/.ssh-mcp/launch.mjs");
  assert.equal(migrated.args[2], "C:/Users/AnotherUser/.ssh-mcp/ssh-config.json");
});

test("Bidirectional auto-sync preserves VS Code home variables while other AI files use local paths", async (t) => {
  const { hub, targets, home } = await createTemporaryHub(t);
  const source = targets.get("claude-code");
  const vscode = targets.get("vscode");
  const script = path.join(home, ".ssh-mcp", "launch.mjs");
  await writeConfig(source.configPath, JSON.stringify({ mcpServers: { ssh: { command: "node", args: [script, "old"] } } }));
  await writeConfig(vscode.configPath, JSON.stringify({ servers: { ssh: { command: "node", args: [script, "old"], gallery: "keep" } }, inputs: [] }));
  await hub.importFromTarget({ sourceTargetId: "all" });
  assert.equal((await hub.applySync()).errorCount, 0);
  await hub.setAutoSyncConfig({ enabled: true, targetIds: [source.id, vscode.id] });
  let vs = JSON.parse(await readFile(vscode.configPath, "utf8"));
  assert.equal(vs.servers.ssh.args[0], "${userHome}/.ssh-mcp/launch.mjs");
  const sourceDoc = JSON.parse(await readFile(source.configPath, "utf8"));
  sourceDoc.mcpServers.ssh.args[1] = "from-native-ai";
  await writeFile(source.configPath, JSON.stringify(sourceDoc), "utf8");
  assert.deepEqual(await hub.handleWatchedTargetChange(source.id), { propagated: 1 });
  vs = JSON.parse(await readFile(vscode.configPath, "utf8"));
  assert.deepEqual(vs.servers.ssh.args, ["${userHome}/.ssh-mcp/launch.mjs", "from-native-ai"]);
  vs.servers.ssh.args[1] = "from-vscode";
  await writeFile(vscode.configPath, JSON.stringify(vs), "utf8");
  assert.deepEqual(await hub.handleWatchedTargetChange(vscode.id), { propagated: 1 });
  const after = JSON.parse(await readFile(source.configPath, "utf8"));
  assert.equal(after.mcpServers.ssh.args[0], script.replaceAll("\\", "/"));
  assert.equal(after.mcpServers.ssh.args[1], "from-vscode");
  assert.equal(vs.servers.ssh.gallery, "keep");
  const overview = await hub.buildOverview();
  assert.equal(overview.summary.pendingChanges, 0);
  assert.equal(overview.summary.newImportableCount, 0);
});

test("Config editor can sync to existing VS Code absolute home paths without mistaking them for another account", async (t) => {
  const { hub, targets, home } = await createTemporaryHub(t);
  const source = targets.get("claude-code");
  const vscode = targets.get("vscode");
  const args = [path.join(home, ".ssh-mcp", "launch.mjs"), "old"];
  const original = JSON.stringify({ mcpServers: { ssh: { command: "node", args } } });
  await writeConfig(source.configPath, original);
  await writeConfig(vscode.configPath, JSON.stringify({ inputs: [], servers: { ssh: { command: "node", args } } }));
  await hub.importFromTarget({ sourceTargetId: "all" });
  const raw = await hub.readTargetRaw({ targetId: source.id });
  const saved = await hub.saveTargetRaw({ targetId: source.id, rawText: original.replace('"old"', '"new"'), expectedRevision: raw.configRevision });
  assert.equal(saved.targets.find((t) => t.id === vscode.id).changeCount, 1);
  assert.equal((await hub.syncTargetRaw({ syncToken: saved.syncToken, targetIds: [vscode.id] })).updatedCount, 1);
  const written = JSON.parse(await readFile(vscode.configPath, "utf8"));
  assert.deepEqual(written.servers.ssh.args, ["${userHome}/.ssh-mcp/launch.mjs", "new"]);
});

test("manifest.json conforms to codexhost manifestVersion 2 contract and assets are valid PNGs", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  assert.equal(manifest.manifestVersion, 2);
  assert.match(manifest.id, /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);
  assert.ok(manifest.name.en && manifest.name["zh-CN"]);
  assert.ok(manifest.description.en && manifest.description["zh-CN"]);
  assert.ok(manifest.details.en && manifest.details["zh-CN"]);
  assert.ok(Array.isArray(manifest.categories) && manifest.categories.length > 0);
  assert.equal(manifest.page.apiVersion, 1);
  assert.equal(manifest.web.apiVersion, 1);
  assert.equal(manifest.web.entry, "web/index.mjs");
  assert.equal(manifest.web.style, "web/style.css");
  assert.equal(manifest.widget, undefined);
  assert.equal(manifest.backend.apiVersion, 1);
  assert.notEqual(manifest.backend.entry, manifest.page.entry);
  assert.equal(
    await readFile(path.join(rootDir, manifest.web.style), "utf8"),
    await readFile(path.join(rootDir, manifest.page.style), "utf8"),
    "web/style.css must stay in sync with page/style.css",
  );

  const pngSig = Buffer.from("89504e470d0a1a0a", "hex");
  const icon = await readFile(path.join(rootDir, manifest.icon));
  assert.ok(icon.subarray(0, 8).equals(pngSig), "icon.png must have valid PNG signature");
  assert.ok(icon.length <= 128 * 1024, "icon.png must be <= 128 KiB");

  assert.ok(Array.isArray(manifest.screenshots) && manifest.screenshots.length <= 4, "screenshots must have <= 4 items");
  for (const s of manifest.screenshots) {
    const buf = await readFile(path.join(rootDir, s));
    assert.ok(buf.subarray(0, 8).equals(pngSig), `${s} must have valid PNG signature`);
    assert.ok(buf.length <= 512 * 1024, `${s} must be <= 512 KiB`);
  }

  // Ensure all packaged modules obey CodexHost Registry static scan & CSP rules
  for (const rel of [
    manifest.page.entry,
    manifest.web.entry,
    "page/dom.mjs",
    "page/modals.mjs",
    "page/tabs/servers.mjs",
    "page/tabs/targets.mjs",
    "page/tabs/autosync.mjs",
    "page/tabs/gateway.mjs",
    "page/tabs/project-backups.mjs",
    "shared/models.mjs",
    "shared/i18n.mjs",
    manifest.backend.entry,
    "backend/adapters.mjs",
    "backend/config-edit.mjs",
    "backend/dsh-yaml.mjs",
    "backend/hermes-yaml.mjs",
    "backend/oauth.mjs",
    "backend/probe.mjs",
    "backend/store.mjs",
    "backend/toml.mjs",
    "backend/watcher.mjs",
  ]) {
    const src = await readFile(path.join(rootDir, rel), "utf8");
    assert.doesNotMatch(src, /\beval\s*\(/u, `${rel} must not use eval()`);
    assert.doesNotMatch(src, /\bnew\s+Function\b/u, `${rel} must not use new Function`);
    assert.doesNotMatch(src, /\bchild_process\b/u, `${rel} must not reference child_process`);
    if (!rel.startsWith("backend/")) {
      assert.doesNotMatch(src, /\bimport\s*\(/, `${rel} must not use dynamic import()`);
    }
  }
});

test("parseMcpJsonInput handles standard mcpServers, OpenCode mcp, bare objects, and loopback detection", () => {
  const fromStd = parseMcpJsonInput(
    JSON.stringify({
      mcpServers: {
        filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\\Work"] },
        remoteApi: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer tok" } },
      },
    }),
  );
  assert.equal(fromStd.length, 2);
  assert.equal(fromStd[0].transport.type, "stdio");
  assert.equal(fromStd[1].transport.type, "http");

  const fromOpenCode = parseMcpJsonInput(
    JSON.stringify({
      mcp: {
        localTool: { type: "local", command: ["uvx", "mcp-server-git"], environment: { GIT_DIR: "/tmp" } },
      },
    }),
  );
  assert.equal(fromOpenCode.length, 1);
  assert.equal(fromOpenCode[0].transport.command, "uvx");
  assert.deepEqual(fromOpenCode[0].transport.args, ["mcp-server-git"]);
  assert.deepEqual(fromOpenCode[0].transport.env, { GIT_DIR: "/tmp" });

  assert.equal(
    isCodexhostLoopbackServer("codexhost", { type: "http", url: "http://127.0.0.1:4398/mcp" }),
    true,
  );
  assert.equal(
    isCodexhostLoopbackServer("github", { type: "http", url: "https://api.githubcopilot.com/mcp/" }),
    false,
  );

  const codexRepl = detectBuiltinMcp("node_repl", {
    type: "stdio",
    command: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.5083.0_x64__2p2nqsd0c76g0\\app\\resources\\cua_node\\bin\\node_repl.exe",
    args: [],
  });
  assert.equal(codexRepl.isBuiltin, true);
  assert.equal(codexRepl.vendor, "Codex");
  assert.equal(codexRepl.ownerTargetId, "codex");

  const magpie = detectBuiltinMcp("magpie-artifacts", {
    type: "stdio",
    command: "D:\\magpie\\magpie.exe",
    args: ["mcp", "artifacts"],
  });
  assert.equal(magpie.isBuiltin, false);
});

test("builtin vendor MCPs like Codex node_repl are excluded on import and protected from deletion on Codex", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-builtin-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".cursor"), { recursive: true });

  await writeFile(
    path.join(fakeHome, ".codex", "config.toml"),
    [
      "[mcp_servers.node_repl]",
      'command = "C:\\\\Program Files\\\\WindowsApps\\\\OpenAI.Codex_26.1120.5083.0_x64__2p2nqsd0c76g0\\\\app\\\\resources\\\\cua_node\\\\bin\\\\node_repl.exe"',
      "",
      "[mcp_servers.magpie-artifacts]",
      'command = "D:\\\\magpie\\\\magpie.exe"',
      'args = ["mcp", "artifacts"]',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(fakeHome, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        node_repl: {
          command: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.5083.0_x64__2p2nqsd0c76g0\\app\\resources\\cua_node\\bin\\node_repl.exe",
        },
      },
    }),
    "utf8",
  );

  try {
    const hub = createHubController({
      dataDir,
      readSettings: async () => ({ excludeBuiltinMcp: true, autoBackup: false }),
      home: fakeHome,
      platform: "win32",
    });

    // Import from Codex skips node_repl automatically
    const imp = await hub.importFromTarget({
      sourceTargetId: "codex",
      assignTargets: ["codex", "cursor"],
    });
    assert.equal(imp.added, 1);
    assert.equal(imp.skippedBuiltin, 1);
    assert.deepEqual(
      imp.overview.servers.map((s) => s.name),
      ["magpie-artifacts"],
    );

    // Even if node_repl was previously marked managed on BOTH codex and cursor (e.g. from v1.0.0),
    // syncing should remove it from cursor while protecting it in codex!
    const statePath = path.join(dataDir, "hub-state.json");
    const rawState = JSON.parse(await readFile(statePath, "utf8"));
    rawState.managedKeysByTarget.codex = ["node_repl", "magpie-artifacts"];
    rawState.managedKeysByTarget.cursor = ["node_repl"];
    await writeFile(statePath, JSON.stringify(rawState, null, 2), "utf8");

    const preview = await hub.previewSync();
    const codexDiff = preview.diffs.find((d) => d.targetId === "codex");
    const cursorDiff = preview.diffs.find((d) => d.targetId === "cursor");
    assert.deepEqual(codexDiff.removes, []);
    assert.ok(codexDiff.preservedUnmanaged.includes("node_repl"));
    assert.deepEqual(cursorDiff.removes, ["node_repl"]);

    await hub.applySync();
    const codexAfter = parseCodexMcpServers(
      await readFile(path.join(fakeHome, ".codex", "config.toml"), "utf8"),
    );
    const cursorAfter = JSON.parse(
      await readFile(path.join(fakeHome, ".cursor", "mcp.json"), "utf8"),
    );
    assert.ok(codexAfter.node_repl, "node_repl must remain intact in Codex config.toml");
    assert.equal(cursorAfter.mcpServers.node_repl, undefined, "node_repl should be cleaned from Cursor");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v1.1.0 as-is import produces 0 pending changes, scopes managed targets to existing files, and computes 4-state targetStatuses", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-v110-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".gemini", "config"), { recursive: true });
  // Empty dir only (no settings.json) -> should NOT be auto-enabled as managed target!
  await mkdir(path.join(fakeHome, ".qoder-cn"), { recursive: true });

  await writeFile(
    path.join(fakeHome, ".codex", "config.toml"),
    [
      "[mcp_servers.ssh-mcp]",
      'command = "node"',
      'args = ["ssh.mjs"]',
      "",
      "[mcp_servers.notion]",
      'url = "https://mcp.notion.com/mcp"',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(fakeHome, ".gemini", "config", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        "ssh-mcp": { command: "node", args: ["ssh.mjs"] },
      },
    }),
    "utf8",
  );

  try {
    const hub = createHubController({
      dataDir,
      readSettings: async () => ({ excludeBuiltinMcp: true, autoBackup: false }),
      home: fakeHome,
      platform: "win32",
    });

    const ov0 = await hub.buildOverview();
    const enabledIds = ov0.targets.filter((t) => t.enabled).map((t) => t.id).sort();
    assert.deepEqual(enabledIds, ["antigravity", "codex"]);
    assert.equal(ov0.targets.find((t) => t.id === "qoder").enabled, false);
    assert.equal(ov0.summary.newImportableCount, 2);

    // As-is import without assignTargets -> 0 unexpected pending changes!
    const imp = await hub.importFromTarget({ sourceTargetId: "all" });
    assert.equal(imp.added, 2);
    assert.equal(imp.overview.summary.pendingChanges, 0);

    const ssh = imp.overview.servers.find((s) => s.name === "ssh-mcp");
    const notion = imp.overview.servers.find((s) => s.name === "notion");
    assert.deepEqual([...ssh.targets].sort(), ["antigravity", "codex"]);
    assert.deepEqual(notion.targets, ["codex"]);
    assert.equal(ssh.targetStatuses.codex, "synced");
    assert.equal(ssh.targetStatuses.antigravity, "synced");
    assert.equal(notion.targetStatuses.codex, "synced");
    assert.equal(notion.targetStatuses.antigravity, "off");

    // Toggle notion ON for antigravity -> pending-add; toggle ssh OFF for antigravity -> pending-remove
    await hub.setServerTargets({ id: notion.id, targets: ["codex", "antigravity"] });
    const ov1 = await hub.setServerTargets({ id: ssh.id, targets: ["codex"] });
    assert.equal(ov1.servers.find((s) => s.id === notion.id).targetStatuses.antigravity, "pending-add");
    assert.equal(ov1.servers.find((s) => s.id === ssh.id).targetStatuses.antigravity, "pending-remove");
    assert.equal(ov1.summary.pendingChanges, 2);

    // Strict detection: ~/.gemini/config exists, so antigravity is detected, NOT gemini-cli;
    // ~/.qoder-cn empty dir does NOT falsely detect qoder!
    assert.equal(ov1.targets.find((t) => t.id === "gemini-cli").detected, false);
    assert.equal(ov1.targets.find((t) => t.id === "qoder").detected, false);

    // Adding Pi and Grok configs causes them to auto-detect and become active automatically on next scan
    await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });
    await writeFile(
      path.join(fakeHome, ".pi", "agent", "mcp.json"),
      JSON.stringify({ mcpServers: { playwright: { command: "npx", args: ["-y", "pw-mcp"] } } }),
      "utf8",
    );
    await mkdir(path.join(fakeHome, ".grok"), { recursive: true });
    await writeFile(
      path.join(fakeHome, ".grok", "config.toml"),
      '[mcp_servers.grok_tool]\ncommand = "node"\nargs = ["g.js"]\n',
      "utf8",
    );
    const ov3 = await hub.buildOverview();
    const pi = ov3.targets.find((t) => t.id === "pi");
    const grok = ov3.targets.find((t) => t.id === "grok");
    assert.equal(pi.detected, true);
    assert.equal(pi.enabled, true);
    assert.equal(pi.nativeCount, 1);
    assert.equal(grok.detected, true);
    assert.equal(grok.enabled, true);
    assert.equal(grok.nativeCount, 1);

    // v1.3.0: auto-enable when assigning targets to a disabled MCP + batch-targets add/remove
    await hub.toggleServer({ id: ssh.id, enabled: false });
    const afterSingle = await hub.setServerTargets({
      id: ssh.id,
      targets: ["codex", "pi"],
      autoEnable: true,
    });
    const sshReenabled = afterSingle.servers.find((s) => s.id === ssh.id);
    assert.equal(sshReenabled.enabled, true);
    assert.deepEqual([...sshReenabled.targets].sort(), ["codex", "pi"]);

    const batchAdd = await hub.batchUpdateTargets({
      ids: [ssh.id, notion.id],
      targetIds: ["antigravity", "pi"],
      mode: "add",
    });
    assert.equal(batchAdd.affected, 2);
    assert.ok(batchAdd.overview.servers.find((s) => s.id === notion.id).targets.includes("pi"));
    assert.ok(batchAdd.overview.servers.find((s) => s.id === notion.id).targets.includes("antigravity"));

    const batchRemove = await hub.batchUpdateTargets({
      ids: [ssh.id, notion.id],
      targetIds: ["pi"],
      mode: "remove",
    });
    assert.equal(batchRemove.affected, 2);
    assert.equal(batchRemove.overview.servers.find((s) => s.id === ssh.id).targets.includes("pi"), false);
    assert.equal(batchRemove.overview.servers.find((s) => s.id === notion.id).targets.includes("pi"), false);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.0.0 applySingleServer, revertSingleServer, and batchApplyTargets with skipExisting overwrite guard", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-v200-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".cursor"), { recursive: true });
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });

  await writeFile(
    path.join(fakeHome, ".codex", "config.toml"),
    [
      "[mcp_servers.notion]",
      'url = "https://mcp.notion.com/mcp"',
      "",
      "[mcp_servers.ssh-mcp]",
      'command = "node"',
      'args = ["ssh.mjs"]',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(fakeHome, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: { keep_native: { command: "node", args: ["keep.js"] } } }),
    "utf8",
  );
  // Pi already has a DIFFERENTLY configured `notion`!
  await writeFile(
    path.join(fakeHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({ mcpServers: { notion: { command: "npx", args: ["-y", "custom-notion-local"] } } }),
    "utf8",
  );

  try {
    const hub = createHubController({
      dataDir,
      readSettings: async () => ({ autoBackup: true, excludeBuiltinMcp: true }),
      home: fakeHome,
      platform: "win32",
    });

    const imp = await hub.importFromTarget({ sourceTargetId: "codex" });
    const notion = imp.overview.servers.find((s) => s.name === "notion");
    const ssh = imp.overview.servers.find((s) => s.name === "ssh-mcp");

    // Stage pending edits on BOTH notion and ssh, then apply ONLY notion!
    await hub.setServerTargets({ id: notion.id, targets: ["codex", "cursor"] });
    await hub.setServerTargets({ id: ssh.id, targets: ["codex", "cursor"] });

    const singleRes = await hub.applySingleServer({ id: notion.id });
    assert.equal(singleRes.updatedCount, 1);
    const cursorAfterSingle = JSON.parse(
      await readFile(path.join(fakeHome, ".cursor", "mcp.json"), "utf8"),
    );
    assert.ok(cursorAfterSingle.mcpServers.notion, "notion should be written to Cursor");
    assert.equal(cursorAfterSingle.mcpServers["ssh-mcp"], undefined, "ssh-mcp must NOT be written yet");
    assert.ok(cursorAfterSingle.mcpServers.keep_native, "unmanaged native entry must be preserved");

    // Revert ssh back to synced-only
    const afterRevert = await hub.revertSingleServer({ id: ssh.id });
    assert.deepEqual(afterRevert.servers.find((s) => s.id === ssh.id).targets, ["codex"]);

    // Batch Add both notion & ssh to Cursor & Pi with skipExisting = true:
    // Pi's differently-configured `notion` must be SKIPPED and preserved!
    const batchSafe = await hub.batchApplyTargets({
      ids: [notion.id, ssh.id],
      targetIds: ["cursor", "pi"],
      mode: "add",
      skipExisting: true,
    });
    assert.equal(batchSafe.skippedCount, 1);
    const piAfterSafe = JSON.parse(
      await readFile(path.join(fakeHome, ".pi", "agent", "mcp.json"), "utf8"),
    );
    assert.equal(piAfterSafe.mcpServers.notion.command, "npx", "Pi custom notion must be preserved");
    assert.equal(piAfterSafe.mcpServers["ssh-mcp"].command, "node", "ssh-mcp should be added to Pi");

    // Batch Add with skipExisting = false overwrites Pi's notion (with backup)
    const batchForce = await hub.batchApplyTargets({
      ids: [notion.id],
      targetIds: ["pi"],
      mode: "add",
      skipExisting: false,
    });
    assert.equal(batchForce.updatedCount, 1);
    const piAfterForce = JSON.parse(
      await readFile(path.join(fakeHome, ".pi", "agent", "mcp.json"), "utf8"),
    );
    assert.equal(piAfterForce.mcpServers.notion.url, "https://mcp.notion.com/mcp");

    // Batch Remove removes selected servers from Cursor while preserving keep_native
    const batchRm = await hub.batchApplyTargets({
      ids: [notion.id, ssh.id],
      targetIds: ["cursor"],
      mode: "remove",
    });
    assert.equal(batchRm.updatedCount, 1);
    const cursorAfterRm = JSON.parse(
      await readFile(path.join(fakeHome, ".cursor", "mcp.json"), "utf8"),
    );
    assert.equal(cursorAfterRm.mcpServers.notion, undefined);
    assert.equal(cursorAfterRm.mcpServers["ssh-mcp"], undefined);
    assert.ok(cursorAfterRm.mcpServers.keep_native);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.1.0 imports all same-name MCP config variants with automatic aliases and clean ownership transfer", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-v210-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  await mkdir(path.join(fakeHome, ".cursor"), { recursive: true });

  // Codex has HTTP `github`, Pi has stdio `github` (same name, DIFFERENT config!)
  await writeFile(
    path.join(fakeHome, ".codex", "config.toml"),
    '[mcp_servers.github]\nurl = "https://api.githubcopilot.com/mcp/"\n',
    "utf8",
  );
  await writeFile(
    path.join(fakeHome, ".pi", "agent", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
      },
    }),
    "utf8",
  );
  await writeFile(
    path.join(fakeHome, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: {} }),
    "utf8",
  );

  try {
    const hub = createHubController({
      dataDir,
      readSettings: async () => ({ autoBackup: true, excludeBuiltinMcp: true }),
      home: fakeHome,
      platform: "win32",
    });

    // 1. Overview discovers BOTH variants of `github` with suggested aliases!
    const ov0 = await hub.buildOverview();
    const ghCandidates = ov0.importCandidates.filter((c) => c.name === "github");
    assert.equal(ghCandidates.length, 2);
    assert.ok(ghCandidates.every((c) => c.hasVariants === true));
    assert.deepEqual(ghCandidates.map((c) => c.suggestedAlias).sort(), ["Codex", "Pi"]);

    // 2. Import ALL variants -> creates 2 cards with aliases, 0 pending changes!
    const imp = await hub.importFromTarget({
      sourceTargetId: "all",
      selectedVariants: ghCandidates.map((c) => c.variantKey),
    });
    assert.equal(imp.added, 2);
    assert.equal(imp.overview.summary.pendingChanges, 0);

    const ghCodex = imp.overview.servers.find((s) => s.name === "github" && s.alias === "Codex");
    const ghPi = imp.overview.servers.find((s) => s.name === "github" && s.alias === "Pi");
    assert.ok(ghCodex && ghPi);
    // Same-name variants must be grouped adjacently in overview.servers
    await hub.saveServer({
      name: "alpha-tool",
      enabled: true,
      transport: { type: "http", url: "https://alpha.example.com/mcp" },
      targets: [],
    });
    const ovGrouped = await hub.saveServer({
      name: "zeta-tool",
      enabled: true,
      transport: { type: "http", url: "https://zeta.example.com/mcp" },
      targets: [],
    });
    assert.deepEqual(
      ovGrouped.servers.map((s) => s.name),
      ["alpha-tool", "github", "github", "zeta-tool"],
      "Same-name MCP variants must be sorted and grouped adjacently",
    );
    assert.equal(ghCodex.targetStatuses.codex, "synced");
    assert.equal(ghCodex.targetStatuses.pi, "off");
    assert.equal(ghPi.targetStatuses.pi, "synced");
    assert.equal(ghPi.targetStatuses.codex, "off");

    // 3. Apply Codex variant to Cursor -> Cursor gets HTTP, Pi keeps stdio untouched!
    await hub.setServerTargets({ id: ghCodex.id, targets: ["codex", "cursor"] });
    const applyCursor = await hub.applySingleServer({ id: ghCodex.id });
    assert.equal(applyCursor.updatedCount, 1);
    const cursorCfg = JSON.parse(await readFile(path.join(fakeHome, ".cursor", "mcp.json"), "utf8"));
    const piCfg = JSON.parse(await readFile(path.join(fakeHome, ".pi", "agent", "mcp.json"), "utf8"));
    assert.equal(cursorCfg.mcpServers.github.url, "https://api.githubcopilot.com/mcp/");
    assert.equal(piCfg.mcpServers.github.command, "npx");

    // 4. Explicitly choose Pi on Codex variant -> shows amber `pending-update`, applying transfers ownership,
    //    auto-removes the superseded empty Pi variant, and clears the redundant auto-alias on the sole survivor!
    const stagedOverwrite = await hub.setServerTargets({
      id: ghCodex.id,
      targets: ["codex", "cursor", "pi"],
    });
    assert.equal(
      stagedOverwrite.servers.find((s) => s.id === ghCodex.id).targetStatuses.pi,
      "pending-update",
    );
    const appliedTransfer = await hub.applySingleServer({ id: ghCodex.id });
    assert.equal(appliedTransfer.updatedCount, 1);
    assert.equal(appliedTransfer.overview.summary.pendingChanges, 0);
    const survivor = appliedTransfer.overview.servers.find((s) => s.id === ghCodex.id);
    assert.equal(survivor.targetStatuses.pi, "synced");
    assert.equal(survivor.alias, "", "Sole surviving variant should clear redundant auto-alias");
    assert.equal(
      appliedTransfer.overview.servers.find((s) => s.id === ghPi.id),
      undefined,
      "Superseded empty same-name variant should be auto-removed",
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("surgical Codex TOML parser & updater preserves comments, model settings, and unmanaged MCPs", () => {
  const original = [
    "# Top comment must survive",
    'model = "gpt-5.4"',
    "",
    "[mcp_servers.keep_me]",
    'command = "node"',
    'args = ["keep.js"]',
    "",
    '[mcp_servers."ssh-mcp-server"]',
    'command = "npx"',
    'args = ["-y", "ssh-mcp"]',
    "",
    '[mcp_servers."ssh-mcp-server".env]',
    'SSH_HOST = "10.0.0.1"',
    "",
    "[profiles.fast]",
    'model_reasoning_effort = "low"',
    "",
  ].join("\n");

  const parsed = parseCodexMcpServers(original);
  assert.equal(Object.keys(parsed).length, 2);
  assert.equal(parsed["ssh-mcp-server"].transport.env.SSH_HOST, "10.0.0.1");

  const updated = updateCodexToml(
    original,
    {
      "ssh-mcp-server": {
        enabled: true,
        transport: { type: "stdio", command: "npx", args: ["-y", "ssh-mcp@2"], env: { SSH_HOST: "10.0.0.2" } },
      },
      notion: {
        enabled: true,
        transport: { type: "http", url: "https://mcp.notion.com/mcp", headers: { "X-Team": "eng" } },
      },
    },
    [],
  );

  assert.ok(updated.includes("# Top comment must survive"));
  assert.ok(updated.includes('model = "gpt-5.4"'));
  assert.ok(updated.includes("[profiles.fast]"));
  assert.ok(updated.includes("[mcp_servers.keep_me]"));
  assert.ok(updated.includes('SSH_HOST = "10.0.0.2"'));
  assert.ok(updated.includes('url = "https://mcp.notion.com/mcp"'));

  const reparsed = parseCodexMcpServers(updated);
  assert.equal(Object.keys(reparsed).length, 3);
  assert.deepEqual(reparsed["ssh-mcp-server"].transport.args, ["-y", "ssh-mcp@2"]);
  assert.equal(reparsed.notion.transport.url, "https://mcp.notion.com/mcp");
  assert.equal(reparsed.notion.transport.headers["X-Team"], "eng");

  // Removing managed entry must not touch keep_me
  const afterRemove = updateCodexToml(updated, {}, ["notion"]);
  const reparsed2 = parseCodexMcpServers(afterRemove);
  assert.equal(reparsed2.notion, undefined);
  assert.ok(reparsed2.keep_me);
});

test("end-to-end HubController: scan, import, sync across Codex/Claude/AGY/OpenCode, preserve unmanaged, backup & restore", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-test-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  const projectDir = path.join(tmpRoot, "project");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".gemini", "config"), { recursive: true });
  await mkdir(path.join(fakeHome, ".cursor"), { recursive: true });
  await mkdir(path.join(fakeHome, ".config", "opencode"), { recursive: true });
  await mkdir(projectDir, { recursive: true });

  // Seed existing native files with unmanaged entries and unrelated fields
  const origCodex = '# My Codex\nmodel = "o3"\n\n[mcp_servers.handcrafted]\ncommand = "node"\nargs = ["hand.js"]\n';
  await writeFile(path.join(fakeHome, ".codex", "config.toml"), origCodex, "utf8");
  await writeFile(
    path.join(fakeHome, ".claude.json"),
    JSON.stringify(
      {
        userID: "u-123",
        mcpServers: {
          "existing-tool": { command: "npx", args: ["-y", "existing-mcp"] },
          codexhost: { type: "http", url: "http://127.0.0.1:4398/mcp" },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(
    path.join(fakeHome, ".gemini", "config", "mcp_config.json"),
    JSON.stringify({ mcpServers: {} }, null, 2),
    "utf8",
  );
  await writeFile(
    path.join(fakeHome, ".config", "opencode", "opencode.json"),
    JSON.stringify({ theme: "dark", mcp: {} }, null, 2),
    "utf8",
  );

  try {
    const settings = { autoBackup: true, skipLoopbackCodexhost: true, httpProbeTimeoutMs: 2000 };
    const hub = createHubController({
      dataDir,
      readSettings: async () => settings,
      home: fakeHome,
      platform: "win32",
    });

    // 1. Scan & import from Claude Code
    const imported = await hub.importFromTarget({
      sourceTargetId: "claude-code",
      assignTargets: ["codex", "claude-code", "antigravity", "opencode"],
    });
    assert.equal(imported.added, 2);

    // Loopback server should NOT be auto-assigned to codex/antigravity/opencode
    const loopback = imported.overview.servers.find((s) => s.name === "codexhost");
    assert.equal(loopback.isLoopback, true);
    assert.deepEqual(loopback.targets, ["claude-code"]);

    // 2. Add a new HTTP MCP assigned to Codex, Antigravity, OpenCode
    await hub.saveServer({
      name: "docs-http",
      description: "Remote docs",
      enabled: true,
      transport: { type: "http", url: "https://docs.example.com/mcp", headers: { "X-Key": "abc" } },
      targets: ["codex", "antigravity", "opencode"],
    });

    // 3. Preview & apply sync
    const preview = await hub.previewSync();
    const codexDiff = preview.diffs.find((d) => d.targetId === "codex");
    assert.deepEqual(codexDiff.adds.sort(), ["docs-http", "existing-tool"]);
    assert.deepEqual(codexDiff.preservedUnmanaged, ["handcrafted"]);

    const syncRes = await hub.applySync();
    assert.equal(syncRes.errorCount, 0);
    assert.ok(syncRes.updatedCount >= 3);

    // Verify files written on disk
    const nextCodex = await readFile(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.ok(nextCodex.includes("# My Codex"));
    assert.ok(nextCodex.includes("[mcp_servers.handcrafted]"));
    assert.ok(nextCodex.includes("[mcp_servers.docs-http]"));

    const nextAgy = JSON.parse(
      await readFile(path.join(fakeHome, ".gemini", "config", "mcp_config.json"), "utf8"),
    );
    assert.equal(nextAgy.mcpServers["docs-http"].serverUrl, "https://docs.example.com/mcp");
    assert.equal(nextAgy.mcpServers["existing-tool"].command, "npx");

    const nextOpenCode = JSON.parse(
      await readFile(path.join(fakeHome, ".config", "opencode", "opencode.json"), "utf8"),
    );
    assert.equal(nextOpenCode.theme, "dark");
    assert.equal(nextOpenCode.mcp["existing-tool"].type, "local");
    assert.deepEqual(nextOpenCode.mcp["existing-tool"].command, ["npx", "-y", "existing-mcp"]);
    assert.equal(nextOpenCode.mcp["docs-http"].type, "remote");
    assert.equal(nextOpenCode.mcp["docs-http"].url, "https://docs.example.com/mcp");

    // 4. Disable `docs-http` and sync -> should remove managed key, keep unmanaged `handcrafted`
    const docsServer = syncRes.overview.servers.find((s) => s.name === "docs-http");
    await hub.toggleServer({ id: docsServer.id, enabled: false });
    await hub.applySync();

    const codexAfterDisable = parseCodexMcpServers(
      await readFile(path.join(fakeHome, ".codex", "config.toml"), "utf8"),
    );
    assert.equal(codexAfterDisable["docs-http"], undefined);
    assert.ok(codexAfterDisable.handcrafted);
    assert.ok(codexAfterDisable["existing-tool"]);

    // 5. Backups & restore
    const { backups } = await hub.listBackups();
    const codexBackups = backups.filter((b) => b.targetId === "codex");
    assert.ok(codexBackups.length >= 1);
    const oldestCodex = codexBackups[codexBackups.length - 1];
    await hub.restoreBackup({ backupId: oldestCodex.id });
    const restoredCodex = await readFile(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.equal(restoredCodex, origCodex);

    // 6. Project-level sync
    const projRes = await hub.syncProject({
      projectDir,
      formatIds: ["project-mcp-json", "project-codex", "project-opencode"],
    });
    assert.equal(projRes.results.filter((r) => r.status === "updated").length, 3);
    const projJson = JSON.parse(await readFile(path.join(projectDir, ".mcp.json"), "utf8"));
    assert.ok(projJson.mcpServers["existing-tool"]);
    assert.equal(projJson.mcpServers.codexhost, undefined, "Loopback MCP should not be exported to project");

    // 7. HTTP probe with ephemeral server
    const server = http.createServer((req, res) => {
      if (req.url === "/auth") {
        res.writeHead(401);
        res.end("unauthorized");
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
      }
    });
    await listenSafePort(server);
    const port = server.address().port;
    try {
      const okProbe = await hub.probeServer({
        server: { transport: { type: "http", url: `http://127.0.0.1:${port}/mcp` } },
      });
      assert.equal(okProbe.ok, true);
      assert.equal(okProbe.needsAuth, false);

      const authProbe = await hub.probeServer({
        server: { transport: { type: "http", url: `http://127.0.0.1:${port}/auth` } },
      });
      assert.equal(authProbe.ok, true);
      assert.equal(authProbe.needsAuth, true);
    } finally {
      server.close();
    }

    // 8. Backend activate(ctx) contract check
    const registered = new Map();
    const dispose = await activate({
      extensionId: "mcp-sync-hub",
      extensionDir: rootDir,
      dataDir,
      readSettings: async () => settings,
      writeSettings: async (v) => v,
      handle: (method, fn) => registered.set(method, fn),
    });
    assert.ok(registered.has("overview"));
    assert.ok(registered.has("sync/apply"));
    assert.equal(typeof dispose, "function");
    await dispose();
  } finally {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("packed dist zip passes CodexHost ZIP structure and CRC verification", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  const zipPath = path.join(rootDir, "dist", `${manifest.id}-${manifest.version}.zip`);
  const zip = await readFile(zipPath);
  const u16 = (off) => zip.readUInt16LE(off);
  const u32 = (off) => zip.readUInt32LE(off);

  // Locate EOCD
  let eocd = zip.length - 22;
  while (eocd >= 0 && u32(eocd) !== 0x06054b50) eocd--;
  assert.ok(eocd >= 0, "EOCD signature missing");
  const count = u16(eocd + 10);
  const cdStart = u32(eocd + 16);
  const cdSize = u32(eocd + 12);
  assert.equal(cdStart + cdSize, eocd, "Central directory bounds invalid");
  assert.ok(count >= 10);

  const names = new Set();
  let cur = cdStart;
  for (let i = 0; i < count; i++) {
    assert.equal(u32(cur), 0x02014b50);
    const method = u16(cur + 10);
    const crc = u32(cur + 16);
    const compSize = u32(cur + 20);
    const uncompSize = u32(cur + 24);
    const nameLen = u16(cur + 28);
    const localOff = u32(cur + 42);
    const name = zip.subarray(cur + 46, cur + 46 + nameLen).toString("utf8");
    assert.ok(!name.includes("\\"), `Backslash in ZIP entry: ${name}`);
    names.add(name);

    assert.equal(u32(localOff), 0x04034b50);
    const dataOff = localOff + 30 + nameLen + u16(localOff + 28);
    const comp = zip.subarray(dataOff, dataOff + compSize);
    const raw = method === 0 ? comp : inflateRawSync(comp);
    assert.equal(raw.length, uncompSize);
    assert.equal(crc32(raw) >>> 0, crc);
    assert.deepEqual(raw, await readFile(path.join(rootDir, name)), `${name} must match the current source bytes`);
    cur += 46 + nameLen + u16(cur + 30) + u16(cur + 32);
  }

  assert.ok(names.has("manifest.json"), "manifest.json must be at ZIP root");
  assert.ok(names.has("page/index.mjs"));
  assert.ok(names.has("page/dom.mjs"));
  assert.ok(names.has("page/modals.mjs"));
  assert.ok(names.has("page/tabs/servers.mjs"));
  assert.ok(names.has("page/tabs/targets.mjs"));
  assert.ok(names.has("page/tabs/autosync.mjs"));
  assert.ok(names.has("page/tabs/project-backups.mjs"));
  assert.equal(names.has("widget/index.mjs"), false);
  assert.ok(names.has("backend/index.mjs"));
  assert.ok(names.has("backend/watcher.mjs"));
  assert.ok(names.has("assets/icon.png"));
  assert.ok(names.has("assets/preview.png"));
});

test("v2.3.0 regression checks: unique same-ms backups, custom target owner cleanup, and project sync variant deduplication", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-v230-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  const projectDir = path.join(tmpRoot, "project");
  const customPath = path.join(tmpRoot, "custom-agent.json");
  await mkdir(fakeHome, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(customPath, JSON.stringify({ mcpServers: {} }), "utf8");

  try {
    const hub = createHubController({
      dataDir,
      readSettings: async () => ({ autoBackup: true, excludeBuiltinMcp: true }),
      home: fakeHome,
      platform: "win32",
    });

    // 1. Add custom target, apply an MCP, then remove custom target -> managedOwnersByTarget must be cleaned
    const ov1 = await hub.addCustomTarget({ name: "MyAgent", configPath: customPath, rootKey: "mcpServers" });
    const customTarget = ov1.targets.find((t) => t.custom);
    assert.ok(customTarget);

    await hub.saveServer({
      name: "shared-tool",
      alias: "Alt",
      enabled: true,
      transport: { type: "http", url: "https://alt.example.com/mcp" },
      targets: [],
    });
    const ov2 = await hub.saveServer({
      name: "shared-tool",
      alias: "",
      enabled: true,
      transport: { type: "http", url: "https://primary.example.com/mcp" },
      targets: [customTarget.id],
    });
    const primarySrv = ov2.servers.find((s) => s.name === "shared-tool" && !s.alias);
    await hub.applySingleServer({ id: primarySrv.id });

    // Rapid consecutive project syncs produce distinct backup IDs
    await hub.syncProject({ projectDir, formatIds: ["project-mcp-json"] });
    const projRes2 = await hub.syncProject({ projectDir, formatIds: ["project-mcp-json"] });
    const projRes3 = await hub.syncProject({ projectDir, formatIds: ["project-mcp-json"] });
    assert.deepEqual(projRes2.duplicateNames, ["shared-tool"]);
    assert.deepEqual(projRes3.duplicateNames, ["shared-tool"]);

    const projJson = JSON.parse(await readFile(path.join(projectDir, ".mcp.json"), "utf8"));
    assert.equal(
      projJson.mcpServers["shared-tool"].url,
      "https://primary.example.com/mcp",
      "Project sync should prefer unaliased primary variant deterministically",
    );

    const { backups } = await hub.listBackups();
    const projBackups = backups.filter((b) => b.targetId === "project-mcp-json");
    assert.ok(projBackups.length >= 2, "Consecutive backups must not overwrite each other");
    assert.equal(new Set(projBackups.map((b) => b.id)).size, projBackups.length);

    // Removing custom target cleans managedKeysByTarget and managedOwnersByTarget
    await hub.removeCustomTarget({ targetId: customTarget.id });
    const rawState = JSON.parse(await readFile(path.join(dataDir, "hub-state.json"), "utf8"));
    assert.equal(rawState.managedKeysByTarget[customTarget.id], undefined);
    assert.equal(rawState.managedOwnersByTarget[customTarget.id], undefined);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.4.0 auto-sync: existing-only scope, selected MCP filter, primary mode, builtin guard, and mass-wipe breaker", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-v240-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".cursor"), { recursive: true });
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });

  const codexFile = path.join(fakeHome, ".codex", "config.toml");
  const cursorFile = path.join(fakeHome, ".cursor", "mcp.json");
  const piFile = path.join(fakeHome, ".pi", "agent", "mcp.json");

  await writeFile(
    codexFile,
    [
      "[mcp_servers.notion]",
      'url = "https://mcp.notion.com/mcp"',
      "",
      "[mcp_servers.ssh-mcp]",
      'command = "node"',
      'args = ["ssh-v1.mjs"]',
      "",
    ].join("\n"),
    "utf8",
  );
  // Cursor has BOTH notion and ssh-mcp; Pi ONLY has ssh-mcp (no notion)
  await writeFile(
    cursorFile,
    JSON.stringify(
      {
        mcpServers: {
          notion: { url: "https://mcp.notion.com/mcp" },
          "ssh-mcp": { command: "node", args: ["ssh-v1.mjs"] },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(
    piFile,
    JSON.stringify(
      {
        mcpServers: {
          "ssh-mcp": { command: "node", args: ["ssh-v1.mjs"] },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({ autoBackup: true, excludeBuiltinMcp: true, enableAutoSync: true }),
    home: fakeHome,
    platform: "win32",
    watchDebounceMs: 5000,
  });

  try {
    await hub.importFromTarget({ sourceTargetId: "all" });

    // Enable bidirectional auto-sync with existing-only updateScope & all MCPs
    await hub.setAutoSyncConfig({
      enabled: true,
      mode: "bidirectional",
      updateScope: "existing-only",
      mcpScope: "all",
      targetIds: ["codex", "cursor", "pi"],
      syncAdditions: true,
      syncUpdates: true,
      syncRemovals: false,
    });

    // 1. Edit `notion` in Codex -> should update Cursor (already has notion), NOT install into Pi!
    await writeFile(
      codexFile,
      [
        "[mcp_servers.notion]",
        'url = "https://mcp.notion.com/mcp-v2"',
        "",
        "[mcp_servers.ssh-mcp]",
        'command = "node"',
        'args = ["ssh-v1.mjs"]',
        "",
      ].join("\n"),
      "utf8",
    );
    const res1 = await hub.handleWatchedTargetChange("codex");
    assert.equal(res1.propagated, 1);

    const cursorAfter1 = JSON.parse(await readFile(cursorFile, "utf8"));
    const piAfter1 = JSON.parse(await readFile(piFile, "utf8"));
    assert.equal(cursorAfter1.mcpServers.notion.url, "https://mcp.notion.com/mcp-v2");
    assert.equal(piAfter1.mcpServers.notion, undefined, "existing-only must NOT add notion to Pi");

    // 2. Restrict mcpScope to ONLY `notion` -> editing `ssh-mcp` in Codex must NOT propagate
    await hub.setAutoSyncConfig({ mcpScope: "selected", selectedMcpNames: ["notion"] });
    await writeFile(
      codexFile,
      [
        "[mcp_servers.notion]",
        'url = "https://mcp.notion.com/mcp-v2"',
        "",
        "[mcp_servers.ssh-mcp]",
        'command = "node"',
        'args = ["ssh-v2.mjs"]',
        "",
      ].join("\n"),
      "utf8",
    );
    const res2 = await hub.handleWatchedTargetChange("codex");
    assert.equal(res2.propagated, 0);
    const cursorAfter2 = JSON.parse(await readFile(cursorFile, "utf8"));
    assert.deepEqual(cursorAfter2.mcpServers["ssh-mcp"].args, ["ssh-v1.mjs"]);

    // 3. Primary mode (codex) -> editing `notion` in Cursor must NOT propagate back to Codex
    await hub.setAutoSyncConfig({ mode: "primary", primaryTargetId: "codex", mcpScope: "all" });
    cursorAfter2.mcpServers.notion.url = "https://mcp.notion.com/cursor-only";
    await writeFile(cursorFile, JSON.stringify(cursorAfter2, null, 2), "utf8");
    const res3 = await hub.handleWatchedTargetChange("cursor");
    assert.equal(res3.propagated, 0);
    const codexAfter3 = parseCodexMcpServers(await readFile(codexFile, "utf8"));
    assert.equal(codexAfter3.notion.transport.url, "https://mcp.notion.com/mcp-v2");

    // 4. Add a new MCP `figma` AND vendor builtin `node_repl` in Codex -> figma propagates, node_repl is skipped
    await writeFile(
      codexFile,
      [
        "[mcp_servers.notion]",
        'url = "https://mcp.notion.com/mcp-v2"',
        "",
        "[mcp_servers.ssh-mcp]",
        'command = "node"',
        'args = ["ssh-v2.mjs"]',
        "",
        "[mcp_servers.figma]",
        'url = "https://mcp.figma.com/mcp"',
        "",
        "[mcp_servers.node_repl]",
        'command = "C:\\\\Program Files\\\\WindowsApps\\\\OpenAI.Codex_26.1\\\\app\\\\resources\\\\cua_node\\\\bin\\\\node_repl.exe"',
        "",
      ].join("\n"),
      "utf8",
    );
    const res4 = await hub.handleWatchedTargetChange("codex");
    assert.equal(res4.propagated, 2);
    const piAfter4 = JSON.parse(await readFile(piFile, "utf8"));
    assert.equal(piAfter4.mcpServers.figma.url, "https://mcp.figma.com/mcp");
    assert.equal(piAfter4.mcpServers.node_repl, undefined, "Builtin node_repl must never propagate");

    // 5. Broken JSON in Cursor is blocked cleanly without throwing or overwriting peers
    await hub.setAutoSyncConfig({ mode: "bidirectional", syncRemovals: true });
    await writeFile(cursorFile, "{ broken json !!!", "utf8");
    const resBroken = await hub.handleWatchedTargetChange("cursor");
    assert.equal(resBroken.blocked, "parse-error");

    // 6. Mass-wipe circuit breaker: emptying all MCPs in Codex at once must be blocked
    await writeFile(codexFile, '# wiped\nmodel = "gpt-5"\n', "utf8");
    const resWipe = await hub.handleWatchedTargetChange("codex");
    assert.equal(resWipe.blocked, "mass-wipe-guard");
    const piAfterWipe = JSON.parse(await readFile(piFile, "utf8"));
    assert.ok(piAfterWipe.mcpServers.figma, "Mass-wipe guard must protect peer AIs");
  } finally {
    hub.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("McpFileWatcher: real fs.watch debounce coalescing, atomic rename saves, self-write suppression, and target updates", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-watcher-"));
  const dirA = path.join(tmpRoot, "dirA");
  const dirB = path.join(tmpRoot, "dirB");
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  const fileA = path.join(dirA, "mcp.json");
  const fileB = path.join(dirB, "config.json");
  await writeFile(fileA, "{}", "utf8");
  await writeFile(fileB, "{}", "utf8");

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (pred, timeoutMs = 2000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return true;
      await sleep(30);
    }
    return false;
  };

  const events = [];
  const watcher = new McpFileWatcher({
    debounceMs: 250,
    onTargetChanged: (id) => {
      events.push(id);
    },
  });

  try {
    watcher.setTargets([{ id: "alpha", configPath: fileA }]);
    assert.equal(watcher.dirWatchers.size, 1);

    // 1. Rapid burst writes + atomic rename coalesce into 1 notification; unrelated sibling files are ignored
    await writeFile(path.join(dirA, "unrelated.json"), '{"x":1}', "utf8");
    await writeFile(fileA, '{"v":1}', "utf8");
    await atomicWriteText(fileA, '{"v":2}');
    const gotFirst = await waitFor(() => events.length >= 1);
    assert.equal(gotFirst, true, "Watcher should trigger on atomic rename write");
    await sleep(320);
    assert.deepEqual(events, ["alpha"], "Burst writes should coalesce into a single debounced event");

    // 2. Self-write suppression ignores writes during holdMs window
    events.length = 0;
    watcher.markSelfWrite("alpha", 600, '{"v":3}');
    await atomicWriteText(fileA, '{"v":3}');
    await sleep(320);
    assert.deepEqual(events, [], "Suppressed self-write must not trigger callback");

    // 3. Dynamically updating targets adds dirB and closes dirA cleanly
    watcher.setTargets([{ id: "beta", configPath: fileB }]);
    assert.equal(watcher.dirWatchers.size, 1);
    await atomicWriteText(fileB, '{"b":1}');
    const gotBeta = await waitFor(() => events.includes("beta"));
    assert.equal(gotBeta, true, "Updated target directory should trigger watcher");

    // Verify no leftover .mcphub.tmp.* files exist after atomic writes
    const filesInA = await readdir(dirA);
    const filesInB = await readdir(dirB);
    assert.equal(filesInA.some((f) => f.includes(".mcphub.tmp.")), false);
    assert.equal(filesInB.some((f) => f.includes(".mcphub.tmp.")), false);
  } finally {
    watcher.dispose();
    assert.equal(watcher.dirWatchers.size, 0);
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("auto-sync advanced branches & regressions: single removal, broadcast scope, variant isolation, dynamic watcher refresh, and backup restore", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-adv-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  await mkdir(path.join(fakeHome, ".copilot"), { recursive: true });

  const codexFile = path.join(fakeHome, ".codex", "config.toml");
  const piFile = path.join(fakeHome, ".pi", "agent", "mcp.json");
  const copilotFile = path.join(fakeHome, ".copilot", "mcp-config.json");

  // Codex and Pi share `shared_mcp` (same config) AND have DIFFERENT variants of `github`;
  // Copilot initially has neither.
  await writeFile(
    codexFile,
    [
      "[mcp_servers.shared_mcp]",
      'url = "https://shared.example.com/v1"',
      "",
      "[mcp_servers.github]",
      'url = "https://github.codex.example.com/mcp"',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    piFile,
    JSON.stringify(
      {
        mcpServers: {
          shared_mcp: { url: "https://shared.example.com/v1" },
          github: { command: "npx", args: ["-y", "local-github-mcp"] },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(copilotFile, JSON.stringify({ mcpServers: {} }, null, 2), "utf8");

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({ autoBackup: true, excludeBuiltinMcp: true, enableAutoSync: true }),
    home: fakeHome,
    platform: "win32",
    watchDebounceMs: 5000,
  });

  try {
    await hub.importFromTarget({ sourceTargetId: "all" });

    // Enable auto-sync with broadcast scope (all-selected) and syncRemovals = true
    const ovOn = await hub.setAutoSyncConfig({
      enabled: true,
      mode: "bidirectional",
      updateScope: "all-selected",
      mcpScope: "all",
      targetIds: ["codex", "pi", "copilot"],
      syncAdditions: true,
      syncUpdates: true,
      syncRemovals: true,
    });
    assert.equal(ovOn.autoSync.watchingCount, 3);

    // 1. Update `shared_mcp` in Codex with `all-selected` -> updates Pi AND broadcasts to Copilot!
    await writeFile(
      codexFile,
      [
        "[mcp_servers.shared_mcp]",
        'url = "https://shared.example.com/v2"',
        "",
        "[mcp_servers.github]",
        'url = "https://github.codex.example.com/mcp-v2"',
        "",
      ].join("\n"),
      "utf8",
    );
    await hub.handleWatchedTargetChange("codex");

    const piAfterUpdate = JSON.parse(await readFile(piFile, "utf8"));
    const copilotAfterUpdate = JSON.parse(await readFile(copilotFile, "utf8"));
    assert.equal(piAfterUpdate.mcpServers.shared_mcp.url, "https://shared.example.com/v2");
    assert.equal(copilotAfterUpdate.mcpServers.shared_mcp.url, "https://shared.example.com/v2");
    // Variant isolation: Pi's distinct stdio `github` must NOT be overwritten by Codex's HTTP `github`!
    assert.equal(
      piAfterUpdate.mcpServers.github.command,
      "npx",
      "Distinct same-name variant on Pi must remain isolated",
    );

    // 2. Single-MCP removal (`syncRemovals: true`): remove `shared_mcp` from Codex -> removes from Pi & Copilot
    await writeFile(
      codexFile,
      [
        "[mcp_servers.github]",
        'url = "https://github.codex.example.com/mcp-v2"',
        "",
      ].join("\n"),
      "utf8",
    );
    const rmRes = await hub.handleWatchedTargetChange("codex");
    assert.equal(rmRes.propagated, 2);
    const piAfterRm = JSON.parse(await readFile(piFile, "utf8"));
    const copilotAfterRm = JSON.parse(await readFile(copilotFile, "utf8"));
    assert.equal(piAfterRm.mcpServers.shared_mcp, undefined);
    assert.equal(copilotAfterRm.mcpServers.shared_mcp, undefined);
    assert.equal(piAfterRm.mcpServers.github.command, "npx");

    // 3. Adding & removing a custom target dynamically updates active watcher count
    const customDir = path.join(tmpRoot, "custom-agent-dir");
    await mkdir(customDir, { recursive: true });
    const customFile = path.join(customDir, "mcp.json");
    await writeFile(customFile, JSON.stringify({ mcpServers: {} }), "utf8");
    await hub.setAutoSyncConfig({ targetIds: null });
    const ovAddCustom = await hub.addCustomTarget({ name: "CustomWatch", configPath: customFile });
    assert.equal(ovAddCustom.autoSync.watchingCount, 4);
    const customId = ovAddCustom.targets.find((t) => t.custom).id;
    const ovRmCustom = await hub.removeCustomTarget({ targetId: customId });
    assert.equal(ovRmCustom.autoSync.watchingCount, 3);

    // 4. Restoring a Copilot backup
    const { backups } = await hub.listBackups();
    const copilotBackup = backups.find((b) => b.targetId === "copilot");
    assert.ok(copilotBackup);
    const restored = await hub.restoreBackup({ backupId: copilotBackup.id });
    assert.equal(restored.restored.targetId, "copilot");
  } finally {
    hub.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function createJsonConfig(servers) {
  return JSON.stringify({ mcpServers: servers }, null, 2) + "\n";
}

async function createTemporaryHub(t, settings = {}) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-review-"));
  const home = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  const platform = "win32";
  const hub = createHubController({
    dataDir,
    readSettings: async () => ({ autoBackup: true, enableBuiltinOAuth: false, ...settings }),
    home,
    platform,
    watchDebounceMs: 5000,
  });
  t.after(async () => {
    hub.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const targets = new Map(getBuiltinTargets(home, platform).map((target) => [
    target.id, { ...target, configPath: target.defaultPath },
  ]));
  return { hub, store: new HubStore(dataDir), home, targets };
}

async function writeConfig(configPath, content) {
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, content, "utf8");
}

for (const applyMode of ["single", "batch", "sync"]) {
  test(`Same-name ownership: ${applyMode} identical apply splits 12 AIs into 10 + 2 without rewriting files`, async (t) => {
    const { hub, store, targets } = await createTemporaryHub(t, { enableAutoSync: false });
    const twelve = [...targets.values()].filter((tg) =>
      tg.format === "standard-json" && tg.rootKey === "mcpServers",
    ).slice(0, 11).concat(targets.get("vscode"));
    assert.equal(twelve.length, 12);
    const originals = new Map();
    for (const tg of twelve) {
      const text = JSON.stringify({ [tg.rootKey]: { context7: { type: "http", url: "https://example.com/context7" } } });
      await writeConfig(tg.configPath, text);
      originals.set(tg.id, text);
    }
    // This ownership fixture explicitly reviews WorkBuddy's candidate file;
    // global import must not silently grant sync consent to an unknown path.
    if (twelve.some((tg) => tg.id === "workbuddy")) {
      await hub.setTargetEnabled({ targetId: "workbuddy", enabled: true, configPath: targets.get("workbuddy").configPath });
    }
    const imported = await hub.importFromTarget({ sourceTargetId: "all" });
    const first = imported.overview.servers.find((s) => s.name === "context7");
    assert.equal(Object.values(first.targetStatuses).filter((s) => s === "synced").length, 12);
    const staged = await hub.saveServer({
      name: "context7", alias: "Account 2", enabled: true,
      transport: first.transport, targets: ["pi", "vscode"],
    });
    const second = staged.servers.find((s) => s.alias === "Account 2");
    assert.equal(second.targetStatuses.pi, "pending-update");
    assert.equal(second.targetStatuses.vscode, "pending-update");
    const result = applyMode === "single"
      ? await hub.applySingleServer({ id: second.id })
      : applyMode === "batch"
        ? await hub.batchApplyTargets({ ids: [second.id], targetIds: ["pi", "vscode"] })
        : await hub.applySync({ targetIds: ["pi", "vscode"] });
    assert.equal(result.errorCount, 0);
    assert.equal(result.updatedCount, 0, "identical content needs no native file write");
    const overview = await hub.buildOverview();
    for (const [id, count] of [[first.id, 10], [second.id, 2]]) {
      assert.equal(Object.values(overview.servers.find((s) => s.id === id).targetStatuses)
        .filter((s) => s === "synced").length, count);
    }
    const saved = await store.load();
    assert.deepEqual(saved.servers.find((s) => s.id === first.id).targets.sort(),
      twelve.map((tg) => tg.id).filter((id) => id !== "pi" && id !== "vscode").sort());
    for (const tg of twelve) {
      assert.equal(await readFile(tg.configPath, "utf8"), originals.get(tg.id));
      const owners = overview.servers.filter((s) => s.targetStatuses[tg.id] === "synced");
      assert.equal(owners.length, 1);
      assert.equal(saved.managedOwnersByTarget[tg.id].context7, owners[0].id);
    }
    assert.equal((await hub.listBackups()).backups.length, 0);
    const reverted = await hub.revertSingleServer({ id: first.id });
    assert.equal(reverted.servers.find((s) => s.id === first.id).targetStatuses.pi, "off",
      "revert cannot reclaim a matching config owned by another account");
  });
}

for (const [applyMode, legacyOwner] of [
  ["single", false], ["batch", false], ["sync", false],
  ["single", true], ["batch", true], ["sync", true],
]) {
  test(`Same-name ownership: ${applyMode} preserves a draft beside an unchanged owner (legacy ${legacyOwner})`, async (t) => {
    const { hub, store, targets } = await createTemporaryHub(t, { enableAutoSync: false });
    const piPath = targets.get("pi").configPath;
    const cursorPath = targets.get("cursor").configPath;
    const original = createJsonConfig({ demo: { url: "https://example.com/active" } });
    const draftTransport = { type: "http", url: "https://example.com/draft" };
    const staged = await hub.saveServer({ name: "demo", alias: "Draft", transport: draftTransport });
    const draft = staged.servers[0];
    await writeConfig(piPath, original);
    await writeConfig(cursorPath, original);
    const imported = await hub.importFromTarget({ sourceTargetId: "all" });
    const active = imported.overview.servers.find((s) => s.id !== draft.id);
    await hub.setServerTargets({ id: draft.id, targets: ["pi"] });
    const tokenPath = path.join(store.dataDir, "oauth-tokens.json");
    const tokens = { [`card:${draft.id}`]: { serverId: draft.id, serverUrl: draftTransport.url, accessToken: "fixture-token" } };
    await writeConfig(tokenPath, JSON.stringify(tokens));
    const piOnly = await hub.setServerTargets({ id: active.id, targets: ["pi"] });
    assert.equal(piOnly.servers.find((s) => s.id === active.id).targetStatuses.pi, "synced");
    if (legacyOwner) {
      const legacy = await store.load();
      delete legacy.managedOwnersByTarget.pi;
      await store.save(legacy);
    }

    const result = applyMode === "single"
      ? await hub.applySingleServer({ id: active.id })
      : applyMode === "batch"
        ? await hub.batchApplyTargets({ ids: [active.id], targetIds: ["pi"] })
        : await hub.applySync({ targetIds: ["pi", "cursor"] });

    assert.equal(result.errorCount, 0);
    assert.equal(result.updatedCount, applyMode === "batch" ? 0 : 1);
    assert.deepEqual(result.overview.servers.find((s) => s.id === draft.id)?.targets, ["pi"]);
    assert.equal(result.overview.servers.find((s) => s.id === active.id).targetStatuses.pi, "synced");
    assert.deepEqual(JSON.parse(await readFile(tokenPath, "utf8")), tokens);
    assert.equal(await readFile(piPath, "utf8"), original);
    if (applyMode !== "batch") {
      assert.equal((await readTargetConfig(targets.get("cursor"))).servers.demo, undefined);
    }
  });
}

test("Same-name ownership: revert matches native config after its owner card is deleted", async (t) => {
  const { hub, targets } = await createTemporaryHub(t, { enableAutoSync: false });
  const piPath = targets.get("pi").configPath;
  const original = createJsonConfig({ demo: { url: "https://example.com/demo" } });
  await writeConfig(piPath, original);
  const imported = await hub.importFromTarget({ sourceTargetId: "all" });
  const active = imported.overview.servers[0];
  const staged = await hub.saveServer({ name: active.name, alias: "Draft", transport: active.transport, targets: ["pi"] });
  const draft = staged.servers.find((s) => s.id !== active.id);

  const whileOwned = await hub.revertSingleServer({ id: draft.id });
  assert.deepEqual(whileOwned.servers.find((s) => s.id === draft.id).targets, []);
  await hub.setServerTargets({ id: draft.id, targets: ["pi"] });
  await hub.deleteServer({ id: active.id });

  const afterDelete = await hub.revertSingleServer({ id: draft.id });
  assert.deepEqual(afterDelete.servers[0].targets, ["pi"]);
  assert.equal(afterDelete.servers[0].targetStatuses.pi, "synced");
  assert.equal(await readFile(piPath, "utf8"), original);
});

test("Same-name ownership: legacy overlapping claims have one stable synced owner", async (t) => {
  const { hub, store, targets } = await createTemporaryHub(t, { enableAutoSync: false });
  await writeConfig(targets.get("pi").configPath,
    JSON.stringify({ mcpServers: { context7: { url: "https://example.com/context7" } } }));
  const imported = await hub.importFromTarget({ sourceTargetId: "all" });
  const first = imported.overview.servers[0];
  const staged = await hub.saveServer({
    name: "context7", alias: "Account 2", transport: first.transport, targets: ["pi"],
  });
  const second = staged.servers.find((s) => s.alias === "Account 2");
  const legacy = await store.load();
  legacy.managedOwnersByTarget = {};
  await store.save(legacy);
  const overview = await hub.buildOverview();
  assert.equal(overview.servers.find((s) => s.id === first.id).targetStatuses.pi, "synced");
  assert.equal(overview.servers.find((s) => s.id === second.id).targetStatuses.pi, "pending-update");
  const result = await hub.applySingleServer({ id: second.id });
  assert.equal(result.overview.servers.length, 1, "superseded empty variant is removed");
  assert.equal(result.overview.servers[0].id, second.id);
  assert.equal(result.overview.servers[0].targetStatuses.pi, "synced");
});

for (const finalMatchesNative of [false, true]) {
  test(`Same-name ownership: batch has one surviving winner across targets (native match ${finalMatchesNative})`, async (t) => {
    const { hub, store, targets } = await createTemporaryHub(t, { enableAutoSync: false });
    for (const id of ["pi", "cursor"]) {
      await writeConfig(targets.get(id).configPath,
        JSON.stringify({ mcpServers: { context7: { url: "https://example.com/original" } } }));
    }
    const imported = await hub.importFromTarget({ sourceTargetId: "all" });
    const first = imported.overview.servers[0];
    await hub.saveServer({
      name: "context7", alias: "Account 2", targets: [],
      transport: { type: "http", url: "https://example.com/second" },
    });
    const staged = await hub.saveServer({
      name: "context7", alias: "Account 3", targets: [],
      transport: { type: "http", url: `https://example.com/${finalMatchesNative ? "original" : "third"}` },
    });
    const winner = staged.servers.find((s) => s.alias === "Account 3");
    const result = await hub.batchApplyTargets({
      ids: staged.servers.map((s) => s.id), targetIds: ["pi", "cursor"], skipExisting: false,
    });
    assert.equal(result.errorCount, 0);
    assert.equal(result.updatedCount, finalMatchesNative ? 0 : 2);
    assert.deepEqual(result.overview.servers.map((s) => s.id), [winner.id]);
    assert.equal(result.overview.servers.some((s) => s.id === first.id), false);
    const saved = await store.load();
    for (const id of ["pi", "cursor"]) {
      assert.equal(saved.managedOwnersByTarget[id].context7, winner.id);
      assert.equal(result.overview.servers[0].targetStatuses[id], "synced");
      const native = await readTargetConfig(targets.get(id));
      assert.equal(native.servers.context7.transport.url, winner.transport.url);
    }
  });
}

test("Same-name ownership: failed target reads do not transfer the active account", async (t) => {
  const { hub, store, targets } = await createTemporaryHub(t, { enableAutoSync: false });
  const configPath = targets.get("pi").configPath;
  await writeConfig(configPath, JSON.stringify({ mcpServers: { context7: { url: "https://example.com/first" } } }));
  const imported = await hub.importFromTarget({ sourceTargetId: "all" });
  const first = imported.overview.servers[0];
  const staged = await hub.saveServer({
    name: "context7", alias: "Account 2", targets: ["pi"],
    transport: { type: "http", url: "https://example.com/second" },
  });
  const second = staged.servers.find((s) => s.alias === "Account 2");
  await writeFile(configPath, "{broken", "utf8");
  for (const mode of ["single", "batch"]) {
    const result = mode === "single" ? await hub.applySingleServer({ id: second.id })
      : await hub.batchApplyTargets({ ids: [second.id], targetIds: ["pi"], skipExisting: false });
    assert.equal(result.errorCount, 1);
    const saved = await store.load();
    assert.equal(saved.managedOwnersByTarget.pi.context7, first.id);
    assert.deepEqual(saved.servers.find((s) => s.id === first.id).targets, ["pi"]);
    assert.equal(await readFile(configPath, "utf8"), "{broken");
  }
});

test("Auto-Sync batches adds, updates, and removals into one backup and write per destination", async (t) => {
  const { hub, store, targets } = await createTemporaryHub(t);
  const sourceId = "codex";
  const destinationIds = ["pi", "claude-code", "copilot"];
  const sourceFile = targets.get(sourceId).configPath;
  const initialDest = createJsonConfig({ updated: { command: "old" }, removed: { command: "remove-me" } });
  await writeConfig(sourceFile, '[mcp_servers.updated]\ncommand = "old"\n[mcp_servers.removed]\ncommand = "remove-me"\n');
  for (const id of destinationIds) await writeConfig(targets.get(id).configPath, initialDest);
  await hub.importFromTarget({ sourceTargetId: "all" });
  await hub.setAutoSyncConfig({
    enabled: true,
    targetIds: [sourceId, ...destinationIds],
    syncAdditions: true,
    syncUpdates: true,
    syncRemovals: true,
  });

  const createBackup = HubStore.prototype.createBackup;
  t.mock.method(HubStore.prototype, "createBackup", function (params) {
    if (params.targetId === "copilot") throw new Error("Backup unavailable");
    return createBackup.call(this, params);
  });
  const markSelfWrite = t.mock.method(McpFileWatcher.prototype, "markSelfWrite");
  await writeFile(sourceFile, '[mcp_servers.updated]\ncommand = "new"\n[mcp_servers.added]\ncommand = "add-me"\n', "utf8");
  assert.deepEqual(await hub.handleWatchedTargetChange(sourceId), { propagated: 6 });

  assert.deepEqual(markSelfWrite.mock.calls.map(({ arguments: [id] }) => id), [
    "pi", "pi", "claude-code", "claude-code",
  ]);
  const { backups } = await hub.listBackups();
  assert.deepEqual(backups.map(({ targetId }) => targetId).sort(), ["claude-code", "pi"]);
  const persisted = await store.load();
  for (const backup of backups) {
    assert.equal(await readFile(path.join(store.backupsDir, backup.payloadFile), "utf8"), initialDest);
    const { servers } = await readTargetConfig(targets.get(backup.targetId));
    assert.deepEqual(Object.keys(servers).sort(), ["added", "updated"]);
    assert.equal(servers.added.transport.command, "add-me");
    assert.equal(servers.updated.transport.command, "new");
    assert.deepEqual(Object.keys(persisted.managedOwnersByTarget[backup.targetId]).sort(), ["added", "updated"]);
  }
  assert.equal(await readFile(targets.get("copilot").configPath, "utf8"), initialDest);
  assert.deepEqual(Object.keys(persisted.managedOwnersByTarget.copilot).sort(), ["removed", "updated"]);
  const { autoSyncLogs } = await hub.buildOverview();
  assert.deepEqual(autoSyncLogs.map(({ action }) => action), ["remove", "update", "add"]);
  for (const log of autoSyncLogs) {
    assert.deepEqual(log.destNames, ["Pi", "Claude Code"]);
  }
});

test("Auto-Sync propagates enabled toggles to DeepSeek, Hermes, Codex, and OpenCode", async (t) => {
  const { hub, targets } = await createTemporaryHub(t);
  const sourceId = "pi";
  const destinationIds = ["deepseek-desktop", "hermes", "codex", "opencode"];
  const source = targets.get(sourceId);
  const toolbox = { enabled: true, transport: { type: "stdio", command: "toolbox", args: [] } };
  for (const id of [sourceId, ...destinationIds]) {
    await applyTargetMutations(targets.get(id), { toolbox }, []);
  }
  const initialTransports = new Map();
  for (const id of destinationIds) {
    const { servers } = await readTargetConfig(targets.get(id));
    initialTransports.set(id, servers.toolbox.transport);
  }
  await hub.importFromTarget({ sourceTargetId: "all" });
  await hub.setAutoSyncConfig({
    enabled: true,
    updateScope: "existing-only",
    targetIds: [sourceId, ...destinationIds],
    syncUpdates: true,
  });

  for (const enabled of [false, true]) {
    await writeFile(source.configPath, createJsonConfig({ toolbox: { command: "toolbox", enabled } }), "utf8");
    assert.deepEqual(await hub.handleWatchedTargetChange(sourceId), { propagated: destinationIds.length });
    for (const id of destinationIds) {
      const { servers } = await readTargetConfig(targets.get(id));
      assert.equal(servers.toolbox.enabled, enabled, id);
      assert.deepEqual(servers.toolbox.transport, initialTransports.get(id), id);
    }
  }
});

test("Backup restore suppresses the exact metadata target before writing, even when its ID ends in _pi", async (t) => {
  const { hub, store, home, targets } = await createTemporaryHub(t);
  const targetId = "custom-my_pi";
  const configPath = path.join(home, "custom.json");
  const piFile = targets.get("pi").configPath;
  const initial = createJsonConfig({ toolbox: { command: "new" } });
  const original = createJsonConfig({ toolbox: { command: "old" } });
  await writeConfig(configPath, initial);
  await writeConfig(piFile, initial);
  const state = await store.load();
  state.customTargets = [{ id: targetId, name: "Custom Pi", configPath }];
  await store.save(state);
  const backup = await store.createBackup({ targetId, targetName: "Custom Pi", configPath, content: original });
  assert.ok(backup.id.endsWith("_pi"));

  const markSelfWrite = McpFileWatcher.prototype.markSelfWrite;
  const marks = [];
  t.mock.method(McpFileWatcher.prototype, "markSelfWrite", function (id, holdMs) {
    marks.push([id, readFileSync(configPath, "utf8")]);
    return markSelfWrite.call(this, id, holdMs);
  });
  for (const invalidId of ["", "../pi", "nested\\pi", "pi:stream"]) {
    await assert.rejects(hub.restoreBackup({ backupId: invalidId }), /Invalid backup ID/);
  }
  const { restored } = await hub.restoreBackup({ backupId: backup.id });
  assert.equal(restored.targetId, targetId);
  assert.deepEqual(marks, [[targetId, initial], [targetId, original]]);
  assert.equal(await readFile(configPath, "utf8"), original);
  assert.equal(await readFile(piFile, "utf8"), initial);
});

test("UTF-8 BOM JSON, ZCode JSON, and VS Code JSONC configs can be read and updated", async (t) => {
  const { targets } = await createTemporaryHub(t);
  const entry = { command: "before" };
  const fixtures = {
    pi: JSON.stringify({ mcpServers: { toolbox: entry }, unrelated: true }),
    zcode: JSON.stringify({ mcp: { servers: { toolbox: entry } }, unrelated: true }),
    vscode: '{\n // VS Code config\n "servers": { "toolbox": { "type": "stdio", "command": "before", }, },\n "unrelated": true,\n}',
  };
  assert.equal(parseJsonc("\uFEFF" + fixtures.vscode).servers.toolbox.command, "before");
  for (const [id, text] of Object.entries(fixtures)) {
    const target = targets.get(id);
    const content = "\uFEFF" + text;
    await writeConfig(target.configPath, content);
    const before = await readTargetConfig(target);
    assert.equal(before.error, null, id);
    assert.equal(before.rawText, content, id);
    assert.equal(before.servers.toolbox.transport.command, "before", id);
    const { nextText } = await applyTargetMutations(target, {
      toolbox: { enabled: true, transport: { type: "stdio", command: "after" } },
    }, []);
    assert.equal(JSON.parse(nextText).unrelated, true, id);
    const after = await readTargetConfig(target);
    assert.equal(after.error, null, id);
    assert.equal(after.servers.toolbox.transport.command, "after", id);
  }
});

test("Malformed Codex TOML trips the Auto-Sync parse circuit breaker and preserves the baseline", async (t) => {
  const { hub, targets } = await createTemporaryHub(t);
  const codex = targets.get("codex");
  const pi = targets.get("pi");
  const original = '[mcp_servers.toolbox]\ncommand = "before"\n';
  const piOriginal = createJsonConfig({ toolbox: { command: "before" } });
  await writeConfig(codex.configPath, original);
  await writeConfig(pi.configPath, piOriginal);
  await hub.importFromTarget({ sourceTargetId: "all" });
  await hub.setAutoSyncConfig({ enabled: true, targetIds: ["codex", "pi"], syncUpdates: true, syncRemovals: true });

  for (const [text, error] of [
    ['[mcp_servers.toolbox\ncommand = "after"\n', /section header/],
    ['[mcp_servers.toolbox]\ncommand = "after\n', /quoted string/],
    ["[mcp_servers.toolbox]\ncommand = 'after\n", /quoted string/],
    [original + 'args = [\n "after",\n', /missing closing "\]"/],
    [original + 'env = {\n KEY = "after"\n', /missing closing "}"/],
    ['notes = """\n' + original, /unclosed multiline string/],
  ]) {
    assert.throws(() => parseCodexMcpServers(text), error);
    await writeFile(codex.configPath, text, "utf8");
    const snapshot = await readTargetConfig(codex);
    assert.match(snapshot.error, /^TOML parse error at line \d+:/);
    assert.match(snapshot.error, error);
    assert.deepEqual(await hub.handleWatchedTargetChange("codex"), { propagated: 0, blocked: "parse-error" });
    assert.equal(await readFile(pi.configPath, "utf8"), piOriginal);
  }
  assert.equal((await hub.listBackups()).backups.length, 0);
  const { autoSyncLogs } = await hub.buildOverview();
  assert.equal(autoSyncLogs.length, 6);
  assert.ok(autoSyncLogs.every((log) => log.status === "blocked" && /^TOML parse error/.test(log.detail)));

  await writeFile(codex.configPath, [
    'notes = """',
    '[mcp_servers.fake',
    '"""',
    '[mcp_servers.toolbox] # comment with " and [',
    'command = "after"',
    'args = [',
    '  "#]", # comment with ]',
    ']',
    '[[other.entries]]',
    'command = "unrelated"',
    '',
  ].join("\n"), "utf8");
  assert.deepEqual(await hub.handleWatchedTargetChange("codex"), { propagated: 1 });
  const { servers } = await readTargetConfig(pi);
  assert.deepEqual(Object.keys(servers), ["toolbox"]);
  assert.equal(servers.toolbox.transport.command, "after");
  assert.deepEqual(servers.toolbox.transport.args, ["#]"]);
});

test("Overview reads OAuth status once per server ID and reuses it for same-URL cards", async (t) => {
  const { hub } = await createTemporaryHub(t, { enableBuiltinOAuth: true });
  const url = "https://oauth.example/mcp";
  await hub.saveServer({ name: "first", transport: { type: "http", url } });
  await hub.saveServer({ name: "second", transport: { type: "http", url } });
  await hub.saveServer({ name: "local", transport: { type: "stdio", command: "toolbox" } });
  const initial = await hub.buildOverview();
  const firstId = initial.servers.find((s) => s.name === "first").id;
  const secondId = initial.servers.find((s) => s.name === "second").id;
  const firstStatus = { authenticated: true };
  const secondStatus = { authenticated: false };
  const getPublicStatus = t.mock.method(OAuthManager.prototype, "getPublicStatus", async (_url, id) =>
    id === firstId ? firstStatus : secondStatus,
  );

  const overview = await hub.buildOverview();
  assert.deepEqual(getPublicStatus.mock.calls.map((call) => call.arguments), [[url, firstId], [url, secondId]]);
  assert.equal(overview.servers.find((s) => s.id === firstId).oauth, firstStatus);
  const second = overview.servers.find((s) => s.id === secondId);
  assert.equal(second.oauth, secondStatus);
  assert.deepEqual(second.oauthAuthHint, { needsAuth: true, status: 401 });
  assert.equal(overview.servers.find((s) => s.name === "local").oauth, null);
  assert.equal(Object.hasOwn(overview, "_hasTargetCount"), false);
});

test("Page restores focus for special-character keys and clears all polling on abort", async (t) => {
  class TestElement {
    children = [];
    attrs = new Map();
    listeners = new Map();

    constructor(tag) { this.tag = tag; }
    appendChild(child) { this.children.push(child); child.parentElement = this; }
    replaceChildren(...children) { this.children = []; children.forEach((child) => this.appendChild(child)); }
    setAttribute(name, value) { this.attrs.set(name, value); }
    getAttribute(name) { return this.attrs.get(name) ?? null; }
    closest(selector) {
      assert.equal(selector, ".mh-shell");
      for (let node = this; node; node = node.parentElement) {
        if ((node.className || "").split(/\s+/).includes("mh-shell")) return node;
      }
      return null;
    }
    addEventListener(event, fn) { this.listeners.set(event, fn); }
    click() { this.listeners.get("click")(); }
    focus() { document.activeElement = this; }
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    *descendants() {
      for (const child of this.children) {
        yield child;
        yield* child.descendants();
      }
    }
    querySelectorAll(selector) {
      const match = /^\[([\w-]+)(?:="([^"\\\r\n]*)")?\]$/.exec(selector);
      if (!match) throw new DOMException("Invalid selector", "SyntaxError");
      const [, name, value] = match;
      return [...this.descendants()].filter((el) =>
        value === undefined ? el.attrs.has(name) : el.getAttribute(name) === value,
      );
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }

  const testDocument = {
    activeElement: null,
    createElement: (tag) => new TestElement(tag),
    createElementNS: (_ns, tag) => new TestElement(tag),
    createTextNode: (text) => Object.assign(new TestElement("#text"), { textContent: text }),
  };
  for (const [name, value] of Object.entries({ document: testDocument, window: new EventTarget() })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  const timers = new Set();
  t.mock.method(globalThis, "setInterval", (_fn, delay) => {
    const timer = { delay };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", (timer) => timers.delete(timer));
  const targetId = 'custom-quote"bracket]\\slash';
  const root = new TestElement("root");
  const controller = new AbortController();
  let changeTheme;
  const unmount = await mount(root, {
    locale: "en",
    signal: controller.signal,
    onLocaleChange: () => () => {},
    onColorSchemeChange: (fn) => {
      changeTheme = fn;
      return () => {};
    },
    backend: {
      invoke: async (method) => {
        assert.equal(method, "overview");
        return {
          features: { oauthEnabled: true },
          targets: [{
            id: targetId, name: "Target", enabled: true, exists: true,
            configPath: "mock-config.json", nativeServers: [],
          }],
          servers: ["first", "second"].map((id) => ({
            id, name: id, enabled: true,
            transport: { type: "http", url: "https://oauth.example/mcp" },
            oauthPending: { status: "pending", expiresAt: new Date(Date.now() + 60_000).toISOString() },
          })),
        };
      },
    },
  });
  try {
    assert.deepEqual([...timers].map(({ delay }) => delay).sort(), [1200, 1200, 2500]);
    [...root.descendants()].find((el) =>
      el.tag === "button" && el.children.some((child) => child.textContent === MESSAGES.en.tabTargets),
    ).click();
    [...root.descendants()].find((el) => el.tag === "button" && el.textContent === MESSAGES.en.targetEditPath).click();
    const pathInput = () => root.querySelectorAll("[data-keep-focus]").find(
      (node) => node.getAttribute("data-keep-focus") === `target-path-${targetId}`,
    );
    const oldInput = pathInput();
    assert.equal(oldInput.getAttribute("data-keep-focus"), `target-path-${targetId}`);
    oldInput.focus();
    oldInput.setSelectionRange(1, 4);
    changeTheme("dark");
    const newInput = pathInput();
    assert.notEqual(newInput, oldInput);
    assert.equal(testDocument.activeElement, newInput);
    assert.deepEqual([newInput.selectionStart, newInput.selectionEnd], [1, 4]);

    controller.abort();
    assert.equal(timers.size, 0);
  } finally {
    unmount();
  }
});

test("i18n dictionaries have 1:1 zh-CN/en key parity and all frontend t() calls resolve to defined keys", async () => {
  const zhKeys = new Set(Object.keys(MESSAGES["zh-CN"]));
  const enKeys = new Set(Object.keys(MESSAGES.en));

  const missingInEn = [...zhKeys].filter((k) => !enKeys.has(k));
  const missingInZh = [...enKeys].filter((k) => !zhKeys.has(k));
  assert.deepEqual(missingInEn, [], `Keys missing in en dictionary: ${missingInEn.join(", ")}`);
  assert.deepEqual(missingInZh, [], `Keys missing in zh-CN dictionary: ${missingInZh.join(", ")}`);

  const pageFiles = [
    "page/index.mjs",
    "page/modals.mjs",
    "page/tabs/servers.mjs",
    "page/tabs/targets.mjs",
    "page/tabs/autosync.mjs",
    "page/tabs/gateway.mjs",
    "page/tabs/project-backups.mjs",
  ];
  const unknownKeys = [];
  const referencedKeys = new Set();
  for (const rel of pageFiles) {
    const src = await readFile(path.join(rootDir, rel), "utf8");
    for (const m of src.matchAll(/\bt\(\s*["']([a-zA-Z0-9_]+)["']/g)) {
      const key = m[1];
      referencedKeys.add(key);
      if (!zhKeys.has(key) || !enKeys.has(key)) {
        unknownKeys.push(`${rel}: ${key}`);
      }
    }
  }
  assert.deepEqual(unknownKeys, [], `Undefined i18n keys referenced in page/: ${unknownKeys.join(", ")}`);
  // Labels also live in data-driven field, status, filter and table-column arrays.
  const allPageSource = (await Promise.all(pageFiles.map((rel) => readFile(path.join(rootDir, rel), "utf8")))).join("\n");
  const unusedKeys = [...zhKeys].filter((k) => !referencedKeys.has(k) &&
    !allPageSource.includes(`"${k}"`) && !allPageSource.includes(`'${k}'`));
  assert.deepEqual(unusedKeys, [], `Unused dead i18n keys left in shared/i18n.mjs: ${unusedKeys.join(", ")}`);
});

test("v2.5.0: copilot-json format (type:local + tools preservation), persistent auto-sync logs, target raw viewer, and stdio arg path probe", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-v250-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".copilot"), { recursive: true });
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });

  const copilotFile = path.join(fakeHome, ".copilot", "mcp-config.json");
  const codexFile = path.join(fakeHome, ".codex", "config.toml");
  const fakeScript = path.join(tmpRoot, "server-entry.js");
  const missingScript = path.join(tmpRoot, "does-not-exist.js");
  await writeFile(fakeScript, "// ok\n", "utf8");

  // Seed Copilot with an existing entry that has custom `tools: ["read_only"]`
  await writeFile(
    copilotFile,
    JSON.stringify(
      {
        mcpServers: {
          custom_tools_mcp: {
            type: "local",
            command: process.execPath,
            args: [fakeScript],
            tools: ["read_only"],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(codexFile, '# Codex header\nmodel = "gpt-5"\n', "utf8");

  const hub1 = createHubController({
    dataDir,
    readSettings: async () => ({ autoBackup: false, excludeBuiltinMcp: true, enableAutoSync: true }),
    home: fakeHome,
    platform: "win32",
  });

  try {
    await hub1.importFromTarget({ sourceTargetId: "all" });

    // 1. Add stdio + http MCPs targeting Copilot -> writes official type: "local"/"http" + tools: ["*"]
    const ov1 = await hub1.saveServer({
      name: "new_stdio",
      enabled: true,
      transport: { type: "stdio", command: process.execPath, args: [fakeScript] },
      targets: ["copilot"],
    });
    const ov2 = await hub1.saveServer({
      name: "new_remote",
      enabled: true,
      transport: { type: "http", url: "https://mcp.example.com/v1" },
      targets: ["copilot"],
    });
    // Update existing `custom_tools_mcp` args while expecting custom `tools: ["read_only"]` to survive
    const existingSrv = ov2.servers.find((s) => s.name === "custom_tools_mcp");
    await hub1.saveServer({
      id: existingSrv.id,
      name: existingSrv.name,
      enabled: true,
      transport: { type: "stdio", command: process.execPath, args: [fakeScript, "--flag"] },
      targets: ["copilot"],
    });

    await hub1.applySync();
    const copilotAfter = JSON.parse(await readFile(copilotFile, "utf8"));
    assert.equal(copilotAfter.mcpServers.new_stdio.type, "local");
    assert.deepEqual(copilotAfter.mcpServers.new_stdio.tools, ["*"]);
    assert.equal(copilotAfter.mcpServers.new_remote.type, "http");
    assert.deepEqual(copilotAfter.mcpServers.new_remote.tools, ["*"]);
    assert.equal(copilotAfter.mcpServers.custom_tools_mcp.type, "local");
    assert.deepEqual(
      copilotAfter.mcpServers.custom_tools_mcp.tools,
      ["read_only"],
      "Existing custom Copilot tools allowlist must be preserved on update",
    );

    // 2. Read raw config via targets/read-raw
    const rawCodex = await hub1.readTargetRaw({ targetId: "codex" });
    assert.equal(rawCodex.exists, true);
    assert.ok(rawCodex.rawText.includes("# Codex header"));
    await assert.rejects(() => hub1.readTargetRaw({ targetId: "nonexistent-target" }));

    // 3. Persistent auto-sync logs survive controller restart
    await hub1.setAutoSyncConfig({
      enabled: true,
      mode: "bidirectional",
      targetIds: ["codex", "copilot"],
      syncAdditions: true,
      syncUpdates: true,
    });
    await writeFile(
      codexFile,
      '# Codex header\nmodel = "gpt-5"\n\n[mcp_servers.fresh_mcp]\nurl = "https://fresh.example.com/mcp"\n',
      "utf8",
    );
    await hub1.handleWatchedTargetChange("codex");
    hub1.dispose();

    const hub2 = createHubController({
      dataDir,
      readSettings: async () => ({ autoBackup: false, excludeBuiltinMcp: true, enableAutoSync: true }),
      home: fakeHome,
      platform: "win32",
    });
    try {
      const ovReloaded = await hub2.buildOverview();
      assert.ok(
        ovReloaded.autoSyncLogs.some((l) => l.mcpName === "fresh_mcp" && l.action === "add"),
        "Auto-sync logs must persist across backend restarts",
      );
      await hub2.clearAutoSyncLogs();
      const ovCleared = await hub2.buildOverview();
      assert.equal(ovCleared.autoSyncLogs.length, 0);
    } finally {
      hub2.dispose();
    }

    // 4. Enhanced stdio probe checks local absolute file paths inside `args`
    const probeOk = await hub1.probeServer({
      server: { transport: { type: "stdio", command: process.execPath, args: [fakeScript] } },
    });
    assert.equal(probeOk.ok, true);
    assert.ok(probeOk.detail.includes("1 local file(s) verified"));

    const probeMissingArg = await hub1.probeServer({
      server: { transport: { type: "stdio", command: process.execPath, args: ["--config", missingScript] } },
    });
    assert.equal(probeMissingArg.ok, false);
    assert.ok(probeMissingArg.error.includes("Referenced file not found"));
  } finally {
    hub1.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.2: probeMcpServer reports toolCount & toolNames for Streamable HTTP (JSON + SSE + session) without child_process", async () => {
  const { version } = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  const clientInfos = [];
  const httpServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const msg = raw ? JSON.parse(raw) : {};
      if (msg.method === "initialize") clientInfos.push(msg.params.clientInfo);
      if (req.url === "/mcp-json") {
        if (msg.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "sess-123" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05" } }));
        } else if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
        } else if (msg.method === "tools/list") {
          assert.equal(req.headers["mcp-session-id"], "sess-123");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  { name: "http_search", description: "Search documents across workspace" },
                  { name: "http_fetch", description: "Fetch a remote resource by URL" },
                ],
              },
            }),
          );
        }
      } else if (req.url === "/mcp-sse") {
        if (msg.method === "initialize") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n\n`);
        } else if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
        } else if (msg.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "sse_tool_1", description: "Streamed SSE tool" }] } })}\n\n`,
          );
        }
      }
    });
  });

  await listenSafePort(httpServer);
  const port = httpServer.address().port;

  try {
    // 1. Streamable HTTP JSON response with session header
    const httpJsonRes = await probeMcpServer(
      { transport: { type: "http", url: `http://127.0.0.1:${port}/mcp-json` } },
      4000,
    );
    assert.equal(httpJsonRes.ok, true);
    assert.equal(httpJsonRes.toolCount, 2);
    assert.deepEqual(httpJsonRes.toolNames, ["http_search", "http_fetch"]);
    assert.deepEqual(httpJsonRes.tools, [
      { name: "http_search", description: "Search documents across workspace" },
      { name: "http_fetch", description: "Fetch a remote resource by URL" },
    ]);

    // 2. Streamable HTTP SSE-formatted response
    const httpSseRes = await probeMcpServer(
      { transport: { type: "http", url: `http://127.0.0.1:${port}/mcp-sse` } },
      4000,
    );
    assert.equal(httpSseRes.ok, true);
    assert.equal(httpSseRes.toolCount, 1);
    assert.deepEqual(httpSseRes.toolNames, ["sse_tool_1"]);
    assert.deepEqual(httpSseRes.tools, [{ name: "sse_tool_1", description: "Streamed SSE tool" }]);
    assert.deepEqual(clientInfos, [
      { name: "codexhost-mcp-hub", version },
      { name: "codexhost-mcp-hub", version },
    ]);
  } finally {
    httpServer.close();
  }
});

test("v2.5.4: enableAutoSync and enableBuiltinOAuth plugin settings default ON and dynamically toggle live", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  const autoSyncSetting = manifest.settingsSchema.find((s) => s.key === "enableAutoSync");
  const oauthSetting = manifest.settingsSchema.find((s) => s.key === "enableBuiltinOAuth");
  assert.ok(autoSyncSetting, "enableAutoSync must exist in manifest.json settingsSchema");
  assert.equal(autoSyncSetting.default, true);
  assert.ok(oauthSetting, "enableBuiltinOAuth must exist in manifest.json settingsSchema");
  assert.equal(oauthSetting.default, true);

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-flags-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  const codexFile = path.join(fakeHome, ".codex", "config.toml");
  const piFile = path.join(fakeHome, ".pi", "agent", "mcp.json");
  await writeFile(codexFile, '[mcp_servers.alpha]\nurl = "https://alpha.example.com/mcp"\n', "utf8");
  await writeFile(piFile, JSON.stringify({ mcpServers: {} }), "utf8");

  const liveSettings = {
    autoBackup: false,
    excludeBuiltinMcp: true,
    enableAutoSync: false,
    enableBuiltinOAuth: false,
    enableLocalGateway: false,
  };
  const hub = createHubController({
    dataDir,
    readSettings: async () => ({ ...liveSettings }),
    home: fakeHome,
    platform: "win32",
    watchDebounceMs: 5000,
  });

  try {
    await hub.initAutoSync();
    const ovOff = await hub.buildOverview();
    assert.deepEqual(ovOff.features, { autoSyncEnabled: false, oauthEnabled: false, gatewayEnabled: false });
    assert.equal(ovOff.autoSync.enabled, false);
    assert.equal(ovOff.autoSync.watchingCount, 0);

    // Even if a watched target changes while setting is OFF, nothing propagates
    await writeFile(
      codexFile,
      '[mcp_servers.alpha]\nurl = "https://alpha.example.com/mcp"\n\n[mcp_servers.beta]\nurl = "https://beta.example.com/mcp"\n',
      "utf8",
    );
    const blockedRes = await hub.handleWatchedTargetChange("codex");
    assert.equal(blockedRes.propagated, 0);

    // OAuth start rejects when enableBuiltinOAuth is OFF
    const saved = await hub.saveServer({
      name: "remote_api",
      enabled: true,
      transport: { type: "http", url: "https://remote.example.com/mcp" },
      targets: [],
    });
    const remoteSrv = saved.servers.find((s) => s.name === "remote_api");
    assert.equal(remoteSrv.oauth, null);
    await assert.rejects(() => hub.oauthStart({ id: remoteSrv.id }), /disabled/i);

    // Flip enableAutoSync ON dynamically -> getRevision detects change, bumps revision, and starts watchers
    const revBefore = (await hub.getRevision()).revision;
    liveSettings.enableAutoSync = true;
    const revAfter = (await hub.getRevision()).revision;
    assert.ok(revAfter > revBefore, "Flipping plugin setting should bump revision");
    const ovOn = await hub.buildOverview();
    assert.equal(ovOn.features.autoSyncEnabled, true);
    assert.equal(ovOn.autoSync.enabled, true);
    assert.equal(ovOn.autoSync.watchingCount, 2);

    // Flip enableAutoSync back OFF -> stops all watchers immediately
    liveSettings.enableAutoSync = false;
    await hub.getRevision();
    const ovOffAgain = await hub.buildOverview();
    assert.equal(ovOffAgain.features.autoSyncEnabled, false);
    assert.equal(ovOffAgain.autoSync.enabled, false);
    assert.equal(ovOffAgain.autoSync.watchingCount, 0);
  } finally {
    hub.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.4: built-in MCP OAuth 2.1 PKCE login, tool probe with Bearer token, refresh, header sync, and logout (zero child_process)", async () => {
  let registeredClientId = "";
  let issuedChallenge = "";
  let activeAccessToken = "tok-access-1";
  let authBaseUrl = "";

  const mockServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const u = new URL(req.url || "/", authBaseUrl);
      if (u.pathname === "/.well-known/oauth-protected-resource") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            resource: `${authBaseUrl}/mcp`,
            authorization_servers: [authBaseUrl],
            scopes_supported: ["mcp:read", "mcp:tools"],
          }),
        );
        return;
      }
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: authBaseUrl,
            authorization_endpoint: `${authBaseUrl}/authorize`,
            token_endpoint: `${authBaseUrl}/token`,
            registration_endpoint: `${authBaseUrl}/register`,
          }),
        );
        return;
      }
      if (u.pathname === "/register" && req.method === "POST") {
        const body = JSON.parse(raw);
        assert.ok(Array.isArray(body.redirect_uris) && body.redirect_uris[0].startsWith("http://127.0.0.1:"));
        registeredClientId = "dyn-client-42";
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: registeredClientId }));
        return;
      }
      if (u.pathname === "/token" && req.method === "POST") {
        const form = new URLSearchParams(raw);
        assert.equal(form.get("client_id"), registeredClientId);
        const grantType = form.get("grant_type");
        if (grantType === "authorization_code") {
          const verifier = form.get("code_verifier") || "";
          const computed = createHash("sha256").update(verifier).digest("base64url");
          assert.equal(computed, issuedChallenge, "PKCE S256 verifier must match code_challenge");
          assert.equal(form.get("code"), "mock-auth-code-99");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "tok-access-1",
              refresh_token: "tok-refresh-1",
              token_type: "Bearer",
              expires_in: 3600,
              scope: "mcp:read mcp:tools",
            }),
          );
          return;
        }
        if (grantType === "refresh_token") {
          assert.equal(form.get("refresh_token"), "tok-refresh-1");
          activeAccessToken = "tok-access-2";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "tok-access-2",
              refresh_token: "tok-refresh-2",
              token_type: "Bearer",
              expires_in: 7200,
            }),
          );
          return;
        }
      }
      if (u.pathname === "/mcp") {
        const auth = req.headers.authorization || "";
        if (auth !== `Bearer ${activeAccessToken}`) {
          res.writeHead(401, {
            "WWW-Authenticate": `Bearer resource_metadata="${authBaseUrl}/.well-known/oauth-protected-resource"`,
          });
          res.end("Unauthorized");
          return;
        }
        const msg = raw ? JSON.parse(raw) : {};
        if (msg.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05" } }));
        } else if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
        } else if (msg.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  { name: "list_pages", description: "List workspace pages" },
                  { name: "create_page", description: "Create a new page" },
                ],
              },
            }),
          );
        }
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
  });

  await listenSafePort(mockServer);
  const mockPort = mockServer.address().port;
  authBaseUrl = `http://127.0.0.1:${mockPort}`;

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-oauth-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  const piFile = path.join(fakeHome, ".pi", "agent", "mcp.json");
  await writeFile(piFile, JSON.stringify({ mcpServers: {} }), "utf8");

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({
      autoBackup: false,
      excludeBuiltinMcp: true,
      httpProbeTimeoutMs: 4000,
      enableAutoSync: false,
      enableBuiltinOAuth: true,
    }),
    home: fakeHome,
    platform: "win32",
  });

  try {
    const ovInit = await hub.saveServer({
      name: "notion_oauth",
      enabled: true,
      transport: { type: "http", url: `${authBaseUrl}/mcp` },
      targets: ["pi"],
    });
    const srv = ovInit.servers.find((s) => s.name === "notion_oauth");
    assert.equal(ovInit.features.oauthEnabled, true);
    assert.equal(srv.oauth.authenticated, false);

    // 1. Unauthenticated probe reports 401 needsAuth
    const preProbe = await hub.probeServer({ id: srv.id });
    assert.equal(preProbe.ok, true);
    assert.equal(preProbe.needsAuth, true);
    assert.equal(preProbe.status, 401);

    // 2. Start OAuth login -> returns authUrl + loopback callback
    const started = await hub.oauthStart({ id: srv.id });
    const parsedAuth = new URL(started.authUrl);
    assert.equal(parsedAuth.origin, authBaseUrl);
    assert.equal(parsedAuth.pathname, "/authorize");
    assert.equal(parsedAuth.searchParams.get("code_challenge_method"), "S256");
    assert.equal(parsedAuth.searchParams.get("client_id"), "dyn-client-42");
    issuedChallenge = parsedAuth.searchParams.get("code_challenge");
    const stateParam = parsedAuth.searchParams.get("state");
    const redirectUri = parsedAuth.searchParams.get("redirect_uri");

    // 3. Simulate browser redirect hitting loopback callback
    const cbResp = await fetch(
      `${redirectUri}?code=mock-auth-code-99&state=${encodeURIComponent(stateParam)}`,
    );
    assert.equal(cbResp.status, 200);
    const cbHtml = await cbResp.text();
    assert.ok(cbHtml.includes("Authorization Complete"));

    // 4. Status reports completed, overview shows authenticated WITHOUT leaking raw tokens
    const st = await hub.oauthStatus({ id: srv.id });
    assert.equal(st.pending.status, "completed");
    assert.equal(st.oauth.authenticated, true);
    assert.equal(st.oauth.hasRefreshToken, true);

    const ovAuthed = await hub.buildOverview();
    const rawOverviewJson = JSON.stringify(ovAuthed);
    assert.ok(!rawOverviewJson.includes("tok-access-1"), "Raw accessToken must never be leaked in overview");
    assert.ok(!rawOverviewJson.includes("tok-refresh-1"), "Raw refreshToken must never be leaked in overview");

    // 5. Probe automatically injects OAuth Bearer token and discovers tools
    const authedProbe = await hub.probeServer({ id: srv.id });
    assert.equal(authedProbe.ok, true);
    assert.equal(authedProbe.needsAuth, false);
    assert.equal(authedProbe.usedOAuth, true);
    assert.equal(authedProbe.toolCount, 2);
    assert.deepEqual(authedProbe.tools, [
      { name: "list_pages", description: "List workspace pages" },
      { name: "create_page", description: "Create a new page" },
    ]);

    // 6. Refresh OAuth token -> exchanges refresh_token for tok-access-2
    const refreshed = await hub.oauthRefresh({ id: srv.id });
    assert.equal(refreshed.oauth.authenticated, true);
    const postRefreshProbe = await hub.probeServer({ id: srv.id });
    assert.equal(postRefreshProbe.ok, true);
    assert.equal(postRefreshProbe.usedOAuth, true);

    // 7. Apply OAuth Header -> writes Bearer tok-access-2 into server.transport.headers (does NOT touch Pi file yet)
    const ovHeader = await hub.oauthApplyHeader({ id: srv.id });
    const srvWithHeader = ovHeader.servers.find((s) => s.id === srv.id);
    assert.equal(srvWithHeader.transport.headers.Authorization, "Bearer tok-access-2");
    const piBeforeApply = JSON.parse(await readFile(piFile, "utf8"));
    assert.deepEqual(piBeforeApply.mcpServers, {}, "Applying OAuth header must wait for user Apply confirmation");

    // 8. Logout clears stored token
    const ovLoggedOut = await hub.oauthLogout({ id: srv.id });
    const srvOut = ovLoggedOut.servers.find((s) => s.id === srv.id);
    assert.equal(srvOut.oauth.authenticated, false);
  } finally {
    hub.dispose();
    mockServer.close();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.4: OAuth background auto-refresh rotates due tokens, updates synced AI headers silently, and deduplicates concurrent refreshes", async () => {
  let authBaseUrl = "";
  let refreshHits = 0;

  const mockServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const u = new URL(req.url || "/", authBaseUrl);
      if (u.pathname === "/.well-known/oauth-protected-resource") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ resource: `${authBaseUrl}/mcp`, authorization_servers: [authBaseUrl] }));
        return;
      }
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: authBaseUrl,
            authorization_endpoint: `${authBaseUrl}/authorize`,
            token_endpoint: `${authBaseUrl}/token`,
            registration_endpoint: `${authBaseUrl}/register`,
          }),
        );
        return;
      }
      if (u.pathname === "/register" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: "auto-refresh-client" }));
        return;
      }
      if (u.pathname === "/token" && req.method === "POST") {
        const form = new URLSearchParams(raw);
        if (form.get("grant_type") === "authorization_code") {
          // Issue short-lived token (expires in 120s, well inside 5-min auto-refresh threshold)
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "tok-initial-1",
              refresh_token: "rt-1",
              token_type: "Bearer",
              expires_in: 120,
            }),
          );
          return;
        }
        if (form.get("grant_type") === "refresh_token") {
          refreshHits++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: `tok-rotated-${refreshHits}`,
              refresh_token: `rt-${refreshHits + 1}`,
              token_type: "Bearer",
              expires_in: 7200,
            }),
          );
          return;
        }
      }
      res.writeHead(401);
      res.end("Unauthorized");
    });
  });

  await listenSafePort(mockServer);
  authBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-oauth-autorefresh-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  await mkdir(path.join(fakeHome, ".cursor"), { recursive: true });
  const piFile = path.join(fakeHome, ".pi", "agent", "mcp.json");
  const cursorFile = path.join(fakeHome, ".cursor", "mcp.json");
  await writeFile(piFile, JSON.stringify({ mcpServers: {} }), "utf8");
  await writeFile(cursorFile, JSON.stringify({ mcpServers: {} }), "utf8");

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({
      autoBackup: false,
      excludeBuiltinMcp: true,
      enableAutoSync: false,
      enableBuiltinOAuth: true,
    }),
    home: fakeHome,
    platform: "win32",
    oauthRefreshIntervalMs: 60_000,
    oauthRefreshThresholdMs: 5 * 60_000,
  });

  try {
    // Save MCP targeting Pi & Cursor; apply ONLY to Pi after writing OAuth header
    const ov1 = await hub.saveServer({
      name: "notion_auto",
      enabled: true,
      transport: { type: "http", url: `${authBaseUrl}/mcp` },
      targets: ["pi"],
    });
    const srv = ov1.servers.find((s) => s.name === "notion_auto");

    // Complete login -> receives short-lived tok-initial-1 (expires in 120s < 300s threshold)
    const started = await hub.oauthStart({ id: srv.id });
    const parsedAuth = new URL(started.authUrl);
    await fetch(
      `${parsedAuth.searchParams.get("redirect_uri")}?code=code-auto&state=${encodeURIComponent(parsedAuth.searchParams.get("state"))}`,
    );

    // User clicks "Write Header & Sync" and applies to Pi (Cursor NOT selected/applied)
    await hub.oauthApplyHeader({ id: srv.id });
    await hub.applySingleServer({ id: srv.id });
    const piInitial = JSON.parse(await readFile(piFile, "utf8"));
    assert.equal(piInitial.mcpServers.notion_auto.headers.Authorization, "Bearer tok-initial-1");

    // Trigger concurrent refresh checks -> deduplication must hit /token only ONCE and update Pi silently
    const [r1, r2] = await Promise.all([
      hub.runOAuthAutoRefreshCheck(),
      hub.runOAuthAutoRefreshCheck(),
    ]);
    assert.equal(refreshHits, 1, "Concurrent refresh checks must deduplicate rotating refresh_token calls");
    assert.ok(r1.refreshedCount + r2.refreshedCount >= 1);

    const piAfter = JSON.parse(await readFile(piFile, "utf8"));
    const cursorAfter = JSON.parse(await readFile(cursorFile, "utf8"));
    assert.equal(
      piAfter.mcpServers.notion_auto.headers.Authorization,
      "Bearer tok-rotated-1",
      "Synced AI (Pi) must automatically receive the refreshed Bearer token on disk",
    );
    assert.equal(
      cursorAfter.mcpServers.notion_auto,
      undefined,
      "Unsynced AI (Cursor) must never be modified by background token refresh",
    );

    // Hub state also reflects rotated token with oauthHeaderManaged preserved
    const ovAfter = await hub.buildOverview();
    const srvAfter = ovAfter.servers.find((s) => s.id === srv.id);
    assert.equal(srvAfter.oauthHeaderManaged, true);
    assert.equal(srvAfter.transport.headers.Authorization, "Bearer tok-rotated-1");
  } finally {
    hub.dispose();
    mockServer.close();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.4: multi-account per-card OAuth isolation (AI A = Account A, AI B/C = Account B, AI D = native login) + legacy migration", async () => {
  let authBaseUrl = "";
  const mockServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const u = new URL(req.url || "/", authBaseUrl);
      if (u.pathname === "/.well-known/oauth-protected-resource") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ resource: `${authBaseUrl}/mcp`, authorization_servers: [authBaseUrl] }));
        return;
      }
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: authBaseUrl,
            authorization_endpoint: `${authBaseUrl}/authorize`,
            token_endpoint: `${authBaseUrl}/token`,
            registration_endpoint: `${authBaseUrl}/register`,
          }),
        );
        return;
      }
      if (u.pathname === "/register" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: "multi-acct-client" }));
        return;
      }
      if (u.pathname === "/token" && req.method === "POST") {
        const form = new URLSearchParams(raw);
        if (form.get("grant_type") === "authorization_code") {
          const code = form.get("code");
          if (code === "code-account-A") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: "tok-A-1",
                refresh_token: "rt-A-1",
                token_type: "Bearer",
                expires_in: 120,
              }),
            );
            return;
          }
          if (code === "code-account-B") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: "tok-B-1",
                refresh_token: "rt-B-1",
                token_type: "Bearer",
                expires_in: 7200,
              }),
            );
            return;
          }
        }
        if (form.get("grant_type") === "refresh_token") {
          const rt = form.get("refresh_token");
          if (rt === "rt-A-1") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: "tok-A-2",
                refresh_token: "rt-A-2",
                token_type: "Bearer",
                expires_in: 7200,
              }),
            );
            return;
          }
        }
      }
      res.writeHead(401);
      res.end("Unauthorized");
    });
  });

  await listenSafePort(mockServer);
  authBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;
  const sharedUrl = `${authBaseUrl}/mcp`;

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-multi-oauth-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  await mkdir(path.join(fakeHome, ".cursor"), { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const codexFile = path.join(fakeHome, ".codex", "config.toml");
  const piFile = path.join(fakeHome, ".pi", "agent", "mcp.json");
  const cursorFile = path.join(fakeHome, ".cursor", "mcp.json");
  const claudeFile = path.join(fakeHome, ".claude.json");
  await writeFile(codexFile, 'model = "gpt-5"\n', "utf8");
  await writeFile(piFile, JSON.stringify({ mcpServers: {} }), "utf8");
  await writeFile(cursorFile, JSON.stringify({ mcpServers: {} }), "utf8");
  await writeFile(claudeFile, JSON.stringify({ mcpServers: {} }), "utf8");

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({
      autoBackup: false,
      excludeBuiltinMcp: true,
      enableAutoSync: false,
      enableBuiltinOAuth: true,
    }),
    home: fakeHome,
    platform: "win32",
    oauthRefreshThresholdMs: 5 * 60_000,
  });

  try {
    // Create 3 same-name `notion` cards pointing to the EXACT same URL
    await hub.saveServer({
      name: "notion",
      alias: "Account A",
      enabled: true,
      transport: { type: "http", url: sharedUrl },
      targets: ["codex"],
    });
    await hub.saveServer({
      name: "notion",
      alias: "Account B",
      enabled: true,
      transport: { type: "http", url: sharedUrl },
      targets: ["pi", "cursor"],
    });
    const ovSetup = await hub.saveServer({
      name: "notion",
      alias: "",
      enabled: true,
      transport: { type: "http", url: sharedUrl },
      targets: ["claude-code"],
    });

    const cardA = ovSetup.servers.find((s) => s.alias === "Account A");
    const cardB = ovSetup.servers.find((s) => s.alias === "Account B");
    const cardD = ovSetup.servers.find((s) => s.alias === "");
    assert.ok(cardA && cardB && cardD);

    // 1. Login Account A on Card A (short-lived 120s token) -> Write Header & Apply to Codex
    const startA = await hub.oauthStart({ id: cardA.id });
    const authA = new URL(startA.authUrl);
    await fetch(
      `${authA.searchParams.get("redirect_uri")}?code=code-account-A&state=${encodeURIComponent(authA.searchParams.get("state"))}`,
    );
    await hub.oauthApplyHeader({ id: cardA.id });
    await hub.applySingleServer({ id: cardA.id });

    // 2. Login Account B on Card B (long-lived 7200s token) -> Write Header & Apply to Pi & Cursor
    const startB = await hub.oauthStart({ id: cardB.id });
    const authB = new URL(startB.authUrl);
    await fetch(
      `${authB.searchParams.get("redirect_uri")}?code=code-account-B&state=${encodeURIComponent(authB.searchParams.get("state"))}`,
    );
    await hub.oauthApplyHeader({ id: cardB.id });
    await hub.applySingleServer({ id: cardB.id });

    // 3. Apply Card D (native login, NO OAuth header) to Claude Code
    await hub.applySingleServer({ id: cardD.id });

    // Verify all 4 AIs got their exact isolated configs
    const codex1 = parseCodexMcpServers(await readFile(codexFile, "utf8"));
    const pi1 = JSON.parse(await readFile(piFile, "utf8"));
    const cursor1 = JSON.parse(await readFile(cursorFile, "utf8"));
    const claude1 = JSON.parse(await readFile(claudeFile, "utf8"));
    assert.equal(codex1.notion.transport.headers.Authorization, "Bearer tok-A-1");
    assert.equal(pi1.mcpServers.notion.headers.Authorization, "Bearer tok-B-1");
    assert.equal(cursor1.mcpServers.notion.headers.Authorization, "Bearer tok-B-1");
    assert.equal(claude1.mcpServers.notion.headers, undefined);

    // 4. Background auto-refresh: ONLY Account A is due -> rotates Codex to tok-A-2, leaves Pi/Cursor/Claude untouched!
    const refreshRes = await hub.runOAuthAutoRefreshCheck();
    assert.equal(refreshRes.refreshedCount, 1);
    assert.equal(refreshRes.updatedTargets, 1);

    const codex2 = parseCodexMcpServers(await readFile(codexFile, "utf8"));
    const pi2 = JSON.parse(await readFile(piFile, "utf8"));
    const cursor2 = JSON.parse(await readFile(cursorFile, "utf8"));
    const claude2 = JSON.parse(await readFile(claudeFile, "utf8"));
    assert.equal(codex2.notion.transport.headers.Authorization, "Bearer tok-A-2");
    assert.equal(pi2.mcpServers.notion.headers.Authorization, "Bearer tok-B-1");
    assert.equal(cursor2.mcpServers.notion.headers.Authorization, "Bearer tok-B-1");
    assert.equal(claude2.mcpServers.notion.headers, undefined);

    // 5. Logging out Card A leaves Card B authenticated and Card D untouched
    const ovAfterLogoutA = await hub.oauthLogout({ id: cardA.id });
    assert.equal(ovAfterLogoutA.servers.find((s) => s.id === cardA.id).oauth.authenticated, false);
    assert.equal(ovAfterLogoutA.servers.find((s) => s.id === cardB.id).oauth.authenticated, true);
    assert.equal(ovAfterLogoutA.servers.find((s) => s.id === cardD.id).oauth.authenticated, false);

    // 6. Legacy URL-keyed token migrates cleanly to the unaliased card on restart
    await writeFile(
      path.join(dataDir, "oauth-tokens.json"),
      JSON.stringify(
        {
          [sharedUrl]: {
            serverUrl: sharedUrl,
            accessToken: "legacy-tok-99",
            refreshToken: "",
            tokenType: "Bearer",
            expiresAt: Date.now() + 3600_000,
            obtainedAt: new Date().toISOString(),
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const hubRestart = createHubController({
      dataDir,
      readSettings: async () => ({
        autoBackup: false,
        excludeBuiltinMcp: true,
        enableAutoSync: false,
        enableBuiltinOAuth: true,
      }),
      home: fakeHome,
      platform: "win32",
    });
    try {
      const ovMigrated = await hubRestart.buildOverview();
      // Card A & B had oauthHeaderManaged (A logged out, B still true) -> migrates to B (oauthHeaderManaged)
      assert.equal(ovMigrated.servers.find((s) => s.id === cardB.id).oauth.authenticated, true);
      assert.equal(ovMigrated.servers.find((s) => s.id === cardA.id).oauth.authenticated, false);
      assert.equal(ovMigrated.servers.find((s) => s.id === cardD.id).oauth.authenticated, false);
    } finally {
      hubRestart.dispose();
    }
  } finally {
    hub.dispose();
    mockServer.close();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.4: persistent one-time auth-hint discovery detects 401 vs 200 once and issues 0 repeat probes across restarts", async () => {
  let authHits = 0;
  let openHits = 0;
  const mockServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/needs-auth") {
        if (req.headers.authorization === "Bearer valid-tok") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
          return;
        }
        authHits++;
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Unauthorized");
        return;
      }
      if (req.url === "/public-mcp") {
        openHits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await listenSafePort(mockServer);
  const baseUrl = `http://127.0.0.1:${mockServer.address().port}`;
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-auth-hints-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(fakeHome, { recursive: true });

  const makeHub = () =>
    createHubController({
      dataDir,
      readSettings: async () => ({
        autoBackup: false,
        excludeBuiltinMcp: true,
        enableAutoSync: false,
        enableBuiltinOAuth: true,
      }),
      home: fakeHome,
      platform: "win32",
    });

  const hub1 = makeHub();
  try {
    await hub1.saveServer({
      name: "notion_like",
      enabled: true,
      transport: { type: "http", url: `${baseUrl}/needs-auth` },
      targets: [],
    });
    await hub1.saveServer({
      name: "public_docs",
      enabled: true,
      transport: { type: "http", url: `${baseUrl}/public-mcp` },
      targets: [],
    });

    const ovBefore = await hub1.buildOverview();
    assert.equal(ovBefore.servers.find((s) => s.name === "notion_like").needsAuthCheck, true);
    assert.equal(ovBefore.servers.find((s) => s.name === "public_docs").needsAuthCheck, true);

    // 1. First run probes both URLs once and persists results
    const first = await hub1.probeUncheckedAuthHints();
    assert.equal(first.checked, 2);
    assert.equal(first.needsAuthCount, 1);
    assert.equal(authHits, 1);
    assert.ok(openHits >= 1);

    const authHitsAfterFirst = authHits;
    const openHitsAfterFirst = openHits;

    const srvAuth = first.overview.servers.find((s) => s.name === "notion_like");
    const srvPublic = first.overview.servers.find((s) => s.name === "public_docs");
    assert.equal(srvAuth.needsAuthCheck, false);
    assert.deepEqual(srvAuth.oauthAuthHint, { needsAuth: true, status: 401 });
    assert.equal(srvPublic.needsAuthCheck, false);
    assert.deepEqual(srvPublic.oauthAuthHint, { needsAuth: false, status: 200 });

    // 2. Cloned variant of the same URL inherits cached hint with 0 network probes
    const ovCloned = await hub1.saveServer({
      name: "notion_like",
      alias: "Account 2",
      enabled: true,
      transport: { type: "http", url: `${baseUrl}/needs-auth` },
      targets: [],
    });
    const clonedSrv = ovCloned.servers.find((s) => s.alias === "Account 2");
    assert.equal(clonedSrv.needsAuthCheck, false);
    assert.deepEqual(clonedSrv.oauthAuthHint, { needsAuth: true, status: 401 });

    // 2b. Probing a sibling variant that has an Authorization header returning 200 must NOT erase needsAuth=true for unauthenticated siblings
    await hub1.saveServer({
      id: srvAuth.id,
      name: "notion_like",
      alias: "",
      enabled: true,
      transport: {
        type: "http",
        url: `${baseUrl}/needs-auth`,
        headers: { Authorization: "Bearer valid-tok" },
      },
      targets: [],
    });
    await hub1.probeServer({ id: srvAuth.id });
    const ovAfterAuthedProbe = await hub1.buildOverview();
    const clonedStillNeedsAuth = ovAfterAuthedProbe.servers.find((s) => s.alias === "Account 2");
    assert.equal(
      clonedStillNeedsAuth.oauthAuthHint?.needsAuth,
      true,
      "Probing an authenticated variant must never erase needsAuth hint for sibling unauthenticated accounts",
    );

    // 3. Reopening / restarting backend issues 0 repeat network probes
    hub1.dispose();
    const hub2 = makeHub();
    try {
      const ovReloaded = await hub2.buildOverview();
      assert.equal(ovReloaded.servers.every((s) => s.needsAuthCheck === false), true);
      const second = await hub2.probeUncheckedAuthHints();
      assert.equal(second.checked, 0);
      assert.equal(authHits, authHitsAfterFirst, "Restart must not re-probe cached 401 URL");
      assert.equal(openHits, openHitsAfterFirst, "Restart must not re-probe cached 200 URL");
    } finally {
      hub2.dispose();
    }
  } finally {
    hub1.dispose();
    mockServer.close();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.4: packaged extension source passes CodexHost static safety scan (zero eval/Function; child_process isolated to gateway core)", async () => {
  const dirs = ["backend", "page", "shared", "web"];
  const forbiddenEverywhere = /\beval\s*\(|\bnew\s+Function\b/;
  const forbiddenSubprocess = /\bchild_process\b/;
  const allowedSubprocessFiles = new Set(["backend/gateway-core.mjs"]);
  const violations = [];

  async function walk(relDir) {
    const entries = await readdir(path.join(rootDir, relDir), { withFileTypes: true });
    for (const entry of entries) {
      const rel = path.posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        await walk(rel);
      } else if (entry.name.endsWith(".mjs") || entry.name.endsWith(".js")) {
        const src = await readFile(path.join(rootDir, rel), "utf8");
        if (forbiddenEverywhere.test(src)) {
          violations.push(`${rel} (eval/Function)`);
        } else if (forbiddenSubprocess.test(src) && !allowedSubprocessFiles.has(rel)) {
          violations.push(`${rel} (child_process)`);
        }
      }
    }
  }

  for (const d of dirs) await walk(d);
  assert.deepEqual(violations, [], `Packaged files failed static safety scan: ${violations.join(", ")}`);
});

test("v2.5.4: OAuth hardening — SSE GET discovery, invalid state rejection, duplicate callback guard, cancel, logout header cleanup, and sibling-delete token cleanup", async () => {
  let baseUrl = "";
  let tokenExchangeCount = 0;

  const mockServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const u = new URL(req.url || "/", baseUrl);
      // SSE endpoint returns 405 on POST and WWW-Authenticate on GET
      if (u.pathname === "/sse-mcp") {
        if (req.method === "POST") {
          res.writeHead(405);
          res.end("Method Not Allowed");
          return;
        }
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/custom-prm.json"`,
        });
        res.end("Unauthorized");
        return;
      }
      if (u.pathname === "/custom-prm.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ resource: `${baseUrl}/sse-mcp`, authorization_servers: [baseUrl] }));
        return;
      }
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/authorize`,
            token_endpoint: `${baseUrl}/token`,
            registration_endpoint: `${baseUrl}/register`,
          }),
        );
        return;
      }
      if (u.pathname === "/register" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: "hardening-client" }));
        return;
      }
      if (u.pathname === "/token" && req.method === "POST") {
        tokenExchangeCount++;
        // Slight delay to exercise concurrent duplicate /callback guard
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: `tok-hard-${tokenExchangeCount}`,
              refresh_token: `rt-hard-${tokenExchangeCount}`,
              token_type: "Bearer",
              expires_in: 3600,
            }),
          );
        }, 60);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await listenSafePort(mockServer);
  baseUrl = `http://127.0.0.1:${mockServer.address().port}`;

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-oauth-hard-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  await writeFile(path.join(fakeHome, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: {} }), "utf8");

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({
      autoBackup: false,
      excludeBuiltinMcp: true,
      enableAutoSync: false,
      enableBuiltinOAuth: true,
    }),
    home: fakeHome,
    platform: "win32",
  });

  try {
    const ov1 = await hub.saveServer({
      name: "sse_srv",
      alias: "Acct 1",
      enabled: true,
      transport: { type: "sse", url: `${baseUrl}/sse-mcp`, headers: { "X-Custom": "keep-me" } },
      targets: ["pi"],
    });
    const srv1 = ov1.servers.find((s) => s.alias === "Acct 1");

    // 1. SSE GET WWW-Authenticate discovery works + cancelLogin cleans up cleanly
    const sCancel = await hub.oauthStart({ id: srv1.id });
    assert.ok(sCancel.authUrl.startsWith(`${baseUrl}/authorize?`));
    await hub.oauthCancel({ id: srv1.id });
    assert.equal((await hub.oauthStatus({ id: srv1.id })).pending.status, "idle");

    // 2. Invalid state rejected with 400 and session status becomes error
    const sBad = await hub.oauthStart({ id: srv1.id });
    const badAuth = new URL(sBad.authUrl);
    const badCb = await fetch(`${badAuth.searchParams.get("redirect_uri")}?code=abc&state=wrong-state`);
    assert.equal(badCb.status, 400);
    assert.equal((await hub.oauthStatus({ id: srv1.id })).pending.status, "error");

    // 3. Duplicate concurrent /callback requests only exchange code ONCE
    const sDup = await hub.oauthStart({ id: srv1.id });
    const dupAuth = new URL(sDup.authUrl);
    const cbUrl = `${dupAuth.searchParams.get("redirect_uri")}?code=once-code&state=${encodeURIComponent(dupAuth.searchParams.get("state"))}`;
    const [rA, rB] = await Promise.all([fetch(cbUrl), fetch(cbUrl)]);
    assert.equal(rA.status, 200);
    assert.equal(rB.status, 200);
    assert.equal(tokenExchangeCount, 1, "Duplicate callback must not double-exchange one-time auth code");

    // 4. Apply header + logout clears OAuth-managed Authorization while preserving X-Custom
    await hub.oauthApplyHeader({ id: srv1.id });
    await hub.applySingleServer({ id: srv1.id });
    const ovOut = await hub.oauthLogout({ id: srv1.id });
    const srv1AfterOut = ovOut.servers.find((s) => s.id === srv1.id);
    assert.equal(srv1AfterOut.oauth.authenticated, false);
    assert.equal(srv1AfterOut.transport.headers.Authorization, undefined);
    assert.equal(srv1AfterOut.transport.headers["X-Custom"], "keep-me");

    // 5. Re-login srv1, then let sibling Acct 2 take over srv1's only target (pi) -> srv1 auto-deleted AND its token purged
    const sRe = await hub.oauthStart({ id: srv1.id });
    const reAuth = new URL(sRe.authUrl);
    await fetch(
      `${reAuth.searchParams.get("redirect_uri")}?code=re-code&state=${encodeURIComponent(reAuth.searchParams.get("state"))}`,
    );
    const tokensBeforeTakeover = JSON.parse(await readFile(path.join(dataDir, "oauth-tokens.json"), "utf8"));
    assert.ok(tokensBeforeTakeover[`card:${srv1.id}`], "Token should exist before sibling takeover");

    const ov2 = await hub.saveServer({
      name: "sse_srv",
      alias: "Acct 2",
      enabled: true,
      transport: { type: "sse", url: `${baseUrl}/sse-mcp` },
      targets: ["pi"],
    });
    const srv2 = ov2.servers.find((s) => s.alias === "Acct 2");
    await hub.applySingleServer({ id: srv2.id });

    const tokensAfterTakeover = JSON.parse(await readFile(path.join(dataDir, "oauth-tokens.json"), "utf8"));
    assert.equal(
      tokensAfterTakeover[`card:${srv1.id}`],
      undefined,
      "Superseded sibling variant's OAuth token must be purged when auto-removed",
    );
  } finally {
    hub.dispose();
    mockServer.close();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.5: DeepSeek Cordis YAML parser & surgical updater preserves unrelated blocks, comments, !!js, extra fields, and avoids collisions", () => {
  const original = [
    "# DeepSeek dsh desktop profile patch",
    "- id: ui-chat",
    "  disabled: !!js \"ctx.get('profileContext')?.name !== 'desktop'\"",
    "  config:",
    "    theme: dark",
    "",
    "# Standalone insert MCP entries",
    "- insert:",
    "    - id: mcp-ssh",
    '      name: "@deepseek-ai/dsh-mcp-client"',
    "      config:",
    "        serverName: ssh",
    "        transport: stdio",
    "        command: 'D:\\NVM\\.nodejs\\node.exe'",
    "        args:",
    "          - 'C:\\Users\\Demo\\.ssh-mcp\\launch.mjs'",
    '          - "--config-file"',
    "          - 'C:\\Users\\Demo\\.ssh-mcp\\ssh.json'",
    "        toolCallTimeoutMs: 60000",
    "- insert:",
    "    - id: magpie-mcp-magpie-artifacts",
    '      name: "@deepseek-ai/dsh-mcp-client"',
    "      config:",
    "        serverName: magpie-artifacts",
    "        transport: stdio",
    '        command: "magpie"',
    '        args: ["mcp", "artifacts"]',
    "",
    "# Unrelated model provider block",
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
    "      - id: deepseek",
    '        baseUrl: "https://api.deepseek.com"',
    "",
  ].join("\n");

  // 1. Parse both standalone insert MCP entries cleanly (including Windows single-quoted paths & flow args)
  const parsed = parseDshCordisMcpServers(original);
  assert.deepEqual(Object.keys(parsed).sort(), ["magpie-artifacts", "ssh"]);
  assert.equal(parsed.ssh.transport.type, "stdio");
  assert.equal(parsed.ssh.transport.command, "D:\\NVM\\.nodejs\\node.exe");
  assert.deepEqual(parsed.ssh.transport.args, [
    "C:\\Users\\Demo\\.ssh-mcp\\launch.mjs",
    "--config-file",
    "C:\\Users\\Demo\\.ssh-mcp\\ssh.json",
  ]);
  assert.deepEqual(parsed["magpie-artifacts"].transport.args, ["mcp", "artifacts"]);

  // 2. Surgically update standalone `ssh` in-place AND add new `context7` (HTTP) + `fs` (stdio) via mcp-manager
  const updated = updateDshCordisYaml(
    original,
    {
      ssh: {
        name: "ssh",
        enabled: true,
        transport: {
          type: "stdio",
          command: "D:\\NVM\\.nodejs\\node.exe",
          args: ["C:\\Users\\Demo\\.ssh-mcp\\launch.mjs", "--verbose"],
          env: { SSH_DEBUG: "1" },
        },
      },
      context7: {
        name: "context7",
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.context7.com/mcp",
          headers: { Authorization: "Bearer tok-xyz" },
        },
      },
      fs: {
        name: "fs",
        enabled: false,
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\\Work"],
        },
      },
    },
    [],
  );

  // Unrelated blocks, comments, and !!js expression must remain verbatim
  assert.ok(updated.includes("# DeepSeek dsh desktop profile patch"));
  assert.ok(updated.includes("disabled: !!js \"ctx.get('profileContext')?.name !== 'desktop'\""));
  assert.ok(updated.includes("# Unrelated model provider block"));
  assert.ok(updated.includes('baseUrl: "https://api.deepseek.com"'));
  // Standalone `ssh` updated in-place preserving id & toolCallTimeoutMs, NOT duplicated in mcp-manager
  assert.ok(updated.includes("id: mcp-ssh"));
  assert.ok(updated.includes("toolCallTimeoutMs: 60000"));
  assert.equal(
    /^\s+ssh:\s*$/m.test(updated),
    false,
    "Standalone ssh must not be duplicated into mcp-manager",
  );
  // New MCPs live under `- id: mcp-manager` with official `name` & `streamable-http` transport
  assert.ok(updated.includes("- id: mcp-manager"));
  assert.ok(updated.includes('name: "@deepseek-ai/dsh-mcp-manager"'));
  assert.ok(updated.includes("transport: streamable-http"));

  const reparsed = parseDshCordisMcpServers(updated);
  assert.deepEqual(Object.keys(reparsed).sort(), ["context7", "fs", "magpie-artifacts", "ssh"]);
  assert.deepEqual(reparsed.ssh.transport.args, ["C:\\Users\\Demo\\.ssh-mcp\\launch.mjs", "--verbose"]);
  assert.deepEqual(reparsed.ssh.transport.env, { SSH_DEBUG: "1" });
  assert.equal(reparsed.context7.transport.type, "http");
  assert.equal(reparsed.context7.transport.url, "https://mcp.context7.com/mcp");
  assert.equal(reparsed.context7.transport.headers.Authorization, "Bearer tok-xyz");
  assert.equal(reparsed.fs.enabled, false);
  assert.equal(reparsed.fs.transport.args[2], "D:\\Work");

  // 3. Switch `fs` from stdio -> http and remove standalone `magpie-artifacts` + `context7`
  const afterSwitchAndRm = updateDshCordisYaml(
    updated,
    {
      fs: {
        name: "fs",
        enabled: true,
        transport: { type: "http", url: "https://fs.example.com/mcp" },
      },
    },
    ["magpie-artifacts", "context7"],
  );
  // Empty `- insert:` block for magpie-artifacts should be dropped cleanly
  assert.equal(afterSwitchAndRm.includes("magpie-mcp-magpie-artifacts"), false);
  assert.equal(afterSwitchAndRm.includes("context7"), false);
  // Cross-transport fields (command/args) must be stripped when switching fs to streamable-http
  assert.equal(afterSwitchAndRm.includes("server-filesystem"), false);
  const finalParsed = parseDshCordisMcpServers(afterSwitchAndRm);
  assert.deepEqual(Object.keys(finalParsed).sort(), ["fs", "ssh"]);
  assert.equal(finalParsed.fs.transport.type, "http");
  assert.equal(finalParsed.fs.transport.url, "https://fs.example.com/mcp");
  assert.equal(finalParsed.fs.enabled, true);

  // 4. Empty / comments-only / `[]` files are valid; non-sequence root / bad syntax throws
  assert.deepEqual(parseDshCordisMcpServers(""), {});
  assert.deepEqual(parseDshCordisMcpServers("# only comment\n[]\n"), {});
  const fromEmptyFlow = updateDshCordisYaml("[]\n", {
    ping: { name: "ping", enabled: true, transport: { type: "http", url: "https://ping.example.com/mcp" } },
  }, []);
  assert.equal(parseDshCordisMcpServers(fromEmptyFlow).ping.transport.url, "https://ping.example.com/mcp");

  assert.throws(() => parseDshCordisMcpServers("foo: bar\n"), /sequence/i);
  assert.throws(
    () => parseDshCordisMcpServers("- id: mcp-manager\n\tconfig:\n    servers: {}\n"),
    /tab/i,
  );
});

test("v2.5.5: DeepSeek Desktop & Web end-to-end discovery, cross-AI sync (YAML <-> TOML <-> JSON), auto-sync, and .yml backup/restore", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-dsh-e2e-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  await mkdir(path.join(fakeHome, ".dsh", "profiles", "desktop"), { recursive: true });
  await mkdir(path.join(fakeHome, ".dsh", "profiles", "web"), { recursive: true });
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await mkdir(path.join(fakeHome, ".pi", "agent"), { recursive: true });

  const dshDesktopFile = path.join(fakeHome, ".dsh", "profiles", "desktop", "cordis.patch.yml");
  const dshWebFile = path.join(fakeHome, ".dsh", "profiles", "web", "cordis.patch.yml");
  const codexFile = path.join(fakeHome, ".codex", "config.toml");
  const piFile = path.join(fakeHome, ".pi", "agent", "mcp.json");

  await writeFile(
    dshDesktopFile,
    [
      "# DeepSeek Desktop config",
      "- id: ui-chat",
      "  config:",
      "    locale: zh-CN",
      "- insert:",
      "    - id: mcp-ssh",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      "        serverName: ssh",
      "        transport: stdio",
      '        command: "node"',
      '        args: ["C:\\\\tools\\\\ssh.mjs"]',
      "        toolCallTimeoutMs: 60000",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    dshWebFile,
    ["# DeepSeek Web config", "- id: ui-settings-general", "  config:", "    theme: auto", ""].join("\n"),
    "utf8",
  );
  await writeFile(codexFile, '# Codex header\nmodel = "gpt-5"\n', "utf8");
  await writeFile(piFile, JSON.stringify({ mcpServers: {} }, null, 2) + "\n", "utf8");

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({ autoBackup: true, excludeBuiltinMcp: true, enableAutoSync: true }),
    home: fakeHome,
    platform: "win32",
    watchDebounceMs: 5000,
  });

  try {
    // 1. Both DeepSeek Desktop & Web are discovered automatically
    const ov = await hub.buildOverview();
    const dsDesktop = ov.targets.find((t) => t.id === "deepseek-desktop");
    const dsWeb = ov.targets.find((t) => t.id === "deepseek-web");
    assert.ok(dsDesktop && dsDesktop.detected && dsDesktop.exists);
    assert.ok(dsWeb && dsWeb.detected && dsWeb.exists);
    assert.equal(dsDesktop.format, "dsh-cordis-yaml");
    assert.equal(dsWeb.format, "dsh-cordis-yaml");
    assert.equal(dsDesktop.nativeCount, 1);
    assert.equal(dsDesktop.nativeServers[0].name, "ssh");

    // 2. Import from all targets -> imports `ssh` from DeepSeek Desktop
    const imported = await hub.importFromTarget({ sourceTargetId: "all" });
    const sshSrv = imported.overview.servers.find((s) => s.name === "ssh");
    assert.ok(sshSrv, "Should import ssh MCP from DeepSeek Desktop");
    assert.equal(sshSrv.transport.command, "node");
    assert.deepEqual(sshSrv.transport.args, ["C:\\tools\\ssh.mjs"]);

    // 3. Add a remote HTTP MCP with Authorization header and sync to ALL four AIs (YAML + TOML + JSON)
    await hub.saveServer({
      name: "cloud_api",
      enabled: true,
      transport: {
        type: "http",
        url: "https://api.example.com/mcp",
        headers: { Authorization: "Bearer secret-123" },
      },
      targets: ["deepseek-desktop", "deepseek-web", "codex", "pi"],
    });
    await hub.applySync();

    const desktopAfter = await readFile(dshDesktopFile, "utf8");
    const webAfter = await readFile(dshWebFile, "utf8");
    const codexAfter = await readFile(codexFile, "utf8");
    const piAfter = JSON.parse(await readFile(piFile, "utf8"));

    assert.ok(desktopAfter.includes("# DeepSeek Desktop config"));
    assert.ok(desktopAfter.includes("toolCallTimeoutMs: 60000"));
    assert.equal(parseDshCordisMcpServers(desktopAfter).cloud_api.transport.url, "https://api.example.com/mcp");
    assert.equal(
      parseDshCordisMcpServers(desktopAfter).cloud_api.transport.headers.Authorization,
      "Bearer secret-123",
    );
    assert.equal(parseDshCordisMcpServers(webAfter).cloud_api.transport.url, "https://api.example.com/mcp");
    assert.equal(parseCodexMcpServers(codexAfter).cloud_api.transport.headers.Authorization, "Bearer secret-123");
    assert.equal(piAfter.mcpServers.cloud_api.headers.Authorization, "Bearer secret-123");

    // Backups for DeepSeek use `.yml` extension and restore cleanly
    const { backups } = await hub.listBackups();
    const dsBackup = backups.find((b) => b.targetId === "deepseek-web");
    assert.ok(dsBackup, "Backup should be created before modifying DeepSeek Web config");
    assert.ok(dsBackup.payloadFile.endsWith(".yml"), `Expected .yml backup, got ${dsBackup.payloadFile}`);

    // 4. Real-time Auto-Sync: editing DeepSeek Desktop YAML propagates to DeepSeek Web (YAML), Codex (TOML), and Pi (JSON)
    await hub.setAutoSyncConfig({
      enabled: true,
      mode: "bidirectional",
      updateScope: "all-selected",
      mcpScope: "all",
      targetIds: ["deepseek-desktop", "deepseek-web", "codex", "pi"],
      syncAdditions: true,
      syncUpdates: true,
      syncRemovals: false,
    });

    const editedDesktop = updateDshCordisYaml(
      desktopAfter,
      {
        cloud_api: {
          name: "cloud_api",
          enabled: true,
          transport: {
            type: "http",
            url: "https://api.example.com/mcp/v2",
            headers: { Authorization: "Bearer rotated-456" },
          },
        },
        dsh_added: {
          name: "dsh_added",
          enabled: true,
          transport: { type: "stdio", command: "uvx", args: ["mcp-server-time"] },
        },
      },
      [],
    );
    await writeFile(dshDesktopFile, editedDesktop, "utf8");
    const syncRes = await hub.handleWatchedTargetChange("deepseek-desktop");
    assert.ok(syncRes.propagated >= 3, `Expected propagation to Web, Codex, Pi; got ${syncRes.propagated}`);

    // Verify every AI received the update in its own native format
    const webSynced = parseDshCordisMcpServers(await readFile(dshWebFile, "utf8"));
    const codexSynced = parseCodexMcpServers(await readFile(codexFile, "utf8"));
    const piSynced = JSON.parse(await readFile(piFile, "utf8"));

    assert.equal(webSynced.cloud_api.transport.url, "https://api.example.com/mcp/v2");
    assert.equal(webSynced.dsh_added.transport.command, "uvx");
    assert.equal(codexSynced.cloud_api.transport.url, "https://api.example.com/mcp/v2");
    assert.equal(codexSynced.cloud_api.transport.headers.Authorization, "Bearer rotated-456");
    assert.equal(codexSynced.dsh_added.transport.command, "uvx");
    assert.equal(piSynced.mcpServers.cloud_api.url, "https://api.example.com/mcp/v2");
    assert.equal(piSynced.mcpServers.dsh_added.command, "uvx");

    // 5. Auto-Sync syntax circuit breaker: malformed YAML in DeepSeek Desktop must NOT corrupt other AIs
    await writeFile(dshDesktopFile, "not_a_sequence: broken\n", "utf8");
    const brokenRes = await hub.handleWatchedTargetChange("deepseek-desktop");
    assert.equal(brokenRes.propagated, 0);
    assert.equal(parseCodexMcpServers(await readFile(codexFile, "utf8")).dsh_added.transport.command, "uvx");

    // 6. Restore `.yml` backup for DeepSeek Web
    await hub.restoreBackup({ backupId: dsBackup.id });
    const webRestored = await readFile(dshWebFile, "utf8");
    assert.equal(webRestored.includes("cloud_api"), false);
    assert.ok(webRestored.includes("# DeepSeek Web config"));
  } finally {
    hub.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.6: Hermes YAML parser & surgical updater preserves unrelated settings, comments, extra keys (timeout/tools/auth), and rejects non-mapping roots", () => {
  const original = [
    "# Hermes Agent global config",
    "model:",
    '  default: "nous/hermes-4"',
    "  temperature: 0.2",
    "",
    "# Existing MCP servers",
    "mcp_servers:",
    "  filesystem:",
    '    command: "npx"',
    "    args:",
    '      - "-y"',
    '      - "@modelcontextprotocol/server-filesystem"',
    "      - '/tmp/work'",
    "    enabled: true",
    "    timeout: 120",
    "  hermes-cloud:",
    '    url: "https://portal.nousresearch.com/mcp"',
    '    auth: "oauth"',
    "    tools:",
    "      include:",
    "        - search",
    "",
    "# Terminal settings must stay untouched",
    "terminal:",
    "  backend: local",
    "",
  ].join("\n");

  const parsed = parseHermesMcpServers(original);
  assert.deepEqual(Object.keys(parsed).sort(), ["filesystem", "hermes-cloud"]);
  assert.equal(parsed.filesystem.transport.command, "npx");
  assert.deepEqual(parsed.filesystem.transport.args, ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/work"]);
  assert.equal(parsed["hermes-cloud"].transport.type, "http");
  assert.equal(parsed["hermes-cloud"].transport.url, "https://portal.nousresearch.com/mcp");

  // Update filesystem & hermes-cloud while adding a new HTTP server with headers; verify timeout/auth/tools & unrelated sections survive
  const updated = updateHermesYaml(
    original,
    {
      filesystem: {
        name: "filesystem",
        enabled: true,
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\\Work"],
          env: { FS_MODE: "rw" },
        },
      },
      "hermes-cloud": {
        name: "hermes-cloud",
        enabled: true,
        transport: {
          type: "http",
          url: "https://portal.nousresearch.com/mcp/v2",
          headers: { Authorization: "Bearer tok-hermes" },
        },
      },
      context7: {
        name: "context7",
        enabled: false,
        transport: { type: "http", url: "https://mcp.context7.com/mcp" },
      },
    },
    [],
  );

  assert.ok(updated.includes("# Hermes Agent global config"));
  assert.ok(updated.includes('default: "nous/hermes-4"'));
  assert.ok(updated.includes("# Terminal settings must stay untouched"));
  assert.ok(updated.includes("backend: local"));
  // Extra vendor keys preserved on updated servers
  assert.ok(updated.includes("timeout: 120"));
  assert.ok(updated.includes("auth: oauth"));
  assert.ok(updated.includes("- search"));

  const reparsed = parseHermesMcpServers(updated);
  assert.deepEqual(Object.keys(reparsed).sort(), ["context7", "filesystem", "hermes-cloud"]);
  assert.equal(reparsed.filesystem.transport.args[2], "D:\\Work");
  assert.equal(reparsed.filesystem.transport.env.FS_MODE, "rw");
  assert.equal(reparsed["hermes-cloud"].transport.url, "https://portal.nousresearch.com/mcp/v2");
  assert.equal(reparsed["hermes-cloud"].transport.headers.Authorization, "Bearer tok-hermes");
  assert.equal(reparsed.context7.enabled, false);

  // Switch filesystem stdio -> http and remove context7: cross-transport fields stripped
  const switched = updateHermesYaml(
    updated,
    {
      filesystem: {
        name: "filesystem",
        enabled: true,
        transport: { type: "http", url: "https://fs.example.com/mcp" },
      },
    },
    ["context7"],
  );
  assert.equal(switched.includes("server-filesystem"), false);
  assert.equal(switched.includes("context7"), false);
  assert.equal(parseHermesMcpServers(switched).filesystem.transport.url, "https://fs.example.com/mcp");

  // Append mcp_servers to a file that doesn't have one yet
  const appended = updateHermesYaml("model: claude\n", {
    ping: { name: "ping", enabled: true, transport: { type: "stdio", command: "uvx", args: ["mcp-ping"] } },
  }, []);
  assert.ok(appended.includes("model: claude"));
  assert.equal(parseHermesMcpServers(appended).ping.transport.command, "uvx");

  // Reject sequence root & tab indentation
  assert.throws(() => parseHermesMcpServers("- id: wrong\n"), /mapping/i);
  assert.throws(() => parseHermesMcpServers("mcp_servers:\n\tfoo: bar\n"), /tab/i);
});

test("v2.5.6: 100% CodexHost Harness coverage — ZCode (mcp.servers), Oh My Pi (omp), Hermes (yaml), Devin CLI, Qoder & Qoder CN end-to-end sync", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-v256-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");

  const ompFile = path.join(fakeHome, ".omp", "agent", "mcp.json");
  const zcodeFile = path.join(fakeHome, ".zcode", "cli", "config.json");
  const hermesFile = path.join(fakeHome, ".hermes", "config.yaml");
  const devinFile = path.join(fakeHome, "AppData", "Roaming", "devin", "mcp_config.json");
  const qoderFile = path.join(fakeHome, ".qoder", "settings.json");
  const qoderCnFile = path.join(fakeHome, ".qoder-cn", "settings.json");

  for (const f of [ompFile, zcodeFile, hermesFile, devinFile, qoderFile, qoderCnFile]) {
    await mkdir(path.dirname(f), { recursive: true });
  }

  await writeFile(ompFile, JSON.stringify({ $schema: "https://example.com/omp.json", mcpServers: {} }, null, 2), "utf8");
  await writeFile(
    zcodeFile,
    JSON.stringify(
      {
        theme: "dark",
        mcp: {
          timeoutMs: 30000,
          servers: {
            zcode_existing: { type: "stdio", command: "node", args: ["z.mjs"] },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(hermesFile, "# Hermes\nmodel:\n  default: hermes-4\n", "utf8");
  await writeFile(
    devinFile,
    JSON.stringify(
      {
        mcpServers: {
          devin_sse: { url: "https://sse.devin.example.com/events", transport: "sse" },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(qoderFile, JSON.stringify({ theme: "intl", mcpServers: {} }, null, 2), "utf8");
  await writeFile(qoderCnFile, JSON.stringify({ theme: "cn", mcpServers: {} }, null, 2), "utf8");

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({ autoBackup: true, excludeBuiltinMcp: true, enableAutoSync: false }),
    home: fakeHome,
    platform: "win32",
  });

  try {
    const ov = await hub.buildOverview();
    assert.equal(ov.targets.length, 24, "All 24 built-in AI targets must be registered");
    for (const id of ["omp", "zcode", "hermes", "devin", "qoder", "qoder-cn"]) {
      const tg = ov.targets.find((t) => t.id === id);
      assert.ok(tg && tg.detected && tg.exists && !tg.error, `Target ${id} should be detected cleanly`);
    }

    // Import existing MCPs from ZCode (nested mcp.servers) and Devin (transport: "sse")
    const imported = await hub.importFromTarget({ sourceTargetId: "all" });
    const zSrv = imported.overview.servers.find((s) => s.name === "zcode_existing");
    const dSrv = imported.overview.servers.find((s) => s.name === "devin_sse");
    assert.ok(zSrv && zSrv.transport.command === "node");
    assert.ok(dSrv && dSrv.transport.type === "sse" && dSrv.transport.url === "https://sse.devin.example.com/events");

    // Push a shared HTTP MCP across all 6 new/split targets
    await hub.saveServer({
      name: "shared_cloud",
      enabled: true,
      transport: {
        type: "http",
        url: "https://shared.example.com/mcp",
        headers: { Authorization: "Bearer v256" },
      },
      targets: ["omp", "zcode", "hermes", "devin", "qoder", "qoder-cn"],
    });
    await hub.applySync();

    // Verify each target wrote in its exact native format while preserving unrelated settings
    const ompAfter = JSON.parse(await readFile(ompFile, "utf8"));
    assert.equal(ompAfter.$schema, "https://example.com/omp.json");
    assert.equal(ompAfter.mcpServers.shared_cloud.url, "https://shared.example.com/mcp");

    const zcodeAfter = JSON.parse(await readFile(zcodeFile, "utf8"));
    assert.equal(zcodeAfter.theme, "dark");
    assert.equal(zcodeAfter.mcp.timeoutMs, 30000);
    assert.equal(zcodeAfter.mcp.servers.shared_cloud.type, "http");
    assert.equal(zcodeAfter.mcp.servers.shared_cloud.headers.Authorization, "Bearer v256");
    assert.equal(zcodeAfter.mcp.servers.zcode_existing.type, "stdio");

    const hermesAfter = await readFile(hermesFile, "utf8");
    assert.ok(hermesAfter.includes("# Hermes"));
    assert.ok(hermesAfter.includes("default: hermes-4"));
    assert.equal(parseHermesMcpServers(hermesAfter).shared_cloud.transport.headers.Authorization, "Bearer v256");

    const devinAfter = JSON.parse(await readFile(devinFile, "utf8"));
    assert.equal(devinAfter.mcpServers.shared_cloud.url, "https://shared.example.com/mcp");

    const qoderAfter = JSON.parse(await readFile(qoderFile, "utf8"));
    const qoderCnAfter = JSON.parse(await readFile(qoderCnFile, "utf8"));
    assert.equal(qoderAfter.theme, "intl");
    assert.equal(qoderAfter.mcpServers.shared_cloud.url, "https://shared.example.com/mcp");
    assert.equal(qoderCnAfter.theme, "cn");
    assert.equal(qoderCnAfter.mcpServers.shared_cloud.url, "https://shared.example.com/mcp");

    // Hermes backup uses `.yml` extension and restores cleanly
    const { backups } = await hub.listBackups();
    const hermesBackup = backups.find((b) => b.targetId === "hermes");
    assert.ok(hermesBackup && hermesBackup.payloadFile.endsWith(".yml"));
    await hub.restoreBackup({ backupId: hermesBackup.id });
    assert.equal((await readFile(hermesFile, "utf8")).includes("shared_cloud"), false);
  } finally {
    hub.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.6: VS Code User mcp.json (JSONC with comments & trailing commas, servers root, inputs/gallery/version preservation, slash IDs) and project .vscode/mcp.json", async () => {
  // 1. Unit-test parseJsonc with line comments, block comments, URLs inside strings, and trailing commas
  const jsoncSample = `{
    // VS Code user MCP config
    "servers": {
      "io.github.upstash/context7": {
        "type": "http",
        "url": "https://mcp.context7.com/mcp", // inline comment after URL
        "gallery": "https://api.mcp.github.com",
        "version": "4.4.2",
      },
      /* block comment */
      "local_tool": {
        "type": "stdio",
        "command": "npx",
        "args": ["-y", "demo-mcp",],
        "envFile": "\${workspaceFolder}/.env",
      },
    },
    "inputs": [
      { "id": "api_key", "type": "promptString", "password": true, },
    ],
    "sandbox": { "network": { "allowedDomains": ["mcp.context7.com",], }, },
  }`;
  const parsedJsonc = parseJsonc(jsoncSample);
  assert.equal(parsedJsonc.servers["io.github.upstash/context7"].url, "https://mcp.context7.com/mcp");
  assert.equal(parsedJsonc.inputs.length, 1);
  assert.equal(parsedJsonc.sandbox.network.allowedDomains[0], "mcp.context7.com");

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-vscode-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  const projectDir = path.join(tmpRoot, "demo-project");
  const vscodeFile = path.join(fakeHome, "AppData", "Roaming", "Code", "User", "mcp.json");
  await mkdir(path.dirname(vscodeFile), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(vscodeFile, jsoncSample, "utf8");

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({ autoBackup: true, excludeBuiltinMcp: true, enableAutoSync: false }),
    home: fakeHome,
    platform: "win32",
  });

  try {
    const ov = await hub.buildOverview();
    const vsTarget = ov.targets.find((t) => t.id === "vscode");
    assert.ok(vsTarget && vsTarget.detected && vsTarget.exists && !vsTarget.error);
    assert.equal(vsTarget.nativeCount, 2);

    // Import slash-named Gallery server & stdio server cleanly
    const imported = await hub.importFromTarget({ sourceTargetId: "vscode" });
    const c7 = imported.overview.servers.find((s) => s.name === "io.github.upstash/context7");
    const lt = imported.overview.servers.find((s) => s.name === "local_tool");
    assert.ok(c7 && c7.transport.url === "https://mcp.context7.com/mcp");
    assert.ok(lt && lt.transport.command === "npx");

    // Update both existing VS Code servers AND add a new one -> inputs, sandbox, gallery, version, envFile preserved!
    await hub.saveServer({
      id: c7.id,
      name: c7.name,
      enabled: true,
      transport: {
        type: "http",
        url: "https://mcp.context7.com/mcp",
        headers: { Authorization: "Bearer vs-tok" },
      },
      targets: ["vscode"],
    });
    await hub.saveServer({
      id: lt.id,
      name: lt.name,
      enabled: true,
      transport: { type: "stdio", command: "npx", args: ["-y", "demo-mcp", "--v2"] },
      targets: ["vscode"],
    });
    await hub.saveServer({
      name: "brand_new",
      enabled: true,
      transport: { type: "stdio", command: "uvx", args: ["mcp-server-time"] },
      targets: ["vscode"],
    });
    await hub.applySync();

    const written = JSON.parse(await readFile(vscodeFile, "utf8"));
    assert.equal(written.inputs.length, 1, "VS Code top-level inputs must be preserved");
    assert.equal(written.sandbox.network.allowedDomains[0], "mcp.context7.com", "VS Code sandbox must be preserved");
    assert.equal(written.servers["io.github.upstash/context7"].type, "http");
    assert.equal(written.servers["io.github.upstash/context7"].headers.Authorization, "Bearer vs-tok");
    assert.equal(written.servers["io.github.upstash/context7"].gallery, "https://api.mcp.github.com");
    assert.equal(written.servers["io.github.upstash/context7"].version, "4.4.2");
    assert.equal(written.servers.local_tool.envFile, "${workspaceFolder}/.env");
    assert.equal(written.servers.brand_new.type, "stdio");
    assert.equal(written.servers.brand_new.command, "uvx");

    // Project-level `.vscode/mcp.json` sync & scan
    await hub.syncProject({ projectDir, formatIds: ["project-vscode"] });
    const projFile = path.join(projectDir, ".vscode", "mcp.json");
    const projDoc = JSON.parse(await readFile(projFile, "utf8"));
    assert.ok(projDoc.servers && projDoc.servers.brand_new.type === "stdio");
    const scanned = await hub.scanProject({ projectDir });
    const vsProjItem = scanned.items.find((i) => i.id === "project-vscode");
    assert.ok(vsProjItem && vsProjItem.exists && vsProjItem.servers.length === 3);
  } finally {
    hub.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.7: OAuthManager serializes concurrent token mutations and never resurrects a logged-out card during in-flight refresh", async () => {
  let releaseRefresh = null;
  let refreshStarted = null;
  const refreshStartedPromise = new Promise((resolve) => {
    refreshStarted = resolve;
  });

  const mockServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname === "/token" && req.method === "POST") {
        refreshStarted();
        new Promise((resolve) => {
          releaseRefresh = resolve;
        }).then(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "resurrected-tok",
              refresh_token: "resurrected-rt",
              token_type: "Bearer",
              expires_in: 3600,
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  const port = await listenSafePort(mockServer);
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-oauth-mutex-"));

  try {
    const { OAuthManager } = await import("../backend/oauth.mjs");
    const mgr = new OAuthManager({ dataDir: tmpDir });
    const serverUrl = `${baseUrl}/mcp`;
    await writeFile(
      path.join(tmpDir, "oauth-tokens.json"),
      JSON.stringify(
        {
          "card:srv-a": {
            serverId: "srv-a",
            serverUrl,
            accessToken: "tok-a",
            refreshToken: "rt-a",
            tokenType: "Bearer",
            expiresAt: Date.now() - 1000,
            tokenEndpoint: `${baseUrl}/token`,
            clientId: "cid-a",
          },
          "card:srv-b": {
            serverId: "srv-b",
            serverUrl,
            accessToken: "tok-b",
            refreshToken: "rt-b",
            tokenType: "Bearer",
            expiresAt: Date.now() + 3600_000,
            tokenEndpoint: `${baseUrl}/token`,
            clientId: "cid-b",
          },
          "card:srv-c": {
            serverId: "srv-c",
            serverUrl,
            accessToken: "tok-c",
            refreshToken: "rt-c",
            tokenType: "Bearer",
            expiresAt: Date.now() + 3600_000,
            tokenEndpoint: `${baseUrl}/token`,
            clientId: "cid-c",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // 1. Start refresh on srv-a, then logout srv-a & delete srv-b concurrently while refresh is in flight
    const refreshPromise = mgr.refreshTokenWithDetails(serverUrl, 5000, "srv-a");
    await refreshStartedPromise;
    await Promise.all([mgr.logout(serverUrl, "srv-a"), mgr.deleteCardToken("srv-b")]);
    releaseRefresh();
    await assert.rejects(refreshPromise, /cleared while refresh was in flight/i);

    const stored = JSON.parse(await readFile(path.join(tmpDir, "oauth-tokens.json"), "utf8"));
    assert.equal(stored["card:srv-a"], undefined, "Logged-out srv-a must not be resurrected by in-flight refresh");
    assert.equal(stored["card:srv-b"], undefined, "Deleted srv-b must remain deleted");
    assert.equal(stored["card:srv-c"].accessToken, "tok-c", "Unrelated sibling srv-c token must stay intact");
    mgr.dispose();
  } finally {
    mockServer.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("v2.5.8: strict targets auto-sanitize slash/dot MCP names, migrate legacy invalid keys, expand VS Code ${userHome}, detect ${input:...}, and keep bidirectional auto-sync", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-v258-compat-"));
  const fakeHome = path.join(tmpRoot, "home");
  const dataDir = path.join(tmpRoot, "data");
  const projectDir = path.join(tmpRoot, "proj");
  const vscodeFile = path.join(fakeHome, "AppData", "Roaming", "Code", "User", "mcp.json");
  const piFile = path.join(fakeHome, ".pi", "agent", "mcp.json");
  const ompFile = path.join(fakeHome, ".omp", "agent", "mcp.json");
  const cursorFile = path.join(fakeHome, ".cursor", "mcp.json");
  const codexFile = path.join(fakeHome, ".codex", "config.toml");

  for (const f of [vscodeFile, piFile, ompFile, cursorFile, codexFile]) {
    await mkdir(path.dirname(f), { recursive: true });
  }
  await mkdir(projectDir, { recursive: true });

  await writeFile(
    vscodeFile,
    JSON.stringify(
      {
        servers: {
          "microsoft/playwright-mcp": {
            type: "stdio",
            command: "npx",
            args: ["@playwright/mcp@latest"],
            gallery: "https://api.mcp.github.com",
            version: "0.0.1",
          },
          "io.github.upstash/context7": {
            type: "http",
            url: "https://mcp.context7.com/mcp",
            headers: { Authorization: "Bearer ${input:ctx7_key}" },
            gallery: "https://api.mcp.github.com",
            version: "4.4.2",
          },
          "ssh-mcp-server": {
            type: "stdio",
            command: "node",
            args: [
              "${userHome}/.ssh-mcp/build/index.js",
              "--config-file",
              "${userHome}/.ssh-mcp/servers.json",
            ],
          },
          "makenotion/notion-mcp-server": {
            type: "http",
            url: "https://mcp.notion.com/sse",
            gallery: "https://api.mcp.github.com",
            version: "1.0.0",
          },
        },
        inputs: [{ id: "ctx7_key", type: "promptString", password: true }],
      },
      null,
      2,
    ),
    "utf8",
  );
  // Seed Pi with a legacy invalid slash key already present from older versions
  await writeFile(
    piFile,
    JSON.stringify(
      {
        mcpServers: {
          "microsoft/playwright-mcp": { command: "npx", args: ["@playwright/mcp@latest"] },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(ompFile, JSON.stringify({ mcpServers: {} }, null, 2), "utf8");
  await writeFile(cursorFile, JSON.stringify({ mcpServers: {} }, null, 2), "utf8");
  await writeFile(codexFile, '# Codex\nmodel = "o3"\n', "utf8");

  const hub = createHubController({
    dataDir,
    readSettings: async () => ({ autoBackup: true, excludeBuiltinMcp: true, enableAutoSync: false }),
    home: fakeHome,
    platform: "win32",
  });

  try {
    const imp = await hub.importFromTarget({ sourceTargetId: "vscode" });
    const pw = imp.overview.servers.find((s) => s.name === "microsoft/playwright-mcp");
    const c7 = imp.overview.servers.find((s) => s.name === "io.github.upstash/context7");
    const ssh = imp.overview.servers.find((s) => s.name === "ssh-mcp-server");
    const notion = imp.overview.servers.find((s) => s.name === "makenotion/notion-mcp-server");
    assert.ok(pw && c7 && ssh && notion);
    assert.equal(pw.targetNativeNames.pi, "microsoft-playwright-mcp");
    assert.equal(pw.targetNativeNames.codex, "microsoft-playwright-mcp");
    assert.equal(pw.targetNativeNames.vscode, undefined);
    assert.deepEqual(c7.vscodeInputVars, ["${input:ctx7_key}"]);
    assert.deepEqual(pw.vscodeInputVars, []);

    // Simulate legacy state where Pi owned the invalid slash key
    const rawState = JSON.parse(await readFile(path.join(dataDir, "hub-state.json"), "utf8"));
    rawState.managedKeysByTarget.pi = ["microsoft/playwright-mcp"];
    rawState.managedOwnersByTarget.pi = { "microsoft/playwright-mcp": pw.id };
    await writeFile(path.join(dataDir, "hub-state.json"), JSON.stringify(rawState, null, 2), "utf8");

    // Assign all 4 servers to vscode + strict targets (pi, omp, codex)
    await hub.setServerTargets({ id: pw.id, targets: ["vscode", "pi", "omp", "codex"] });
    await hub.setServerTargets({ id: c7.id, targets: ["vscode", "pi", "codex"] });
    await hub.setServerTargets({ id: notion.id, targets: ["vscode", "cursor", "pi", "codex"] });
    const staged = await hub.setServerTargets({ id: ssh.id, targets: ["vscode", "pi", "codex"] });
    assert.equal(
      staged.servers.find((s) => s.id === pw.id).targetStatuses.pi,
      "pending-update",
      "Legacy invalid slash key on Pi should show pending-update to trigger clean migration",
    );

    const applied = await hub.applySync();
    assert.equal(applied.errorCount, 0);

    // Pi & OMP receive sanitized names, expanded ${userHome}, and legacy slash key removed
    const piAfter = JSON.parse(await readFile(piFile, "utf8"));
    assert.equal(piAfter.mcpServers["microsoft/playwright-mcp"], undefined, "Legacy invalid key must be removed");
    assert.ok(piAfter.mcpServers["microsoft-playwright-mcp"]);
    assert.ok(piAfter.mcpServers["io-github-upstash-context7"]);
    assert.equal(
      piAfter.mcpServers["makenotion-notion-mcp-server"].type,
      "http",
      "Pi does not support legacy SSE transport, so http-typed URLs must not be rewritten to sse on Pi",
    );
    const cursorAfter = JSON.parse(await readFile(cursorFile, "utf8"));
    assert.equal(
      cursorAfter.mcpServers["makenotion-notion-mcp-server"].type,
      "sse",
      "SSE-capable targets like Cursor infer type: sse for /sse endpoints and sanitize slash names",
    );
    assert.equal(cursorAfter.mcpServers["makenotion/notion-mcp-server"], undefined);
    // Verify all non-VS Code built-in targets enforce strict-id naming (including Antigravity)
    const allBuiltins = getBuiltinTargets(fakeHome, "win32");
    for (const tg of allBuiltins) {
      if (tg.id === "vscode") {
        assert.notEqual(tg.namePolicy, "strict-id", "VS Code must preserve Gallery slash/dot IDs");
      } else {
        assert.equal(tg.namePolicy, "strict-id", `Target ${tg.id} must enforce strict-id naming`);
      }
    }
    const expectedHomePosix = fakeHome.replaceAll("\\", "/");
    assert.equal(piAfter.mcpServers["ssh-mcp-server"].args[0], `${expectedHomePosix}/.ssh-mcp/build/index.js`);
    assert.equal(piAfter.mcpServers["ssh-mcp-server"].args[2], `${expectedHomePosix}/.ssh-mcp/servers.json`);

    const ompAfter = JSON.parse(await readFile(ompFile, "utf8"));
    assert.ok(ompAfter.mcpServers["microsoft-playwright-mcp"]);

    // Codex TOML uses sanitized names & expanded ${userHome}
    const codexAfter = parseCodexMcpServers(await readFile(codexFile, "utf8"));
    assert.ok(codexAfter["microsoft-playwright-mcp"]);
    assert.ok(codexAfter["io-github-upstash-context7"]);
    assert.equal(codexAfter["microsoft/playwright-mcp"], undefined);
    assert.equal(codexAfter["ssh-mcp-server"].transport.args[0], `${expectedHomePosix}/.ssh-mcp/build/index.js`);

    // VS Code preserves original namespaced IDs, gallery/version metadata, and ${userHome}
    const vsAfter = JSON.parse(await readFile(vscodeFile, "utf8"));
    assert.ok(vsAfter.servers["microsoft/playwright-mcp"]);
    assert.equal(vsAfter.servers["microsoft/playwright-mcp"].gallery, "https://api.mcp.github.com");
    assert.equal(vsAfter.servers["makenotion/notion-mcp-server"].type, "http");
    assert.equal(vsAfter.servers["ssh-mcp-server"].args[0], "${userHome}/.ssh-mcp/build/index.js");

    // Overview after sync has 0 pending changes and 0 duplicate importable entries
    const ovClean = await hub.buildOverview();
    assert.equal(ovClean.summary.pendingChanges, 0);
    assert.equal(ovClean.summary.newImportableCount, 0);
    assert.equal(ovClean.servers.find((s) => s.id === pw.id).targetStatuses.pi, "synced");
    assert.equal(ovClean.servers.find((s) => s.id === notion.id).targetStatuses.cursor, "synced");
    assert.equal(ovClean.servers.find((s) => s.id === notion.id).targetStatuses.pi, "synced");
    assert.equal(ovClean.servers.find((s) => s.id === notion.id).targetStatuses.codex, "synced");
    assert.equal(ovClean.servers.find((s) => s.id === notion.id).targetStatuses.vscode, "synced");
    assert.equal(ovClean.servers.find((s) => s.id === ssh.id).targetStatuses.pi, "synced");
    assert.equal(ovClean.servers.find((s) => s.id === ssh.id).targetStatuses.vscode, "synced");

    // Project-level sync sanitizes project-codex / project-mcp-json / project-opencode while preserving project-vscode
    await hub.syncProject({
      projectDir,
      formatIds: ["project-codex", "project-mcp-json", "project-opencode", "project-vscode"],
    });
    const projCodex = parseCodexMcpServers(await readFile(path.join(projectDir, ".codex", "config.toml"), "utf8"));
    assert.ok(projCodex["microsoft-playwright-mcp"]);
    assert.equal(projCodex["ssh-mcp-server"].transport.args[0], `${expectedHomePosix}/.ssh-mcp/build/index.js`);
    const projClaude = JSON.parse(await readFile(path.join(projectDir, ".mcp.json"), "utf8"));
    assert.ok(projClaude.mcpServers["microsoft-playwright-mcp"]);
    assert.equal(projClaude.mcpServers["microsoft/playwright-mcp"], undefined);
    const projOpenCode = JSON.parse(await readFile(path.join(projectDir, "opencode.json"), "utf8"));
    assert.ok(projOpenCode.mcp["microsoft-playwright-mcp"]);
    assert.equal(projOpenCode.mcp["microsoft/playwright-mcp"], undefined);
    const projVs = JSON.parse(await readFile(path.join(projectDir, ".vscode", "mcp.json"), "utf8"));
    assert.ok(projVs.servers["microsoft/playwright-mcp"]);
    assert.equal(projVs.servers["ssh-mcp-server"].args[0], "${userHome}/.ssh-mcp/build/index.js");

    // Bidirectional Auto-Sync: editing sanitized key in Pi updates canonical key in VS Code without duplication
    const autoHub = createHubController({
      dataDir,
      readSettings: async () => ({ autoBackup: false, excludeBuiltinMcp: true, enableAutoSync: true }),
      home: fakeHome,
      platform: "win32",
    });
    try {
      await autoHub.initAutoSync();
      await autoHub.setAutoSyncConfig({ enabled: true, mode: "bidirectional", updateScope: "existing-only" });
      const editedPi = JSON.parse(await readFile(piFile, "utf8"));
      editedPi.mcpServers["microsoft-playwright-mcp"].args = ["@playwright/mcp@0.2.0"];
      await writeFile(piFile, JSON.stringify(editedPi, null, 2), "utf8");
      const propRes = await autoHub.handleWatchedTargetChange("pi");
      assert.ok(propRes.propagated >= 1);

      const vsPropagated = JSON.parse(await readFile(vscodeFile, "utf8"));
      assert.deepEqual(vsPropagated.servers["microsoft/playwright-mcp"].args, ["@playwright/mcp@0.2.0"]);
      assert.equal(vsPropagated.servers["microsoft-playwright-mcp"], undefined, "VS Code must keep canonical key");
      const codexPropagated = parseCodexMcpServers(await readFile(codexFile, "utf8"));
      assert.deepEqual(codexPropagated["microsoft-playwright-mcp"].transport.args, ["@playwright/mcp@0.2.0"]);
    } finally {
      autoHub.dispose();
    }
  } finally {
    hub.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v2.5.8: activate() returns structured OAuth errors (OAUTH_NO_DCR / OAUTH_NO_REFRESH_TOKEN / OAUTH_NO_TOKEN) instead of throwing across IPC", async () => {
  // Mock an OAuth server like GitHub that exposes RFC 9728 / RFC 8414 metadata WITHOUT registration_endpoint
  let baseUrl = "";
  const mockServer = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/mcp") {
      res.writeHead(401, {
        "WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`,
      });
      res.end("Unauthorized");
      return;
    }
    if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          resource: `${baseUrl}/mcp`,
          authorization_servers: [`${baseUrl}/login/oauth`],
          scopes_supported: ["repo"],
        }),
      );
      return;
    }
    if (u.pathname === "/.well-known/oauth-authorization-server/login/oauth") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: `${baseUrl}/login/oauth`,
          authorization_endpoint: `${baseUrl}/login/oauth/authorize`,
          token_endpoint: `${baseUrl}/login/oauth/access_token`,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const port = await listenSafePort(mockServer);
  baseUrl = `http://127.0.0.1:${port}`;
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-v258-oauth-"));
  const dataDir = path.join(tmpRoot, "data");

  const handlers = new Map();
  const dispose = await activate({
    extensionId: "mcp-sync-hub",
    extensionDir: rootDir,
    dataDir,
    readSettings: async () => ({ enableAutoSync: false, enableBuiltinOAuth: true }),
    handle: (method, fn) => handlers.set(method, fn),
  });

  try {
    const ov = await handlers.get("servers/save")({
      name: "github-like",
      enabled: true,
      transport: { type: "http", url: `${baseUrl}/mcp` },
      targets: [],
    });
    const srv = ov.servers.find((s) => s.name === "github-like");
    assert.ok(srv);

    // 1. Non-DCR OAuth server returns structured { ok: false, code: "OAUTH_NO_DCR" } without throwing
    const startRes = await handlers.get("oauth/start")({ id: srv.id });
    assert.equal(startRes.ok, false);
    assert.equal(startRes.code, "OAUTH_NO_DCR");
    assert.match(startRes.error, /Dynamic Client Registration/i);
    assert.equal(startRes.meta?.authOrigin, baseUrl);

    // 2. Refresh without token returns structured OAUTH_NO_REFRESH_TOKEN
    const refreshRes = await handlers.get("oauth/refresh")({ id: srv.id });
    assert.equal(refreshRes.ok, false);
    assert.equal(refreshRes.code, "OAUTH_NO_REFRESH_TOKEN");

    // 3. Apply header without token returns structured OAUTH_NO_TOKEN
    const headerRes = await handlers.get("oauth/apply-header")({ id: srv.id });
    assert.equal(headerRes.ok, false);
    assert.equal(headerRes.code, "OAUTH_NO_TOKEN");

    // 4. probeMcpServer expands ${userHome} when validating local stdio args
    const probeRes = await probeMcpServer({
      transport: {
        type: "stdio",
        command: "node",
        args: ["${userHome}/__definitely_missing_mcp_hub_script__.js"],
      },
    });
    assert.equal(probeRes.ok, false);
    assert.match(probeRes.error, /Referenced file not found/i);
    assert.equal(probeRes.error.includes("${userHome}"), false, "${userHome} should be expanded in probe check");

    // 5. probeMcpServer falls back to GET SSE when an HTTP-typed `/sse` endpoint rejects POST with 404
    const sseOnlyServer = http.createServer((req, res) => {
      if (req.url === "/sse" && req.method === "POST") {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      if (req.url === "/sse" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("event: endpoint\ndata: /messages\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const ssePort = await listenSafePort(sseOnlyServer);
    try {
      const sseFallback = await probeMcpServer({
        transport: { type: "http", url: `http://127.0.0.1:${ssePort}/sse` },
      });
      assert.equal(sseFallback.ok, true);
      assert.equal(sseFallback.needsAuth, false);
      assert.equal(sseFallback.kind, "sse");
      assert.equal(sseFallback.status, 200);
    } finally {
      sseOnlyServer.close();
    }
  } finally {
    dispose();
    mockServer.close();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// Figma revision: real native renderer transitions, no browser/runtime packages.
test("Figma MCP table groups variants, filters real attention states, and opens batch step 2", async (t) => {
  const {installFixtureDom,findButton}=await import('./dom-fixture.mjs'); installFixtureDom(t);
  const {renderServersTab,connectionState}=await import('../page/tabs/servers.mjs');
  const {createTranslator}=await import('../shared/i18n.mjs');
  const translate=createTranslator('zh-CN');
  const state={overview:{features:{oauthEnabled:true},servers:[
    {id:'a',name:'Notion',enabled:true,transport:{type:'http'},targetStatuses:{ai:'synced'}},
    {id:'b',name:'Notion',alias:'work',enabled:true,transport:{type:'http'},targetStatuses:{}},
    {id:'c',name:'GitHub',enabled:true,transport:{type:'http'},oauthAuthHint:{needsAuth:true},targetStatuses:{}},
  ]},selectedServerIds:new Set(),expandedGroups:new Set(),statusFilter:'all',transportFilter:'all',search:'',probes:{},probingIds:new Set(),applyingServerIds:new Set(),oauthPendingById:{}};
  let tree;const ctx={state,t:translate,managedTargets:()=>[{id:'ai'}],render:()=>{tree=renderServersTab(ctx);},openUnifiedAddModal:()=>{},openServerEditor:()=>{},openCloneServerModal:()=>{},api:{backend:{invoke:async()=>{}}}};
  ctx.render();assert.equal(tree.querySelectorAll('.mh-server-row').length,2);
  assert.equal(tree.querySelector('.mh-table-foot').textContent,'共 2 项 MCP');
  assert.equal(findButton(tree,'新增')!==undefined,true);
  assert.equal(findButton(tree,'查看').getAttribute('aria-expanded'),'false');
  await findButton(tree,'查看').fire('click');assert.equal(tree.querySelectorAll('.is-child').length,2);
  assert.equal(findButton(tree,'查看').getAttribute('aria-expanded'),'true');
  await findButton(tree,'查看').fire('click');assert.equal(tree.querySelectorAll('.is-child').length,0);
  const collapsed=tree.querySelector('.mh-variant-expand');
  assert.equal(collapsed.textContent,'2 份配置');assert.ok(collapsed.querySelector('svg'));
  assert.equal(collapsed.getAttribute('aria-expanded'),'false');
  await tree.querySelector('.mh-variant-expand').fire('click');
  assert.equal(tree.querySelector('.mh-variant-expand').getAttribute('aria-expanded'),'true');
  assert.equal(tree.querySelectorAll('.is-child').length,2);
  await tree.querySelector('.mh-status-filter').children[1].fire('click');
  assert.equal(tree.querySelectorAll('.mh-server-row').length,1);
  assert.ok(findButton(tree,'登录'));
  assert.equal(connectionState({enabled:false},{ok:false},true).key,'statusDisabled');
  assert.equal(connectionState({enabled:true,transport:{type:'stdio'}},{ok:true},true).key,'statusReady');
  const checkbox=tree.querySelector('.mh-cell-check').querySelector('input');checkbox.checked=true;await checkbox.fire('change');
  await findButton(tree,'批量移除').fire('click');assert.equal(state.modal.step,2);assert.equal(state.modal.mode,'remove');assert.deepEqual(state.modal.ids,['c']);
  state.search='missing';ctx.render();assert.ok(findButton(tree,'清除搜索'));
  await findButton(tree,'清除搜索').fire('click');assert.equal(state.search,'');assert.equal(state.statusFilter,'all');
});

test("Figma quick configuration keeps action mode in step 2 and sends the selected remove transaction", async (t) => {
  const {installFixtureDom,findButton}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const {renderModal}=await import('../page/modals.mjs');const {createTranslator}=await import('../shared/i18n.mjs');
  const calls=[];const overview={servers:[{id:'mcp',name:'Jina',transport:{type:'http',url:'https://example.com'}}]};
  const state={overview,syncing:false,selectedServerIds:new Set(['mcp']),modal:{type:'batch-apply',step:1,fromWizard:true,mode:'add',ids:['mcp'],targets:new Set(),skipExisting:true}};
  let tree;const ctx={state,t:createTranslator('zh-CN'),managedTargets:()=>[{id:'ai',name:'Codex',nativeServers:[]}],showToast:()=>{},render:()=>{tree=renderModal(ctx);},api:{backend:{invoke:async(method,args)=>{calls.push({method,args});return {overview,updatedCount:1,errorCount:0};}}}};
  ctx.render();assert.equal(tree.querySelectorAll('.mh-mode-seg').length,0);assert.equal(tree.querySelector('.mh-modal-foot').children.length,2);
  assert.ok(tree.querySelector('.mh-wizard-list'));assert.ok(tree.querySelector('.mh-modal').classList.contains('is-picking'));
  await findButton(tree,'下一步').fire('click');assert.equal(state.modal.step,2);assert.ok(tree.querySelector('.mh-mode-seg'));
  await findButton(tree,'从 AI 移除').fire('click');assert.equal(state.modal.mode,'remove');assert.ok(findButton(tree,'移除'));
  await tree.querySelector('.mh-ai-tile').fire('click');await findButton(tree,'移除').fire('click');
  assert.equal(calls[0].method,'servers/batch-apply');assert.deepEqual(calls[0].args,{ids:['mcp'],targetIds:['ai'],mode:'remove',skipExisting:false});assert.equal(state.modal,null);
});

test("Figma editor drawer saves cleanly, closes on backdrop click, and JSON import has four methods and live parsing", async(t)=>{
  const {installFixtureDom,findButton}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const {renderModal}=await import('../page/modals.mjs');const {createTranslator}=await import('../shared/i18n.mjs');
  const fields={id:'srv-jina',name:'Jina',alias:'',description:'',transportType:'http',url:'https://example.com',headersText:'',bearerTokenEnvVar:'',targets:new Set(['ai']),envText:'',argsText:'',cwd:'',command:''};
  const calls=[];const toasts=[];
  const state={overview:{servers:[]},modal:{type:'edit-server',...fields},syncing:false};let tree;
  const ctx={state,t:createTranslator('zh-CN'),managedTargets:()=>[{id:'ai',name:'Codex'}],render:()=>{tree=renderModal(ctx);},
    showToast:(msg,isErr)=>toasts.push({msg,isErr:Boolean(isErr)}),
    api:{backend:{invoke:async(method,args)=>{calls.push({method,args});return {servers:[]};}}}};
  ctx.render();assert.ok(tree.classList.contains('is-drawer'));assert.equal(tree.querySelector('[role="dialog"]').getAttribute('aria-modal'),'true');
  assert.equal(tree.querySelector('.mh-modal-head').querySelector('button'),null);
  // Saving a normal edit drawer must succeed without ReferenceError (managed scope regression)
  await findButton(tree,'保存').fire('click');
  assert.equal(calls.length,1);assert.equal(calls[0].method,'servers/save');
  assert.equal(calls[0].args.id,'srv-jina');assert.equal(calls[0].args.enabled,true);
  assert.deepEqual(calls[0].args.targets,['ai']);assert.equal(state.modal,null);
  assert.equal(toasts.at(-1)?.isErr,false);
  // Clicking non-drawer backdrop closes drawer (edit-server and test-result), while dragging from inside does not
  state.modal={type:'edit-server',...fields};ctx.render();
  await tree.fire('mousedown',{target:tree.querySelector('[role="dialog"]'),currentTarget:tree});
  await tree.fire('click',{target:tree,currentTarget:tree});
  assert.equal(state.modal?.type,'edit-server','drag-select released on backdrop should not close');
  await tree.fire('click');assert.equal(state.modal,null,'clicking drawer backdrop closes edit drawer');
  state.modal={type:'test-result',serverId:'srv-jina'};state.probes={};state.probingIds=new Set();ctx.render();
  assert.ok(tree.classList.contains('is-drawer'));
  await tree.fire('click');assert.equal(state.modal,null,'clicking drawer backdrop closes test-result drawer');
  state.modal={type:'add-unified',mode:'json',...fields,jsonText:'',jsonTargets:new Set(),formTargets:new Set(),importSelected:new Set()};ctx.render();
  assert.equal(tree.querySelector('.mh-modal-tabs').children.length,4);
  const input=tree.querySelector('.mh-code-input');input.value='{"mcpServers":{"jina":{"url":"https://example.com"}}}';await input.fire('input');
  assert.equal(state.modal.jsonText,input.value);assert.match(tree.querySelector('.mh-json-preview').textContent,/已识别 1 项：jina/);
  assert.equal(tree.querySelector('.mh-code-gutter').textContent,'1');
  await findButton(tree,'HTTP / SSE').fire('click');assert.equal(state.modal.mode,'http');assert.equal(state.modal.transportType,'http');
});

test("Figma native editor aligns gutter updates and shows actual partial-sync result badges",async(t)=>{
  const {installFixtureDom,findButton}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const {renderModal}=await import('../page/modals.mjs');const {createTranslator}=await import('../shared/i18n.mjs');
  const previousNavigator=Object.getOwnPropertyDescriptor(globalThis,'navigator');let copied;
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{writeText:async text=>{copied=text;}}}});
  t.after(()=>{if(previousNavigator)Object.defineProperty(globalThis,'navigator',previousNavigator);else delete globalThis.navigator;});
  const state={syncing:false,modal:{type:'edit-config',targetId:'vscode',targetName:'VS Code',format:'vscode-json',rawText:'{}',draft:'{}',exists:true}};let tree;
  const ctx={state,t:createTranslator('zh-CN'),render:()=>{tree=renderModal(ctx);},showToast(){}};ctx.render();
  assert.ok(tree.querySelector('.mh-config-editor-tools').querySelector('.mh-config-copy'));
  assert.deepEqual(tree.querySelector('.mh-modal-foot').children.map(button=>button.textContent),['取消','保存']);
  assert.equal(tree.querySelector('.mh-modal-foot').classList.contains('has-leading-action'),false);
  const input=tree.querySelector('.mh-code-input');input.value='{\n  "servers": {}\n}';await input.fire('input');assert.equal(tree.querySelector('.mh-code-gutter').textContent,'1\n2\n3');assert.equal(findButton(tree,'保存').disabled,false);
  await findButton(tree,'复制').fire('click');assert.equal(copied,input.value,'copy includes unsaved edits exactly');
  await tree.querySelector('.mh-modal-close').fire('click');assert.equal(state.modal,null);
  state.modal={type:'confirm-config-sync',sourceName:'VS Code',changes:[{name:'jina',action:'update'}],selected:new Set(['a','b']),targets:[{id:'a',name:'Codex',changeCount:2,skippedCount:0},{id:'b',name:'Cursor',changeCount:2,skippedCount:0},{id:'c',name:'Pi',changeCount:1,skippedCount:0}],finished:true,results:[{targetId:'a',status:'updated'},{targetId:'b',status:'error',error:'Configuration changed since confirmation'}]};ctx.render();
  assert.match(tree.textContent,/已同步 · 2 项变更/);assert.match(tree.textContent,/冲突跳过 · 外部已修改/);assert.match(tree.textContent,/未选中/);
  assert.equal(tree.querySelector('.mh-modal-title-wrap').textContent,'同步结果');
  assert.equal(tree.querySelector('.mh-hint-box').textContent,'已同步 1 个 AI，冲突跳过 1 个，失败 0 个。');
  const [success,conflict,unselected]=tree.querySelectorAll('.mh-config-sync-target');
  assert.equal(success.disabled,true);assert.ok(success.classList.contains('is-result'));
  assert.ok(conflict.classList.contains('is-result'));assert.ok(unselected.classList.contains('is-unselected'));
  assert.equal(success.querySelector('.mh-tile-mark').textContent,'✓');
  assert.equal(conflict.querySelector('.mh-tile-mark').textContent,'');
  assert.equal(conflict.getAttribute('aria-pressed'),'false');
  await conflict.fire('click');assert.deepEqual([...state.modal.selected],['a','b'],'finished cards must stay read-only');
  const footer=tree.querySelector('.mh-modal-foot');assert.equal(footer.children.length,1);
  assert.equal(footer.children[0].textContent,'关闭');assert.equal(footer.classList.contains('has-leading-action'),false);
  state.modal.targets.push({id:'d',name:'Claude Code',changeCount:1,skippedCount:0});state.modal.selected.add('d');
  state.modal.results.push({targetId:'d',status:'error',error:'Permission denied'});
  ctx.t=createTranslator('en');ctx.render();
  assert.equal(tree.querySelector('.mh-modal-title-wrap').textContent,'Sync results');
  assert.equal(tree.querySelector('.mh-hint-box').textContent,'Synced 1 AIs; 1 skipped due to conflicts; 1 failed.');
  assert.equal(tree.querySelectorAll('.mh-config-sync-target')[3].querySelector('.mh-tile-mark').textContent,'');
  state.modal.finished=false;ctx.render();assert.ok(tree.querySelector('.mh-modal-foot').classList.contains('has-leading-action'));
  assert.match(tree.querySelector('.mh-hint-box').textContent,/Sync these/);
});

test("AI top-selector layout has no ambiguous client switch and formats JSONC correctly; logs use the existing clear API",async(t)=>{
  const {installFixtureDom,findButton}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const {renderTargetsTab,targetFormat}=await import('../page/tabs/targets.mjs');const {renderAutoSyncTab}=await import('../page/tabs/autosync.mjs');const {createTranslator}=await import('../shared/i18n.mjs');
  const targets=[{id:'vscode',name:'VS Code',enabled:true,detected:true,format:'vscode-json',nativeServers:[],configPath:'C:/config.json',nativeCount:0}];
  const state={overview:{targets,servers:[],features:{},autoSyncLogs:[{action:'update',status:'synced',mcpName:'jina',destNames:[]}]}};const calls=[];
  const ctx={state,t:createTranslator('zh-CN'),sortedTargets:()=>targets,managedTargets:()=>targets,render:()=>{},showToast:()=>{},api:{backend:{invoke:async(method,args)=>{calls.push(method);return method==='targets/read-raw'?{targetId:args.targetId,rawText:'{"servers":{}}',format:'vscode-json',exists:true}:{};}}}};
  const clients=renderTargetsTab(ctx);assert.ok(clients.classList.contains('mh-targets-layout'));assert.equal(clients.querySelectorAll('[role="switch"]').length,1);assert.equal(clients.querySelector('[role="switch"]').getAttribute('aria-label'),'参与 MCP 统一管理 · VS Code');assert.equal(targetFormat(targets[0]),'JSONC');
  assert.ok(clients.querySelector('.mh-clients-list').querySelector('.mh-clients-strip'));
  await clients.querySelector('.mh-client-select').fire('click');assert.equal(state.modal,undefined);
  targets.push({...targets[0],id:'cursor',name:'Cursor',nativeCount:3});
  const pair=renderTargetsTab(ctx);
  await pair.querySelectorAll('.mh-client-select')[1].fire('click');
  assert.equal(state.selectedTargetId,'cursor');
  const pairSelected=renderTargetsTab(ctx);
  await findButton(pairSelected.querySelector('.mh-client-detail'),'编辑').fire('click');
  assert.equal(state.modal.type,'edit-config');assert.equal(state.modal.targetId,'cursor');assert.equal(state.modal.draft,'{"servers":{}}');
  assert.equal(state.selectedTargetId,'cursor');assert.deepEqual(calls,['targets/read-raw']);calls.length=0;
  assert.equal(pairSelected.querySelectorAll('.mh-client-select')[1].querySelector('.mh-client-count').textContent,'3');
  assert.equal(clients.querySelectorAll('button').some(button=>button.querySelector('button')),false);
  const sync=renderAutoSyncTab(ctx);assert.match(sync.textContent,/语法损坏/);await findButton(sync,'清空日志').fire('click');assert.deepEqual(calls,['autosync/clear-logs']);assert.deepEqual(state.overview.autoSyncLogs,[]);
  const removeAction=sync.querySelectorAll('.mh-as-action-row')[2];
  assert.equal(removeAction.querySelector('.mh-as-action-title').textContent,'联动移除');
  const warning=removeAction.querySelector('.mh-as-action-desc');assert.equal(warning.textContent,'删除配置时同步移除其他 AI 中的对应项，请谨慎开启');assert.ok(warning.classList.contains('is-warning'));
  assert.equal(removeAction.querySelectorAll('.mh-as-badge-warn').length,0);
  ctx.t=createTranslator('en');assert.equal(renderAutoSyncTab(ctx).querySelectorAll('.mh-as-action-row')[2].querySelector('.mh-as-action-desc').textContent,'Also removes this MCP from other AIs; enable with care');
});

test("Figma bilingual buttons and option labels never end in parenthesized counts; CSS retains native responsive tokens",async()=>{
  for(const dict of Object.values(MESSAGES))for(const [key,value] of Object.entries(dict))if(/^(btn|tab|importAction|configEditConfirmSync|configEditOnlyCurrent|autoSyncMcpAll|autoSyncMcpSelected|targetsShowUninstalled|targetsHideUninstalled)/.test(key))assert.doesNotMatch(value,/[（(]\s*(?:\d+|\{count\})\s*[)）]\s*$/,key);
  const css=await readFile(path.join(rootDir,'page/style.css'),'utf8');assert.match(css,/--mh-bg:\s*#0b1120/);assert.match(css,/--mh-primary:\s*#2563eb/);assert.match(css,/@media\s*\(max-width:\s*768px\)/);assert.match(css,/width:\s*496px/);assert.match(css,/width:\s*176px/);assert.match(css,/height:\s*74px/);
  assert.match(css,/\.mh-root button\.mh-config-sync-target\.is-result:disabled\s*\{\s*opacity:1\s*\}/);
  assert.match(css,/\.mh-root button\.mh-config-sync-target\.is-unselected:disabled\s*\{\s*opacity:\.48\s*\}/);
  assert.match(css,/\.mh-detail-path\s*\{[^}]*overflow-wrap:anywhere;\s*word-break:normal;/);
  assert.match(css,/\.mh-variant-expand\[aria-expanded="true"\] > svg\s*\{\s*transform:rotate\(180deg\)/);
});

test("English table actions use compact labels and keep the busy test state", async(t)=>{
  const {installFixtureDom,findButton,FixtureElement}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const {renderServersTab}=await import('../page/tabs/servers.mjs');
  const {createTranslator}=await import('../shared/i18n.mjs');
  for(const [key,value] of Object.entries({btnApplyNow:'Apply',oauthBtnLogin:'Sign in',btnEdit:'Edit',btnTest:'Test',addShort:'Add'}))assert.equal(MESSAGES.en[key],value,key);
  const state={overview:{features:{oauthEnabled:true},servers:[
    {id:'apply',name:'Jina',enabled:true,transport:{type:'http'},targetStatuses:{ai:'pending-update'}},
    {id:'login',name:'GitHub',enabled:true,transport:{type:'http'},oauthAuthHint:{needsAuth:true}},
    {id:'test',name:'Filesystem',enabled:true,transport:{type:'stdio'}},
  ]},selectedServerIds:new Set(),expandedGroups:new Set(),statusFilter:'all',transportFilter:'all',search:'',probes:{},probingIds:new Set(['test']),applyingServerIds:new Set(),oauthPendingById:{}};
  const tree=renderServersTab({state,t:createTranslator('en'),managedTargets:()=>[{id:'ai'}]});
  assert.ok(findButton(tree,'Apply'));assert.ok(findButton(tree,'Sign in'));assert.equal(findButton(tree,'Test').getAttribute('aria-busy'),'true');
  assert.ok(findButton(tree,'Test').classList.contains('is-busy'));
  assert.equal(findButton(tree,'Apply Now'),undefined);
  let changeLocale;
  const controller=new AbortController(),root=new FixtureElement('root');
  const unmount=await mount(root,{locale:'en',signal:controller.signal,onLocaleChange:fn=>{changeLocale=fn;return()=>{};},onColorSchemeChange:()=>()=>{},backend:{invoke:async()=>({servers:[],targets:[]})}});
  try{assert.equal(root.children[0].getAttribute('lang'),'en');changeLocale('zh-CN');assert.equal(root.children[0].getAttribute('lang'),'zh-CN');}
  finally{controller.abort();unmount();}
});

test("Synced AI shortcut applies additions and removals without touching sibling accounts or unrelated MCPs", async (t) => {
  const {installFixtureDom,findButton,FixtureElement}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const tmp=await mkdtemp(path.join(os.tmpdir(),'mcp-hub-shortcuts-'));
  const fakeHome=path.join(tmp,'home');
  for(const dir of ['.codex','.cursor','.pi/agent'])await mkdir(path.join(fakeHome,dir),{recursive:true});
  const codexPath=path.join(fakeHome,'.codex/config.toml'),cursorPath=path.join(fakeHome,'.cursor/mcp.json'),piPath=path.join(fakeHome,'.pi/agent/mcp.json');
  await writeFile(codexPath,'[mcp_servers.demo]\nurl = "https://example.com/account-a"\n\n[mcp_servers.keep]\ncommand = "node"\n');
  await writeFile(cursorPath,JSON.stringify({mcpServers:{keep:{command:'node'}}}));
  const siblingText=JSON.stringify({mcpServers:{demo:{url:'https://example.com/account-b'}}});await writeFile(piPath,siblingText);
  const hub=createHubController({dataDir:path.join(tmp,'data'),home:fakeHome,platform:'linux',readSettings:async()=>({enableBuiltinOAuth:false,enableAutoSync:false})});
  const imported=await hub.importFromTarget({sourceTargetId:'all'});
  const server=imported.overview.servers.find(s=>s.name==='demo'&&s.transport.url.endsWith('account-a'));
  const controller=new AbortController(),root=new FixtureElement('root');
  const unmount=await mount(root,{locale:'zh-CN',signal:controller.signal,onLocaleChange:()=>()=>{},onColorSchemeChange:()=>()=>{},backend:{invoke:(method,args)=>{
    if(method==='overview')return hub.buildOverview();
    if(method==='servers/set-targets')return hub.setServerTargets(args);
    if(method==='servers/apply-single')return hub.applySingleServer(args);
    throw Error(`Unexpected method: ${method}`);
  }}});
  t.after(async()=>{controller.abort();unmount();hub.dispose();await rm(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:50});});
  const open=async()=>{
    const group=root.querySelectorAll('.mh-server-row').find(row=>row.textContent.includes('demo'));
    await group.querySelector('.mh-sync-count').fire('click');
    const ddTrigger=root.querySelector('[role="dialog"]').querySelector('.mh-dd-trigger');await ddTrigger.fire('click');
    const ddOpt=root.querySelector('[role="dialog"]').querySelector('.mh-dd-menu').querySelector(`[data-value="${server.id}"]`);await ddOpt.fire('click');
  };
  const tile=name=>root.querySelectorAll('.mh-ai-tile').find(node=>node.children[0].textContent===name);
  await open();assert.equal(tile('Codex').getAttribute('aria-pressed'),'true');assert.equal(tile('Pi').getAttribute('aria-pressed'),'false');
  await tile('Codex').fire('click');await tile('Cursor').fire('click');
  await findButton(root,'取消').fire('click');
  assert.match(await readFile(codexPath,'utf8'),/account-a/);assert.equal(JSON.parse(await readFile(cursorPath,'utf8')).mcpServers.demo,undefined);
  await open();await tile('Codex').fire('click');await tile('Cursor').fire('click');await findButton(root,'应用').fire('click');
  assert.equal(root.querySelector('[role="dialog"]'),null);
  const codex=parseCodexMcpServers(await readFile(codexPath,'utf8'));
  assert.equal(codex.demo,undefined);assert.ok(codex.keep);
  const cursor=JSON.parse(await readFile(cursorPath,'utf8')).mcpServers;
  assert.equal(cursor.demo.url,'https://example.com/account-a');assert.ok(cursor.keep);assert.equal(await readFile(piPath,'utf8'),siblingText);
  await open();await findButton(root,'清空').fire('click');await findButton(root,'应用').fire('click');
  assert.equal(JSON.parse(await readFile(cursorPath,'utf8')).mcpServers.demo,undefined);
  assert.equal(await readFile(piPath,'utf8'),siblingText);
});

test("Synced AI dialog keeps hidden targets and reports partial or failed writes for retry", async (t) => {
  const {installFixtureDom,findButton}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const {renderModal}=await import('../page/modals.mjs');const {createTranslator}=await import('../shared/i18n.mjs');
  const server={id:'a',name:'demo',targets:['active','hidden'],transport:{type:'http',url:'https://example.com'}};
  const state={overview:{servers:[server]},syncing:false,modal:{type:'server-targets',serverId:'a',variantIds:['a'],targets:new Set(server.targets)}};
  const calls=[];let tree,attempt=0;
  const ctx={state,t:createTranslator('en'),managedTargets:()=>[{id:'active',name:'Codex'}],render:()=>{tree=renderModal(ctx);},showToast(){},api:{backend:{invoke:async(method,args)=>{
    calls.push({method,args});
    if(method==='servers/set-targets')return state.overview;
    if(attempt++===0)return {overview:state.overview,errorCount:1,results:[{status:'error',targetName:'Codex',error:'Write denied'}]};
    throw Error('Connection interrupted');
  }}}};
  ctx.render();await findButton(tree,'Clear').fire('click');
  const applying=findButton(tree,'Apply').fire('click');
  assert.equal(findButton(tree,'Apply').getAttribute('aria-busy'),'true');assert.ok(findButton(tree,'Apply').classList.contains('is-busy'));
  await applying;
  assert.deepEqual(calls[0].args.targets,['hidden']);assert.match(tree.textContent,/Codex: Write denied/);
  assert.equal(state.syncing,false);assert.equal(findButton(tree,'Apply').disabled,false);
  await findButton(tree,'Apply').fire('click');assert.match(tree.textContent,/Connection interrupted/);assert.equal(state.modal.busy,false);
});

test("Synced AI dialog retains a failed removal after a target read error and can retry", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { hub, targets } = await createTemporaryHub(t, { enableAutoSync: false });
  const cursorPath = targets.get("cursor").configPath;
  const piPath = targets.get("pi").configPath;
  const original = createJsonConfig({ demo: { url: "https://example.com/demo" }, keep: { command: "node" } });
  const broken = "{invalid json";
  await writeConfig(cursorPath, original);
  await hub.importFromTarget({ sourceTargetId: "cursor" });
  const controller = new AbortController();
  const root = new FixtureElement("root");
  const unmount = await mount(root, {
    locale: "en", signal: controller.signal, onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke(method, args) {
      if (method === "overview") return hub.buildOverview();
      if (method === "servers/set-targets") return hub.setServerTargets(args);
      if (method === "servers/apply-single") return hub.applySingleServer(args);
      throw Error(`Unexpected method: ${method}`);
    } },
  });
  t.after(() => { controller.abort(); unmount(); });
  const row = root.querySelectorAll(".mh-server-row").find((node) => node.textContent.includes("demo"));
  await row.querySelector(".mh-sync-count").fire("click");
  const cursorTile = () => root.querySelectorAll(".mh-ai-tile").find((tile) => tile.children[0].textContent === "Cursor");
  assert.equal(cursorTile().getAttribute("aria-pressed"), "true");
  await writeFile(cursorPath, broken);
  await writeConfig(piPath, broken);
  await cursorTile().fire("click");
  await findButton(root, "Apply").fire("click");

  const dialog = root.querySelector('[role="dialog"]');
  assert.ok(dialog, "a failed removal leaves the dialog open");
  assert.match(dialog.textContent, /1 target error/);
  assert.ok(dialog.textContent.includes(`${targets.get("cursor").name}: JSON parse error`));
  assert.doesNotMatch(root.textContent, /Applied:/);
  assert.equal(cursorTile().getAttribute("aria-pressed"), "false");
  assert.equal(await readFile(cursorPath, "utf8"), broken);
  assert.equal(await readFile(piPath, "utf8"), broken);

  await writeFile(cursorPath, original);
  await findButton(dialog, "Apply").fire("click");
  assert.equal(root.querySelector('[role="dialog"]'), null);
  const { servers } = await readTargetConfig(targets.get("cursor"));
  assert.equal(servers.demo, undefined);
  assert.ok(servers.keep);
  assert.equal(await readFile(piPath, "utf8"), broken);
});

test("Batch tests probe only selected MCPs with bounded concurrency, continue after failures, and keep result drawers closed", async (t) => {
  const {installFixtureDom,findButton,FixtureElement}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const overview={servers:Array.from({length:8},(_,i)=>({id:String(i),name:`server-${i}`,enabled:true,transport:{type:'http',url:'https://example.com'},targets:[]})),targets:[]};
  const controller=new AbortController(),root=new FixtureElement('root'),pending=new Map(),started=[];
  let active=0,maxActive=0;
  const unmount=await mount(root,{locale:'zh-CN',signal:controller.signal,onLocaleChange:()=>()=>{},onColorSchemeChange:()=>()=>{},backend:{invoke:async(method,args)=>{
    if(method==='overview')return overview;
    assert.equal(method,'servers/probe');started.push(args.id);active++;maxActive=Math.max(maxActive,active);
    return new Promise((resolve,reject)=>pending.set(args.id,()=>{active--;args.id==='1'?reject(Error('Network failed')):resolve({ok:args.id!=='2',needsAuth:args.id==='2',tools:[{name:'demo'}]});}));
  }}});
  t.after(()=>{controller.abort();unmount();});
  const all=root.querySelector('.mh-table-head').querySelector('input');all.checked=true;await all.fire('change');
  const last=root.querySelectorAll('.mh-cell-check').at(-1).querySelector('input');last.checked=false;await last.fire('change');
  const batch=findButton(root,'批量测试');assert.ok(batch);await batch.fire('click');await batch.fire('click');
  assert.equal(started.length,3);assert.equal(findButton(root,'批量测试').disabled,true);
  assert.equal(findButton(root,'批量测试').getAttribute('aria-busy'),'true');assert.equal(root.querySelector('.mh-batch-progress').textContent,'测试中 0/7');
  for(let round=0;round<3;round++){
    for(const [id,release] of [...pending]){pending.delete(id);release();}
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(maxActive,3);assert.deepEqual([...started].sort(),['0','1','2','3','4','5','6']);
  assert.equal(root.querySelector('[role="dialog"]'),null);assert.match(root.textContent,/测试完成：5 项通过，2 项失败/);
  const failure=root.querySelector('.mh-status-error');assert.equal(failure.textContent,'Network failed');
  assert.ok(failure.parentElement.classList.contains('mh-cell-status'));assert.equal(failure.getAttribute('title'),'Network failed');
  assert.equal(root.querySelector('.mh-row-error'),null);assert.equal(findButton(root,'批量测试').disabled,false);
  await root.querySelectorAll('.mh-more-trigger')[0].fire('click');
  const menu=root.querySelector('[role="menu"]');assert.doesNotMatch(menu.textContent,/测试连接/);
  const first=root.querySelectorAll('.mh-server-row')[0];await findButton(first,'测试').fire('click');
  const release=pending.get('0');pending.delete('0');release();await new Promise(resolve=>setImmediate(resolve));
  assert.ok(root.querySelector('[role="dialog"]'),'individual testing still opens its tool result');
});

test("Batch tests await the probe started by OAuth completion for a queued account", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  let poll;
  t.mock.method(globalThis, "setInterval", (fn, delay) => { if (delay === 1200) poll = fn; return { delay }; });
  t.mock.method(globalThis, "clearInterval", () => {});
  const servers = ["a", "b", "c", "d"].map((id) => ({
    id, name: `demo-${id}`, enabled: true, transport: { type: "http" }, targets: [],
  }));
  const pending = { status: "pending", authUrl: "https://auth.example.com/authorize", expiresAt: Date.now() + 120000 };
  const root = new FixtureElement("root");
  const abort = new AbortController();
  const started = [];
  const probes = new Map();
  let completedLogin = false;
  const unmount = await mount(root, {
    locale: "zh-CN", signal: abort.signal, onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke(method, args) {
      if (method === "overview") return Promise.resolve({
        features: { oauthEnabled: true }, targets: [], servers: [...servers.slice(0, 3), {
          ...servers[3], ...(completedLogin ? { oauth: { authenticated: true } } : { oauthPending: pending }),
        }],
      });
      if (method === "oauth/status") {
        completedLogin = true;
        return Promise.resolve({ pending: { status: "completed" } });
      }
      assert.equal(method, "servers/probe");
      started.push(args.id);
      const probe = Promise.withResolvers();
      probes.set(args.id, probe);
      return probe.promise;
    } },
  });
  t.after(() => { abort.abort(); unmount(); });
  const all = root.querySelector(".mh-table-head").querySelector("input");
  all.checked = true;
  await all.fire("change");
  await findButton(root, "批量测试").fire("click");
  assert.deepEqual(started, ["a", "b", "c"]);
  await poll();
  assert.ok(root.querySelector(".mh-modal-oauth-sync"));
  const row = root.querySelectorAll(".mh-server-row").find((node) => node.textContent.includes("demo-d"));
  await row.querySelector(".mh-sync-count").fire("click");
  assert.match(root.querySelector('[role="dialog"]').textContent, /管理同步 AI/);
  assert.deepEqual(started, ["a", "b", "c", "d"]);

  for (const id of ["a", "b", "c"]) probes.get(id).resolve({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  const waiting = root.querySelector(".mh-batch-progress")?.textContent;
  probes.get("d").resolve({ ok: true, tools: [{ name: "demo-tool" }] });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(waiting, "测试中 3/4");
  assert.deepEqual(started, ["a", "b", "c", "d"], "the batch reuses the OAuth probe");
  assert.match(root.textContent, /测试完成：4 项通过，0 项失败/);
  assert.match(root.querySelector('[role="dialog"]').textContent, /管理同步 AI/);
  assert.equal(root.querySelector(".mh-modal-test-result"), null);
});

test("Transport filter keeps its native select and pending OAuth actions stay with one account row", async (t) => {
  const {installFixtureDom,findButton}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const {renderServersTab}=await import('../page/tabs/servers.mjs');const {createTranslator}=await import('../shared/i18n.mjs');
  const pending={status:'pending',authUrl:'https://auth.example.com/authorize',expiresAt:Date.now()+120000};
  const state={overview:{features:{oauthEnabled:true},servers:[
    {id:'a',name:'demo',alias:'first',enabled:true,transport:{type:'http'},targets:[]},
    {id:'b',name:'demo',alias:'second',enabled:true,transport:{type:'http'},targets:[]},
  ]},selectedServerIds:new Set(),expandedGroups:new Set(['demo']),search:'',statusFilter:'all',transportFilter:'all',probes:{},probingIds:new Set(),applyingServerIds:new Set(),oauthPendingById:{a:pending}};
  const copied=[],cancelled=[];let tree;
  const ctx={state,t:createTranslator('zh-CN'),managedTargets:()=>[],render:()=>{tree=renderServersTab(ctx);},copyOAuthLink:url=>copied.push(url),cancelOAuthLogin:server=>cancelled.push(server.id)};
  ctx.render();const cards=tree.querySelectorAll('.mh-oauth-wait-bar');assert.equal(cards.length,1);assert.ok(cards[0].parentElement.classList.contains('is-child'));
  assert.match(cards[0].textContent,/请在浏览器中完成登录/);assert.doesNotMatch(cards[0].textContent,/回调/);
  assert.equal(cards[0].querySelector('a').getAttribute('href'),pending.authUrl);
  await findButton(cards[0],'复制链接').fire('click');await findButton(cards[0],'取消').fire('click');
  assert.deepEqual(copied,[pending.authUrl]);assert.deepEqual(cancelled,['a']);
  assert.match(cards[0].parentElement.querySelector('.mh-cell-status').textContent,/等待授权/);
  const filterTrigger=tree.querySelector('.mh-type-filter');assert.equal(filterTrigger.getAttribute('role'),'combobox');
  assert.equal(filterTrigger.querySelector('.mh-dd-value').textContent,'全部类型');
  await filterTrigger.fire('click');const filterOpts=tree.querySelectorAll('.mh-dd-option');assert.equal(filterOpts.length,4);
  await filterOpts.find(o=>o.getAttribute('data-value')==='stdio').fire('click');
  assert.equal(state.transportFilter,'stdio');assert.equal(tree.querySelector('.mh-type-filter').querySelector('.mh-dd-value').textContent,'stdio');
});

test("OAuth cancellation keeps the pending card on failure and ignores a completion received during cancellation", async (t) => {
  const {installFixtureDom,findButton,FixtureElement}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const timers=new Set();t.mock.method(globalThis,'setInterval',(fn,delay)=>{const timer={fn,delay};timers.add(timer);return timer;});t.mock.method(globalThis,'clearInterval',timer=>timers.delete(timer));
  const pending={status:'pending',authUrl:'https://auth.example.com/authorize',expiresAt:Date.now()+120000};
  const overview={features:{oauthEnabled:true},targets:[],servers:[{id:'a',name:'demo',enabled:true,transport:{type:'http'},targets:[],oauthPending:pending}]};
  let finishStatus,failCancel,attempts=0;const root=new FixtureElement('root'),abort=new AbortController();
  const unmount=await mount(root,{locale:'zh-CN',signal:abort.signal,onLocaleChange:()=>()=>{},onColorSchemeChange:()=>()=>{},backend:{invoke:async(method)=>{
    if(method==='overview')return overview;
    if(method==='oauth/status')return new Promise(resolve=>{finishStatus=resolve;});
    assert.equal(method,'oauth/cancel');
    if(attempts++===0)return new Promise((_,reject)=>{failCancel=reject;});
    return {};
  }}});t.after(()=>{abort.abort();unmount();});
  const poll=[...timers].find(timer=>timer.delay===1200).fn();
  await findButton(root.querySelector('.mh-oauth-wait-bar'),'取消').fire('click');
  assert.equal(findButton(root.querySelector('.mh-oauth-wait-bar'),'取消').disabled,true);
  finishStatus({pending:{status:'completed'}});await poll;assert.equal(root.querySelector('[role="dialog"]'),null);
  failCancel(Error('Cancel unavailable'));await new Promise(resolve=>setImmediate(resolve));
  assert.ok(root.querySelector('.mh-oauth-wait-bar'));assert.equal(findButton(root.querySelector('.mh-oauth-wait-bar'),'取消').disabled,false);
  assert.match(root.textContent,/Cancel unavailable/);
  await findButton(root.querySelector('.mh-oauth-wait-bar'),'取消').fire('click');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(root.querySelector('.mh-oauth-wait-bar'),null);assert.equal([...timers].some(timer=>timer.delay===1200),false);
});

test("OAuth completion keeps AI sync confirmation visible when its connectivity probe returns tools", async (t) => {
  const {installFixtureDom,FixtureElement}=await import('./dom-fixture.mjs');installFixtureDom(t);
  let poll;t.mock.method(globalThis,'setInterval',(fn,delay)=>{if(delay===1200)poll=fn;return {delay};});t.mock.method(globalThis,'clearInterval',()=>{});
  const server={id:'a',name:'demo',enabled:true,transport:{type:'http'},targets:[]};
  let reads=0,probes=0;const root=new FixtureElement('root'),abort=new AbortController();
  const unmount=await mount(root,{locale:'zh-CN',signal:abort.signal,onLocaleChange:()=>()=>{},onColorSchemeChange:()=>()=>{},backend:{invoke:async(method)=>{
    if(method==='overview')return {features:{oauthEnabled:true},targets:[],servers:[reads++===0?{...server,oauthPending:{status:'pending',authUrl:'https://auth.example.com/authorize',expiresAt:Date.now()+120000}}:{...server,oauth:{authenticated:true,hasRefreshToken:true}}]};
    if(method==='oauth/status')return {pending:{status:'completed'}};
    assert.equal(method,'servers/probe');probes++;return {ok:true,tools:[{name:'demo-tool'}]};
  }}});t.after(()=>{abort.abort();unmount();});
  await poll();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(probes,1);assert.ok(root.querySelector('.mh-modal-oauth-sync'));assert.equal(root.querySelector('.mh-modal-test-result'),null);
});

test("AI detail paths prefer directory-boundary soft breaks without changing copied text",async(t)=>{
  const {installFixtureDom}=await import('./dom-fixture.mjs');installFixtureDom(t);
  const {pathText,el}=await import('../page/dom.mjs');
  const {renderTargetsTab}=await import('../page/tabs/targets.mjs');const {createTranslator}=await import('../shared/i18n.mjs');
  for(const value of ['C:/Users/Demo/AppData/Roaming/mcp_config.json',String.raw`C:\Users\Demo\配置\mcp_config.json`]){
    const path=el('div',{},pathText(value));assert.equal(path.textContent,value);
    assert.equal(path.querySelectorAll('wbr').length,(value.match(/[/\\]/g)||[]).length);
    assert.ok(path.children.some(node=>node.textContent==='mcp_config.json'),'the filename stays a single text node');
  }
  const target={id:'ai',name:'AI',nativeServers:[],configPath:'C:/Users/Demo/AppData/Roaming/mcp_config.json'};
  const tree=renderTargetsTab({state:{overview:{}},t:createTranslator('en'),sortedTargets:()=>[target]});
  const path=tree.querySelector('.mh-detail-path');assert.equal(path.textContent,target.configPath);assert.equal(path.getAttribute('title'),target.configPath);assert.ok(path.querySelector('wbr'));
});

test("AI targets list all non-builtin MCP toggle cards per client and preserve path editing", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const targets = [40, 9, 8].map((count, index) => ({
    id: String(index), name: `Client ${index + 1}`, detected: true,
    configPath: `C:/Demo/${index}.json`,
    nativeServers: [{ name: "built-in tool", isBuiltin: true }, ...Array.from({ length: count }, (_, i) => ({ name: `Tool ${i + 1}`, transport: { type: "stdio" } }))],
  }));
  const root = new FixtureElement("root");
  const abort = new AbortController();
  const unmount = await mount(root, {
    locale: "en", signal: abort.signal, onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke: async () => ({ targets, servers: [] }) },
  });
  t.after(() => { abort.abort(); unmount(); });
  await findButton(root, "AI Targets").fire("click");

  const detail = () => root.querySelector(".mh-client-detail");
  const cards = () => detail().querySelector(".mh-chips").children.map(card => card.querySelector(".mh-target-mcp-name").textContent);
  const select = (index) => root.querySelectorAll(".mh-client-select")[index].fire("click");
  assert.equal(cards().length, 40);
  assert.ok(!cards().includes("built-in tool"));
  assert.match(detail().textContent, /40 total/);
  assert.equal(root.querySelector(".mh-clients-list").querySelectorAll('[role="switch"]').length, 0);
  await select(1);
  assert.equal(cards().length, 9);
  await select(2);
  assert.equal(cards().length, 8);
  await select(0);
  assert.equal(cards().length, 40);
  await findButton(detail(), "Edit Path").fire("click");
  const input = detail().querySelector(".mh-path-input");
  input.value = "C:/Demo/unsaved.json";
  await input.fire("input");
  assert.equal(detail().querySelector(".mh-path-input").value, "C:/Demo/unsaved.json");
  await findButton(detail(), "Cancel").fire("click");
  assert.equal(detail().querySelector(".mh-detail-path").textContent, targets[0].configPath);
});

test("AI targets custom add and native edit flow across clients open their existing dialogs", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const targets = ["A", "B"].map(id => ({ id, name: `Client ${id}`, detected: true, configPath: `C:/Demo/${id}.json` }));
  const calls = [];
  const root = new FixtureElement("root");
  const abort = new AbortController();
  const unmount = await mount(root, {
    locale: "zh-CN", signal: abort.signal, onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke: async (method, args) => {
      if (method === "overview") return { targets, servers: [] };
      calls.push({ method, args });
      const target = targets.find(({ id }) => id === args?.targetId);
      return { targetId: target.id, targetName: target.name, configPath: target.configPath, rawText: `{"client":"${target.id}"}`, exists: true };
    } },
  });
  t.after(() => { abort.abort(); unmount(); });
  await findButton(root, "AI 配置").fire("click");

  const addButtons = root.querySelectorAll("button").filter(button => button.textContent === "添加");
  assert.equal(addButtons.length, 1);
  await addButtons[0].fire("click");
  const dialog = () => root.querySelector('[role="dialog"]');
  assert.match(dialog().textContent, /添加自定义目标/);
  await findButton(dialog(), "取消").fire("click");
  await findButton(root.querySelector(".mh-client-detail"), "编辑").fire("click");
  assert.equal(dialog().querySelector("textarea").value, '{"client":"A"}');
  await findButton(dialog(), "取消").fire("click");
  await root.querySelectorAll(".mh-client-select")[1].fire("click");
  await findButton(root.querySelector(".mh-client-detail"), "编辑").fire("click");
  assert.equal(dialog().querySelector("textarea").value, '{"client":"B"}');
  assert.deepEqual(
    calls.filter(c => c.method === "targets/read-raw").map(c => c.args.targetId),
    ["A", "A", "B", "B"],
    "reads native preview once per selected AI and re-reads fresh text when opening editor",
  );
});

test("Shared header keeps both configuration shortcuts usable across all four modules", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const overview = {
    servers: [{ id: "demo", name: "demo", enabled: true, transport: { type: "stdio", command: "demo" } }],
    targets: [],
    features: { autoSyncEnabled: false },
    autoSync: { enabled: true, targetIds: [] },
  };
  const root = new FixtureElement("root");
  const abort = new AbortController();
  const unmount = await mount(root, {
    locale: "zh-CN", signal: abort.signal, onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke: async method => {
      if (method === "backups/list") return { backups: [] };
      assert.equal(method, "overview");
      return overview;
    } },
  });
  t.after(() => { abort.abort(); unmount(); });
  const dialog = () => root.querySelector('[role="dialog"]');

  for (const label of ["MCP 服务", "AI 配置", "自动同步", "项目与备份"]) {
    const tab = () => root.querySelectorAll('[role="tab"]').find(node => node.textContent === label);
    const shortcut = text => findButton(root.querySelector(".mh-header-actions"), text);
    await tab().fire("click");
    assert.equal(tab().getAttribute("aria-selected"), "true");
    assert.equal(root.querySelector("h1").textContent, "MCP 统一中心");
    const sync = root.querySelector(".mh-nav-sync");
    assert.equal(sync.textContent, "已暂停");
    assert.equal(sync.querySelector(".mh-nav-sync-btn").getAttribute("title"), "自动同步已关闭");
    assert.equal(sync.querySelector("time"), null);

    assert.equal(shortcut("快速配置").disabled, false);
    await shortcut("快速配置").fire("click");
    assert.match(dialog().textContent, /demo/);
    await findButton(dialog(), "取消").fire("click");

    await shortcut("添加 MCP").fire("click");
    assert.ok(dialog().querySelector(".mh-code-input"));
    await findButton(dialog(), "取消").fire("click");
    assert.equal(tab().getAttribute("aria-selected"), "true");
  }
});

test("Enable toggle links with selected AIs, applies OFF/ON immediately without pending Apply, and reverts ON when no AI is selected", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { hub, targets } = await createTemporaryHub(t, { enableAutoSync: false });
  const codexPath = targets.get("codex").configPath;
  const cursorPath = targets.get("cursor").configPath;
  await writeConfig(codexPath, '[mcp_servers.demo]\nurl = "https://example.com/demo"\n');
  await writeConfig(cursorPath, createJsonConfig({ demo: { url: "https://example.com/demo" }, keep: { command: "node" } }));
  await hub.importFromTarget({ sourceTargetId: "codex" });
  await hub.importFromTarget({ sourceTargetId: "cursor" });
  const ov0 = await hub.buildOverview();
  const demo = ov0.servers.find((s) => s.name === "demo");
  assert.ok(demo);
  await hub.setServerTargets({ id: demo.id, targets: ["codex", "cursor"] });
  await hub.applySingleServer({ id: demo.id });

  const controller = new AbortController();
  const root = new FixtureElement("root");
  const unmount = await mount(root, {
    locale: "zh-CN", signal: controller.signal, onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke(method, args) {
      if (method === "overview") return hub.buildOverview();
      if (method === "servers/set-targets") return hub.setServerTargets(args);
      if (method === "servers/apply-single") return hub.applySingleServer(args);
      throw Error(`Unexpected method: ${method}`);
    } },
  });
  t.after(() => { controller.abort(); unmount(); });

  const demoRow = () => root.querySelectorAll(".mh-server-row").find((node) => node.textContent.includes("demo"));
  const toggleBtn = () => demoRow().querySelector(".mh-toggle-btn");
  const syncCellBtn = () => demoRow().querySelector(".mh-sync-count");
  const dialog = () => root.querySelector('[role="dialog"]');

  // Initially ON with 2 synced AIs and no Apply button
  assert.equal(toggleBtn().getAttribute("aria-checked"), "true");
  assert.equal(syncCellBtn().textContent, "2 个 AI");
  assert.equal(findButton(demoRow(), "应用"), undefined);

  // 1. Turning OFF removes immediately from all AIs with no pending Apply button
  await toggleBtn().fire("click");
  assert.equal(toggleBtn().getAttribute("aria-checked"), "false");
  assert.equal(syncCellBtn().textContent, "—");
  assert.equal(findButton(demoRow(), "应用"), undefined);
  assert.equal(parseCodexMcpServers(await readFile(codexPath, "utf8")).demo, undefined);
  assert.equal(JSON.parse(await readFile(cursorPath, "utf8")).mcpServers.demo, undefined);
  assert.ok(JSON.parse(await readFile(cursorPath, "utf8")).mcpServers.keep);

  // 2. Clicking ON opens the same server-targets dialog, previews ON while open, and reverts to OFF on Cancel
  await toggleBtn().fire("click");
  assert.ok(dialog(), "turning ON should open the synced-AI selection dialog");
  assert.equal(toggleBtn().getAttribute("aria-checked"), "true");
  await findButton(dialog(), "取消").fire("click");
  assert.equal(dialog(), null);
  assert.equal(toggleBtn().getAttribute("aria-checked"), "false");

  // 3. Clicking ON and applying with 0 AIs selected also reverts to OFF without writing files
  await toggleBtn().fire("click");
  assert.ok(dialog());
  await findButton(dialog(), "应用").fire("click");
  assert.equal(dialog(), null);
  assert.equal(toggleBtn().getAttribute("aria-checked"), "false");
  assert.equal(JSON.parse(await readFile(cursorPath, "utf8")).mcpServers.demo, undefined);

  // 4. Clicking ON, selecting Cursor, and applying writes immediately with no pending Apply button
  await toggleBtn().fire("click");
  const cursorTile = () => dialog().querySelectorAll(".mh-ai-tile").find((tile) => tile.children[0].textContent === "Cursor");
  await cursorTile().fire("click");
  await findButton(dialog(), "应用").fire("click");
  assert.equal(dialog(), null);
  assert.equal(toggleBtn().getAttribute("aria-checked"), "true");
  assert.equal(syncCellBtn().textContent, "1 个 AI");
  assert.equal(findButton(demoRow(), "应用"), undefined);
  assert.equal(JSON.parse(await readFile(cursorPath, "utf8")).mcpServers.demo.url, "https://example.com/demo");
  assert.equal(parseCodexMcpServers(await readFile(codexPath, "utf8")).demo, undefined);

  // 5. Clearing all AIs via the synced-AI column automatically turns the toggle OFF
  await syncCellBtn().fire("click");
  await findButton(dialog(), "清空").fire("click");
  await findButton(dialog(), "应用").fire("click");
  assert.equal(dialog(), null);
  assert.equal(toggleBtn().getAttribute("aria-checked"), "false");
  assert.equal(syncCellBtn().textContent, "—");
  assert.equal(findButton(demoRow(), "应用"), undefined);
  assert.equal(JSON.parse(await readFile(cursorPath, "utf8")).mcpServers.demo, undefined);
});

test("Auto-Sync selected MCP scope renders unified count bar with Select All / Clear and checkbox tiles", async (t) => {
  const { installFixtureDom, findButton } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { renderAutoSyncTab } = await import("../page/tabs/autosync.mjs");
  const { createTranslator } = await import("../shared/i18n.mjs");
  const patches = [];
  const state = {
    overview: {
      targets: [{ id: "codex", name: "Codex", enabled: true }],
      servers: [
        { id: "1", name: "context7" },
        { id: "2", name: "jina" },
        { id: "3", name: "playwright-extension" },
      ],
      features: { autoSyncEnabled: true },
      autoSync: { enabled: true, mode: "bidirectional", updateScope: "existing-only", mcpScope: "selected", selectedMcpNames: ["context7", "jina"], targetIds: ["codex"] },
      autoSyncLogs: [],
    },
  };
  let tree;
  const ctx = {
    state, t: createTranslator("zh-CN"), managedTargets: () => state.overview.targets,
    render: () => { tree = renderAutoSyncTab(ctx); }, showToast: () => {},
    api: { backend: { invoke: async (method, patch) => {
      if (method === "autosync/set-config") {
        patches.push(patch);
        Object.assign(state.overview.autoSync, patch);
        return state.overview;
      }
      return state.overview;
    } } },
  };
  ctx.render();
  assert.equal(tree.querySelector(".mh-mcp-scope-count").textContent, "已选择 2 / 3 个");
  assert.equal(tree.querySelectorAll(".mh-mcp-chip").length, 3);
  assert.equal(tree.querySelectorAll(".mh-mcp-chip").filter((n) => n.classList.contains("is-on")).length, 2);
  const mcpBar = tree.querySelector(".mh-mcp-scope-bar");
  await findButton(mcpBar, "清空").fire("click");
  assert.deepEqual(patches.at(-1), { selectedMcpNames: [] });
  assert.equal(tree.querySelector(".mh-mcp-scope-count").textContent, "已选择 0 / 3 个");
  await findButton(tree.querySelector(".mh-mcp-scope-bar"), "全选").fire("click");
  assert.deepEqual(patches.at(-1), { selectedMcpNames: ["context7", "jina", "playwright-extension"] });
  assert.equal(tree.querySelector(".mh-mcp-scope-count").textContent, "已选择 3 / 3 个");
});

test("AI detail MCP toggle cards immediately enable and disable individual MCPs for the selected AI", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { hub, targets } = await createTemporaryHub(t, { enableAutoSync: false });
  const codexPath = targets.get("codex").configPath;
  const cursorPath = targets.get("cursor").configPath;
  await writeConfig(codexPath, '[mcp_servers.alpha]\nurl = "https://example.com/alpha"\n');
  await writeConfig(cursorPath, createJsonConfig({ alpha: { url: "https://example.com/alpha" }, beta: { command: "npx", args: ["-y", "beta"] } }));
  await hub.importFromTarget({ sourceTargetId: "codex" });
  await hub.importFromTarget({ sourceTargetId: "cursor" });
  const ov0 = await hub.buildOverview();
  const alpha = ov0.servers.find(s => s.name === "alpha");
  const beta = ov0.servers.find(s => s.name === "beta");
  await hub.setServerTargets({ id: alpha.id, targets: ["codex", "cursor"] });
  await hub.applySingleServer({ id: alpha.id });
  await hub.setServerTargets({ id: beta.id, targets: ["cursor"] });
  await hub.applySingleServer({ id: beta.id });

  const controller = new AbortController();
  const root = new FixtureElement("root");
  const unmount = await mount(root, {
    locale: "zh-CN", signal: controller.signal, onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: { invoke(method, args) {
      if (method === "overview") return hub.buildOverview();
      if (method === "servers/set-targets") return hub.setServerTargets(args);
      if (method === "servers/apply-single") return hub.applySingleServer(args);
      throw Error(`Unexpected method: ${method}`);
    } },
  });
  t.after(() => { controller.abort(); unmount(); });

  await findButton(root, "AI 配置").fire("click");
  // Select Codex
  const codexBtn = root.querySelectorAll(".mh-client-select").find(b => b.textContent.includes("Codex"));
  await codexBtn.fire("click");

  const cardFor = (name) => root.querySelectorAll(".mh-target-mcp-card").find(c => c.querySelector(".mh-target-mcp-name").textContent === name);
  assert.equal(cardFor("alpha").querySelector(".mh-toggle-btn").getAttribute("aria-checked"), "true");
  assert.equal(cardFor("beta").querySelector(".mh-toggle-btn").getAttribute("aria-checked"), "false");
  assert.equal(cardFor("beta").querySelector(".mh-target-mcp-type").textContent, "stdio");

  // Toggle beta ON for Codex -> immediately writes beta to Codex without touching Cursor
  await cardFor("beta").querySelector(".mh-toggle-btn").fire("click");
  assert.equal(cardFor("beta").querySelector(".mh-toggle-btn").getAttribute("aria-checked"), "true");
  assert.ok(parseCodexMcpServers(await readFile(codexPath, "utf8")).beta);

  // Toggle alpha OFF for Codex -> removes alpha from Codex while preserving alpha in Cursor
  await cardFor("alpha").querySelector(".mh-toggle-btn").fire("click");
  assert.equal(cardFor("alpha").querySelector(".mh-toggle-btn").getAttribute("aria-checked"), "false");
  assert.equal(parseCodexMcpServers(await readFile(codexPath, "utf8")).alpha, undefined);
  assert.ok(JSON.parse(await readFile(cursorPath, "utf8")).mcpServers.alpha);
});

test("Manual auth headers or bearerTokenEnvVar allow direct testing instead of forcing Login, and More menu retains Test connection", async (t) => {
  const { installFixtureDom, findButton } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { renderServersTab, connectionState, hasManualAuth } = await import("../page/tabs/servers.mjs");
  const { createTranslator } = await import("../shared/i18n.mjs");

  const withHeader = { id: "h1", name: "github", enabled: true, transport: { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer ghp_manual" } }, oauthAuthHint: { needsAuth: true, status: 401 }, targets: ["ai"], targetStatuses: { ai: "synced" } };
  const withEnv = { id: "h2", name: "custom", enabled: true, transport: { type: "http", url: "https://example.com/mcp", bearerTokenEnvVar: "MY_MCP_TOKEN" }, oauthAuthHint: { needsAuth: true, status: 401 }, targets: ["ai"], targetStatuses: { ai: "synced" } };
  const noAuth = { id: "h3", name: "notion", enabled: true, transport: { type: "http", url: "https://mcp.notion.com/mcp" }, oauthAuthHint: { needsAuth: true, status: 401 }, targets: ["ai"], targetStatuses: { ai: "synced" } };

  assert.equal(hasManualAuth(withHeader), true);
  assert.equal(hasManualAuth(withEnv), true);
  assert.equal(hasManualAuth(noAuth), false);
  // Manual auth cards stay testable (Untested -> Test button), not forced to Login
  assert.equal(connectionState(withHeader, null, true).key, "statusUntested");
  assert.equal(connectionState(withEnv, null, true).key, "statusUntested");
  assert.equal(connectionState(noAuth, null, true).key, "statusLogin");
  // Live probe OK always overrides stale URL oauthAuthHint
  assert.equal(connectionState(withHeader, { ok: true }, true).key, "statusReady");
  assert.equal(connectionState(noAuth, { ok: true }, true).key, "statusReady");
  // Live 401 probe on manual auth transitions accurately to Login
  assert.equal(connectionState(withHeader, { ok: false, needsAuth: true }, true).key, "statusLogin");

  const probed = [];
  const state = {
    overview: { features: { oauthEnabled: true }, servers: [withHeader, noAuth] },
    selectedServerIds: new Set(), expandedGroups: new Set(), statusFilter: "all", transportFilter: "all", search: "",
    probes: {}, probingIds: new Set(), applyingServerIds: new Set(), oauthPendingById: {}, openMoreId: "h3",
  };
  let tree;
  const ctx = {
    state, t: createTranslator("zh-CN"), managedTargets: () => [{ id: "ai" }],
    render: () => { tree = renderServersTab(ctx); },
    probeServer: (s) => { probed.push(s.id); }, openOAuthConfirmModal: () => {}, openServerEditor: () => {}, openCloneServerModal: () => {},
  };
  ctx.render();
  const rows = tree.querySelectorAll(".mh-server-row");
  assert.ok(findButton(rows[0], "测试"), "manual-auth row shows Test button directly");
  assert.equal(findButton(rows[0], "登录"), undefined);
  assert.ok(findButton(rows[1], "登录"), "unauthenticated row shows Login CTA");
  const testMenuItem = findButton(rows[1].querySelector(".mh-more-menu"), "测试连接");
  assert.ok(testMenuItem, "More menu always keeps Test connection even when row CTA is Login");
  await testMenuItem.fire("click");
  assert.deepEqual(probed, ["h3"]);

  // Verify probeMcpServer attaches bearerTokenEnvVar from process.env
  let seenAuth = "";
  const srv = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || "";
    req.resume();
    req.on("end", () => {
      if (seenAuth === "Bearer env-secret-123") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", serverInfo: { name: "ok" } } }));
      } else {
        res.writeHead(401);
        res.end("Unauthorized");
      }
    });
  });
  const port = await listenSafePort(srv);
  const prevEnv = process.env.MCP_HUB_TEST_BEARER_TOKEN;
  process.env.MCP_HUB_TEST_BEARER_TOKEN = "env-secret-123";
  try {
    const res = await probeMcpServer({ transport: { type: "http", url: `http://127.0.0.1:${port}/mcp`, bearerTokenEnvVar: "MCP_HUB_TEST_BEARER_TOKEN" } });
    assert.equal(res.ok, true);
    assert.equal(seenAuth, "Bearer env-secret-123");
  } finally {
    if (prevEnv === undefined) delete process.env.MCP_HUB_TEST_BEARER_TOKEN;
    else process.env.MCP_HUB_TEST_BEARER_TOKEN = prevEnv;
    srv.close();
  }
});

test("Individual MCP test shows live spinner + Testing status while probing and emits clear result toasts", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const overview = {
    targets: [{ id: "ai", name: "Codex", enabled: true }],
    servers: [
      { id: "s1", name: "local-tool", enabled: true, transport: { type: "stdio", command: "node" }, targets: ["ai"], targetStatuses: { ai: "synced" } },
      { id: "s2", name: "remote-fail", enabled: true, transport: { type: "http", url: "https://example.com/mcp" }, targets: ["ai"], targetStatuses: { ai: "synced" } },
    ],
  };
  let resolveProbe;
  const root = new FixtureElement("root");
  const abort = new AbortController();
  const unmount = await mount(root, {
    locale: "zh-CN", signal: abort.signal, onLocaleChange: () => () => {}, onColorSchemeChange: () => () => {},
    backend: {
      invoke: async (method, args) => {
        if (method === "overview") return overview;
        assert.equal(method, "servers/probe");
        return new Promise((resolve) => { resolveProbe = (res) => resolve(res); });
      },
    },
  });
  t.after(() => { abort.abort(); unmount(); });

  const row = (name) => root.querySelectorAll(".mh-server-row").find((r) => r.textContent.includes(name));
  // 1. Trigger probe on stdio server -> live spinner + Testing status
  findButton(row("local-tool"), "测试").fire("click");
  await new Promise((r) => setImmediate(r));
  assert.ok(findButton(row("local-tool"), "测试").querySelector(".mh-spinner"), "button displays spinner while probing");
  assert.match(row("local-tool").querySelector(".mh-cell-status").textContent, /连接中/);
  resolveProbe({ ok: true, kind: "stdio" });
  await new Promise((r) => setImmediate(r));
  assert.match(root.querySelector(".mh-toast-wrap").textContent, /local-tool 本地路径正常/);

  // 2. Trigger probe on remote server -> failure toast
  findButton(row("remote-fail"), "测试").fire("click");
  await new Promise((r) => setImmediate(r));
  resolveProbe({ ok: false, error: "Timeout after 4000ms" });
  await new Promise((r) => setImmediate(r));
  assert.match(root.querySelector(".mh-toast-wrap").textContent, /remote-fail 测试失败：连接超时 · 4 秒/);
});

test("v2.7.1 P1: batch remove respects variant ownership and builtin MCPs cannot be overwritten", async (t) => {
  const { hub, targets } = await createTemporaryHub(t);
  const pi = targets.get("pi");
  const cursor = targets.get("cursor");
  const codex = targets.get("codex");
  await writeConfig(pi.configPath, createJsonConfig({ shared: { command: "cmd-a" } }));
  await writeConfig(cursor.configPath, createJsonConfig({ shared: { command: "cmd-b" } }));
  await writeConfig(
    codex.configPath,
    '[mcp_servers.node_repl]\ncommand = "/opt/cua_node/bin/node_repl"\nargs = []\n',
  );
  await hub.importFromTarget({ sourceTargetId: "all" });

  // #1: Batch remove variant A from Cursor (owned by variant B) must NOT delete Cursor's B
  const ov = await hub.buildOverview();
  const varA = ov.servers.find((s) => s.name === "shared" && s.transport.command === "cmd-a");
  const varB = ov.servers.find((s) => s.name === "shared" && s.transport.command === "cmd-b");
  assert.ok(varA && varB);
  const removeRes = await hub.batchApplyTargets({
    ids: [varA.id],
    targetIds: ["cursor"],
    mode: "remove",
  });
  assert.equal(removeRes.updatedCount, 0, "must not remove another variant's config on Cursor");
  const cursorAfter = await readTargetConfig(cursor);
  assert.equal(cursorAfter.servers.shared?.transport?.command, "cmd-b");

  // #2: Builtin MCP overwrite protection across applySingleServer, batchApplyTargets, and applySync
  await hub.saveServer({
    name: "node_repl",
    enabled: true,
    transport: { type: "stdio", command: "custom-replacement", args: [] },
    targets: ["codex"],
  });
  const ov2 = await hub.buildOverview();
  const spoof = ov2.servers.find((s) => s.name === "node_repl");
  assert.ok(spoof);
  const singleRes = await hub.applySingleServer({ id: spoof.id });
  assert.equal(singleRes.errorCount, 1);
  assert.equal((await readTargetConfig(codex)).servers.node_repl.transport.command, "/opt/cua_node/bin/node_repl");

  const batchRes = await hub.batchApplyTargets({
    ids: [spoof.id],
    targetIds: ["codex"],
    mode: "add",
    skipExisting: false,
  });
  assert.equal(batchRes.updatedCount, 0);
  assert.equal(batchRes.skippedCount, 1);
  assert.equal((await readTargetConfig(codex)).servers.node_repl.transport.command, "/opt/cua_node/bin/node_repl");

  await hub.applySync({ targetIds: ["codex"] });
  assert.equal((await readTargetConfig(codex)).servers.node_repl.transport.command, "/opt/cua_node/bin/node_repl");
});

test("v2.7.1 P1/P2: TOML multiline strings, extension fields, strict validation, Copilot tools:[], JSON disabled, and Hermes YAML alias guard", async (t) => {
  const { targets } = await createTemporaryHub(t);
  const codex = targets.get("codex");
  const copilot = targets.get("copilot");
  const cursor = targets.get("cursor");
  const vscode = targets.get("vscode");

  // #3 & #4: Multiline string containing [mcp_servers.demo] + extra fields & unknown subtable preserved
  const originalToml = [
    'notes = """',
    "[mcp_servers.demo]",
    'example = "inside-multiline"',
    '"""',
    "",
    "[mcp_servers.demo]",
    'command = "old-cmd"',
    "startup_timeout_sec = 45",
    'enabled_tools = ["read"]',
    "",
    "[mcp_servers.demo.custom_meta]",
    'region = "cn"',
    "",
  ].join("\n");
  const updatedToml = updateCodexToml(
    originalToml,
    { demo: { enabled: true, transport: { type: "stdio", command: "new-cmd", args: ["--fast"] } } },
    [],
  );
  assert.match(updatedToml, /notes = """\n\[mcp_servers\.demo\]\nexample = "inside-multiline"\n"""/);
  assert.match(updatedToml, /command = "new-cmd"/);
  assert.match(updatedToml, /startup_timeout_sec = 45/);
  assert.match(updatedToml, /enabled_tools = \["read"\]/);
  assert.match(updatedToml, /\[mcp_servers\.demo\.custom_meta\]\nregion = "cn"/);
  const reparsed = parseCodexMcpServers(updatedToml, { strict: true });
  assert.equal(reparsed.demo.transport.command, "new-cmd");

  // #6: Strict TOML rejects missing value and duplicate keys
  assert.ok(parseTargetConfigText(codex, 'model =\n', { strict: true }).error);
  assert.ok(parseTargetConfigText(codex, 'model = "a"\nmodel = "b"\n', { strict: true }).error);
  assert.ok(
    parseTargetConfigText(codex, '[mcp_servers.a]\ncommand = "x"\n[mcp_servers.a]\ncommand = "y"\n', { strict: true })
      .error,
  );

  // #5: Copilot empty tools: [] preserved instead of widening to ["*"]
  await writeConfig(
    copilot.configPath,
    JSON.stringify({ mcpServers: { demo: { type: "local", command: "old", tools: [] } } }, null, 2),
  );
  await applyTargetMutations(
    copilot,
    { demo: { enabled: true, transport: { type: "stdio", command: "new", args: [] } } },
    [],
  );
  const copilotDoc = JSON.parse(await readFile(copilot.configPath, "utf8"));
  assert.deepEqual(copilotDoc.mcpServers.demo.tools, [], "empty Copilot tools allowlist must remain []");

  // #8: standard-json preserves disabled state; vscode-json refuses silent re-enable
  await applyTargetMutations(
    cursor,
    { offSrv: { enabled: false, transport: { type: "stdio", command: "off-cmd", args: [] } } },
    [],
  );
  const cursorRead = await readTargetConfig(cursor);
  assert.equal(cursorRead.servers.offSrv.enabled, false);
  await assert.rejects(
    () =>
      applyTargetMutations(
        vscode,
        { offSrv: { enabled: false, transport: { type: "stdio", command: "off-cmd", args: [] } } },
        [],
      ),
    /does not support disabled/,
  );

  // #16: Hermes YAML refuses rewriting mcp_servers containing YAML aliases/anchors
  const hermesWithAlias = [
    "defaults: &allowed",
    "  - read",
    "mcp_servers:",
    "  demo:",
    "    command: old-cmd",
    "    tools: *allowed",
    "",
  ].join("\n");
  assert.throws(
    () =>
      updateHermesYaml(
        hermesWithAlias,
        { demo: { enabled: true, transport: { type: "stdio", command: "new-cmd", args: [] } } },
        [],
      ),
    /anchors or aliases/,
  );
});

test("v2.7.1 P1: Auto-Sync blocks malformed single entry deletion and watcher rechecks external edits during suppression", async (t) => {
  const { hub, targets } = await createTemporaryHub(t);
  const pi = targets.get("pi");
  const cursor = targets.get("cursor");
  await writeConfig(
    pi.configPath,
    createJsonConfig({ keep: { command: "keep-cmd" }, demo: { command: "demo-cmd" } }),
  );
  await writeConfig(
    cursor.configPath,
    createJsonConfig({ keep: { command: "keep-cmd" }, demo: { command: "demo-cmd" } }),
  );
  await hub.importFromTarget({ sourceTargetId: "all" });
  await hub.setAutoSyncConfig({
    enabled: true,
    targetIds: ["pi", "cursor"],
    syncAdditions: true,
    syncUpdates: true,
    syncRemovals: true,
  });

  // #7: Corrupt only `demo` into `{ args: [] }` while `keep` stays valid
  await writeFile(pi.configPath, createJsonConfig({ keep: { command: "keep-cmd" }, demo: { args: [] } }), "utf8");
  const syncRes = await hub.handleWatchedTargetChange("pi");
  assert.equal(syncRes.propagated, 0);
  assert.equal(syncRes.blocked, "invalid-entry");
  assert.equal((await readTargetConfig(cursor)).servers.demo?.transport?.command, "demo-cmd");

  // #11: Watcher rechecks real external edit written inside suppression window
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-watch-recheck-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const watchedFile = path.join(tmpDir, "mcp.json");
  await writeFile(watchedFile, '{"v":1}', "utf8");
  const events = [];
  const watcher = new McpFileWatcher({ debounceMs: 50, onTargetChanged: (id) => events.push(id) });
  t.after(() => watcher.dispose());
  watcher.setTargets([{ id: "alpha", configPath: watchedFile }]);

  // Self-write with matching expectedContent stays silent even after window
  watcher.markSelfWrite("alpha", 220, '{"v":2}');
  await atomicWriteText(watchedFile, '{"v":2}');
  await new Promise((r) => setTimeout(r, 320));
  assert.deepEqual(events, [], "pure self-write echo should not trigger");

  // Real external edit inside suppression window MUST trigger after window expires
  watcher.markSelfWrite("alpha", 220, '{"v":3}');
  await atomicWriteText(watchedFile, '{"v":3}');
  await new Promise((r) => setTimeout(r, 40));
  await atomicWriteText(watchedFile, '{"v":4,"external":true}');
  const start = Date.now();
  while (events.length === 0 && Date.now() - start < 1500) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.deepEqual(events, ["alpha"], "external edit inside suppression window must be detected");
});

test("v2.7.1 P1/P2: OAuth cancel aborts in-flight code exchange, probe refresh propagates with backup, and discovery respects total timeout", async (t) => {
  // #9 & #10 & #15
  let releaseExchange;
  let slowHits = 0;
  let tokenCount = 0;
  const mockSrv = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    if (reqUrl.pathname === "/slow-mcp") {
      slowHits++;
      setTimeout(() => {
        res.writeHead(404);
        res.end();
      }, 600);
      return;
    }
    if (reqUrl.pathname.startsWith("/.well-known/")) {
      if (reqUrl.pathname.includes("slow-mcp")) {
        slowHits++;
        setTimeout(() => {
          res.writeHead(404);
          res.end();
        }, 600);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
          token_endpoint: `http://127.0.0.1:${port}/token`,
          registration_endpoint: `http://127.0.0.1:${port}/register`,
        }),
      );
      return;
    }
    if (reqUrl.pathname === "/register") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ client_id: "cid-1" }));
      return;
    }
    if (reqUrl.pathname === "/token") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (body.includes("grant_type=authorization_code")) {
          releaseExchange = () => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ access_token: "leaked-tok", token_type: "Bearer", expires_in: 3600 }));
            }
          };
          return;
        }
        tokenCount++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: `fresh-tok-${tokenCount}`,
            refresh_token: "rt-2",
            token_type: "Bearer",
            expires_in: 3600,
          }),
        );
      });
      return;
    }
    if (reqUrl.pathname === "/mcp") {
      const auth = req.headers.authorization || "";
      if (auth === "Bearer fresh-tok-1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
        return;
      }
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listenSafePort(mockSrv);
  t.after(() => mockSrv.close());

  // #9: Cancelling OAuth while code exchange is in flight must not commit token
  const tmpData = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-oauth-cancel-"));
  t.after(() => rm(tmpData, { recursive: true, force: true }));
  const oauth = new OAuthManager({ dataDir: tmpData });
  t.after(() => oauth.dispose());
  const started = await oauth.startLogin({ id: "s1", transport: { type: "http", url: `http://127.0.0.1:${port}/mcp` } });
  const cbUrl = new URL(started.redirectUri);
  const authUrl = new URL(started.authUrl);
  cbUrl.searchParams.set("code", "abc");
  cbUrl.searchParams.set("state", authUrl.searchParams.get("state"));
  const cbPromise = fetch(cbUrl.toString()).catch(() => {});
  const waitStart = Date.now();
  while (!releaseExchange && Date.now() - waitStart < 1500) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(releaseExchange, "code exchange request should be in flight");
  oauth.cancelLogin("s1");
  releaseExchange();
  await cbPromise;
  const st = await oauth.getPublicStatus(`http://127.0.0.1:${port}/mcp`, "s1");
  assert.equal(st.authenticated, false, "cancelled OAuth exchange must not save token");

  // #15: Discovery total timeout stays bounded within budget
  const t0 = Date.now();
  await assert.rejects(() =>
    discoverOAuthMetadata(`http://127.0.0.1:${port}/slow-mcp`, 900),
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2200, `discovery should obey total budget, took ${elapsed}ms (hits=${slowHits})`);

  // #10: Probe-triggered refresh propagates new token to synced AI and creates backup
  const { hub, store, home, targets } = await createTemporaryHub(t);
  const cursor = targets.get("cursor");
  await writeConfig(
    cursor.configPath,
    createJsonConfig({
      remote: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "Bearer old-tok" } },
    }),
  );
  await hub.importFromTarget({ sourceTargetId: "all" });
  const storedState = await store.load();
  const srv = storedState.servers.find((s) => s.name === "remote");
  srv.oauthHeaderManaged = true;
  await store.save(storedState);
  await writeFile(
    path.join(store.dataDir, "oauth-tokens.json"),
    JSON.stringify(
      {
        [`card:${srv.id}`]: {
          serverId: srv.id,
          serverUrl: `http://127.0.0.1:${port}/mcp`,
          accessToken: "old-tok",
          refreshToken: "rt-1",
          tokenType: "Bearer",
          expiresAt: Date.now() - 10_000,
          tokenEndpoint: `http://127.0.0.1:${port}/token`,
          clientId: "cid-1",
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  const hubOAuth = createHubController({
    dataDir: store.dataDir,
    readSettings: async () => ({ autoBackup: true, enableBuiltinOAuth: true }),
    home,
    platform: "win32",
    watchDebounceMs: 5000,
  });
  t.after(() => hubOAuth.dispose());
  const probeRes = await hubOAuth.probeServer({ id: srv.id });
  assert.equal(probeRes.ok, true);
  const cursorAfter = await readTargetConfig(cursor);
  assert.equal(cursorAfter.servers.remote.transport.headers.Authorization, "Bearer fresh-tok-1");
  const { backups } = await hubOAuth.listBackups();
  assert.ok(backups.some((b) => b.targetId === "cursor"), "OAuth refresh propagation should back up target");
});

test("v2.7.1 P2: frontend 401/403 needsAuth priority, modal busy/stale-close guard, Auto-Sync rapid toggles, and project sync error reporting", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { connectionState } = await import("../page/tabs/servers.mjs");
  const { renderModal } = await import("../page/modals.mjs");
  const { renderAutoSyncTab } = await import("../page/tabs/autosync.mjs");
  const { renderProjectAndBackupsTab } = await import("../page/tabs/project-backups.mjs");
  const { createTranslator } = await import("../shared/i18n.mjs");
  const tr = createTranslator("zh-CN");

  // #13: needsAuth takes priority over ok:true
  const cs = connectionState(
    { id: "s1", enabled: true, transport: { type: "http", url: "https://x.test/mcp" } },
    { ok: true, needsAuth: true, status: 401 },
    true,
  );
  assert.equal(cs.key, "statusLogin");
  assert.equal(cs.tone, "warn");

  // #14: Edit-server busy guard prevents duplicate saves and stale completion never closes a newer modal
  let resolveSave;
  const saveCalls = [];
  const modal1 = {
    type: "edit-server",
    id: "s1",
    name: "Jina",
    alias: "",
    description: "",
    transportType: "http",
    url: "https://example.com",
    headersText: "",
    bearerTokenEnvVar: "",
    targets: new Set(["ai"]),
    envText: "",
    argsText: "",
    cwd: "",
    command: "",
  };
  const mState = { overview: { servers: [] }, modal: modal1, syncing: false, probes: {}, probingIds: new Set() };
  let mTree;
  const mCtx = {
    state: mState,
    t: tr,
    managedTargets: () => [{ id: "ai", name: "Codex" }],
    render: () => {
      mTree = renderModal(mCtx);
    },
    showToast() {},
    api: {
      backend: {
        invoke: (method, args) => {
          saveCalls.push({ method, args });
          return new Promise((resolve) => {
            resolveSave = () => resolve({ servers: [] });
          });
        },
      },
    },
  };
  mCtx.render();
  const saveBtn = findButton(mTree, "保存");
  const p1 = saveBtn.fire("click");
  await saveBtn.fire("click"); // second click while busy must be ignored
  assert.equal(saveCalls.length, 1);
  // Simulate another modal replacing state.modal before old request settles
  const modal2 = { type: "test-result", serverId: "s1" };
  mState.modal = modal2;
  resolveSave();
  await p1;
  assert.equal(mState.modal, modal2, "stale save completion must not clear newer modal");

  // #17: Auto-Sync rapid sequential target clicks accumulate instead of clobbering
  const asResolvers = [];
  const asPayloads = [];
  const asState = {
    overview: {
      features: { autoSyncEnabled: true },
      servers: [],
      autoSync: { enabled: true, mode: "bidirectional", updateScope: "existing-only", mcpScope: "all", targetIds: [], selectedMcpNames: [] },
      autoSyncLogs: [],
    },
  };
  let asTree;
  const asCtx = {
    state: asState,
    t: tr,
    managedTargets: () => [
      { id: "pi", name: "Pi", shortName: "Pi" },
      { id: "cursor", name: "Cursor", shortName: "Cursor" },
    ],
    render: () => {
      asTree = renderAutoSyncTab(asCtx);
    },
    showToast() {},
    api: {
      backend: {
        invoke: (_m, patch) => {
          asPayloads.push(patch);
          return new Promise((resolve) => {
            asResolvers.push(() =>
              resolve({
                ...asState.overview,
                autoSync: { ...asState.overview.autoSync, ...patch },
              }),
            );
          });
        },
      },
    },
  };
  asCtx.render();
  await findButton(asTree, "Pi").fire("click");
  await findButton(asTree, "Cursor").fire("click");
  assert.deepEqual(asState.overview.autoSync.targetIds, ["pi", "cursor"]);
  asResolvers.shift()();
  await new Promise((r) => setImmediate(r));
  assert.equal(asPayloads.length, 2);
  assert.deepEqual(asPayloads[0].targetIds, ["pi"]);
  assert.deepEqual(asPayloads[1].targetIds, ["pi", "cursor"]);
  asResolvers.shift()();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asState.overview.autoSync.targetIds, ["pi", "cursor"]);

  // #18: Project sync reports partial errors, duplicate names, and refreshes backups
  const projToasts = [];
  const pState = {
    overview: { servers: [{ id: "s1", name: "demo", enabled: true, transport: { type: "stdio", command: "node" } }] },
    projectDir: "/tmp/demo",
    projectFormats: new Set(["project-mcp-json", "project-codex"]),
    projectScan: null,
    backups: [],
  };
  let pTree;
  const pCtx = {
    state: pState,
    t: tr,
    render: () => {
      pTree = renderProjectAndBackupsTab(pCtx);
    },
    showToast: (msg, isErr) => projToasts.push({ msg, isErr: Boolean(isErr) }),
    api: {
      backend: {
        invoke: async (method) => {
          if (method === "project/sync") {
            return {
              results: [
                { id: "project-mcp-json", configPath: "/tmp/demo/.mcp.json", status: "updated", count: 1 },
                { id: "project-codex", configPath: "/tmp/demo/.codex/config.toml", status: "error", error: "TOML parse error" },
              ],
              duplicateNames: ["shared"],
              scan: { items: [] },
            };
          }
          if (method === "backups/list") {
            return { backups: [{ id: "b1", targetId: "project-mcp-json", targetName: ".mcp.json", configPath: "/tmp/demo/.mcp.json", createdAt: new Date().toISOString(), sizeBytes: 120 }] };
          }
          return {};
        },
      },
    },
  };
  pCtx.render();
  await findButton(pTree, "写入").fire("click");
  assert.equal(projToasts.at(-1)?.isErr, true);
  assert.match(pTree.textContent, /TOML parse error/);
  assert.match(pTree.textContent, /shared/);
  assert.equal(pState.backups.length, 1, "backups list refreshed after project sync");
});

test("activate() registers handlers without waiting for slow readSettings, handles mid-flight dispose, and retries transient startup failures", async (t) => {
  // 1. Slow readSettings must NOT block activate() past CodexHost's 5s timeout, and dispose() must stay bounded
  const tmp1 = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-activate-slow-"));
  t.after(() => rm(tmp1, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const slowSettings = Promise.withResolvers();
  let readSettingsCalls = 0;
  const handlers1 = new Map();
  const startedAt = performance.now();
  const dispose1 = await activate({
    extensionId: "mcp-sync-hub",
    extensionDir: rootDir,
    dataDir: path.join(tmp1, "data"),
    readSettings: () => {
      readSettingsCalls++;
      return slowSettings.promise;
    },
    handle: (method, fn) => handlers1.set(method, fn),
  });
  const activateMs = performance.now() - startedAt;
  assert.ok(activateMs < 500, `activate() should resolve immediately without awaiting readSettings (took ${activateMs}ms)`);
  assert.ok(handlers1.has("overview"));
  assert.ok(handlers1.has("overview/revision"));
  assert.equal(readSettingsCalls, 0, "deferred background init has not blocked activate()");

  // Let setTimeout(0) kick off background init so it is mid-flight awaiting slowSettings
  const waitStart = performance.now();
  while (readSettingsCalls < 1 && performance.now() - waitStart < 500) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(readSettingsCalls, 1);

  // Dispose while readSettings is still pending -> must return promptly (<= 500ms) and not hang
  const disposeStart = performance.now();
  await dispose1();
  assert.ok(performance.now() - disposeStart < 600, "dispose() should not hang on stuck readSettings");

  // Resolving slowSettings after dispose must not throw or leak watchers/files
  slowSettings.resolve({ enableAutoSync: true, enableBuiltinOAuth: false });
  await new Promise((resolve) => setTimeout(resolve, 30));

  // 2. Transient startup readSettings failure must not crash activate(), and subsequent overview recovers background init
  const tmp2 = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-activate-retry-"));
  t.after(() => rm(tmp2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let attempt = 0;
  const handlers2 = new Map();
  const dispose2 = await activate({
    extensionId: "mcp-sync-hub",
    extensionDir: rootDir,
    dataDir: path.join(tmp2, "data"),
    readSettings: async () => {
      attempt++;
      if (attempt === 1) throw new Error("Transient IPC settings error");
      return { enableAutoSync: false, enableBuiltinOAuth: false };
    },
    handle: (method, fn) => handlers2.set(method, fn),
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(attempt, 1, "first background init attempt ran and caught error cleanly");
    const ov = await handlers2.get("overview")();
    assert.ok(ov && Array.isArray(ov.servers));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(attempt >= 2, "subsequent overview call retried background init after transient startup failure");
  } finally {
    await dispose2();
  }
});

test("UI/UX interactions: target whole-card toggle, inline Enter/Escape shortcuts, edit-config dirty guard, edit-server inline errors, tree last-child, real scope header, toast live regions & modal focus restore", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { renderTargetsTab } = await import("../page/tabs/targets.mjs");
  const { renderProjectAndBackupsTab } = await import("../page/tabs/project-backups.mjs");
  const { renderServersTab } = await import("../page/tabs/servers.mjs");
  const { renderAutoSyncTab } = await import("../page/tabs/autosync.mjs");
  const { renderModal } = await import("../page/modals.mjs");
  const { createTranslator } = await import("../shared/i18n.mjs");
  const tr = createTranslator("zh-CN");

  // 1. AI Targets: whole-card click toggle + unmanaged stays non-interactive + path Enter/Escape
  const tgCalls = [];
  const srvA = { id: "srv-a", name: "alpha", enabled: true, transport: { type: "http", url: "https://a.example" }, targets: [], targetStatuses: {} };
  const tgCodex = { id: "codex", name: "Codex", enabled: true, detected: true, exists: true, format: "codex-toml", configPath: "/tmp/codex.toml", nativeServers: [{ name: "unmanaged-x", transport: { type: "stdio" } }], nativeCount: 1 };
  const tgState = { overview: { targets: [tgCodex], servers: [srvA], features: {} }, selectedTargetId: "codex", applyingServerIds: new Set(), syncing: false };
  let tgTree;
  const tgCtx = {
    state: tgState, t: tr, sortedTargets: () => [tgCodex], managedTargets: () => [tgCodex],
    render: () => { tgTree = renderTargetsTab(tgCtx); }, showToast: () => {},
    api: {
      backend: {
        invoke: async (method, args) => {
          tgCalls.push({ method, args });
          if (method === "servers/apply-single") return { overview: tgState.overview, updatedCount: 1, errorCount: 0 };
          return tgState.overview;
        },
      },
    },
  };
  tgCtx.render();
  const cards = tgTree.querySelectorAll(".mh-target-mcp-card");
  assert.equal(cards.length, 2);
  const managedCard = cards.find((c) => c.classList.contains("is-interactive"));
  const unmanagedCard = cards.find((c) => !c.classList.contains("is-interactive"));
  assert.ok(managedCard && unmanagedCard);
  await unmanagedCard.fire("click");
  assert.equal(tgCalls.length, 0, "unmanaged card click does nothing");
  await managedCard.fire("click");
  assert.deepEqual(tgCalls.map((c) => c.method), ["servers/set-targets", "servers/apply-single"]);
  assert.equal(tgCalls[0].args.id, "srv-a");
  assert.deepEqual(tgCalls[0].args.targets, ["codex"]);
  assert.deepEqual(tgCalls[1].args, { id: "srv-a", targetIds: ["codex"] }, "per-AI MCP toggle scopes apply-single to the selected AI only");
  let stopped = false;
  tgCalls.length = 0;
  await managedCard.querySelector('[role="switch"]').fire("click", { stopPropagation: () => { stopped = true; } });
  assert.equal(stopped, true, "inner switch stops propagation to avoid double toggle");
  assert.deepEqual(tgCalls.map((c) => c.method), ["servers/set-targets", "servers/apply-single"]);

  // Path editor pendingFocusKey + Escape cancel + Enter save
  tgCalls.length = 0;
  await findButton(tgTree, tr("targetEditPath")).fire("click");
  assert.equal(tgState.editingTargetPathId, "codex");
  assert.equal(tgState.pendingFocusKey, "target-path-codex");
  let escStopped = false;
  await tgTree.querySelector(".mh-path-input").fire("keydown", { key: "Escape", stopPropagation: () => { escStopped = true; } });
  assert.equal(escStopped, true);
  assert.equal(tgState.editingTargetPathId, null);

  await findButton(tgTree, tr("targetEditPath")).fire("click");
  const pathInput = tgTree.querySelector(".mh-path-input");
  pathInput.value = "/tmp/custom-codex.toml";
  await pathInput.fire("keydown", { key: "Enter" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(tgCalls[0].method, "targets/set-path");
  assert.equal(tgCalls[0].args.configPath, "/tmp/custom-codex.toml");
  assert.equal(tgState.editingTargetPathId, null);

  // 2. Project & Backups: Enter in projectDir input runs project/scan
  const projCalls = [];
  const projState = { projectDir: "/workspace/demo", projectFormats: new Set(["project-mcp-json"]), backups: [], overview: { servers: [] } };
  const projTree = renderProjectAndBackupsTab({
    state: projState, t: tr, render: () => {}, showToast: () => {},
    api: { backend: { invoke: async (method, args) => { projCalls.push({ method, args }); return { items: [] }; } } },
  });
  await projTree.querySelector(".mh-input").fire("keydown", { key: "Enter" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(projCalls.length, 1);
  assert.equal(projCalls[0].method, "project/scan");
  assert.equal(projCalls[0].args.projectDir, "/workspace/demo");

  // 3. edit-config backdrop click guard when dirty, allowed when clean
  const cfgState = { syncing: false, modal: { type: "edit-config", targetId: "codex", targetName: "Codex", format: "codex-toml", rawText: "a = 1", draft: "a = 2", exists: true } };
  let cfgTree;
  const cfgCtx = { state: cfgState, t: tr, render: () => { cfgTree = renderModal(cfgCtx); }, showToast: () => {} };
  cfgCtx.render();
  await cfgTree.fire("click");
  assert.equal(cfgState.modal?.type, "edit-config", "dirty edit-config ignores backdrop click");
  cfgState.modal.draft = "a = 1";
  cfgCtx.render();
  await cfgTree.fire("click");
  assert.equal(cfgState.modal, null, "clean edit-config closes on backdrop click");

  // 4. edit-server inline error banner on validation & backend failure, cleared on input
  const editState = {
    overview: { servers: [] }, syncing: false,
    modal: { type: "edit-server", id: "srv-a", name: "alpha", alias: "", description: "", transportType: "http", url: "https://a.example", headersText: "", bearerTokenEnvVar: "BAD TOKEN", targets: new Set(["codex"]), envText: "", argsText: "", cwd: "", command: "" },
  };
  let editTree;
  const editCtx = {
    state: editState, t: tr, managedTargets: () => [tgCodex],
    render: () => { editTree = renderModal(editCtx); }, showToast: () => {},
    api: { backend: { invoke: async () => { throw new Error("Duplicate MCP name"); } } },
  };
  editCtx.render();
  await findButton(editTree, tr("btnSave")).fire("click");
  assert.equal(editState.modal?.type, "edit-server");
  assert.ok(editTree.querySelector('[role="alert"]'), "validation error shown inline");
  const bearerInput = editTree.querySelector('[data-keep-focus="server-field-bearerTokenEnvVar"]');
  bearerInput.value = "GOOD_TOKEN";
  await bearerInput.fire("input");
  assert.equal(editTree.querySelector('[role="alert"]'), null, "inline error clears on edit");
  await findButton(editTree, tr("btnSave")).fire("click");
  assert.match(editTree.querySelector('[role="alert"]')?.textContent || "", /Duplicate MCP name/);
  assert.equal(editState.modal.url, "https://a.example", "form inputs preserved on save error");

  // 5. Servers tab last child class + Auto-Sync real scope card header
  const srvState = {
    overview: {
      features: { oauthEnabled: false },
      servers: [
        { id: "v1", name: "notion", alias: "work", enabled: true, transport: { type: "http", url: "https://w.example" }, targets: ["codex"], targetStatuses: { codex: "synced" } },
        { id: "v2", name: "notion", alias: "personal", enabled: true, transport: { type: "http", url: "https://p.example" }, targets: [], targetStatuses: {} },
      ],
    },
    selectedServerIds: new Set(), expandedGroups: new Set(["notion"]), statusFilter: "all", transportFilter: "all", search: "",
    probes: {}, probingIds: new Set(), applyingServerIds: new Set(), oauthPendingById: {},
  };
  const srvTree = renderServersTab({ state: srvState, t: tr, managedTargets: () => [tgCodex] });
  const childRows = srvTree.querySelectorAll(".is-child");
  assert.equal(childRows.length, 2);
  assert.equal(childRows[0].classList.contains("is-child-last"), false);
  assert.equal(childRows[1].classList.contains("is-child-last"), true);

  const asTree = renderAutoSyncTab({
    state: { overview: { targets: [tgCodex], servers: [srvA], features: {}, autoSync: { enabled: true, targetIds: ["codex"] }, autoSyncLogs: [] } },
    t: tr, sortedTargets: () => [tgCodex], managedTargets: () => [tgCodex], render: () => {}, showToast: () => {},
  });
  const scopeCardEl = asTree.querySelector(".mh-as-card-scope");
  const scopeHead = scopeCardEl?.querySelector(".mh-as-card-head");
  assert.ok(scopeHead && scopeHead.textContent.includes(tr("autoSyncTargetsTitle")), "scopeCard uses a real DOM header");

  // 6. Mounted page: toast ARIA live attributes & modal close restores focus to opener
  const controller = new AbortController();
  const root = new FixtureElement("root");
  const unmount = await mount(root, {
    locale: "zh-CN",
    signal: controller.signal,
    onLocaleChange: () => () => {},
    onColorSchemeChange: () => () => {},
    backend: {
      invoke: async (method) => {
        if (method === "overview") return { servers: [srvA], targets: [tgCodex], features: { oauthEnabled: false } };
        throw new Error("Simulated backend failure");
      },
    },
  });
  try {
    const toastWrap = root.querySelector(".mh-toast-wrap");
    assert.equal(toastWrap.getAttribute("role"), "region");
    assert.equal(toastWrap.getAttribute("aria-live"), "polite");
    const addLabel = tr("btnAddUnified").replace(/^\+\s*/, "");
    const addBtn = findButton(root, addLabel);
    addBtn.focus();
    await addBtn.fire("click");
    assert.ok(root.querySelector('[role="dialog"]'), "modal opened");
    await root.querySelector(".mh-modal-close").fire("click");
    assert.equal(root.querySelector('[role="dialog"]'), null, "modal closed");
    assert.equal(document.activeElement?.textContent, addLabel, "focus restored to opener button");
    // Trigger an error toast (probing throws Simulated backend failure) and verify alert live region
    const testBtn = findButton(root, tr("btnTest"));
    await testBtn.fire("click");
    await new Promise((r) => setTimeout(r, 10));
    const errToast = root.querySelectorAll(".mh-toast").find((n) => n.classList.contains("is-error"));
    assert.ok(errToast, "error toast rendered");
    assert.equal(errToast.getAttribute("role"), "alert");
    assert.equal(errToast.getAttribute("aria-live"), "assertive");
  } finally {
    controller.abort();
    unmount();
  }
});

test("Manage synced AIs modal & table tooltips distinguish synced, pending-add, pending-update, and pending-remove targets live", async (t) => {
  const { installFixtureDom } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { renderModal } = await import("../page/modals.mjs");
  const { renderServersTab } = await import("../page/tabs/servers.mjs");
  const { createTranslator } = await import("../shared/i18n.mjs");
  const tr = createTranslator("zh-CN");

  const targets = [
    { id: "codex", name: "Codex", shortName: "Codex", enabled: true, nativeServers: [{ name: "context7", enabled: true, transport: { type: "http", url: "https://mcp.context7.com/mcp" } }] },
    { id: "pi", name: "Pi", shortName: "Pi", enabled: true, nativeServers: [] },
    { id: "cursor", name: "Cursor", shortName: "Cursor", enabled: true, nativeServers: [{ name: "context7", enabled: true, transport: { type: "http", url: "https://old.example/mcp" } }] },
    { id: "vscode", name: "VS Code", shortName: "VS Code", enabled: true, nativeServers: [{ name: "context7", enabled: true, transport: { type: "http", url: "https://mcp.context7.com/mcp" } }] },
    { id: "deepseek", name: "DeepSeek", shortName: "DeepSeek", enabled: true, nativeServers: [] },
  ];
  const server = {
    id: "srv-c7",
    name: "context7",
    enabled: true,
    transport: { type: "http", url: "https://mcp.context7.com/mcp" },
    targets: ["codex", "pi", "cursor"],
    targetStatuses: {
      codex: "synced",
      pi: "pending-add",
      cursor: "pending-update",
      vscode: "pending-remove",
      deepseek: "off",
    },
  };

  // 1. Table cell tooltips include exact target names per change bucket
  const tbl = renderServersTab({
    state: {
      overview: { servers: [server], targets, features: { oauthEnabled: false } },
      selectedServerIds: new Set(), expandedGroups: new Set(), statusFilter: "all", transportFilter: "all", search: "",
      probes: {}, probingIds: new Set(), applyingServerIds: new Set(), oauthPendingById: {},
    },
    t: tr,
    managedTargets: () => targets,
  });
  const syncCountBtn = tbl.querySelector(".mh-sync-count");
  const syncCountTip = syncCountBtn.getAttribute("title");
  assert.match(syncCountTip, /已生效：Codex/);
  assert.match(syncCountTip, /待新增：Pi/);
  assert.match(syncCountTip, /待更新：Cursor/);
  assert.match(syncCountTip, /待移除：VS Code/);
  assert.equal(syncCountBtn.querySelectorAll("small").length, 3, "pending status labels are inside the clickable sync-count button");

  // 2. server-targets modal distinguishes all 4 statuses and updates live on click
  const state = {
    overview: { servers: [server], targets },
    syncing: false,
    modal: { type: "server-targets", serverId: "srv-c7", variantIds: ["srv-c7"], targets: new Set(["codex", "pi", "cursor"]) },
  };
  let tree;
  const ctx = { state, t: tr, managedTargets: () => targets, render: () => { tree = renderModal(ctx); }, showToast: () => {} };
  ctx.render();

  const tile = (name) => tree.querySelectorAll(".mh-ai-tile").find((n) => n.children[0].textContent === name);
  assert.equal(tile("Codex").getAttribute("data-target-status"), "synced");
  assert.equal(tile("Codex").children[1].textContent, "✓");
  assert.equal(tile("Pi").getAttribute("data-target-status"), "pending-add");
  assert.ok(tile("Pi").classList.contains("is-status-add"));
  assert.equal(tile("Pi").children[1].textContent, "待新增");
  assert.equal(tile("Cursor").getAttribute("data-target-status"), "pending-update");
  assert.ok(tile("Cursor").classList.contains("is-status-update"));
  assert.equal(tile("Cursor").children[1].textContent, "待更新");
  assert.equal(tile("VS Code").getAttribute("data-target-status"), "pending-remove");
  assert.ok(tile("VS Code").classList.contains("is-status-remove"));
  assert.equal(tile("VS Code").children[1].textContent, "待移除");
  assert.equal(tile("DeepSeek").getAttribute("data-target-status"), "off");

  const diffText = () => tree.querySelector(".mh-target-diff-bar").textContent;
  assert.match(diffText(), /1 已生效/);
  assert.match(diffText(), /1 待新增/);
  assert.match(diffText(), /1 待更新/);
  assert.match(diffText(), /1 待移除/);

  // Toggle DeepSeek ON -> becomes pending-add; toggle Codex OFF -> becomes pending-remove
  await tile("DeepSeek").fire("click");
  assert.equal(tile("DeepSeek").getAttribute("data-target-status"), "pending-add");
  assert.equal(tile("DeepSeek").children[1].textContent, "待新增");
  await tile("Codex").fire("click");
  assert.equal(tile("Codex").getAttribute("data-target-status"), "pending-remove");
  assert.equal(tile("Codex").children[1].textContent, "待移除");
  assert.match(diffText(), /2 待新增/);
  assert.match(diffText(), /2 待移除/);
});

test("v2.7.4: updateCodexToml never leaks managed http_headers/env subtable keys into root MCP table across repeated updates", () => {
  // 1. Repeated OAuth token rotations on HTTP MCP with [mcp_servers.notion.http_headers]
  let toml = [
    'model = "gpt-6.1-sol"',
    "",
    "[mcp_servers.notion]",
    'url = "https://mcp.notion.com/mcp"',
    "startup_timeout_sec = 30",
    "",
    "[mcp_servers.notion.http_headers]",
    'Authorization = "bearer token-v1"',
    'X-Workspace = "ws-1"',
    "",
  ].join("\n");

  for (const token of ["bearer token-v2", "bearer token-v3", "bearer token-v4"]) {
    toml = updateCodexToml(
      toml,
      {
        notion: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.notion.com/mcp",
            headers: { Authorization: token, "X-Workspace": "ws-1" },
          },
        },
      },
      [],
    );
    const parsedStrict = parseCodexMcpServers(toml, { strict: true });
    assert.equal(parsedStrict.notion.transport.headers.Authorization, token);
    assert.equal(parsedStrict.notion.transport.headers["X-Workspace"], "ws-1");
  }

  // Authorization and X-Workspace must appear ONLY once (under [mcp_servers.notion.http_headers])
  assert.equal((toml.match(/^Authorization\s*=/gm) ?? []).length, 1);
  assert.equal((toml.match(/^X-Workspace\s*=/gm) ?? []).length, 1);
  assert.match(toml, /\[mcp_servers\.notion\]\nurl = "https:\/\/mcp\.notion\.com\/mcp"\nstartup_timeout_sec = 30\n\n\[mcp_servers\.notion\.http_headers\]\nAuthorization = "bearer token-v4"/);

  // 2. Repeated updates on stdio MCP with [mcp_servers.demo.env] + root extras + unknown subtable
  let stdioToml = [
    "[mcp_servers.demo]",
    'command = "node"',
    'args = ["server.js"]',
    "startup_timeout_sec = 45",
    "",
    "[mcp_servers.demo.env]",
    'API_KEY = "k1"',
    'NODE_ENV = "prod"',
    "",
    "[mcp_servers.demo.custom_meta]",
    'region = "cn"',
    "",
  ].join("\n");

  for (const apiKey of ["k2", "k3"]) {
    stdioToml = updateCodexToml(
      stdioToml,
      {
        demo: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: { API_KEY: apiKey, NODE_ENV: "prod" },
          },
        },
      },
      [],
    );
    const parsedStrict = parseCodexMcpServers(stdioToml, { strict: true });
    assert.equal(parsedStrict.demo.transport.env.API_KEY, apiKey);
  }
  assert.equal((stdioToml.match(/^API_KEY\s*=/gm) ?? []).length, 1);
  assert.equal((stdioToml.match(/^NODE_ENV\s*=/gm) ?? []).length, 1);
  assert.match(stdioToml, /startup_timeout_sec = 45/);
  assert.match(stdioToml, /\[mcp_servers\.demo\.custom_meta\]\nregion = "cn"/);

  // 3. Managed subtable appearing before root table is also dropped cleanly
  const reversedToml = [
    "[mcp_servers.rev.http_headers]",
    'Authorization = "bearer old"',
    "",
    "[mcp_servers.rev]",
    'url = "https://example.com/mcp"',
    "tool_timeout_sec = 60",
    "",
  ].join("\n");
  const updatedRev = updateCodexToml(
    reversedToml,
    {
      rev: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://example.com/mcp",
          headers: { Authorization: "bearer new" },
        },
      },
    },
    [],
  );
  assert.equal((updatedRev.match(/^Authorization\s*=/gm) ?? []).length, 1);
  assert.match(updatedRev, /tool_timeout_sec = 60/);
  assert.equal(parseCodexMcpServers(updatedRev, { strict: true }).rev.transport.headers.Authorization, "bearer new");

  // 4. Pre-existing duplicate root extra keys are deduplicated so output remains strict-valid TOML
  const legacyDupToml = [
    "[mcp_servers.legacy]",
    'url = "https://example.com/mcp"',
    "startup_timeout_sec = 10",
    "startup_timeout_sec = 20",
    "",
  ].join("\n");
  const cleanedLegacy = updateCodexToml(
    legacyDupToml,
    {
      legacy: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://example.com/mcp",
          headers: { Authorization: "bearer ok" },
        },
      },
    },
    [],
  );
  assert.equal((cleanedLegacy.match(/^startup_timeout_sec\s*=/gm) ?? []).length, 1);
  assert.match(cleanedLegacy, /startup_timeout_sec = 20/);
  assert.equal(parseCodexMcpServers(cleanedLegacy, { strict: true }).legacy.transport.headers.Authorization, "bearer ok");
});

test("CH Web sidebar entry registers main panel, mounts shared UI in web-panel mode, and cleans up on dispose", async (t) => {
  const { installFixtureDom, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { activate: activateWeb, detectColorScheme, detectLocale } = await import("../web/index.mjs");

  assert.equal(detectColorScheme({ documentElement: { getAttribute: () => "dark" }, body: {} }), "dark");
  assert.equal(detectColorScheme({ documentElement: { getAttribute: () => "light" }, body: {} }), "light");
  assert.equal(detectLocale({ documentElement: { lang: "zh-CN" } }), "zh-CN");
  assert.equal(detectLocale({ documentElement: { lang: "en-US" } }), "en");

  let registered = null;
  let panelDisposed = false;
  const tracked = [];
  const invoked = [];
  await activateWeb({
    panels: {
      register: (def) => {
        registered = def;
        return () => {
          panelDisposed = true;
        };
      },
    },
    track: (fn) => tracked.push(fn),
    backend: {
      invoke: async (method) => {
        invoked.push(method);
        return { servers: [], targets: [], features: { oauthEnabled: false } };
      },
    },
  });

  assert.ok(registered, "web entry registers a panel");
  assert.equal(registered.id, "mcp-sync-hub");
  assert.equal(registered.placement, "main");
  assert.equal(registered.title["zh-CN"], "MCP 中心");
  assert.equal(registered.title.en, "MCP Hub");
  assert.ok(tracked.length >= 1);

  const container = new FixtureElement("div");
  const panelController = new AbortController();
  const cleanup = registered.render(container, panelController.signal);
  assert.equal(typeof cleanup, "function", "panel render returns synchronous cleanup function");
  assert.equal(container.style.height, "100%");
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(invoked.includes("overview"));
  assert.ok(container.querySelector(".mh-root")?.classList.contains("is-web-panel"));

  cleanup();
  assert.equal(container.children.length, 0, "cleanup unmounts panel DOM cleanly");
  for (const fn of tracked) fn();
  assert.equal(panelDisposed, true);
});

test("P0/P1 backend: oauthApplyHeader refreshes expired token without serialize deadlock, HubStore refuses corrupted state wipe, and allowOverwrite:false guards duplicates", async (t) => {
  const { hub, store: hubStore, home, targets } = await createTemporaryHub(t, { enableBuiltinOAuth: true });
  const claude = targets.get("claude-code");
  await writeConfig(claude.configPath, createJsonConfig({}));

  let refreshHits = 0;
  const oauthServer = http.createServer((req, res) => {
    if (req.url === "/token" && req.method === "POST") {
      refreshHits++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ access_token: "fresh-token-v2", refresh_token: "rt-v2", expires_in: 3600 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listenSafePort(oauthServer);
  t.after(() => new Promise((resolve) => oauthServer.close(resolve)));

  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const ov = await hub.saveServer({
    name: "remote-oauth",
    transport: { type: "http", url: mcpUrl, headers: { Authorization: "Bearer stale-token" } },
    targets: ["claude-code"],
  });
  const srv = ov.servers.find((s) => s.name === "remote-oauth");
  assert.ok(srv);

  // Reject duplicate creation when allowOverwrite: false
  await assert.rejects(
    () =>
      hub.saveServer({
        name: "remote-oauth",
        transport: { type: "http", url: mcpUrl },
        targets: [],
        allowOverwrite: false,
      }),
    /already exists/i,
  );

  // Seed an expired OAuth token with a refresh token so getValidAccessToken triggers onTokenRefreshed -> propagateRefreshedOAuthToken
  const tokenKey = `card:${srv.id}`;
  await mkdir(hubStore.dataDir, { recursive: true });
  await writeFile(
    path.join(hubStore.dataDir, "oauth-tokens.json"),
    JSON.stringify({
      [tokenKey]: {
        serverUrl: mcpUrl,
        serverId: srv.id,
        accessToken: "expired-token",
        refreshToken: "rt-v1",
        tokenType: "Bearer",
        expiresAt: Date.now() - 60_000,
        tokenEndpoint: `http://127.0.0.1:${port}/token`,
        clientId: "cid-1",
      },
    }),
    "utf8",
  );

  // Fresh controller loads the expired token from disk (simulating token expiry between sessions)
  const hub2 = createHubController({
    dataDir: hubStore.dataDir,
    readSettings: async () => ({ autoBackup: true, enableBuiltinOAuth: true }),
    home,
    platform: "win32",
    watchDebounceMs: 5000,
  });
  t.after(() => hub2.dispose());

  // Must resolve quickly without re-entering serialize() and deadlocking
  const applied = await Promise.race([
    hub2.oauthApplyHeader({ id: srv.id }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("oauthApplyHeader deadlocked")), 4000)),
  ]);
  assert.equal(refreshHits, 1);
  const updatedSrv = applied.servers.find((s) => s.id === srv.id);
  assert.equal(updatedSrv.transport.headers.Authorization, "Bearer fresh-token-v2");
  assert.equal(updatedSrv.oauthHeaderManaged, true);

  // HubStore.load() must throw on corrupted JSON instead of silently wiping state to empty
  const corruptDir = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-corrupt-"));
  t.after(() => rm(corruptDir, { recursive: true, force: true }));
  const store = new HubStore(corruptDir);
  await writeFile(path.join(corruptDir, "hub-state.json"), "{ broken json", "utf8");
  await assert.rejects(() => store.load(), /JSON|SyntaxError|Expected|Unexpected/i);
});

test("P1 backend: OAuth callback rejects forged state before ?error= and cancelLogin/dispose clean up in-flight discovery", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-oauth-guard-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  // 1. Forged state with ?error= must NOT abort active pending session
  let fastPort = 0;
  const fastAuth = http.createServer((req, res) => {
    if (req.url === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: `http://127.0.0.1:${fastPort}`,
          authorization_endpoint: `http://127.0.0.1:${fastPort}/authorize`,
          token_endpoint: `http://127.0.0.1:${fastPort}/token`,
          registration_endpoint: `http://127.0.0.1:${fastPort}/register`,
        }),
      );
      return;
    }
    if (req.url === "/register" && req.method === "POST") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ client_id: "test-client" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  fastPort = await listenSafePort(fastAuth);
  t.after(() => new Promise((resolve) => fastAuth.close(resolve)));

  const oauth = new OAuthManager({ dataDir: tmpDir });
  t.after(() => oauth.dispose());

  const started = await oauth.startLogin({
    id: "srv-state",
    name: "srv-state",
    transport: { type: "http", url: `http://127.0.0.1:${fastPort}/mcp` },
  });
  const authUrlObj = new URL(started.authUrl);
  const realState = authUrlObj.searchParams.get("state");
  assert.ok(realState);

  const forgedRes = await fetch(`${started.redirectUri}?error=access_denied&state=forged-state`);
  assert.equal(forgedRes.status, 400);
  assert.equal(oauth.getPendingStatus("srv-state").status, "pending", "forged state must not abort pending login");

  const legitErrRes = await fetch(`${started.redirectUri}?error=access_denied&state=${encodeURIComponent(realState)}`);
  assert.equal(legitErrRes.status, 400);
  assert.equal(oauth.getPendingStatus("srv-state").status, "error", "matching state error properly terminates login");

  // 2. Cancelling / disposing during in-flight discovery leaves no leaked sessions or starting entries
  const slowAuth = http.createServer((_req, res) => {
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(404);
        res.end();
      }
    }, 2000);
    res.on("close", () => clearTimeout(timer));
  });
  const slowPort = await listenSafePort(slowAuth);
  t.after(() => new Promise((resolve) => slowAuth.close(resolve)));

  const startPromise = oauth.startLogin(
    {
      id: "srv-slow",
      name: "srv-slow",
      transport: { type: "http", url: `http://127.0.0.1:${slowPort}/mcp` },
    },
    3000,
  );
  await new Promise((r) => setTimeout(r, 30));
  oauth.cancelLogin("srv-slow");
  await assert.rejects(() => startPromise, /cancel/i);
  assert.equal(oauth._starting.size, 0);
  assert.equal(oauth.sessions.has("srv-slow"), false);
});

test("P1 backend: parser fixes (zcode legacy migration, hermes indentless sequence & comments, dsh scalar quoting, toml multiline) and batch/mass-wipe safety", async (t) => {
  // 1. zcode-json preserves legacy mcpServers entries on first mutation
  const zcodeDir = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-zcode-"));
  t.after(() => rm(zcodeDir, { recursive: true, force: true }));
  const zcodePath = path.join(zcodeDir, "settings.json");
  await writeFile(
    zcodePath,
    JSON.stringify({ theme: "dark", mcpServers: { legacySrv: { command: "npx", args: ["legacy"] } } }, null, 2),
    "utf8",
  );
  const zTarget = { id: "zcode", name: "ZCode", format: "zcode-json", configPath: zcodePath };
  await applyTargetMutations(
    zTarget,
    { newSrv: { enabled: true, transport: { type: "http", url: "https://example.com/new" } } },
    [],
  );
  const zDoc = JSON.parse(await readFile(zcodePath, "utf8"));
  assert.equal(zDoc.mcpServers, undefined, "legacy mcpServers key migrated cleanly");
  assert.ok(zDoc.mcp.servers.legacySrv, "legacy server preserved inside mcp.servers");
  assert.ok(zDoc.mcp.servers.newSrv, "new server added inside mcp.servers");

  // 2. hermes-yaml supports PyYAML indentless sequences and preserves trailing indented comments
  const hermesIn = [
    "tags:",
    "- alpha",
    "- beta",
    "mcp_servers:",
    "  old:",
    "    command: npx",
    "  # keep this comment",
    "next_key: 1",
    "",
  ].join("\n");
  const hermesOut = updateHermesYaml(
    hermesIn,
    { demo: { enabled: true, transport: { type: "stdio", command: "node", args: ["srv.js"] } } },
    [],
  );
  assert.match(hermesOut, /tags:\n- alpha\n- beta/);
  assert.match(hermesOut, /# keep this comment\nnext_key: 1/);
  const hermesParsed = parseHermesMcpServers(hermesOut);
  assert.ok(hermesParsed.old && hermesParsed.demo);

  // 3. dsh-yaml quotes ISO dates, hex, octal, and non-js !! tags
  const dshOut = updateDshCordisYaml(
    "",
    {
      scalars: {
        enabled: true,
        transport: {
          type: "stdio",
          command: "node",
          args: ["srv.js"],
          env: {
            ISO_DATE: "2026-01-01",
            HEX_VAL: "0x10",
            OCT_VAL: "0o77",
            BANG_STR: "!!str hello",
          },
        },
      },
    },
    [],
  );
  const dshParsed = parseDshCordisMcpServers(dshOut);
  assert.deepEqual(dshParsed.scalars.transport.env, {
    ISO_DATE: "2026-01-01",
    HEX_VAL: "0x10",
    OCT_VAL: "0o77",
    BANG_STR: "!!str hello",
  });

  // 4. toml parses multiline """ and ''' strings
  const mlToml = [
    "[mcp_servers.ml]",
    'command = "node"',
    "args = [",
    '  """',
    "line1",
    "line2",
    '""",',
    "  '''raw",
    "text'''",
    "]",
  ].join("\n");
  const mlParsed = parseCodexMcpServers(mlToml);
  assert.deepEqual(mlParsed.ml.transport.args, ["line1\nline2\n", "raw\ntext"]);

  // 5. batchApplyTargets does not mutate server.targets when target config is corrupted
  const { hub, targets } = await createTemporaryHub(t);
  const claude = targets.get("claude-code");
  await writeConfig(claude.configPath, "{ broken json");
  const ov0 = await hub.saveServer({
    name: "srv-batch-safe",
    transport: { type: "stdio", command: "node", args: ["a.js"] },
    targets: [],
  });
  const srv = ov0.servers.find((s) => s.name === "srv-batch-safe");
  const batchRes = await hub.batchApplyTargets({ ids: [srv.id], targetIds: ["claude-code"], mode: "add" });
  assert.equal(batchRes.errorCount, 1);
  assert.deepEqual(batchRes.overview.servers.find((s) => s.id === srv.id).targets, []);

  // 6. Auto-Sync mass-wipe guard preserves prior baseline instead of overwriting it with empty snapshot
  const codex = targets.get("codex");
  const cursor = targets.get("cursor");
  await writeConfig(
    cursor.configPath,
    createJsonConfig({
      s1: { command: "npx", args: ["-y", "s1"] },
      s2: { command: "npx", args: ["-y", "s2"] },
    }),
  );
  await writeConfig(codex.configPath, '[mcp_servers.s1]\ncommand = "npx"\nargs = ["-y", "s1"]\n[mcp_servers.s2]\ncommand = "npx"\nargs = ["-y", "s2"]\n');
  await hub.importFromTarget({ sourceTargetId: "all" });
  await hub.setAutoSyncConfig({ enabled: true, targetIds: ["cursor", "codex"], syncRemovals: true, scope: "all" });
  // Wipe all 2 MCPs from cursor -> mass-wipe guard triggers
  await writeConfig(cursor.configPath, createJsonConfig({}));
  const wipeRes = await hub.handleWatchedTargetChange("cursor");
  assert.equal(wipeRes.blocked, "mass-wipe-guard");
  // Restore only s1 (dropping s2) -> baseline should still be {s1, s2}, so s2 removal propagates instead of treating s1 as a brand new add against an empty baseline
  await writeConfig(cursor.configPath, createJsonConfig({ s1: { command: "npx", args: ["-y", "s1"] } }));
  const afterRes = await hub.handleWatchedTargetChange("cursor");
  assert.equal(afterRes.propagated, 1);
  const codexAfter = parseCodexMcpServers(await readFile(codex.configPath, "utf8"));
  assert.ok(codexAfter.s1 && !codexAfter.s2, "preserved baseline detects single removal after transient wipe");
});

test("P1/P2 frontend & web: theme precedence, aborted render early-exit, safe unmount, IME Escape guard, unique brandIcon IDs, and strict-id dedup", async (t) => {
  const { installFixtureDom, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const { activate: activateWeb, detectColorScheme } = await import("../web/index.mjs");
  const { brandIcon } = await import("../page/dom.mjs");
  const { renderTargetsTab } = await import("../page/tabs/targets.mjs");
  const { renderAutoSyncTab } = await import("../page/tabs/autosync.mjs");
  const { createTranslator } = await import("../shared/i18n.mjs");

  // 1. detectColorScheme respects explicit light over dark matchMedia and data-ds-dark-theme="false"
  const darkOsWin = {
    matchMedia: () => ({ matches: true }),
    getComputedStyle: () => ({ colorScheme: "only light" }),
  };
  assert.equal(
    detectColorScheme({
      documentElement: { getAttribute: (k) => (k === "data-theme" ? "light" : null) },
      body: { hasAttribute: () => false, getAttribute: () => null },
      defaultView: darkOsWin,
    }),
    "light",
  );
  assert.equal(
    detectColorScheme({
      documentElement: { hasAttribute: () => false, getAttribute: () => null },
      body: { hasAttribute: (k) => k === "data-ds-dark-theme", getAttribute: (k) => (k === "data-ds-dark-theme" ? "false" : null) },
      defaultView: darkOsWin,
    }),
    "light",
  );
  assert.equal(
    detectColorScheme({
      documentElement: { hasAttribute: () => false, getAttribute: () => null },
      body: { hasAttribute: () => false, getAttribute: () => null },
      defaultView: darkOsWin,
    }),
    "light",
  );

  // 2. web render with already-aborted signal returns no-op without calling backend
  let registered = null;
  let overviewCalls = 0;
  await activateWeb({
    panels: { register: (def) => { registered = def; return () => {}; } },
    backend: {
      invoke: async (m) => {
        if (m === "overview") overviewCalls++;
        return { servers: [], targets: [], features: { oauthEnabled: false } };
      },
    },
  });
  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  const c0 = new FixtureElement("div");
  const noopCleanup = registered.render(c0, abortedCtrl.signal);
  assert.equal(typeof noopCleanup, "function");
  assert.equal(overviewCalls, 0);
  assert.equal(c0.children.length, 0);

  // 3. Unique gradient IDs in brandIcon() prevent Light DOM dual-instance collisions
  const icon1 = brandIcon(44);
  const icon2 = brandIcon(44);
  const id1 = icon1.querySelector("linearGradient").getAttribute("id");
  const id2 = icon2.querySelector("linearGradient").getAttribute("id");
  assert.notEqual(id1, id2);

  // 4. Safe unmount preserves sibling DOM nodes in a reused container, and IME Escape does not close modal
  const reusedRoot = new FixtureElement("div");
  const sibling = new FixtureElement("div");
  sibling.className = "host-sibling";
  const ctrl = new AbortController();
  const unmount = await mount(reusedRoot, {
    locale: "zh-CN",
    signal: ctrl.signal,
    onLocaleChange: () => () => {},
    onColorSchemeChange: () => () => {},
    backend: {
      invoke: async () => ({
        servers: [],
        targets: [],
        features: { oauthEnabled: false },
      }),
    },
  });
  reusedRoot.appendChild(sibling);
  // Open add modal and dispatch composing Escape -> modal must remain open
  const addBtn = reusedRoot.querySelector(".mh-btn-primary");
  await addBtn.fire("click");
  assert.ok(reusedRoot.querySelector('[role="dialog"]'), "modal opened");
  const composingEsc = new Event("keydown");
  Object.assign(composingEsc, { key: "Escape", isComposing: true });
  window.dispatchEvent(composingEsc);
  assert.ok(reusedRoot.querySelector('[role="dialog"]'), "composing Escape must not close modal");
  const realEsc = new Event("keydown");
  Object.assign(realEsc, { key: "Escape", isComposing: false });
  window.dispatchEvent(realEsc);
  assert.equal(reusedRoot.querySelector('[role="dialog"]'), null, "non-composing Escape closes modal");
  ctrl.abort();
  unmount();
  assert.equal(reusedRoot.querySelector(".mh-root"), null);
  assert.ok(reusedRoot.querySelector(".host-sibling"), "unmount must not wipe host sibling nodes");

  // 5. renderTargetsTab deduplicates strict-id namespaced servers and disables uninstalled target toggles
  const tr = createTranslator("zh-CN");
  const strictTg = {
    id: "antigravity",
    name: "Antigravity",
    enabled: false,
    detected: false,
    exists: false,
    namePolicy: "strict-id",
    format: "mcp-servers-json",
    configPath: "/tmp/ag.json",
    nativeServers: [{ name: "scope-demo", transport: { type: "http", url: "https://example.com" } }],
    nativeCount: 1,
  };
  const tgTree = renderTargetsTab({
    state: {
      overview: {
        targets: [strictTg],
        servers: [{ id: "s1", name: "@scope/demo", enabled: true, transport: { type: "http", url: "https://example.com" }, targets: [], targetStatuses: {} }],
      },
      selectedTargetId: "antigravity",
      showUninstalledTargets: true,
      applyingServerIds: new Set(),
      syncing: false,
    },
    api: { backend: { invoke: async () => { throw new Error("should not invoke"); } } },
    t: tr,
    render: () => {},
    showToast: () => {},
    sortedTargets: () => [strictTg],
  });
  const cards = tgTree.querySelectorAll(".mh-target-mcp-card");
  assert.equal(cards.length, 1, "strict-id native server must not duplicate Hub server as unmanaged");
  assert.equal(cards[0].classList.contains("is-interactive"), false, "uninstalled target card must not be interactive");
  assert.equal(cards[0].querySelector(".mh-toggle-btn").disabled, true);

  // 6. Auto-Sync tab error rollback invokes ctx.refreshOverview cleanly
  let refreshCalled = 0;
  let toastErr = "";
  const autoState = {
    overview: {
      autoSync: { enabled: false, mode: "bidirectional", scope: "existing", syncRemovals: false, targetIds: [], serverIds: [] },
      targets: [],
      servers: [],
      features: { autoSyncEnabled: true },
    },
  };
  const autoTree = renderAutoSyncTab({
    state: autoState,
    api: { backend: { invoke: async () => { throw new Error("save failed"); } } },
    t: tr,
    render: () => {},
    refreshOverview: async () => { refreshCalled++; },
    showToast: (msg, isErr) => { if (isErr) toastErr = msg; },
    sortedTargets: () => [],
    managedTargets: () => [],
  });
  const autoSwitch = autoTree.querySelector('[role="switch"]');
  await autoSwitch.fire("click");
  await autoState._autoSyncQueue;
  assert.equal(refreshCalled, 1, "Auto-Sync failure calls ctx.refreshOverview for rollback");
  assert.match(toastErr, /save failed/);
});

test("applySingleServer with targetIds isolates writes to the selected AI even when another AI has pending changes", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-target-isolation-"));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const homeDir = path.join(tmp, "home");
  const dataDir = path.join(tmp, "data");
  await mkdir(path.join(homeDir, ".cursor"), { recursive: true });
  const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
  const claudePath = path.join(homeDir, ".claude.json");
  await writeFile(cursorPath, JSON.stringify({ mcpServers: { demo: { url: "https://v1.example/mcp" } } }, null, 2), "utf8");
  await writeFile(claudePath, JSON.stringify({ mcpServers: { demo: { url: "https://v1.example/mcp" } } }, null, 2), "utf8");

  const controller = createHubController({
    home: homeDir,
    dataDir,
    platform: "linux",
    readSettings: async () => ({ autoBackup: true }),
  });
  t.after(() => controller.dispose());
  const ov0 = await controller.buildOverview();
  assert.ok(ov0.targets.some((tg) => tg.id === "cursor" && tg.enabled));
  assert.ok(ov0.targets.some((tg) => tg.id === "claude-code" && tg.enabled));
  const ovSaved = await controller.saveServer({
    name: "demo",
    enabled: true,
    transport: { type: "http", url: "https://v1.example/mcp" },
    targets: ["cursor", "claude-code"],
  });
  const srv = ovSaved.servers.find((s) => s.name === "demo");
  assert.ok(srv);
  await controller.applySingleServer({ id: srv.id });

  // Create a pending update for claude-code (Hub has v2 URL, both files still have v1 URL)
  await controller.saveServer({
    id: srv.id,
    name: "demo",
    enabled: true,
    transport: { type: "http", url: "https://v2.example/mcp" },
    targets: ["cursor", "claude-code"],
  });
  const claudeBefore = await readFile(claudePath, "utf8");

  // Disable demo ONLY on cursor and apply with targetIds: ["cursor"]
  await controller.setServerTargets({ id: srv.id, targets: ["claude-code"], autoEnable: true, enabled: true });
  const res = await controller.applySingleServer({ id: srv.id, targetIds: ["cursor"] });
  assert.equal(res.updatedCount, 1);
  assert.deepEqual(res.results.map((r) => r.targetId), ["cursor"]);

  const cursorAfter = JSON.parse(await readFile(cursorPath, "utf8"));
  const claudeAfter = await readFile(claudePath, "utf8");
  assert.equal(cursorAfter.mcpServers.demo, undefined, "selected AI (cursor) must have demo removed");
  assert.equal(claudeAfter, claudeBefore, "other AI (claude-code) file must remain completely untouched despite pending v2 change");
});

test("AI target native config preview handles async race conditions, error clearing, caching, refresh, safe textContent, and unmount", async (t) => {
  const { installFixtureDom, findButton, FixtureElement } = await import("./dom-fixture.mjs");
  installFixtureDom(t);
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
  const targets = [
    { id: "cursor", name: "Alpha Cursor", installed: true, detected: true, enabled: true, managementEnabled: true, format: "mcp-servers-json", configPath: "C:/Demo/cursor.json", nativeServers: [] },
    { id: "codex", name: "Beta Codex", installed: true, detected: true, enabled: true, managementEnabled: true, format: "codex-toml", configPath: "C:/Demo/codex.toml", nativeServers: [] },
    { id: "broken", name: "ZBrokenAI", installed: true, detected: true, enabled: true, managementEnabled: true, format: "mcp-servers-json", configPath: "C:/Demo/broken.json", nativeServers: [] },
  ];
  let rev = 1;
  const readCalls = [];
  const pendingByTarget = new Map();
  let nextRawForCursor = '{"mcpServers":{"x":{"cmd":"<script>alert(1)</script>"}}}';

  const root = new FixtureElement("root");
  const abort = new AbortController();
  const unmount = await mount(root, {
    locale: "zh-CN",
    signal: abort.signal,
    onLocaleChange: () => () => {},
    onColorSchemeChange: () => () => {},
    backend: {
      invoke: async (method, args) => {
        if (method === "overview") return { revision: rev, targets, servers: [] };
        if (method === "targets/read-raw") {
          readCalls.push(args.targetId);
          if (pendingByTarget.has(args.targetId)) {
            const d = pendingByTarget.get(args.targetId);
            pendingByTarget.delete(args.targetId);
            return d.promise;
          }
          if (args.targetId === "cursor") {
            return { targetId: "cursor", targetName: "Cursor / Cursor CLI", configPath: targets[0].configPath, format: "mcp-servers-json", exists: true, rawText: nextRawForCursor, configRevision: `rev-${rev}` };
          }
          if (args.targetId === "codex") {
            return { targetId: "codex", targetName: "Codex", configPath: targets[1].configPath, format: "codex-toml", exists: true, rawText: '[mcp_servers.demo]\nurl = "https://example.com"', configRevision: "codex-1" };
          }
          throw new Error("EACCES permission denied");
        }
        if (method === "targets/save-raw") {
          nextRawForCursor = args.rawText;
          rev++;
          return { ok: true, saved: true, changes: [], targets: [], syncToken: null, overview: { revision: rev, targets, servers: [] } };
        }
        return { revision: rev, targets, servers: [] };
      },
    },
  });
  t.after(() => { abort.abort(); unmount(); });

  // 1. Switch to AI tab with a slow response for cursor, then immediately switch to codex
  const slowCursor = deferred();
  pendingByTarget.set("cursor", slowCursor);
  await findButton(root, "AI 配置").fire("click");
  assert.equal(root.querySelector(".mh-target-mcp-title").textContent, "MCP 服务");
  assert.equal(root.querySelector(".mh-target-mcp-scope").textContent, "开关仅对当前 AI 生效");
  assert.equal(root.querySelectorAll(".mh-detail-path").length, 1, "config path is shown only once");
  assert.match(root.querySelector(".mh-target-raw-box").textContent, /正在读取配置文件/);

  await root.querySelectorAll(".mh-client-select")[1].fire("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.match(root.querySelector(".mh-target-raw-code").textContent, /\[mcp_servers\.demo\]/);

  // Late response from cursor must NOT overwrite codex preview
  slowCursor.resolve({ targetId: "cursor", configPath: targets[0].configPath, exists: true, rawText: '{"stale":"cursor"}' });
  await new Promise((r) => setTimeout(r, 10));
  assert.match(root.querySelector(".mh-target-raw-code").textContent, /\[mcp_servers\.demo\]/, "late response from A must never overwrite selected B");

  // 2. Switching to a failing target clears B's old text and displays error
  await root.querySelectorAll(".mh-client-select")[2].fire("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(root.querySelector(".mh-target-raw-code"), null, "error state must not keep previous AI text");
  const errState = root.querySelector(".mh-target-raw-state");
  assert.ok(errState && errState.classList.contains("is-error"));
  assert.match(errState.textContent, /EACCES permission denied/);

  // 3. Switch back to cursor: renders safe literal textContent and caches without redundant refetches on re-render
  await root.querySelectorAll(".mh-client-select")[0].fire("click");
  await new Promise((r) => setTimeout(r, 10));
  const codeNode = root.querySelector(".mh-target-raw-code");
  assert.ok(codeNode);
  assert.match(codeNode.textContent, /<script>alert\(1\)<\/script>/);
  assert.equal(codeNode.querySelector("script"), null, "raw config text must be rendered via safe textContent");
  const readsBeforeRerender = readCalls.length;
  await root.querySelectorAll(".mh-client-select")[0].fire("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(readCalls.length, readsBeforeRerender, "unrelated re-renders must not refetch targets/read-raw");

  // 4. Saving native config via modal refreshes the read-only preview
  await findButton(root.querySelector(".mh-client-detail"), "编辑").fire("click");
  await new Promise((r) => setTimeout(r, 10));
  const dlg = root.querySelector('[role="dialog"]');
  const ta = dlg.querySelector("textarea");
  ta.value = '{"mcpServers":{"updated":{"url":"https://updated.example"}}}';
  await ta.fire("input");
  await findButton(dlg, "保存").fire("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.match(root.querySelector(".mh-target-raw-code").textContent, /https:\/\/updated\.example/, "preview must refresh after native config save");

  // 5. Unmount while a read-raw request is in flight does not throw or touch DOM
  const inflight = deferred();
  pendingByTarget.set("codex", inflight);
  await root.querySelectorAll(".mh-client-select")[1].fire("click");
  unmount();
  abort.abort();
  inflight.resolve({ targetId: "codex", configPath: targets[1].configPath, exists: true, rawText: "after-unmount" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(root.querySelector(".mh-target-raw-code"), null, "unmounted root must not receive late preview DOM updates");
});
