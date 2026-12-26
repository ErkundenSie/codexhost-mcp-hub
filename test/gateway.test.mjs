/**
 * Unit & integration tests for MCP Sync Hub's Local HTTP MCP Gateway.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { activate as activateHub, createHubController as createRealHubController } from "../backend/index.mjs";
import { buildDaemonLaunchCommand, resolveDaemonScriptPath } from "../backend/gateway-client.mjs";
import { generateGatewayToken, LocalMcpGateway } from "../backend/gateway-core.mjs";
import { compressTextPayload, compressToolCallResult, compressToolCallResultWithSpill } from "../backend/gateway-output.mjs";
import { HubStore } from "../backend/store.mjs";
import { renderModal } from "../page/modals.mjs";
import { renderGatewayTab } from "../page/tabs/gateway.mjs";
import { renderServersTab } from "../page/tabs/servers.mjs";
import { renderTargetsTab } from "../page/tabs/targets.mjs";
import { createTranslator } from "../shared/i18n.mjs";
import { isValidGatewayPort } from "../shared/models.mjs";
import { installFixtureDom } from "./dom-fixture.mjs";

// Isolate gateway tests from host env vars (e.g. WORKBUDDY_CONFIG_DIR) so applySync
// never reads or overwrites the developer's real AI config files.
const createHubController = (options) => createRealHubController({
  environment: {},
  ...options,
});

async function listenOnGatewayPort(listener) {
  for (let i = 0; i < 100; i++) {
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address();
    if (isValidGatewayPort(port)) return port;
    await new Promise((resolve) => listener.close(resolve));
  }
  throw new Error("No HTTP-compatible loopback port allocated");
}

async function getFreePort() {
  const listener = http.createServer();
  const port = await listenOnGatewayPort(listener);
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

test("CLI daemon stays in standby, hot-reloads credentials and mode, and retries a conflicting port", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-cli-"));
  const store = new HubStore(dir);
  const blocker = http.createServer((req, res) => res.end("unrelated service"));
  let port = await listenOnGatewayPort(blocker);
  const token = generateGatewayToken();
  const state = { gateway: { enabled: true, runtimeMode: "builtin", port, token }, servers: [] };
  await store.save(state);
  const child = spawn(process.execPath, ["scripts/gateway-daemon.mjs", "--data-dir", dir], {
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { output += data; });
  const exited = once(child, "exit");
  const waitFor = async (predicate) => {
    const until = Date.now() + 7000;
    while (Date.now() < until) {
      if (await predicate()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`daemon did not reach expected state: ${output}`);
  };
  const get = (route, key = null) => fetch(`http://127.0.0.1:${port}${route}`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
  }).catch(() => null);
  try {
    await waitFor(() => output.includes("Standby"));
    state.gateway.runtimeMode = "daemon";
    await store.save(state);
    await waitFor(() => output.includes("EADDRINUSE"));
    await new Promise((r) => blocker.close(r));
    await waitFor(async () => (await get("/admin/runtime", token))?.status === 200);
    const init = await postRpc(`http://127.0.0.1:${port}/mcp?target=codex`, token, {
      jsonrpc: "2.0", id: 1, method: "initialize",
    });
    assert.ok(init.sessionId);
    assert.equal((await postRpc(`http://127.0.0.1:${port}/mcp?target=cursor`, token, {
      jsonrpc: "2.0", id: 2, method: "ping",
    }, init.sessionId)).status, 404);
    assert.equal((await get("/mcp/%zz", token)).status, 400);
    const rotated = generateGatewayToken();
    state.gateway.token = rotated;
    await store.save(state);
    await waitFor(async () => (await get("/admin/runtime", rotated))?.status === 200);
    assert.equal((await get("/admin/runtime", token)).status, 401);
    assert.equal((await postRpc(`http://127.0.0.1:${port}/mcp?target=codex`, rotated, {
      jsonrpc: "2.0", id: 3, method: "ping",
    }, init.sessionId)).status, 404);
    const oldPort = port;
    port = await getFreePort();
    state.gateway.port = port;
    await store.save(state);
    await waitFor(async () => (await get("/admin/runtime", rotated))?.status === 200);
    assert.equal(await fetch(`http://127.0.0.1:${oldPort}/health`).catch(() => null), null);
    state.gateway.runtimeMode = "builtin";
    await store.save(state);
    await waitFor(async () => !await get("/health"));
    assert.equal(child.exitCode, null, "daemon stays alive in standby");
  } finally {
    if (blocker.listening) await new Promise((r) => blocker.close(r));
    child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});

/** Create a tiny real stdio MCP server script that echoes its PID and tool args. */
async function writeMockStdioMcpScript(dir, serverLabel = "mock") {
  const scriptPath = path.join(dir, `mock-mcp-${serverLabel}.mjs`);
  const spawnLogPath = path.join(dir, `spawns-${serverLabel}.log`);
  const code = `
import { appendFileSync } from "node:fs";
import readline from "node:readline";

appendFileSync(${JSON.stringify(spawnLogPath)}, String(process.pid) + "\\n");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.id === undefined || msg.id === null) return;

  const send = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...res }) + "\\n");

  if (msg.method === "initialize") {
    return send({
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: ${JSON.stringify(serverLabel)}, version: "1.0.0" },
      },
    });
  }
  if (msg.method === "tools/list") {
    return send({
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo input and return worker PID",
            inputSchema: { type: "object", properties: { msg: { type: "string" } } },
          },
        ],
      },
    });
  }
  if (msg.method === "tools/call") {
    const delayMs = Number(msg.params?.arguments?.delayMs || 0);
    const reply = () => send({
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              server: ${JSON.stringify(serverLabel)},
              pid: process.pid,
              tool: msg.params?.name,
              args: msg.params?.arguments || {},
            }),
          },
        ],
      },
    });
    if (delayMs > 0) setTimeout(reply, delayMs);
    else reply();
    return;
  }
  send({ error: { code: -32601, message: "Method not found: " + msg.method } });
});
`;
  await writeFile(scriptPath, code, "utf8");
  return { scriptPath, spawnLogPath };
}

async function readSpawnPids(spawnLogPath) {
  try {
    const text = await readFile(spawnLogPath, "utf8");
    return text.trim().split(/\r?\n/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

async function postRpc(url, token, body, sessionId = null) {
  const headers = {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
  };
  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  return {
    status: resp.status,
    sessionId: resp.headers.get("mcp-session-id"),
    json: text ? JSON.parse(text) : null,
  };
}

test("failed gateway discovery sleeps a cold worker but preserves a previously running worker", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-probe-failure-"));
  const gw = new LocalMcpGateway();
  try {
    const { scriptPath } = await writeMockStdioMcpScript(dir, "failure");
    const source = await readFile(scriptPath, "utf8");
    await writeFile(scriptPath, source.replace('if (msg.method === "tools/list") {',
      'if (msg.method === "tools/list") { return send({ error: { code: -32603, message: "catalog failed" } });'));
    const server = { id: "failure", name: "failure", enabled: true,
      transport: { type: "stdio", command: process.execPath, args: [scriptPath] } };
    await gw.reconcile({ gatewayConfig: { enabled: true, token: generateGatewayToken(),
      port: await getFreePort(), idleSleepSeconds: 0, hostedServerIds: [server.id] }, servers: [server] });
    await assert.rejects(gw.probeUpstreamTools(server.id, { force: true, sleepAfterProbe: true }), /catalog failed/);
    let runtime = await gw.getRuntimeSnapshot();
    assert.equal(runtime.upstreams[0].status, "sleeping");
    assert.equal(runtime.upstreams[0].pid, null);
    assert.equal(gw.catalog[server.id], undefined);
    const worker = gw.workers.get(server.id);
    await worker.ensureStarted();
    await assert.rejects(gw.probeUpstreamTools(server.id, { force: true, sleepAfterProbe: true }), /catalog failed/);
    runtime = await gw.getRuntimeSnapshot();
    assert.equal(runtime.upstreams[0].status, "running");
  } finally {
    await gw.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed gateway startup preserves error status during sleepAfterProbe and never sleeps a concurrently starting call", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-probe-startup-err-"));
  const gw = new LocalMcpGateway();
  try {
    const broken = {
      id: "broken",
      name: "broken",
      enabled: true,
      transport: { type: "stdio", command: path.join(dir, "does-not-exist-bin"), args: [] },
    };
    const { scriptPath } = await writeMockStdioMcpScript(dir, "slow");
    const slowSrc = await readFile(scriptPath, "utf8");
    await writeFile(
      scriptPath,
      slowSrc.replace(
        'if (msg.method === "initialize") {',
        'if (msg.method === "initialize") { return setTimeout(() => { send({ result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1.0.0" } } }); }, 150); } if (false) {',
      ),
    );
    const slow = {
      id: "slow",
      name: "slow",
      enabled: true,
      transport: { type: "stdio", command: process.execPath, args: [scriptPath] },
    };
    await gw.reconcile({
      gatewayConfig: {
        enabled: true,
        token: generateGatewayToken(),
        port: await getFreePort(),
        idleSleepSeconds: 0,
        hostedServerIds: [broken.id, slow.id],
      },
      servers: [broken, slow],
    });

    await assert.rejects(gw.probeUpstreamTools(broken.id, { force: true, sleepAfterProbe: true }));
    let runtime = await gw.getRuntimeSnapshot();
    const brokenSnap = runtime.upstreams.find((u) => u.serverId === broken.id);
    assert.equal(brokenSnap.status, "error");
    assert.ok(brokenSnap.lastError);

    // Start a real tools/call so worker enters "starting" with callCount already incremented,
    // then immediately trigger sleepAfterProbe discovery; probe must not sleep the live worker.
    const slowWorker = gw.workers.get(slow.id);
    const callPromise = slowWorker.request("tools/call", { name: "echo", arguments: { text: "hi" } }, { countCall: true });
    assert.equal(slowWorker.status, "starting");
    const probePromise = gw.probeUpstreamTools(slow.id, { force: true, sleepAfterProbe: true });
    await Promise.all([callPromise, probePromise]);
    runtime = await gw.getRuntimeSnapshot();
    const slowSnap = runtime.upstreams.find((u) => u.serverId === slow.id);
    assert.equal(slowSnap.status, "running");
  } finally {
    await gw.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("LocalMcpGateway serves initialize & cached tools/list with 0 spawns, shares 1 child across concurrent calls, and idles to 0 MB", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-unit-"));
  let savedCatalog = {};
  const token = generateGatewayToken();
  const gw = new LocalMcpGateway({
    home: dir,
    loadCatalog: async () => savedCatalog,
    saveCatalog: async (c) => { savedCatalog = c; },
  });

  try {
    const { scriptPath, spawnLogPath } = await writeMockStdioMcpScript(dir, "figma");
    const server = {
      id: "srv-figma",
      name: "figma-console",
      enabled: true,
      targets: ["antigravity", "codex"],
      transport: {
        type: "stdio",
        command: process.execPath,
        args: [scriptPath],
      },
    };

    await gw.reconcile({
      gatewayConfig: {
        enabled: true,
        port: await getFreePort(),
        idleSleepSeconds: 1,
        routingMode: "unified",
        endpointName: "mcp-sync-hub",
        token,
        hostedServerIds: [server.id],
      },
      servers: [server],
      featureEnabled: true,
    });

    assert.equal(gw.listening, true);
    assert.ok(gw.boundPort > 0);

    // 1. Auth & Origin security guards
    const unauth = await postRpc(gw.getGatewayUrl(), "", { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(unauth.status, 401);

    const badOrigin = await fetch(gw.getGatewayUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Origin: "https://evil.example.com",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(badOrigin.status, 403);

    // 2. /health works without spawning any child
    const health = await fetch(`http://127.0.0.1:${gw.boundPort}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.activeProcesses, 0);

    // 3. initialize answers in-memory with 0 child spawns
    const init = await postRpc(gw.getGatewayUrl(null, "antigravity"), token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "agy", version: "1" } },
    });
    assert.equal(init.status, 200);
    assert.ok(init.sessionId);
    assert.equal((await readSpawnPids(spawnLogPath)).length, 0);

    // 4. First tools/list auto-probes once and caches catalog on disk
    const list1 = await postRpc(gw.getGatewayUrl(null, "antigravity"), token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    }, init.sessionId);
    assert.equal(list1.status, 200);
    assert.deepEqual(list1.json.result.tools.map((t) => t.name), ["figma-console__echo"]);
    assert.equal((await readSpawnPids(spawnLogPath)).length, 1);
    assert.ok(savedCatalog["srv-figma"]?.tools?.length === 1);

    // Target filtering: another AI not in server.targets sees 0 tools
    const listOtherTarget = await postRpc(gw.getGatewayUrl(null, "cursor"), token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
      params: {},
    });
    assert.deepEqual(listOtherTarget.json.result.tools, []);

    // 5. Sleep all, then verify a SECOND session's tools/list uses cache with ZERO spawns!
    await gw.sleepAll();
    const snapAfterSleep = await gw.getRuntimeSnapshot();
    assert.equal(snapAfterSleep.activeProcesses, 0);

    const list2 = await postRpc(gw.getGatewayUrl(null, "codex"), token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
      params: {},
    });
    assert.deepEqual(list2.json.result.tools.map((t) => t.name), ["figma-console__echo"]);
    assert.equal((await readSpawnPids(spawnLogPath)).length, 1, "Cached tools/list must NOT spawn a child");

    // 6. Concurrent tools/call from 2 different AIs wakes ONLY 1 shared child process
    const [callA, callB] = await Promise.all([
      postRpc(gw.getGatewayUrl(null, "antigravity"), token, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "figma-console__echo", arguments: { msg: "from-agy", delayMs: 80 } },
      }),
      postRpc(gw.getGatewayUrl(null, "codex"), token, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "figma-console__echo", arguments: { msg: "from-codex", delayMs: 40 } },
      }),
    ]);
    const payloadA = JSON.parse(callA.json.result.content[0].text);
    const payloadB = JSON.parse(callB.json.result.content[0].text);
    assert.equal(payloadA.args.msg, "from-agy");
    assert.equal(payloadB.args.msg, "from-codex");
    assert.equal(payloadA.pid, payloadB.pid, "Concurrent AI clients must share one upstream PID");
    assert.equal((await readSpawnPids(spawnLogPath)).length, 2);

    // 7. Per-server endpoint (/mcp/figma-console) preserves exact unprefixed tool name
    const perServerCall = await postRpc(gw.getGatewayUrl("figma-console"), token, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "echo", arguments: { msg: "per-server" } },
    });
    const perPayload = JSON.parse(perServerCall.json.result.content[0].text);
    assert.equal(perPayload.args.msg, "per-server");
    assert.equal(perPayload.pid, payloadA.pid);

    const liveSnap = await gw.getRuntimeSnapshot({ includeMemory: false });
    assert.deepEqual(
      liveSnap.upstreams[0].cachedTools.map((tool) => tool.name),
      ["echo"],
      "Runtime snapshot must expose cached tool names and descriptions for inspection",
    );

    // 8. Idle sleep automatically reclaims the child process after idleSleepSeconds (1s)
    await new Promise((r) => setTimeout(r, 1450));
    const snapIdle = await gw.getRuntimeSnapshot();
    assert.equal(snapIdle.activeProcesses, 0);
    assert.equal(snapIdle.upstreams[0].status, "sleeping");
  } finally {
    await gw.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Hub controller switches AI configs between Direct stdio, Unified Gateway, and Per-Server Gateway without Auto-Sync loops", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-hub-"));
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  const agyConfigPath = path.join(home, ".gemini", "config", "mcp_config.json");
  const codexConfigPath = path.join(home, ".codex", "config.toml");

  const controller = createHubController({
    dataDir,
    home,
    readSettings: async () => ({ enableAutoSync: true, enableLocalGateway: true, autoBackup: true }),
    detectInstallation: (target) => ({
      installed: target.id === "antigravity" || target.id === "codex",
      source: "test",
    }),
  });

  try {
    // 1. Save a stdio MCP targeting Antigravity and Codex, then sync in Direct mode
    const { scriptPath } = await writeMockStdioMcpScript(dir, "demo");
    const ov1 = await controller.saveServer({
      name: "figma-console",
      transport: { type: "stdio", command: process.execPath, args: [scriptPath] },
      targets: ["antigravity", "codex"],
      enabled: true,
    });
    const serverId = ov1.servers[0].id;
    await controller.applySync({ targetIds: ["antigravity", "codex"] });

    const agyDirect = JSON.parse(await readFile(agyConfigPath, "utf8"));
    assert.equal(agyDirect.mcpServers["figma-console"].command, process.execPath);

    // 2. Enable Gateway Mode with defaults: runtimeMode="builtin" + routingMode="per-server"
    const testPort = await getFreePort();
    await assert.rejects(controller.setGatewayConfig({ port: 1723 }), /non-reserved/);
    const ovGwBuiltin = await controller.setGatewayConfig({
      enabled: true,
      port: testPort,
    });
    assert.equal(ovGwBuiltin.gateway.enabled, true);
    assert.equal(ovGwBuiltin.gateway.runtimeMode, "builtin");
    assert.equal(ovGwBuiltin.gateway.routingMode, "per-server");
    assert.equal(ovGwBuiltin.gateway.runtime.listening, true);
    assert.equal(ovGwBuiltin.gateway.runtime.activeRuntime, "builtin");
    assert.ok(ovGwBuiltin.gateway.token.startsWith("msh_"));
    assert.deepEqual(ovGwBuiltin.gateway.hostedServerIds, [serverId]);

    // Built-in auto-started gateway probes and serves directly with zero external daemon
    const builtinProbe = await controller.gatewayProbeUpstream({ id: serverId, force: true, sleepAfterProbe: true });
    assert.equal(builtinProbe.ok, true);
    assert.equal(builtinProbe.toolCount, 1);
    assert.equal(builtinProbe.runtime.activeProcesses, 0);

    // Apply sync in default per-server mode -> preserves `figma-console` name, points to /mcp/figma-console
    const syncPerServer = await controller.applySync({ targetIds: ["antigravity"] });
    assert.equal(syncPerServer.errorCount, 0);
    const agyPerServer = JSON.parse(await readFile(agyConfigPath, "utf8"));
    assert.equal(
      agyPerServer.mcpServers["figma-console"].serverUrl,
      `http://127.0.0.1:${testPort}/mcp/figma-console`,
    );

    // applySingleServer & probeServer work in builtin per-server gateway mode
    await controller.applySingleServer({ id: serverId, targetIds: ["codex"] });
    const codexPerServer = await readFile(codexConfigPath, "utf8");
    assert.ok(codexPerServer.includes(`http://127.0.0.1:${testPort}/mcp/figma-console`));

    const probedViaGw = await controller.probeServer({ id: serverId });
    assert.equal(probedViaGw.ok, true);
    assert.equal(probedViaGw.viaGateway, true);
    assert.equal(probedViaGw.toolCount, 1);

    // 3. Switch to standalone CLI daemon mode + unified routing -> built-in releases port, external daemon binds it
    const ovDaemonMode = await controller.setGatewayConfig({
      runtimeMode: "daemon",
      routingMode: "unified",
    });
    assert.equal(ovDaemonMode.gateway.runtimeMode, "daemon");
    assert.equal(ovDaemonMode.gateway.routingMode, "unified");
    assert.equal(ovDaemonMode.gateway.runtime.listening, false);

    const daemon = new LocalMcpGateway({
      home,
      runtimeKind: "daemon",
      loadCatalog: async () => ({}),
      saveCatalog: async () => {},
    });
    await daemon.reconcile({
      gatewayConfig: ovDaemonMode.gateway,
      servers: ovDaemonMode.servers,
      featureEnabled: true,
    });
    try {
      const liveRt = await controller.gatewayRuntime({ includeMemory: false });
      assert.equal(liveRt.listening, true);
      assert.equal(liveRt.activeRuntime, "daemon");
      assert.equal(liveRt.hostedCount, 1);

      const syncUnified = await controller.applySync({ targetIds: ["antigravity", "codex"] });
      assert.equal(syncUnified.errorCount, 0);
      assert.equal(syncUnified.updatedCount, 2);

      const agyUnified = JSON.parse(await readFile(agyConfigPath, "utf8"));
      assert.equal(agyUnified.mcpServers["figma-console"], undefined, "Raw stdio must be removed in unified gateway mode");
      assert.equal(
        agyUnified.mcpServers["mcp-sync-hub"].serverUrl,
        `http://127.0.0.1:${testPort}/mcp?target=antigravity`,
      );
      assert.equal(
        agyUnified.mcpServers["mcp-sync-hub"].headers.Authorization,
        `Bearer ${ovDaemonMode.gateway.token}`,
      );

      const codexUnified = await readFile(codexConfigPath, "utf8");
      assert.ok(!codexUnified.includes("[mcp_servers.figma-console]"));
      assert.ok(codexUnified.includes("[mcp_servers.mcp-sync-hub]"));
      assert.ok(codexUnified.includes(`http://127.0.0.1:${testPort}/mcp?target=codex`));

      // Import candidates must NEVER propose our own gateway endpoint
      const ovAfterSync = syncUnified.overview;
      assert.equal(
        ovAfterSync.importCandidates.some((c) => c.name === "mcp-sync-hub"),
        false,
      );
      assert.equal(ovAfterSync.servers[0].targetStatuses.antigravity, "synced");
      await controller.setServerTargets({ id: serverId, targets: ["codex"] });
      const reverted = await controller.revertSingleServer({ id: serverId });
      assert.equal(reverted.servers[0].targetStatuses.antigravity, "synced");
      const raw = await controller.readTargetRaw({ targetId: "antigravity" });
      await assert.rejects(controller.saveTargetRaw({
        targetId: "antigravity",
        rawText: JSON.stringify({ ...agyUnified, mcpServers: {} }),
        expectedRevision: raw.configRevision,
      }), { code: "CONFIG_PROTECTED" });
      await controller.saveServer({
        name: "unrelated-draft", enabled: true, targets: ["antigravity"],
        transport: { type: "stdio", command: process.execPath },
      });
      const single = await controller.applySingleServer({ id: serverId, targetIds: ["antigravity"] });
      assert.equal(single.updatedCount, 0);
      assert.equal(JSON.parse(await readFile(agyConfigPath, "utf8")).mcpServers["unrelated-draft"], undefined);
      const batch = await controller.batchApplyTargets({ ids: [serverId], targetIds: ["antigravity"], mode: "remove" });
      assert.equal(batch.errorCount, 0);
      const batchNative = JSON.parse(await readFile(agyConfigPath, "utf8")).mcpServers;
      assert.equal(batchNative["mcp-sync-hub"], undefined);
      assert.equal(batchNative["unrelated-draft"], undefined);
      const added = await controller.batchApplyTargets({ ids: [serverId], targetIds: ["antigravity"], mode: "add" });
      assert.equal(added.errorCount, 0);
      assert.equal(ovAfterSync.servers[0].targetStatuses.codex, "synced");

      // 4. Turn OFF Gateway Mode -> cleanly restores original stdio config!
      await controller.setGatewayConfig({ enabled: false });
      await controller.applySync({ targetIds: ["antigravity", "codex"] });
      const agyRestored = JSON.parse(await readFile(agyConfigPath, "utf8"));
      assert.equal(agyRestored.mcpServers["mcp-sync-hub"], undefined);
      assert.equal(agyRestored.mcpServers["figma-console"].command, process.execPath);
    } finally {
      await daemon.dispose();
    }
  } finally {
    controller.dispose();
    await new Promise((r) => setTimeout(r, 80));
    await rm(dir, { recursive: true, force: true });
  }
});

test("Gateway tab renders status, routing options, hosted stdio rows, and dispatches gateway/set-config", async (t) => {
  installFixtureDom(t);
  const calls = [];
  const overview = {
    features: { gatewayEnabled: true },
    summary: { pendingTargets: 1, pendingChanges: 2 },
    servers: [
      {
        id: "s1",
        name: "figma-console",
        enabled: true,
        isBuiltin: false,
        transport: { type: "stdio", command: "node", args: ["figma.js"] },
      },
    ],
    gateway: {
      enabled: true,
      featureEnabled: true,
      port: 18766,
      idleSleepSeconds: 900,
      routingMode: "per-server",
      endpointName: "mcp-sync-hub",
      token: "msh_1234567890abcdef",
      hostedServerIds: ["s1"],
      runtime: {
        listening: true,
        port: 18766,
        url: "http://127.0.0.1:18766/mcp",
        activeProcesses: 0,
        hostedCount: 1,
        upstreamsMemoryBytes: 0,
        upstreams: [
          {
            serverId: "s1",
            name: "figma-console",
            slug: "figma-console",
            status: "sleeping",
            memoryBytes: 0,
            cachedToolCount: 12,
            cachedTools: [
              { name: "figma_execute", description: "Run Figma plugin JS code" },
              { name: "figma_capture_screenshot", description: "Capture live node screenshot" },
            ],
            callCount: 3,
          },
        ],
      },
    },
  };
  const state = { overview, gatewayBusy: false, syncing: false };
  const renderTab = () => renderGatewayTab({
    state,
    t: createTranslator("zh-CN"),
    render: () => {},
    showToast: () => {},
    refreshOverview: async () => {},
    api: {
      backend: {
        invoke: async (method, params) => {
          calls.push({ method, params });
          return overview;
        },
      },
    },
  });
  const node = renderTab();
  const text = node.textContent;
  assert.ok(text.includes("127.0.0.1:18766"));
  assert.ok(text.includes("figma-console"));
  assert.ok(text.includes("12 个工具"));
  assert.equal(/zevan|风格/i.test(text), false, "Gateway UI must not contain third-party style labels");
  assert.equal(node.querySelector(".mh-gw-drawer"), null, "Config drawer must stay closed initially");
  assert.equal(node.querySelector(".mh-gw-token-box"), null, "Token controls live inside the config drawer");
  assert.equal(node.querySelector(".mh-gw-hero-title-row").textContent.includes("内置自动运行"), false,
    "Hero title row must not show redundant runtime mode badge");
  assert.ok(node.querySelector(".mh-gw-row-route").querySelector('[aria-label="复制服务地址 · figma-console"]'));
  const rowActionBtns = node.querySelector(".mh-gw-row-actions").querySelectorAll("button");
  assert.equal(rowActionBtns.length, 2, "Every row renders aligned [休眠, 探测] action buttons");
  assert.equal(rowActionBtns[0].textContent, "休眠");
  assert.equal(rowActionBtns[0].disabled, true, "Sleeping row keeps 休眠 disabled");
  assert.equal(rowActionBtns[1].textContent, "探测");
  assert.equal(rowActionBtns[1].disabled, false);
  assert.equal(node.querySelector(".mh-gw-tfoot"), null, "Redundant card table footer is removed");
  assert.ok(text.includes("内置自动 · 15 分钟休眠"));
  assert.equal(node.querySelector(".mh-gw-hero-desc").textContent, "为多个 AI 提供统一的 MCP 入口，共用本地服务进程，减少重复启动和工具调用的上下文占用");
  assert.doesNotMatch(node.querySelector(".mh-gw-hero-desc").textContent, /[。.]$/, "Hero description must not end with trailing period");
  assert.ok(text.includes("服务托管"));
  assert.ok(text.includes("全部休眠"));
  assert.ok(text.includes("运行配置"));

  // Status filter tabs narrow the table cleanly
  const filterTabs = node.querySelectorAll(".mh-gw-fp");
  assert.equal(filterTabs.length, 4);
  await filterTabs[1].fire("click"); // "运行中" (0)
  assert.ok(renderTab().querySelector(".mh-gw-empty-filter"));
  await filterTabs[0].fire("click"); // back to "全部"
  assert.equal(renderTab().querySelectorAll(".mh-gw-tr").length, 1);

  // Clicking "12 个工具" opens the cached tools inspection drawer with search & scrim close
  const toolsBtn = node.querySelector(".mh-gw-tools-btn");
  assert.ok(toolsBtn, "Hosted server with cached tools renders a clickable tool-count button");
  await toolsBtn.fire("click");
  const withToolsDrawer = renderTab();
  const toolsDrawer = withToolsDrawer.querySelector(".mh-gw-tools-drawer");
  assert.ok(toolsDrawer, "Clicking tool count opens cached tools drawer");
  assert.equal(toolsDrawer.querySelectorAll(".mh-gw-tool-card").length, 2);
  assert.ok(toolsDrawer.textContent.includes("figma_execute"));
  assert.ok(toolsDrawer.textContent.includes("figma_capture_screenshot"));
  const toolsSearch = toolsDrawer.querySelector(".mh-gw-tools-search-input");
  toolsSearch.value = "screenshot";
  await toolsSearch.fire("input");
  assert.equal(renderTab().querySelectorAll(".mh-gw-tool-card").length, 1);
  await withToolsDrawer.querySelector(".mh-gw-scrim").fire("click");
  assert.equal(renderTab().querySelector(".mh-gw-tools-drawer"), null);

  // Open right-side config drawer via "运行配置" button
  const openConfigBtn = node.querySelector(".mh-gw-open-config-btn");
  assert.ok(openConfigBtn);
  await openConfigBtn.fire("click");
  const withDrawer = renderTab();
  const drawer = withDrawer.querySelector(".mh-gw-drawer");
  assert.ok(drawer, "Clicking 运行配置 must open the right-side config drawer");
  const drawerText = drawer.textContent;
  assert.ok(drawerText.includes("内置自动启动"));
  assert.ok(drawerText.includes("独立命令行进程"));
  assert.ok(drawerText.includes("分服务"));
  assert.ok(drawerText.includes("统一入口"));
  assert.ok(drawerText.includes("Code Mode"));
  assert.ok(drawerText.includes("大结果自动压缩"));
  assert.ok(drawerText.includes("推荐"));
  assert.ok(drawerText.includes("取消"));
  assert.ok(drawerText.includes("保存"));
  assert.ok(drawer.querySelector(".mh-gw-token-box").querySelector('[aria-label="复制完整 Bearer 令牌"]'));

  // Changing runtime mode inside drawer only updates draft until 保存 is clicked
  const segButtons = drawer.querySelectorAll(".mh-gw-seg-item");
  await segButtons[1].fire("click"); // select 独立命令行进程
  assert.equal(calls.length, 0, "Selecting a mode in drawer must stay in draft until 保存");
  assert.ok(renderTab().querySelector(".mh-gw-daemon-box"), "Daemon CLI preview updates live in draft");

  // Rotate button inside drawer opens inline confirmation with 确认 without invoking backend yet
  const rotate = drawer.querySelector(".mh-gw-token-row").querySelector('[aria-expanded="false"]');
  assert.ok(rotate);
  await rotate.fire("click");
  const confirmBar = renderTab().querySelector(".mh-gw-token-confirm");
  assert.ok(confirmBar);
  assert.ok(confirmBar.textContent.includes("确认"));
  assert.equal(calls.length, 0, "opening confirmation must not rotate the token");

  // Clicking outside scrim discards draft and closes drawer
  const scrim = withDrawer.querySelector(".mh-gw-scrim");
  assert.ok(scrim);
  await scrim.fire("click");
  assert.equal(renderTab().querySelector(".mh-gw-drawer"), null, "Clicking scrim must close the config drawer");
  assert.equal(state.gatewayConfirmRotate, false);
  assert.equal(calls.length, 0, "Closing drawer without saving must not invoke backend");

  // Re-open, edit routing mode to unified, and click 保存 -> commits single batch patch & closes drawer
  await openConfigBtn.fire("click");
  const drawer2 = renderTab().querySelector(".mh-gw-drawer");
  const segButtons2 = drawer2.querySelectorAll(".mh-gw-seg-item");
  assert.equal(segButtons2[2]?.getAttribute("data-keep-focus"), "gateway-routing-code", "Code Mode must be the first routing option");
  assert.ok(segButtons2[2]?.querySelector(".mh-gw-rec-pill"), "Code Mode must carry the 推荐 badge");
  assert.equal(segButtons2[3]?.querySelector(".mh-gw-rec-pill"), null, "Per-server should no longer carry the 推荐 badge");
  await segButtons2[4].fire("click"); // select 统一入口
  const saveBtn = renderTab().querySelector(".mh-gw-save-config-btn");
  assert.ok(saveBtn);
  await saveBtn.fire("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls[0]?.method, "gateway/set-config");
  assert.equal(calls[0]?.params?.routingMode, "unified");
  assert.equal(calls[0]?.params?.applyImmediately, true);
  assert.equal(state.gatewayConfigOpen, false, "Saving drawer closes it cleanly");

  // Click master switch -> invokes gateway/set-config with enabled: false
  const toggleBtn = node.querySelector('[role="switch"]');
  assert.ok(toggleBtn);
  await toggleBtn.fire("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls[1]?.method, "gateway/set-config");
  assert.equal(calls[1]?.params?.enabled, false);
  assert.equal(calls[1]?.params?.applyImmediately, true);
  assert.equal(node.querySelector(".mh-gw-hero-title").textContent, "本地网关");
  assert.equal(node.querySelector(".mh-gw-list").querySelectorAll('input[type="checkbox"]').length, 0);
  overview.gateway.enabled = false;
  overview.gateway.hostedServerIds = ["s1", "another-previously-hosted-service"];
  const disabledNode = renderTab();
  assert.ok(disabledNode.textContent.includes("未托管"));
  assert.equal(disabledNode.querySelector(".mh-gw-tr").querySelector(".mh-gw-col-tools").textContent, "—",
    "Unhosted row must show — instead of 首次调用探测");
  assert.equal(disabledNode.textContent.includes("首次调用探测"), false);
  await disabledNode.querySelector(".mh-gw-service-toggle").fire("click");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls[2]?.params?.hostedServerIds, ["s1"]);
  assert.equal(calls[2]?.params?.enabled, true);
  assert.equal(calls[2]?.params?.applyImmediately, true);
});

test("Gateway immediate hosting applies and restores only related AI connections without a second Sync", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-instant-"));
  const home = path.join(dir, "home");
  const controller = createHubController({
    dataDir: path.join(dir, "data"), home,
    readSettings: async () => ({ enableLocalGateway: true, autoBackup: true }),
    detectInstallation: (target) => ({ installed: target.id === "antigravity" || target.id === "codex", source: "test" }),
  });
  const nativePath = path.join(home, ".gemini", "config", "mcp_config.json");
  const native = async () => JSON.parse(await readFile(nativePath, "utf8")).mcpServers;
  try {
    const original = await controller.saveServer({ name: "local-service", enabled: true,
      targets: ["antigravity", "codex"], transport: { type: "stdio", command: process.execPath } });
    const id = original.servers[0].id;
    await controller.applySync({});
    await controller.saveServer({ name: "unrelated-draft", enabled: true,
      targets: ["antigravity"], transport: { type: "stdio", command: process.execPath } });
    let next = await controller.setGatewayConfig({ enabled: true, port: await getFreePort(),
      hostedServerIds: [id], applyImmediately: true });
    assert.equal(next.gatewayApply.errorCount, 0);
    assert.ok((await native())["local-service"].serverUrl.includes("/mcp/local-service"));
    assert.equal((await native())["unrelated-draft"], undefined);
    next = await controller.setGatewayConfig({ hostedServerIds: [], applyImmediately: true });
    assert.equal(next.gatewayApply.errorCount, 0);
    assert.equal((await native())["local-service"].command, process.execPath);
    await controller.setGatewayConfig({ hostedServerIds: [id], routingMode: "unified", applyImmediately: true });
    assert.ok((await native())["mcp-sync-hub"]);
    assert.equal((await native())["local-service"], undefined);
    next = await controller.gatewayRotateToken({ applyImmediately: true });
    assert.equal(next.gatewayApply.errorCount, 0);
    assert.equal((await native())["mcp-sync-hub"].headers.Authorization, `Bearer ${next.gateway.token}`);
    next = await controller.setGatewayConfig({ enabled: false, applyImmediately: true });
    assert.equal(next.gatewayApply.errorCount, 0);
    assert.equal((await native())["mcp-sync-hub"], undefined);
    assert.equal((await native())["local-service"].command, process.execPath);
    assert.equal((await native())["unrelated-draft"], undefined);
    assert.ok((await controller.listBackups()).backups.length > 0);
    next = await controller.setGatewayConfig({ enabled: true, runtimeMode: "daemon", applyImmediately: true });
    assert.ok(next.gatewayApply.errorCount > 0, "offline daemon reports unapplied configs");
    assert.equal(next.gatewayApply.rolledBack, true, "failed migration restores the previous gateway configuration");
    assert.equal(next.gateway.enabled, false);
    assert.ok((await controller.buildOverview()).gateway.connectionErrors.length > 0, "failed updates remain visible after reload");
    assert.equal((await native())["local-service"].command, process.execPath);
    next = await controller.setGatewayConfig({ enabled: true, runtimeMode: "builtin", applyImmediately: true });
    assert.equal(next.gatewayApply.errorCount, 0);
    assert.ok((await native())["mcp-sync-hub"]);
    assert.equal(next.gateway.connectionErrors.length, 0);
    next = await controller.setGatewayConfig({ hostedServerIds: [], applyImmediately: true });
    assert.equal(next.gatewayApply.errorCount, 0);
    assert.deepEqual(next.gateway.hostedServerIds, []);
    assert.equal((await native())["mcp-sync-hub"], undefined);
    assert.equal((await native())["local-service"].command, process.execPath);
  } finally {
    controller.dispose();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveDaemonScriptPath auto-detects absolute script path and supports custom file or repo directory override", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-script-"));
  const repoDir = path.join(dir, "my-codexhost-mcp-hub");
  const scriptFile = path.join(repoDir, "scripts", "gateway-daemon.mjs");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(scriptFile), { recursive: true });
  await writeFile(scriptFile, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n", "utf8");

  try {
    // 1. Auto-detection resolves existing checkout script to an absolute path
    const autoRes = await resolveDaemonScriptPath({ dataDir: dir, home: dir });
    assert.equal(autoRes.exists, true);
    assert.equal(autoRes.source, "auto");
    assert.equal(path.isAbsolute(autoRes.path), true);

    // 2. Custom override pointing to repo root resolves to `<repo>/scripts/gateway-daemon.mjs`
    const customDirRes = await resolveDaemonScriptPath({ customPath: repoDir, dataDir: dir, home: dir });
    assert.equal(customDirRes.exists, true);
    assert.equal(customDirRes.source, "custom");
    assert.ok(customDirRes.path.toLowerCase().endsWith(path.join("scripts", "gateway-daemon.mjs").toLowerCase()));

    // 3. Missing custom path reports exists: false cleanly without throwing
    const missingPath = path.join(dir, "nope", "gateway-daemon.mjs");
    const missingRes = await resolveDaemonScriptPath({ customPath: missingPath, dataDir: dir, home: dir });
    assert.equal(missingRes.exists, false);
    assert.equal(missingRes.source, "custom");

    // 4. Verify actual shell argv, not a double-quote style assumption. Windows CI
    // uses RUNNER~1 short paths; quoting those as literals with single quotes is valid.
    for (const dataDir of [dir, path.join(dir, "RUNNER~1"), path.join(dir, "with spaces"), path.join(dir, "literal $value 'quoted'")]) {
      const cmd = buildDaemonLaunchCommand(customDirRes.path, dataDir);
      const child = spawn(process.platform === "win32" ? "powershell.exe" : "/bin/sh",
        process.platform === "win32" ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd] : ["-c", cmd],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      const [code] = await once(child, "close");
      assert.equal(code, 0, stderr);
      assert.deepEqual(JSON.parse(stdout), ["--data-dir", dataDir]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Servers and AI Targets tabs display linked Gateway badges, transport, and live status", async (t) => {
  installFixtureDom(t);
  const overview = {
    features: { gatewayEnabled: true, oauthEnabled: false },
    summary: { newImportableCount: 0 },
    servers: [
      {
        id: "s1",
        name: "figma-console",
        enabled: true,
        isBuiltin: false,
        isGatewayHosted: true,
        gatewaySlug: "figma-console",
        targets: ["antigravity"],
        targetStatuses: { antigravity: "synced" },
        transport: { type: "stdio", command: "node", args: ["figma.js"] },
      },
    ],
    targets: [
      {
        id: "antigravity",
        name: "Antigravity",
        shortName: "Antigravity",
        enabled: true,
        detected: true,
        installed: true,
        format: "antigravity-json",
        configPath: "C:\\Users\\demo\\.gemini\\config\\mcp_config.json",
        nativeCount: 1,
        nativeServers: [
          {
            name: "mcp-sync-hub",
            enabled: true,
            isHubGateway: true,
            transport: { type: "http", url: "http://127.0.0.1:18766/mcp?target=antigravity" },
          },
        ],
      },
    ],
    gateway: {
      enabled: true,
      port: 18766,
      routingMode: "per-server",
      runtime: {
        listening: true,
        port: 18766,
        upstreams: [{ serverId: "s1", slug: "figma-console", status: "sleeping", cachedToolCount: 30 }],
      },
    },
  };
  const state = {
    overview,
    tab: "servers",
    selectedTargetId: "antigravity",
    selectedServerIds: new Set(),
    expandedGroups: new Set(),
    probingIds: new Set(),
    applyingServerIds: new Set(),
    probes: {},
    oauthPendingById: {},
    search: "",
    transportFilter: "all",
    statusFilter: "all",
  };
  const tr = createTranslator("zh-CN");
  const serversNode = renderServersTab({
    state,
    t: tr,
    render: () => {},
    showToast: () => {},
    managedTargets: () => overview.targets,
    api: { backend: { invoke: async () => overview } },
  });
  const srvText = serversNode.textContent;
  assert.ok(srvText.includes("网关 (HTTP)"));
  assert.ok(srvText.includes("已就绪"));
  assert.equal(serversNode.querySelector(".mh-gw-link-tag"), null);

  const targetsNode = renderTargetsTab({
    state,
    t: tr,
    render: () => {},
    showToast: () => {},
    sortedTargets: () => overview.targets,
    api: { backend: { invoke: async () => overview } },
  });
  const tgtText = targetsNode.textContent;
  assert.ok(tgtText.includes("figma-console"));
  assert.ok(tgtText.includes("网关"));
  assert.equal(tgtText.includes("原生非托管"), false, "Gateway loopback entry must not show as unmanaged");
});

test("LocalMcpGateway hosts Streamable HTTP and Legacy SSE servers with live OAuth header forwarding and 0 child processes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-remote-"));
  const store = new HubStore(dir);
  let httpSessionId = "sess-1";
  let lastHttpAuth = "";
  let httpInitCount = 0;

  let badRequests = 0;
  // Mock Streamable HTTP MCP server with session tracking + 404 session recovery
  const httpUpstream = http.createServer(async (req, res) => {
    lastHttpAuth = String(req.headers.authorization || "");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      httpInitCount++;
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": httpSessionId });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-http", version: "1.0" } },
      }));
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.params?.arguments?.q === "invalid") {
      badRequests++;
      res.writeHead(400).end();
      return;
    }
    if (req.headers["mcp-session-id"] !== httpSessionId) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Session expired" }));
      return;
    }
    if (body.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { tools: [{ name: "search_docs", description: "Search remote docs" }] },
      }));
      return;
    }
    if (body.method === "tools/call") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: JSON.stringify({ query: body.params?.arguments?.q, auth: lastHttpAuth }) }] },
      }));
      return;
    }
    res.writeHead(400);
    res.end();
  });

  // Mock Legacy SSE MCP server
  const sseClients = new Set();
  const sseUpstream = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write("event: endpoint\ndata: /messages\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (req.method === "POST" && u.pathname === "/messages") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(202);
      res.end();
      if (body.method === "notifications/initialized") return;
      let result = {};
      if (body.method === "initialize") {
        result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-sse", version: "1.0" } };
      } else if (body.method === "tools/list") {
        result = { tools: [{ name: "ping_sse", description: "Ping legacy SSE server" }] };
      } else if (body.method === "tools/call") {
        result = { content: [{ type: "text", text: `sse-pong:${body.params?.arguments?.msg || ""}` }] };
      }
      const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`;
      for (const client of sseClients) client.write(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const httpPort = await listenOnGatewayPort(httpUpstream);
  const ssePort = await listenOnGatewayPort(sseUpstream);
  const gwPort = await getFreePort();
  const token = generateGatewayToken();
  let liveOAuthToken = "fresh-oauth-token-1";

  const gateway = new LocalMcpGateway({
    loadCatalog: () => store.loadGatewayCatalog(),
    saveCatalog: (c) => store.saveGatewayCatalog(c),
    resolveAuthHeaders: async (srv) => srv.id === "srv-http" ? { Authorization: `Bearer ${liveOAuthToken}` } : null,
  });

  try {
    const servers = [
      {
        id: "srv-http",
        name: "docs-http",
        enabled: true,
        oauthHeaderManaged: true,
        targets: ["antigravity"],
        transport: { type: "http", url: `http://127.0.0.1:${httpPort}/mcp`, headers: { Authorization: "Bearer stale-token" } },
      },
      {
        id: "srv-sse",
        name: "legacy-sse",
        enabled: true,
        targets: ["antigravity"],
        transport: { type: "sse", url: `http://127.0.0.1:${ssePort}/sse` },
      },
    ];
    await gateway.reconcile({
      gatewayConfig: { enabled: true, port: gwPort, token, routingMode: "per-server", hostedServerIds: ["srv-http", "srv-sse"] },
      servers,
      featureEnabled: true,
    });

    const snap = await gateway.getRuntimeSnapshot({ includeMemory: false });
    assert.equal(snap.listening, true);
    assert.equal(snap.activeProcesses, 0, "Remote HTTP/SSE proxies spawn zero local child processes");
    assert.equal(snap.hostedStdioCount, 0);
    assert.equal(snap.hostedRemoteCount, 2);
    assert.equal(snap.upstreams.every((u) => u.isRemote && u.status === "ready"), true);

    const postGw = async (route, body) => {
      const resp = await fetch(`http://127.0.0.1:${gwPort}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      return { status: resp.status, json: await resp.json() };
    };

    const denied = await postGw("/mcp/docs-http?target=unassigned", {
      jsonrpc: "2.0", id: 90, method: "tools/list", params: {},
    });
    assert.equal(denied.json.error.code, -32004);

    // Streamable HTTP upstream: live OAuth header overrides stale transport header
    const httpTools = await postGw("/mcp/docs-http", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal(httpTools.json.result.tools[0].name, "search_docs");
    const httpCall = await postGw("/mcp/docs-http", {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_docs", arguments: { q: "mcp" } },
    });
    const parsedHttp = JSON.parse(httpCall.json.result.content[0].text);
    assert.equal(parsedHttp.query, "mcp");
    assert.equal(parsedHttp.auth, "Bearer fresh-oauth-token-1");

    await postGw("/mcp/docs-http", {
      jsonrpc: "2.0", id: 91, method: "tools/call", params: { name: "search_docs", arguments: { q: "invalid" } },
    });
    assert.equal(badRequests, 1, "Never replay a rejected tool call on generic HTTP 400");

    // Simulate upstream session expiry + OAuth token rotation -> auto-recovers cleanly
    httpSessionId = "sess-2";
    liveOAuthToken = "fresh-oauth-token-2";
    const httpCall2 = await postGw("/mcp/docs-http", {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_docs", arguments: { q: "recovered" } },
    });
    const parsedHttp2 = JSON.parse(httpCall2.json.result.content[0].text);
    assert.equal(parsedHttp2.query, "recovered");
    assert.equal(parsedHttp2.auth, "Bearer fresh-oauth-token-2");
    assert.ok(httpInitCount >= 2, "404 session expiry triggers transparent re-initialize");

    // Legacy SSE upstream: tools/list + tools/call
    const sseTools = await postGw("/mcp/legacy-sse", { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
    assert.equal(sseTools.json.result.tools[0].name, "ping_sse");
    const sseCall = await postGw("/mcp/legacy-sse", {
      jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ping_sse", arguments: { msg: "hello" } },
    });
    assert.equal(sseCall.json.result.content[0].text, "sse-pong:hello");
  } finally {
    await gateway.dispose();
    for (const c of sseClients) c.end();
    await new Promise((r) => httpUpstream.close(r));
    await new Promise((r) => sseUpstream.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test("Smart output compression trims oversized JSON and text while keeping valid JSON and tracking saved chars", async () => {
  // 1. Unit test structural JSON compression
  const bigObj = {
    meta: { source: "figma", page: "Home" },
    items: Array.from({ length: 400 }, (_, i) => ({
      id: `node-${i}`,
      title: `Component item number ${i}`,
      blob: "x".repeat(200),
    })),
  };
  const rawJson = JSON.stringify(bigObj);
  assert.ok(rawJson.length > 80_000);
  const compJson = compressTextPayload(rawJson, 4000);
  assert.equal(compJson.compressed, true);
  assert.ok(compJson.text.length <= 4000, `Expected <= 4000 chars, got ${compJson.text.length}`);
  assert.ok(compJson.savedChars > 70_000);
  const reparsed = JSON.parse(compJson.text);
  assert.equal(reparsed.meta.source, "figma");
  assert.ok(Array.isArray(reparsed.items));

  // 2. Unit test plain text head+tail truncation
  const rawText = `START_MARKER\n${"line data\n".repeat(2000)}END_MARKER`;
  const compText = compressTextPayload(rawText, 2000);
  assert.equal(compText.compressed, true);
  assert.ok(compText.text.length <= 2000);
  assert.ok(compText.text.includes("START_MARKER"));
  assert.ok(compText.text.includes("END_MARKER"));

  // 3. Tool call result wrapper
  const wrapped = compressToolCallResult({ content: [{ type: "text", text: rawJson }] }, 4000);
  assert.equal(wrapped.compressed, true);
  assert.ok(wrapped.savedChars > 70_000);
  assert.ok(JSON.parse(wrapped.result.content[0].text).meta.source === "figma");

  // 4. Disabled (maxChars = 0) returns untouched
  const untouched = compressToolCallResult({ content: [{ type: "text", text: rawJson }] }, 0);
  assert.equal(untouched.compressed, false);
  assert.equal(untouched.savedChars, 0);
  assert.equal(untouched.result.content[0].text.length, rawJson.length);

  // 5. Spill-to-file saves full uncompressed pretty JSON + returns path in trailing block while keeping block 0 valid JSON
  const spillDir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-spill-"));
  try {
    const spilled = await compressToolCallResultWithSpill(
      { content: [{ type: "text", text: rawJson }] },
      4000,
      { overflowDir: spillDir, serverSlug: "figma-console", toolName: "get_tree", maxFiles: 3 },
    );
    assert.equal(spilled.compressed, true);
    assert.ok(spilled.overflowPath && spilled.overflowPath.endsWith(".json"));
    assert.equal(spilled.result.content.length, 2);
    assert.equal(JSON.parse(spilled.result.content[0].text).meta.source, "figma", "Primary block remains valid JSON");
    assert.ok(spilled.result.content[1].text.includes(spilled.overflowPath), "Trailing notice includes saved file path");

    // Full middle item omitted from compressed preview is completely intact in the spilled file
    const savedOnDisk = JSON.parse(await readFile(spilled.overflowPath, "utf8"));
    assert.equal(savedOnDisk.items.length, 400);
    assert.equal(savedOnDisk.items[200].id, "node-200");

    // Plain-text spill saves .txt file and auto-prunes to maxFiles
    const { readdir } = await import("node:fs/promises");
    for (let i = 0; i < 4; i++) {
      await compressToolCallResultWithSpill(
        { content: [{ type: "text", text: `LOG-${i}\n${"entry\n".repeat(1200)}END-${i}` }] },
        1500,
        { overflowDir: spillDir, serverSlug: "dbx", toolName: "logs", maxFiles: 3 },
      );
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 40));
    const remaining = (await readdir(spillDir)).filter((f) => f.startsWith("msh-") && f !== "msh-index.json");
    assert.equal(remaining.length, 3, "Retention budget counts result files only");
    const index = JSON.parse(await readFile(path.join(spillDir, "msh-index.json"), "utf8"));
    assert.deepEqual(Object.keys(index).sort(), remaining.sort(), "Every retained result stays indexed");
  } finally {
    await rm(spillDir, { recursive: true, force: true });
  }
});

test("Code Mode (/mcp/code) orchestrates stdio + HTTP MCPs in isolated sandbox, enforces target scope and timeouts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-code-"));
  const store = new HubStore(dir);
  const stdioScript = path.join(dir, "mock-stdio.mjs");
  await writeFile(
    stdioScript,
    [
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "local-math", version: "1.0" } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "get_records", description: "Return a huge list of records" }] } }) + "\\n");',
      '  } else if (msg.method === "tools/call") {',
      '    const rows = Array.from({ length: 200 }, (_, i) => ({ id: i, active: i % 50 === 0, payload: "z".repeat(150) }));',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ rows }) }] } }) + "\\n");',
      '  }',
      '});',
    ].join("\n"),
    "utf8",
  );

  const httpUpstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "remote-fmt", version: "1.0" } } }));
      return;
    }
    if (body.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (body.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "format_summary", description: "Format filtered summary" }] } }));
      return;
    }
    if (body.method === "tools/call") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: `SUMMARY(${body.params?.arguments?.count}): ${body.params?.arguments?.ids?.join(",")}` }] },
      }));
      return;
    }
    res.writeHead(400);
    res.end();
  });

  const httpPort = await listenOnGatewayPort(httpUpstream);
  const gwPort = await getFreePort();
  const token = generateGatewayToken();
  const gateway = new LocalMcpGateway({
    overflowDir: path.join(dir, "gateway-overflow"),
    loadCatalog: () => store.loadGatewayCatalog(),
    saveCatalog: (c) => store.saveGatewayCatalog(c),
  });

  const servers = [
    {
      id: "s-stdio",
      name: "local-data",
      enabled: true,
      targets: ["antigravity", "codex"],
      transport: { type: "stdio", command: process.execPath, args: [stdioScript] },
    },
    {
      id: "s-http",
      name: "remote-fmt",
      enabled: true,
      targets: ["antigravity"],
      transport: { type: "http", url: `http://127.0.0.1:${httpPort}/mcp` },
    },
  ];

  const postCode = async (qs, body) => {
    const resp = await fetch(`http://127.0.0.1:${gwPort}/mcp/code${qs}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const text = await resp.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: resp.status, json, text };
  };

  try {
    // 1. Disabled by default in per-server mode without codeModeCoexist
    await gateway.reconcile({
      gatewayConfig: { enabled: true, port: gwPort, token, routingMode: "per-server", codeModeCoexist: false, hostedServerIds: ["s-stdio", "s-http"] },
      servers,
      featureEnabled: true,
    });
    const offRes = await postCode("", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal(offRes.status, 404, "/mcp/code must return 404 when Code Mode is disabled");

    // 2a. Enable Code Mode WITHOUT output compression -> ONLY the 2 Code Mode meta-tools (zero overflow overhead)
    await gateway.reconcile({
      gatewayConfig: {
        enabled: true,
        port: gwPort,
        token,
        routingMode: "code",
        codeModeTimeoutSec: 5,
        outputMaxChars: 0,
        hostedServerIds: ["s-stdio", "s-http"],
      },
      servers,
      featureEnabled: true,
    });
    const listNoComp = await postCode("?target=antigravity", { jsonrpc: "2.0", id: 20, method: "tools/list", params: {} });
    assert.deepEqual(listNoComp.json.result.tools.map((t) => t.name), ["code_search_tools", "code_execute"]);

    // 2b. Enable outputMaxChars compression -> hub_read_overflow is also exposed alongside Code Mode meta-tools
    await gateway.reconcile({
      gatewayConfig: {
        enabled: true,
        port: gwPort,
        token,
        routingMode: "code",
        codeModeTimeoutSec: 5,
        outputMaxChars: 4000,
        hostedServerIds: ["s-stdio", "s-http"],
      },
      servers,
      featureEnabled: true,
    });

    const listRes = await postCode("?target=antigravity", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assert.equal(listRes.status, 200);
    assert.deepEqual(listRes.json.result.tools.map((t) => t.name), ["code_search_tools", "code_execute", "hub_read_overflow"]);

    // code_search_tools respects ?target= scope (codex only sees local-data, antigravity sees both)
    const codexSearch = await postCode("?target=codex", {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "code_search_tools", arguments: {} },
    });
    const codexCatalog = JSON.parse(codexSearch.json.result.content[0].text);
    assert.deepEqual(codexCatalog.servers.map((s) => s.slug), ["local-data"]);

    const agySearch = await postCode("?target=antigravity", {
      jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "code_search_tools", arguments: {} },
    });
    const agyCatalog = JSON.parse(agySearch.json.result.content[0].text);
    assert.deepEqual(agyCatalog.servers.map((s) => s.slug).sort(), ["local-data", "remote-fmt"]);

    // code_execute chains stdio + HTTP MCPs and filters a 35KB payload locally before returning tiny result
    const execRes = await postCode("?target=antigravity", {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "code_execute",
        arguments: {
          code: `
            const sandboxCheck = {
              hasProcess: typeof process !== "undefined",
              hasRequire: typeof require !== "undefined",
              hasFetch: typeof fetch !== "undefined",
            };
            const raw = await mcp["local-data"].get_records({});
            const activeIds = raw.json.rows.filter(r => r.active).map(r => r.id);
            const formatted = await mcp["remote-fmt"].format_summary({ count: activeIds.length, ids: activeIds });
            return { sandboxCheck, summary: formatted.text };
          `,
        },
      },
    });
    assert.equal(Boolean(execRes.json.result.isError), false);
    const out = JSON.parse(execRes.json.result.content[0].text);
    assert.deepEqual(out.sandboxCheck, { hasProcess: false, hasRequire: false, hasFetch: false });
    assert.equal(out.summary, "SUMMARY(4): 0,50,100,150");

    // Direct /mcp/local-data call with outputMaxChars=4000 triggers compression & tracks savedCharsTotal
    const directRes = await fetch(`http://127.0.0.1:${gwPort}/mcp/local-data`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_records", arguments: {} } }),
    });
    const directJson = await directRes.json();
    assert.ok(directJson.result.content[0].text.length <= 4000);
    assert.equal(directJson.result.content.length, 2, "Spilled response includes trailing dual-path notice block");
    const noticeText = directJson.result.content[1].text;
    assert.ok(noticeText.includes("hub_read_overflow"), "Notice recommends hub_read_overflow");
    assert.ok(noticeText.includes("gateway-overflow"), "Notice points to gateway-overflow file");
    const idMatch = noticeText.match(/id:\s*"([^"]+)"/);
    const pathMatch = noticeText.match(/read the local file directly:\s*([^\n]+)/);
    assert.ok(idMatch?.[1], "Overflow ID is parseable from notice");
    assert.ok(pathMatch?.[1], "Saved overflow path is parseable from notice");
    const overflowId = idMatch[1];
    const fullSpilled = JSON.parse(await readFile(pathMatch[1].trim(), "utf8"));
    assert.equal(fullSpilled.rows.length, 200, "Spilled overflow file preserves all 200 original rows");

    // Per-server endpoint exposes hub_read_overflow and supports search + pagination + rejects path traversal
    const perServerToolsRes = await fetch(`http://127.0.0.1:${gwPort}/mcp/local-data`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 60, method: "tools/list", params: {} }),
    });
    const perServerToolNames = (await perServerToolsRes.json()).result.tools.map((t) => t.name);
    assert.ok(perServerToolNames.includes("hub_read_overflow"));

    const readOverflow = async (args) => {
      const r = await fetch(`http://127.0.0.1:${gwPort}/mcp/local-data`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 61, method: "tools/call", params: { name: "hub_read_overflow", arguments: args } }),
      });
      return (await r.json()).result;
    };

    const searchOverflow = await readOverflow({ id: overflowId, query: '"id": 100' });
    assert.equal(Boolean(searchOverflow.isError), false);
    const searchData = JSON.parse(searchOverflow.content[0].text);
    assert.ok(searchData.matchedLines >= 1);
    assert.ok(searchData.matches[0].text.includes('"id": 100'), "hub_read_overflow finds omitted middle row 100");

    const pageOverflow = await readOverflow({ id: overflowId, offset: 0, limit: 1000 });
    const pageData = JSON.parse(pageOverflow.content[0].text);
    assert.equal(pageData.returnedChars, 1000);
    assert.equal(pageData.hasMore, true);
    assert.equal(pageData.nextOffset, 1000);

    const traversal = await readOverflow({ id: "../hub-state.json" });
    assert.equal(traversal.isError, true, "Path traversal IDs must be rejected");
    const snap = await gateway.getRuntimeSnapshot({ includeMemory: false });
    assert.ok(snap.savedCharsTotal > 25_000, `Expected savedCharsTotal > 25000, got ${snap.savedCharsTotal}`);
    assert.ok(snap.compressedCallCount >= 1);
    assert.ok(snap.codeExecutionsCount >= 1);

    // Timeout enforcement kills infinite loop cleanly
    const timeoutRes = await postCode("?target=antigravity", {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "code_execute",
        arguments: { code: "while (true) {}", timeoutMs: 1200 },
      },
    });
    assert.equal(timeoutRes.json.result.isError, true);
    assert.match(timeoutRes.json.result.content[0].text, /timed out/i);
  } finally {
    await gateway.dispose();
    await new Promise((r) => httpUpstream.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test("Hub controller syncs all-protocol hosting, Code Mode, and Code Mode coexist cleanly and restores on disable", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-code-sync-"));
  const home = path.join(dir, "home");
  const controller = createHubController({
    dataDir: path.join(dir, "data"),
    home,
    readSettings: async () => ({ enableLocalGateway: true, autoBackup: true }),
    detectInstallation: (target) => ({ installed: target.id === "antigravity", source: "test" }),
  });
  const nativePath = path.join(home, ".gemini", "config", "mcp_config.json");
  const native = async () => JSON.parse(await readFile(nativePath, "utf8")).mcpServers;
  try {
    const s1 = await controller.saveServer({
      name: "local-tool",
      enabled: true,
      targets: ["antigravity"],
      transport: { type: "stdio", command: process.execPath, args: ["-v"] },
    });
    const stdioId = s1.servers.find((s) => s.name === "local-tool").id;
    const s2 = await controller.saveServer({
      name: "remote-api",
      enabled: true,
      targets: ["antigravity"],
      transport: { type: "http", url: "https://mcp.example.com/v1" },
    });
    const httpId = s2.servers.find((s) => s.name === "remote-api").id;
    await controller.applySync({});
    assert.equal((await native())["local-tool"].command, process.execPath);
    assert.equal((await native())["remote-api"].serverUrl, "https://mcp.example.com/v1");

    // 1. Per-server + Code Mode coexist hosting BOTH stdio and HTTP
    const gwPort = await getFreePort();
    let res = await controller.setGatewayConfig({
      enabled: true,
      port: gwPort,
      routingMode: "per-server",
      codeModeCoexist: true,
      outputMaxChars: 16000,
      hostedServerIds: [stdioId, httpId],
      applyImmediately: true,
    });
    assert.equal(res.gatewayApply.errorCount, 0);
    let cfg = await native();
    assert.ok(cfg["local-tool"].serverUrl.includes("/mcp/local-tool"));
    assert.ok(cfg["remote-api"].serverUrl.includes("/mcp/remote-api"));
    assert.ok(cfg["mcp-code"].serverUrl.includes("/mcp/code?target=antigravity"));

    // 2. Switch to pure Code Mode -> collapses both stdio & HTTP into mcp-code
    res = await controller.setGatewayConfig({ routingMode: "code", applyImmediately: true });
    assert.equal(res.gatewayApply.errorCount, 0);
    cfg = await native();
    assert.equal(cfg["local-tool"], undefined);
    assert.equal(cfg["remote-api"], undefined);
    assert.ok(cfg["mcp-code"].serverUrl.includes("/mcp/code?target=antigravity"));

    // 3. Disable gateway -> restores direct stdio & direct HTTP and removes mcp-code
    res = await controller.setGatewayConfig({ enabled: false, applyImmediately: true });
    assert.equal(res.gatewayApply.errorCount, 0);
    cfg = await native();
    assert.equal(cfg["mcp-code"], undefined);
    assert.equal(cfg["local-tool"].command, process.execPath);
    assert.equal(cfg["remote-api"].serverUrl, "https://mcp.example.com/v1");
  } finally {
    controller.dispose();
    await new Promise((r) => setTimeout(r, 100));
    await rm(dir, { recursive: true, force: true });
  }
});

test("Gateway tab renders HTTP/SSE remote proxy rows, Code Mode coexist toggle, and output compression controls", async (t) => {
  installFixtureDom(t);
  const calls = [];
  const overview = {
    features: { gatewayEnabled: true },
    dataDir: "C:\\Users\\demo\\.codexhost\\host-extension-data\\mcp-sync-hub",
    servers: [
      {
        id: "s-stdio",
        name: "local-mcp",
        enabled: true,
        isBuiltin: false,
        isGatewayHosted: true,
        gatewaySlug: "local-mcp",
        transport: { type: "stdio", command: "node", args: ["a.js"] },
      },
      {
        id: "s-http",
        name: "notion-remote",
        enabled: true,
        isBuiltin: false,
        isGatewayHosted: true,
        gatewaySlug: "notion-remote",
        transport: { type: "http", url: "https://mcp.notion.com/mcp" },
      },
    ],
    diffs: [],
    gateway: {
      enabled: true,
      featureEnabled: true,
      runtimeMode: "builtin",
      port: 18766,
      idleSleepSeconds: 900,
      routingMode: "per-server",
      codeModeCoexist: false,
      codeModeTimeoutSec: 30,
      outputMaxChars: 0,
      endpointName: "mcp-sync-hub",
      codeModeEndpointName: "mcp-code",
      token: "msh_testtoken_1234567890",
      hostedServerIds: ["s-stdio", "s-http"],
      runtime: {
        listening: true,
        activeRuntime: "builtin",
        port: 18766,
        url: "http://127.0.0.1:18766/mcp",
        codeUrl: "http://127.0.0.1:18766/mcp/code",
        codeModeActive: false,
        activeProcesses: 0,
        hostedCount: 2,
        hostedStdioCount: 1,
        hostedRemoteCount: 1,
        savedCharsTotal: 24000,
        compressedCallCount: 2,
        codeExecutionsCount: 0,
        upstreamsMemoryBytes: 0,
        upstreams: [
          { serverId: "s-stdio", slug: "local-mcp", transportType: "stdio", isRemote: false, status: "sleeping", cachedToolCount: 3, cachedTools: [] },
          { serverId: "s-http", slug: "notion-remote", transportType: "http", isRemote: true, status: "ready", cachedToolCount: 8, cachedTools: [{ name: "search", description: "Search pages" }] },
        ],
      },
    },
  };
  const state = { overview, gatewayBusy: false, gatewayBusyIds: new Set(), gatewayConfigOpen: false };
  const tr = createTranslator("zh-CN");
  const renderTab = () => renderGatewayTab({
    state,
    t: tr,
    render: () => {},
    showToast: () => {},
    api: {
      backend: {
        invoke: async (method, params) => {
          calls.push({ method, params });
          return overview;
        },
      },
    },
  });

  const node = renderTab();
  const text = node.textContent;
  assert.ok(text.includes("notion-remote"), "HTTP MCP server is listed in Gateway Services table");
  assert.ok(text.includes("HTTP"), "Protocol tag renders for HTTP server");
  assert.ok(text.includes("已就绪"), "Hosted HTTP server and sleeping stdio show 已就绪");
  assert.equal(node.querySelector('[data-keep-focus="gateway-filter-running"]').textContent, "运行中0", "No active stdio process means 运行中 0");
  assert.equal(node.querySelector('[data-keep-focus="gateway-filter-ready"]').textContent, "已就绪2", "Sleeping stdio and ready HTTP both count under 已就绪");
  assert.ok(text.includes("当前模式与入口"), "Mode & Endpoint metric renders");
  assert.ok(text.includes("节省 Token"), "Saved Tokens metric renders");
  assert.ok(text.includes("复用与调用"), "AI Reuse & Calls metric renders");
  assert.ok(text.includes("进程与策略"), "Processes & Policy metric renders");
  assert.ok(text.includes("已压缩节省 ~24K 字符（~6K tokens）"), "Saved chars telemetry displays when > 0");
  const runtime = overview.gateway.runtime;
  Object.assign(runtime, { upstreamCharsTotal: 8000, codeSavedCharsTotal: 6000 });
  const splitText = renderTab().textContent;
  assert.ok(splitText.includes("~8Ktokens"), "Total saved tokens sums Code Mode filter + compression");
  assert.ok(splitText.includes("过滤 ~2K · 压缩 ~6K"), "Saved metric splits Code filter and compression tokens");
  runtime.listening = false;
  assert.ok(renderTab().textContent.includes("~8Ktokens"), "Offline gateway preserves persisted saved token telemetry");
  Object.assign(runtime, { listening: true, upstreamCharsTotal: 0, codeSavedCharsTotal: 0 });
  assert.equal(node.querySelectorAll(".mh-gw-tr").length, 2);

  // Remote row disables 休眠 and enables 探测 (keeps 2-button action column aligned)
  const remoteRowBtns = node.querySelectorAll(".mh-gw-tr")[1].querySelector(".mh-gw-row-actions").querySelectorAll("button");
  assert.equal(remoteRowBtns[0].disabled, true, "Remote proxy keeps 休眠 disabled");
  assert.equal(remoteRowBtns[1].disabled, false, "Remote proxy keeps 探测 enabled");

  // Protocol filter & search input narrow the gateway service list cleanly
  const protoTrigger = node.querySelector('[data-keep-focus="gateway-protocol-filter"]');
  assert.ok(protoTrigger, "Protocol filter dropdown renders in gateway toolbar");
  await protoTrigger.fire("click");
  await renderTab().querySelector(".mh-gw-proto-filter").querySelector(".mh-dd-menu").querySelector('[data-value="http"]').fire("click");
  assert.equal(renderTab().querySelectorAll(".mh-gw-tr").length, 1);
  assert.ok(renderTab().textContent.includes("notion-remote"));
  await renderTab().querySelector('[data-keep-focus="gateway-protocol-filter"]').fire("click");
  await renderTab().querySelector(".mh-gw-proto-filter").querySelector(".mh-dd-menu").querySelector('[data-value="all"]').fire("click");
  const searchInput = renderTab().querySelector('[data-keep-focus="gateway-search"]');
  assert.ok(searchInput, "Search input renders in gateway toolbar");
  searchInput.value = "local";
  await searchInput.fire("input");
  assert.equal(renderTab().querySelectorAll(".mh-gw-tr").length, 1);
  assert.ok(renderTab().textContent.includes("local-mcp"));
  searchInput.value = "";
  await searchInput.fire("input");
  assert.equal(renderTab().querySelectorAll(".mh-gw-tr").length, 2);

  // Open config drawer -> switch to 统一入口 -> verify 懒加载 toggle defaults OFF -> enable it & Code Mode coexist -> save
  await node.querySelector(".mh-gw-open-config-btn").fire("click");
  const drawer = renderTab().querySelector(".mh-gw-drawer");
  assert.ok(drawer);
  const helpTips = drawer.querySelectorAll(".mh-gw-help-tip");
  assert.equal(helpTips.length, 3, "Config drawer renders help tooltips for per-server Code Mode, Code coexist, and Output compression");
  assert.ok(helpTips[0].textContent.includes("code_execute"));
  assert.ok(helpTips[1].textContent.includes("mcp-code"));
  assert.ok(helpTips[2].textContent.includes("落盘"));
  assert.equal(drawer.querySelector('[data-keep-focus="gateway-unified-lazy"]'), null,
    "Unified lazy-load toggle only shows when 统一入口 is selected");
  await drawer.querySelector('[data-keep-focus="gateway-routing-unified"]').fire("click");
  const unifiedDrawer = renderTab().querySelector(".mh-gw-drawer");
  const lazyToggle = unifiedDrawer.querySelector('[data-keep-focus="gateway-unified-lazy"]');
  assert.ok(lazyToggle, "Unified lazy-load toggle appears under 统一入口");
  assert.equal(lazyToggle.getAttribute("aria-checked"), "false", "Unified lazy-load defaults to OFF");
  await lazyToggle.fire("click");
  const coexistToggle = renderTab().querySelector('[data-keep-focus="gateway-code-coexist"]');
  assert.ok(coexistToggle);
  await coexistToggle.fire("click");
  const drawerAfterCoexist = renderTab().querySelector(".mh-gw-drawer");
  assert.ok(drawerAfterCoexist.textContent.includes("/mcp/code"), "Code endpoint URL appears when coexist is enabled");
  assert.ok(
    drawerAfterCoexist.textContent.includes("readOverflow"),
    "Code Mode recommends enabling output compression when outputMaxChars is 0",
  );
  const outputSelect = drawerAfterCoexist.querySelector('[data-keep-focus="gateway-output-limit"]');
  await outputSelect.fire("click");
  await renderTab().querySelector(".mh-gw-drawer").querySelector(".mh-dd-menu").querySelector('[data-value="16000"]').fire("click");
  assert.equal(
    renderTab().querySelector(".mh-gw-drawer").textContent.includes("readOverflow"),
    false,
    "Recommendation hint clears once output compression is enabled",
  );
  const timeoutSelect = renderTab().querySelector('[data-keep-focus="gateway-code-timeout"]');
  assert.equal(timeoutSelect.disabled, false, "Code timeout selector unlocks when coexist is enabled");
  await timeoutSelect.fire("click");
  await renderTab().querySelector(".mh-gw-drawer").querySelector(".mh-dd-menu").querySelector('[data-value="60"]').fire("click");
  await renderTab().querySelector(".mh-gw-save-config-btn").fire("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls[0]?.method, "gateway/set-config");
  assert.equal(calls[0]?.params?.routingMode, "unified");
  assert.equal(calls[0]?.params?.unifiedLazyLoad, true);
  assert.equal(calls[0]?.params?.codeModeCoexist, true);
  assert.equal(calls[0]?.params?.outputMaxChars, 16000);
  assert.equal(calls[0]?.params?.codeModeTimeoutSec, 60);
});

test("Unified gateway optional lazy-load switch defaults OFF and exposes 3 meta-tools when enabled", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-lazy-"));
  const store = new HubStore(dir);
  const httpUpstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "docs", version: "1.0" } } }));
      return;
    }
    if (body.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (body.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            {
              name: "query_rows",
              description: "Query database rows",
              inputSchema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] },
            },
          ],
        },
      }));
      return;
    }
    if (body.method === "tools/call") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: `EXECUTED:${body.params?.arguments?.sql || ""}` }] },
      }));
      return;
    }
    res.writeHead(400);
    res.end();
  });

  const httpPort = await listenOnGatewayPort(httpUpstream);
  const gwPort = await getFreePort();
  const token = generateGatewayToken();
  const gateway = new LocalMcpGateway({
    overflowDir: path.join(dir, "gateway-overflow"),
    loadCatalog: () => store.loadGatewayCatalog(),
    saveCatalog: (c) => store.saveGatewayCatalog(c),
  });

  const servers = [
    {
      id: "s-db",
      name: "db-api",
      enabled: true,
      targets: ["antigravity"],
      transport: { type: "http", url: `http://127.0.0.1:${httpPort}/mcp` },
    },
  ];

  const postUnified = async (qs, body) => {
    const resp = await fetch(`http://127.0.0.1:${gwPort}/mcp${qs}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: resp.status, json: await resp.json() };
  };

  try {
    // 1. Default (unifiedLazyLoad: false) exposes prefixed full tool list
    await gateway.reconcile({
      gatewayConfig: { enabled: true, port: gwPort, token, routingMode: "unified", unifiedLazyLoad: false, hostedServerIds: ["s-db"] },
      servers,
      featureEnabled: true,
    });
    const fullList = await postUnified("?target=antigravity", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.deepEqual(fullList.json.result.tools.map((t) => t.name), ["db-api__query_rows"]);

    // 2. Enable unifiedLazyLoad: true -> exposes only 3 meta-tools
    await gateway.reconcile({
      gatewayConfig: { enabled: true, port: gwPort, token, routingMode: "unified", unifiedLazyLoad: true, hostedServerIds: ["s-db"] },
      servers,
      featureEnabled: true,
    });
    const lazyList = await postUnified("?target=antigravity", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assert.deepEqual(
      lazyList.json.result.tools.map((t) => t.name),
      ["hub_search_tools", "hub_describe_tool", "hub_call_tool"],
    );

    // 3. hub_search_tools discovers tool within target scope and excludes out-of-scope target
    const codexSearch = await postUnified("?target=codex", {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hub_search_tools", arguments: {} },
    });
    assert.deepEqual(JSON.parse(codexSearch.json.result.content[0].text).servers, []);

    const agySearch = await postUnified("?target=antigravity", {
      jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "hub_search_tools", arguments: { query: "database" } },
    });
    const searchPayload = JSON.parse(agySearch.json.result.content[0].text);
    assert.equal(searchPayload.tools[0].name, "db-api__query_rows");

    // 4. hub_describe_tool returns full inputSchema
    const descRes = await postUnified("?target=antigravity", {
      jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "hub_describe_tool", arguments: { name: "db-api__query_rows" } },
    });
    const descPayload = JSON.parse(descRes.json.result.content[0].text);
    assert.deepEqual(descPayload.inputSchema.required, ["sql"]);

    // 5. hub_call_tool invokes upstream tool within target scope and rejects out-of-scope target
    const blockedCall = await postUnified("?target=codex", {
      jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "hub_call_tool", arguments: { name: "db-api__query_rows", arguments: { sql: "SELECT 1" } } },
    });
    assert.equal(blockedCall.json.result.isError, true);

    const okCall = await postUnified("?target=antigravity", {
      jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "hub_call_tool", arguments: { name: "db-api__query_rows", arguments: { sql: "SELECT 42" } } },
    });
    assert.equal(okCall.json.result.content[0].text, "EXECUTED:SELECT 42");
  } finally {
    await gateway.dispose();
    await new Promise((r) => httpUpstream.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test("Per-AI toggles, server edits, deletes, and coexist pending isolation stay strictly linked in Unified and Code modes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-linkage-"));
  const home = path.join(dir, "home");

  const makeMockHttp = (tag) => http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: tag, version: "1.0" } } }));
      return;
    }
    if (body.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (body.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: `ping_${tag}`, description: `Ping ${tag}` }] } }));
      return;
    }
    if (body.method === "tools/call") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `ok:${tag}` }] } }));
      return;
    }
    res.writeHead(400);
    res.end();
  });

  const srvA = makeMockHttp("alpha");
  const srvB = makeMockHttp("beta");
  const portA = await listenOnGatewayPort(srvA);
  const portB = await listenOnGatewayPort(srvB);
  const gwPort = await getFreePort();

  const controller = createHubController({
    dataDir: path.join(dir, "data"),
    home,
    readSettings: async () => ({ enableLocalGateway: true, autoBackup: true }),
    detectInstallation: (target) => ({ installed: target.id === "antigravity" || target.id === "codex", source: "test" }),
  });

  const agyPath = path.join(home, ".gemini", "config", "mcp_config.json");
  const codexPath = path.join(home, ".codex", "config.toml");

  try {
    const r1 = await controller.saveServer({
      name: "alpha",
      enabled: true,
      targets: ["antigravity", "codex"],
      transport: { type: "http", url: `http://127.0.0.1:${portA}/mcp` },
    });
    const idA = r1.servers.find((s) => s.name === "alpha").id;
    const r2 = await controller.saveServer({
      name: "beta",
      enabled: true,
      targets: ["antigravity", "codex"],
      transport: { type: "http", url: `http://127.0.0.1:${portB}/mcp` },
    });
    const idB = r2.servers.find((s) => s.name === "beta").id;
    await controller.applySync({});

    const gwRes = await controller.setGatewayConfig({
      enabled: true,
      port: gwPort,
      routingMode: "unified",
      hostedServerIds: [idA, idB],
      applyImmediately: true,
    });
    const token = gwRes.gateway.token;
    const listTools = async (route) => {
      const resp = await fetch(`http://127.0.0.1:${gwPort}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      return (await resp.json()).result.tools.map((t) => t.name).sort();
    };

    // Initially both AIs see both hosted MCPs
    assert.deepEqual(await listTools("/mcp?target=codex"), ["alpha__ping_alpha", "beta__ping_beta"]);
    assert.deepEqual(await listTools("/mcp?target=antigravity"), ["alpha__ping_alpha", "beta__ping_beta"]);

    // 1. Toggle OFF beta for codex ONLY -> codex loses beta immediately while antigravity keeps both
    await controller.setServerTargets({ id: idB, targets: ["antigravity"] });
    await controller.applySingleServer({ id: idB, targetIds: ["codex"] });
    assert.deepEqual(await listTools("/mcp?target=codex"), ["alpha__ping_alpha"]);
    assert.deepEqual(await listTools("/mcp?target=antigravity"), ["alpha__ping_alpha", "beta__ping_beta"]);

    // 2. Toggle OFF the last hosted MCP (alpha) for codex -> removes mcp-sync-hub from codex config.toml
    await controller.setServerTargets({ id: idA, targets: ["antigravity"] });
    await controller.applySingleServer({ id: idA, targetIds: ["codex"] });
    const codexToml = await readFile(codexPath, "utf8");
    assert.equal(codexToml.includes("mcp-sync-hub"), false, "Turning off last hosted MCP removes unified entry from AI config");

    // 3. Delete beta -> immediately disappears from antigravity's gateway tool list & gatewayMembersByTarget
    await controller.deleteServer({ id: idB });
    assert.deepEqual(await listTools("/mcp?target=antigravity"), ["alpha__ping_alpha"]);

    // 4. Per-server + codeModeCoexist: unapplied pending server does NOT leak into /mcp/code?target=antigravity
    await controller.setGatewayConfig({ routingMode: "per-server", codeModeCoexist: true, applyImmediately: true });
    const r3 = await controller.saveServer({
      name: "gamma-pending",
      enabled: true,
      targets: ["antigravity"],
      transport: { type: "http", url: `http://127.0.0.1:${portB}/mcp` },
    });
    const idC = r3.servers.find((s) => s.name === "gamma-pending").id;
    // Host gamma-pending in gateway config WITHOUT applying it to antigravity yet
    await controller.setGatewayConfig({ hostedServerIds: [idA, idC], applyImmediately: false });
    const codeSearchBefore = await fetch(`http://127.0.0.1:${gwPort}/mcp/code?target=antigravity`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "code_search_tools", arguments: {} } }),
    });
    const slugsBefore = JSON.parse((await codeSearchBefore.json()).result.content[0].text).servers.map((s) => s.slug);
    assert.deepEqual(slugsBefore, ["alpha"], "Pending unapplied server must not leak into /mcp/code before Apply");

    // Once applied, /mcp/code?target=antigravity sees both alpha and gamma-pending
    await controller.applySingleServer({ id: idC, targetIds: ["antigravity"] });
    const agyCfg = JSON.parse(await readFile(agyPath, "utf8")).mcpServers;
    assert.ok(agyCfg["gamma-pending"].serverUrl.includes("/mcp/gamma-pending"));
    assert.ok(agyCfg["mcp-code"].serverUrl.includes("/mcp/code?target=antigravity"));
    const codeSearchAfter = await fetch(`http://127.0.0.1:${gwPort}/mcp/code?target=antigravity`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "code_search_tools", arguments: {} } }),
    });
    const slugsAfter = JSON.parse((await codeSearchAfter.json()).result.content[0].text).servers.map((s) => s.slug).sort();
    assert.deepEqual(slugsAfter, ["alpha", "gamma-pending"]);
  } finally {
    controller.dispose();
    await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => srvA.close(r));
    await new Promise((r) => srvB.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test("Add MCP modal auto-applies imported JSON and saved form servers to selected AIs immediately", async (t) => {
  installFixtureDom(t);
  const calls = [];
  const toasts = [];
  const overview = {
    servers: [],
    targets: [
      { id: "antigravity", name: "Antigravity", shortName: "Antigravity", enabled: true, detected: true },
      { id: "codex", name: "Codex", shortName: "Codex", enabled: true, detected: true },
    ],
    importCandidates: [],
    excludedBuiltins: [],
  };
  const state = {
    overview,
    modal: {
      type: "add-unified",
      mode: "json",
      jsonText: JSON.stringify({ mcpServers: { demo: { url: "https://mcp.example.com/v1" } } }),
      jsonTargets: new Set(["antigravity", "codex"]),
      jsonOverwrite: false,
      formTargets: new Set(["antigravity"]),
      transportType: "http",
      name: "manual-mcp",
      alias: "",
      description: "",
      url: "https://manual.example.com/mcp",
      bearerTokenEnvVar: "",
      headersText: "",
      command: "",
      argsText: "",
      cwd: "",
      envText: "",
      busy: false,
    },
  };
  const tr = createTranslator("zh-CN");
  const invoke = async (method, params) => {
    calls.push({ method, params });
    if (method === "servers/import-json") {
      const next = { ...overview, servers: [{ id: "imp-1", name: "demo", targets: params.targets }] };
      return { added: 1, updated: 0, affectedIds: ["imp-1"], overview: next };
    }
    if (method === "servers/save") {
      return { ...overview, servers: [{ id: "imp-1", name: "demo" }, { id: "form-1", name: params.name, targets: params.targets }] };
    }
    if (method === "servers/apply-single") {
      return { updatedCount: params.targetIds.length, errorCount: 0, overview: state.overview };
    }
    return overview;
  };
  const ctx = {
    state,
    t: tr,
    render: () => {},
    showToast: (msg, err) => toasts.push({ msg, err: Boolean(err) }),
    managedTargets: () => overview.targets,
    api: { backend: { invoke } },
  };

  // 1. JSON Import immediately calls servers/apply-single for imported server
  const jsonModal = renderModal(ctx);
  const importBtn = jsonModal.querySelector(".mh-btn-primary");
  await importBtn.fire("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls[0]?.method, "servers/import-json");
  assert.equal(calls[1]?.method, "servers/apply-single");
  assert.equal(calls[1]?.params?.id, "imp-1");
  assert.deepEqual(calls[1]?.params?.targetIds, ["antigravity", "codex"]);
  assert.ok(toasts[0]?.msg.includes("同步到所选 AI"));

  // 2. Form Save immediately calls servers/apply-single for newly created server
  state.modal = {
    type: "add-unified",
    mode: "http",
    formTargets: new Set(["antigravity"]),
    transportType: "http",
    name: "manual-mcp",
    alias: "",
    description: "",
    url: "https://manual.example.com/mcp",
    bearerTokenEnvVar: "",
    headersText: "",
    command: "",
    argsText: "",
    cwd: "",
    envText: "",
    busy: false,
  };
  const formModal = renderModal(ctx);
  const saveBtn = formModal.querySelector(".mh-btn-primary");
  await saveBtn.fire("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls[2]?.method, "servers/save");
  assert.equal(calls[3]?.method, "servers/apply-single");
  assert.equal(calls[3]?.params?.id, "form-1");
  assert.deepEqual(calls[3]?.params?.targetIds, ["antigravity"]);
  assert.ok(toasts[1]?.msg.includes("保存并同步"));
});

test("Hardening regressions: Code Mode alias collision safety, Streamable SSE early-return, overflow target isolation, strict multi-block/structuredContent budget, and filtered batch scope", async (t) => {
  // 1. Strict multi-block + structuredContent budget & target-scoped overflow isolation
  const spillDir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-hardening-"));
  try {
    const manyBlocks = {
      content: Array.from({ length: 60 }, (_, i) => ({ type: "text", text: `BLOCK-${i}:${"a".repeat(380)}` })),
      structuredContent: {
        rows: Array.from({ length: 200 }, (_, i) => ({ id: i, blob: "b".repeat(120) })),
      },
    };
    const comp = await compressToolCallResultWithSpill(manyBlocks, 3000, {
      overflowDir: spillDir,
      serverSlug: "dbx",
      toolName: "big_query",
      targetId: "antigravity",
    });
    assert.equal(comp.compressed, true);
    const compressedContentChars = comp.result.content
      .slice(0, -1) // exclude trailing gateway notice block
      .reduce((sum, b) => sum + (b.text?.length || 0), 0);
    assert.ok(compressedContentChars <= 3200, `Multi-block compression must obey budget, got ${compressedContentChars}`);
    assert.ok(JSON.stringify(comp.result.structuredContent).length <= 3200, "structuredContent must be compressed within budget");

    // Same target can read overflow; different target is denied
    const { readOverflowOutput } = await import("../backend/gateway-output.mjs");
    const okRead = await readOverflowOutput(spillDir, { id: comp.overflowId, query: "BLOCK-30", requestTargetId: "antigravity" });
    assert.equal(Boolean(okRead.isError), false);
    assert.ok(okRead.content[0].text.includes("BLOCK-30"));

    const deniedRead = await readOverflowOutput(spillDir, { id: comp.overflowId, query: "BLOCK-30", requestTargetId: "codex" });
    assert.equal(deniedRead.isError, true, "Cross-target overflow read must be rejected");
  } finally {
    await rm(spillDir, { recursive: true, force: true });
  }

  // 2. Streamable HTTP long-lived SSE response resolves immediately on matching JSON-RPC id + Code Mode alias collision safety
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-alias-sse-"));
  const store = new HubStore(dir);
  const openSseSockets = new Set();
  const makeServer = (tag, keepSseOpen = false) => http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: tag, version: "1.0" } } }));
      return;
    }
    if (body.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (body.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "whoami", description: `Identify ${tag}` }] } }));
      return;
    }
    if (body.method === "tools/call") {
      if (keepSseOpen) {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        openSseSockets.add(res);
        res.on("close", () => openSseSockets.delete(res));
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `SSE:${tag}` }] } })}\n\n`);
        // Intentionally never end `res` to verify gateway early-return
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `WHO:${tag}` }] } }));
      return;
    }
    res.writeHead(400);
    res.end();
  });

  const s1 = makeServer("dash", true);
  const s2 = makeServer("underscore", false);
  const s3 = makeServer("flat", false);
  const [p1, p2, p3, gwPort] = await Promise.all([
    listenOnGatewayPort(s1),
    listenOnGatewayPort(s2),
    listenOnGatewayPort(s3),
    getFreePort(),
  ]);
  const token = generateGatewayToken();
  const gateway = new LocalMcpGateway({
    overflowDir: path.join(dir, "gateway-overflow"),
    loadCatalog: () => store.loadGatewayCatalog(),
    saveCatalog: (c) => store.saveGatewayCatalog(c),
  });

  try {
    const servers = [
      { id: "id-1", name: "my-db", enabled: true, targets: ["antigravity"], transport: { type: "http", url: `http://127.0.0.1:${p1}/mcp` } },
      { id: "id-2", name: "my_db", enabled: true, targets: ["antigravity"], transport: { type: "http", url: `http://127.0.0.1:${p2}/mcp` } },
      { id: "id-3", name: "mydb", enabled: true, targets: ["antigravity"], transport: { type: "http", url: `http://127.0.0.1:${p3}/mcp` } },
    ];
    await gateway.reconcile({
      gatewayConfig: { enabled: true, port: gwPort, token, routingMode: "code", hostedServerIds: ["id-1", "id-2", "id-3"] },
      servers,
      featureEnabled: true,
    });

    // Streamable HTTP SSE long-lived stream completes promptly without timing out
    const t0 = Date.now();
    const sseResp = await fetch(`http://127.0.0.1:${gwPort}/mcp/my-db`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    const sseJson = await sseResp.json();
    assert.equal(sseJson.result.content[0].text, "SSE:dash");
    assert.ok(Date.now() - t0 < 3000, "Long-lived Streamable SSE response must resolve immediately on matching id");

    // Code Mode resolves my-db, my_db, and mydb strictly to their exact servers without cross-routing
    const codeResp = await fetch(`http://127.0.0.1:${gwPort}/mcp/code?target=antigravity`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "code_execute",
          arguments: {
            code: `
              const a = await mcp["my-db"].whoami({});
              const b = await mcp["my_db"].whoami({});
              const c = await mcp["mydb"].whoami({});
              return { a: a.text, b: b.text, c: c.text };
            `,
          },
        },
      }),
    });
    const codeJson = await codeResp.json();
    assert.equal(Boolean(codeJson.result.isError), false);
    assert.deepEqual(JSON.parse(codeJson.result.content[0].text), {
      a: "SSE:dash",
      b: "WHO:underscore",
      c: "WHO:flat",
    });
  } finally {
    await gateway.dispose();
    for (const r of openSseSockets) { try { r.end(); } catch {} }
    await Promise.all([
      new Promise((r) => s1.close(r)),
      new Promise((r) => s2.close(r)),
      new Promise((r) => s3.close(r)),
    ]);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // 3. Gateway tab filtered batch hosting only touches currently filtered protocol rows + surfaces Error pill
  installFixtureDom(t);
  const calls = [];
  const overview = {
    features: { gatewayEnabled: true },
    dataDir: "C:\\demo",
    diffs: [],
    servers: [
      { id: "s-stdio", name: "local-db", enabled: true, isBuiltin: false, transport: { type: "stdio", command: "node" } },
      { id: "s-http", name: "remote-http", enabled: true, isBuiltin: false, transport: { type: "http", url: "https://example.com/mcp" } },
    ],
    gateway: {
      enabled: true,
      featureEnabled: true,
      runtimeMode: "builtin",
      port: 18766,
      routingMode: "per-server",
      hostedServerIds: ["s-stdio", "s-http"],
      runtime: {
        listening: true,
        activeRuntime: "builtin",
        port: 18766,
        upstreams: [
          { serverId: "s-stdio", slug: "local-db", transportType: "stdio", isRemote: false, status: "sleeping", cachedToolCount: 2, cachedTools: [] },
          { serverId: "s-http", slug: "remote-http", transportType: "http", isRemote: true, status: "error", lastError: "HTTP 401", cachedToolCount: 0, cachedTools: [] },
        ],
      },
    },
  };
  const state = { overview, gatewayBusy: false, gatewayBusyIds: new Set(), gatewayProtocolFilter: "http" };
  const tr = createTranslator("zh-CN");
  const node = renderGatewayTab({
    state,
    t: tr,
    render: () => {},
    showToast: () => {},
    api: { backend: { invoke: async (method, params) => { calls.push({ method, params }); return overview; } } },
  });
  assert.ok(node.textContent.includes("异常"), "Error filter pill appears when an upstream has error status");
  assert.ok(node.textContent.includes("批量托管"), "Toolbar renders 批量托管 label");
  assert.ok(node.textContent.includes("批量直连"), "Toolbar renders 批量直连 label");
  const directBtn = node.querySelector(".mh-gw-sec-actions").querySelectorAll("button")[1];
  await directBtn.fire("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls[0]?.method, "gateway/set-config");
  assert.deepEqual(calls[0]?.params?.hostedServerIds, ["s-stdio"], "Filtered '批量直连' must only unhost filtered HTTP rows, preserving stdio");

  // Checkbox selection: check 1 row out of 2 -> indeterminate select-all, badge renders, 批量直连 affects only checked row
  calls.length = 0;
  state.gatewayProtocolFilter = "all";
  const renderAll = () => renderGatewayTab({
    state,
    t: tr,
    render: () => {},
    showToast: () => {},
    api: { backend: { invoke: async (method, params) => { calls.push({ method, params }); return overview; } } },
  });
  const allNode = renderAll();
  const rowCheckbox = allNode.querySelector('[data-keep-focus="gateway-select-s-stdio"]');
  assert.ok(rowCheckbox, "Row checkbox renders for each service");
  rowCheckbox.checked = true;
  await rowCheckbox.fire("change");
  const afterOne = renderAll();
  const headerCheckbox = afterOne.querySelector('[data-keep-focus="gateway-select-all"]');
  assert.equal(headerCheckbox.indeterminate, true, "Header checkbox becomes indeterminate when partially selected");
  assert.ok(afterOne.textContent.includes("已选 1 项"), "Selected count badge renders");
  const batchDirectBtn = afterOne.querySelector(".mh-gw-sec-actions").querySelectorAll("button")[1];
  await batchDirectBtn.fire("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls[0]?.params?.hostedServerIds, ["s-http"], "Batch direct with checked rows only unhosts checked row");
  assert.equal(state.gatewaySelectedIds.size, 0, "Selection clears after batch action");

  // Select-all header checkbox checks all visible rows, then clear button resets selection
  const beforeSelectAll = renderAll();
  const selectAllBox = beforeSelectAll.querySelector('[data-keep-focus="gateway-select-all"]');
  selectAllBox.checked = true;
  await selectAllBox.fire("change");
  const afterSelectAll = renderAll();
  assert.equal(afterSelectAll.querySelector('[data-keep-focus="gateway-select-all"]').checked, true);
  assert.ok(afterSelectAll.textContent.includes("已选 2 项"));
  await afterSelectAll.querySelector(".mh-gw-sel-clear").fire("click");
  assert.equal(state.gatewaySelectedIds.size, 0);
});

test("Gateway translations have matching keys and savings placeholders", async () => {
  const { MESSAGES } = await import("../shared/i18n.mjs");
  const keys = dict => Object.keys(dict).filter(k => k.startsWith("gateway")).sort();
  assert.deepEqual(keys(MESSAGES.en), keys(MESSAGES["zh-CN"]));
  for (const key of ["gatewayMetricSavedSplit", "gatewayMetricSavedCode", "gatewayMetricSavedSub", "gatewayMetricReuseSubTools", "gatewayMetricResourceVal"]) {
    const vars = dict => dict[key].match(/{\w+}/g).sort();
    assert.deepEqual(vars(MESSAGES.en), vars(MESSAGES["zh-CN"]));
  }
});

test("Catalog auto-refresh covers 24h TTL SWR, stdio file mtime updates, call-error auto-heal, and probeServer force sync", async (t) => {
  const { utimes } = await import("node:fs/promises");
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gw-autorefresh-"));
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  // 1. Dynamic HTTP upstream that changes its advertised tools on demand
  let httpTools = [{ name: "tool_v1", description: "v1", inputSchema: { type: "object" } }];
  let httpListCalls = 0;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json", "MCP-Session-Id": "s1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "dyn" } } }));
      return;
    }
    if (body.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (body.method === "tools/list") {
      httpListCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: httpTools } }));
      return;
    }
    if (body.method === "tools/call") {
      const exists = httpTools.some((tool) => tool.name === body.params?.name);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (!exists) {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: `Unknown tool: ${body.params?.name}` } }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const upstreamPort = await listenOnGatewayPort(upstream);
  t.after(async () => { await new Promise((r) => upstream.close(r)); });

  // 2. Dynamic stdio script whose file mtime will be bumped to simulate an in-place upgrade
  const stdioScript = path.join(dir, "mock-stdio-upgrade.mjs");
  const writeStdioScript = (toolName) => writeFile(
    stdioScript,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "s" } } }) + "\\n");
  else if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: ${JSON.stringify(toolName)}, inputSchema: { type: "object" } }] } }) + "\\n");
});\n`,
    "utf8",
  );
  await writeStdioScript("stdio_v1");

  const store = new HubStore(dataDir);
  const gw = new LocalMcpGateway({
    home,
    loadCatalog: () => store.loadGatewayCatalog(),
    saveCatalog: (c) => store.saveGatewayCatalog(c),
    catalogTtlMs: 5000,
    catalogErrorRefreshCooldownMs: 60_000,
  });
  t.after(async () => { await gw.dispose(); });

  const gwPort = await getFreePort();
  const token = generateGatewayToken();
  const servers = [
    { id: "srv-http", name: "dyn-http", enabled: true, transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` } },
    { id: "srv-stdio", name: "dyn-stdio", enabled: true, transport: { type: "stdio", command: process.execPath, args: [stdioScript] } },
  ];
  await gw.reconcile({
    gatewayConfig: { enabled: true, port: gwPort, token, routingMode: "per-server", hostedServerIds: ["srv-http", "srv-stdio"] },
    servers,
  });

  const rpc = async (slug, body) => {
    const res = await fetch(`http://127.0.0.1:${gwPort}/mcp/${slug}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return res.json();
  };

  // Seed both caches via initial tools/list
  const initHttp = await rpc("dyn-http", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.deepEqual(initHttp.result.tools.map((x) => x.name), ["tool_v1"]);
  const initStdio = await rpc("dyn-stdio", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.deepEqual(initStdio.result.tools.map((x) => x.name), ["stdio_v1"]);
  await gw.sleepAll();

  // (a) TTL Stale-While-Revalidate: backdate probedAt past TTL -> returns v1 immediately, refreshes to v2 in background
  httpTools = [
    { name: "tool_v1", description: "v1", inputSchema: { type: "object" } },
    { name: "tool_v2", description: "v2", inputSchema: { type: "object" } },
  ];
  gw.catalog["srv-http"].probedAt = new Date(Date.now() - 60_000).toISOString();
  const swrFirst = await rpc("dyn-http", { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  assert.deepEqual(swrFirst.result.tools.map((x) => x.name), ["tool_v1"], "SWR returns stale cache immediately without blocking");
  for (let i = 0; i < 40 && gw.catalog["srv-http"].tools.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(gw.catalog["srv-http"].tools.map((x) => x.name), ["tool_v1", "tool_v2"], "Background SWR refresh updates catalog");

  // (b) Stdio file mtime newer than probedAt -> synchronous refresh picks up stdio_v2 immediately
  await writeStdioScript("stdio_v2");
  const future = new Date(Date.now() + 5000);
  await utimes(stdioScript, future, future);
  const afterUpgrade = await rpc("dyn-stdio", { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
  assert.deepEqual(afterUpgrade.result.tools.map((x) => x.name), ["stdio_v2"], "Newer stdio script mtime triggers immediate catalog refresh");

  // (c) Call-error auto-heal with cooldown: upstream removes tool_v1 and adds tool_v3 -> -32601 triggers background heal once
  httpTools = [{ name: "tool_v3", description: "v3", inputSchema: { type: "object" } }];
  const listCallsBeforeHeal = httpListCalls;
  const errCall = await rpc("dyn-http", { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "tool_v1", arguments: {} } });
  assert.equal(errCall.error?.code, -32601);
  for (let i = 0; i < 40 && !gw.catalog["srv-http"].tools.some((x) => x.name === "tool_v3"); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual(gw.catalog["srv-http"].tools.map((x) => x.name), ["tool_v3"], "Unknown tool error auto-heals catalog");
  assert.equal(httpListCalls, listCallsBeforeHeal + 1);
  // Repeating the error within cooldown must NOT trigger another probe
  await rpc("dyn-http", { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "tool_v1", arguments: {} } });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(httpListCalls, listCallsBeforeHeal + 1, "Auto-heal respects per-server cooldown");

  // (d) Hub controller.probeServer force-refreshes gateway cache on hosted servers
  const ctrl = createHubController({
    dataDir: path.join(dir, "hub-data"),
    home,
    readSettings: async () => ({ enableLocalGateway: true, enableAutoSync: false, autoBackup: false }),
    detectInstallation: (target) => ({ installed: target.id === "codex", source: "test" }),
  });
  t.after(async () => { ctrl.dispose(); });
  const saved = await ctrl.saveServer({
    name: "dyn-http",
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
    targets: ["codex"],
    enabled: true,
  });
  const sid = saved.servers[0].id;
  const ctrlPort = await getFreePort();
  await ctrl.setGatewayConfig({ enabled: true, port: ctrlPort, routingMode: "code", hostedServerIds: [sid], applyImmediately: true });
  const firstProbe = await ctrl.probeServer({ id: sid });
  assert.equal(firstProbe.ok, true);
  assert.equal(firstProbe.viaGateway, true);
  assert.equal(firstProbe.toolCount, 1);

  httpTools = [
    { name: "tool_v3", description: "v3", inputSchema: { type: "object" } },
    { name: "tool_v4", description: "v4", inputSchema: { type: "object" } },
  ];
  const secondProbe = await ctrl.probeServer({ id: sid });
  assert.equal(secondProbe.ok, true);
  assert.equal(secondProbe.toolCount, 2, "probeServer must force-refresh upstream instead of returning stale gateway cache");
  const rtAfter = await ctrl.gatewayRuntime();
  assert.equal(rtAfter.upstreams.find((u) => u.serverId === sid)?.cachedToolCount, 2, "Gateway runtime cache reflects forced probe");
});

test("Hosted add, edit drawer rename, JSON import and opt-in deletion reconcile AI files and catalog", async (t) => {
  installFixtureDom(t);
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-linked-"));
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  const hub = createHubController({
    home, dataDir, environment: {},
    readSettings: async () => ({ enableLocalGateway: true, autoBackup: true }),
    detectInstallation: (target) => ({ installed: target.id === "antigravity", source: "test" }),
  });
  const targets = ["antigravity"];
  const native = async () => JSON.parse(await readFile(path.join(home, ".gemini/config/mcp_config.json"), "utf8")).mcpServers;
  try {
    await hub.setGatewayConfig({ enabled: true, port: await getFreePort(), routingMode: "per-server" });
    const overview = await hub.saveServer({ name: "first", targets, hostInGateway: true,
      transport: { type: "http", url: "https://example.org/mcp" } });
    const id = overview.servers[0].id;
    assert.deepEqual(overview.gateway.hostedServerIds, [id]);
    const state = { overview: (await hub.applySingleServer({ id })).overview,
      modal: { type: "edit-server", id, name: "second", alias: "", description: "", transportType: "http",
        url: "https://example.org/mcp", headersText: "", bearerTokenEnvVar: "", targets: new Set(targets), envText: "", argsText: "" } };
    assert.match((await native()).first.serverUrl, /\/mcp\/first/);
    const calls = [];
    const ctx = { state, t: createTranslator("zh-CN"), render() {}, showToast() {},
      managedTargets: () => state.overview.targets.filter((tg) => targets.includes(tg.id)),
      api: { backend: { invoke(method, params) {
        calls.push(method);
        return method === "servers/save" ? hub.saveServer(params) : hub.applySingleServer(params);
      } } } };
    await renderModal(ctx).querySelector(".mh-btn-primary").fire("click");
    assert.deepEqual(calls, ["servers/save", "servers/apply-single"]);
    assert.equal((await native()).first, undefined);
    assert.match((await native()).second.serverUrl, /\/mcp\/second/);
    const catalog = path.join(dataDir, "gateway-catalog.json");
    await writeFile(catalog, JSON.stringify({ [id]: {}, keep: {} }));
    await hub.deleteServer({ id, removeFromTargets: true });
    assert.deepEqual(JSON.parse(await readFile(catalog, "utf8")), { keep: {} });
    assert.equal((await native()).second, undefined);
    await hub.setGatewayConfig({ routingMode: "code" });
    const result = await hub.importJson({ hostInGateway: true, targets,
      jsonText: JSON.stringify({ mcpServers: { alpha: { command: "node" }, beta: { command: "node" } } }) });
    assert.deepEqual(result.overview.gateway.hostedServerIds, result.affectedIds);
    for (const id of result.affectedIds) await hub.applySingleServer({ id });
    assert.deepEqual(Object.keys(await native()), ["mcp-code"]);
    await hub.deleteServer({ id: result.affectedIds[0], removeFromTargets: true });
    assert.ok((await native())["mcp-code"]);
    await hub.deleteServer({ id: result.affectedIds[1], removeFromTargets: true });
    assert.equal((await native())["mcp-code"], undefined);
  } finally {
    await hub.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("Gateway options default on for aggregate modes, and AI summary opens gateway", async (t) => {
  installFixtureDom(t);
  const tg = { id: "codex", enabled: true, name: "Codex", nativeServers: [] };
  const server = { id: "s", name: "alpha", enabled: true, isGatewayHosted: true, targets: ["codex"],
    targetStatuses: { codex: "synced" }, transport: { type: "stdio", command: "node" } };
  const gateway = { enabled: true, routingMode: "code", hostedServerIds: [] };
  const state = { overview: { features: { gatewayEnabled: true }, gateway, targets: [tg], servers: [server] } };
  const ctx = { state, t: createTranslator("zh-CN"), render() {}, managedTargets: () => [tg], sortedTargets: () => [tg] };
  for (const mode of ["json", "form"]) {
    state.modal = { type: "add-unified", mode, jsonText: "", formTargets: new Set(), jsonTargets: new Set(), transportType: "stdio" };
    assert.ok(renderModal(ctx).textContent.includes(ctx.t("hostInGateway")));
    assert.equal(state.modal.hostInGateway, true);
  }
  state.modal = { type: "confirm-delete", server };
  renderModal(ctx);
  assert.equal(state.modal.removeFromTargets, true);
  state.modal = null;
  const summary = renderTargetsTab(ctx).querySelector(".mh-target-aggregate");
  assert.match(summary.textContent, /mcp-code.*1/);
  await summary.querySelector("button").fire("click");
  assert.equal(state.tab, "gateway");
  gateway.routingMode = "per-server";
  assert.equal(renderTargetsTab(ctx).querySelector(".mh-target-aggregate"), null);
});

test("Clicking command or URL path copies full value in both Gateway and Servers tabs", async (t) => {
  installFixtureDom(t);
  const copied = [];
  const toasts = [];
  const origNav = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text) => { copied.push(text); } } },
  });
  t.after(() => {
    if (origNav === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
  });

  const servers = [
    {
      id: "s-stdio",
      name: "figma-console",
      enabled: true,
      isGatewayHosted: true,
      targets: ["codex"],
      targetStatuses: { codex: "synced" },
      transport: { type: "stdio", command: "node", args: ["C:\\mcp\\figma.js", "--port", "9222"] },
    },
    {
      id: "s-desc",
      name: "context7",
      description: "测试",
      enabled: true,
      isGatewayHosted: true,
      targets: ["codex"],
      targetStatuses: { codex: "synced" },
      transport: { type: "http", url: "https://mcp.context7.com/mcp" },
    },
  ];
  const overview = {
    features: { gatewayEnabled: true },
    summary: {},
    targets: [{ id: "codex", enabled: true, name: "Codex", nativeServers: [] }],
    servers,
    gateway: {
      enabled: true,
      featureEnabled: true,
      port: 18766,
      routingMode: "code",
      hostedServerIds: ["s-stdio", "s-desc"],
      runtime: {
        listening: true,
        port: 18766,
        upstreams: [
          { serverId: "s-stdio", slug: "figma-console", transportType: "stdio", isRemote: false, status: "sleeping", cachedToolCount: 10 },
          { serverId: "s-desc", slug: "context7", transportType: "http", isRemote: true, status: "ready", cachedToolCount: 2 },
        ],
      },
    },
  };
  const state = {
    overview,
    probes: {},
    selectedServerIds: new Set(),
    expandedGroups: new Set(),
    probingIds: new Set(),
    applyingServerIds: new Set(),
    oauthPendingById: {},
    search: "",
    statusFilter: "all",
    transportFilter: "all",
  };
  const tr = createTranslator("zh-CN");
  t.after(() => {
    if (state._gwCopiedTimer) clearTimeout(state._gwCopiedTimer);
    if (state._copiedPathTimer) clearTimeout(state._copiedPathTimer);
  });

  // 1. Gateway tab (Code Mode): clicking command or URL path copies full value
  const gwNode = renderGatewayTab({
    state,
    t: tr,
    render: () => {},
    showToast: (msg) => toasts.push(msg),
    api: { backend: { invoke: async () => overview } },
  });
  const gwCopyBtns = gwNode.querySelectorAll(".mh-copy-path-btn");
  assert.equal(gwCopyBtns.length, 2, "Hosted aggregate rows with command/URL render copyable path buttons");
  await gwCopyBtns[0].fire("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(copied[0], "node C:\\mcp\\figma.js --port 9222");
  assert.equal(state.gatewayCopiedId, "src:s-stdio");

  // 2. Servers tab: path row copies full command; custom description row stays plain span
  const srvNode = renderServersTab({
    state,
    api: {},
    t: tr,
    render: () => {},
    showToast: (msg) => toasts.push(msg),
    managedTargets: () => overview.targets,
    openUnifiedAddModal: () => {},
    openServerEditor: () => {},
    openCloneServerModal: () => {},
    applySingleServer: () => {},
    revertSingleServer: () => {},
    probeServer: () => {},
    probeSelectedServers: () => {},
    openOAuthConfirmModal: () => {},
    cancelOAuthLogin: () => {},
    refreshOAuthToken: () => {},
    logoutOAuth: () => {},
    copyOAuthLink: () => {},
    copyServerJson: () => {},
  });
  const srvCopyBtns = srvNode.querySelectorAll(".mh-copy-path-btn");
  assert.equal(srvCopyBtns.length, 1, "Only rows displaying path/URL (not custom description) become copyable path buttons");
  await srvCopyBtns[0].fire("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(copied[1], "node C:\\mcp\\figma.js --port 9222");
  assert.equal(state.copiedPathId, "s-stdio");
  assert.ok(toasts.length >= 2 && toasts.every((m) => m === tr("btnCopied")));
});

test("Signed MCP sessions self-heal across gateway restarts and hot reloads while preserving scope, token, and DELETE security", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-hub-session-heal-"));
  const port = await getFreePort();
  const token = generateGatewayToken();
  const servers = [
    {
      id: "srv-a",
      name: "alpha",
      enabled: true,
      transport: { type: "stdio", command: process.execPath, args: ["-e", "process.stdin.resume()"], env: {} },
    },
    {
      id: "srv-b",
      name: "beta",
      enabled: true,
      transport: { type: "stdio", command: process.execPath, args: ["-e", "process.stdin.resume()"], env: {} },
    },
  ];
  const baseCfg = {
    enabled: true,
    port,
    token,
    idleSleepSeconds: 300,
    routingMode: "per-server",
    hostedServerIds: ["srv-a", "srv-b"],
  };

  let gw1 = new LocalMcpGateway({ home: dir, catalogPath: path.join(dir, "catalog.json") });
  let gw2 = null;
  try {
    await gw1.reconcile({ gatewayConfig: baseCfg, servers });

    // 1. Initialize on /mcp/alpha and verify signed session ID is issued
    const initAlpha = await postRpc(`http://127.0.0.1:${port}/mcp/alpha`, token, {
      jsonrpc: "2.0", id: 1, method: "initialize", params: {},
    });
    assert.equal(initAlpha.status, 200);
    assert.ok(initAlpha.sessionId?.startsWith("mshs1."), "session ID should use signed format");

    // Also initialize a target-scoped unified session
    const initUnified = await postRpc(`http://127.0.0.1:${port}/mcp?target=antigravity`, token, {
      jsonrpc: "2.0", id: 2, method: "initialize", params: {},
    });
    assert.equal(initUnified.status, 200);
    assert.ok(initUnified.sessionId?.startsWith("mshs1."));

    // 2. Simulate full gateway restart (new LocalMcpGateway instance with empty in-memory sessions)
    await gw1.dispose();
    gw1 = null;

    const port2 = await getFreePort();
    const cfg2 = { ...baseCfg, port: port2 };
    gw2 = new LocalMcpGateway({ home: dir, catalogPath: path.join(dir, "catalog.json") });
    await gw2.reconcile({ gatewayConfig: cfg2, servers });

    // Standalone SSE GET with pre-restart session ID must succeed (200) instead of 404 session not found
    const sseAbort = new AbortController();
    const sseResp = await fetch(`http://127.0.0.1:${port2}/mcp/alpha`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "text/event-stream",
        "Mcp-Session-Id": initAlpha.sessionId,
      },
      signal: sseAbort.signal,
    });
    assert.equal(sseResp.status, 200, "GET standalone SSE stream must self-heal after gateway restart");
    const reader = sseResp.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.ok(firstChunk.includes(": connected"), "SSE stream should emit connected comment");

    // POST RPC with pre-restart session ID also self-heals cleanly
    const pingAlpha = await postRpc(`http://127.0.0.1:${port2}/mcp/alpha`, token, {
      jsonrpc: "2.0", id: 3, method: "ping",
    }, initAlpha.sessionId);
    assert.equal(pingAlpha.status, 200);
    assert.equal(pingAlpha.sessionId, initAlpha.sessionId);

    // 3. Hot-reloading perServerCodeMode notifies active SSE stream without killing the session
    const nextChunkPromise = reader.read();
    await gw2.reconcile({ gatewayConfig: { ...cfg2, perServerCodeMode: true }, servers });
    const notifyChunk = new TextDecoder().decode((await nextChunkPromise).value);
    assert.ok(notifyChunk.includes("notifications/tools/list_changed"), "mode reload should notify active SSE stream");
    sseAbort.abort();
    await reader.cancel().catch(() => {});

    // 4. Security boundaries remain strict (404)
    // 4a. Cross-slug reuse rejected
    const crossSlug = await postRpc(`http://127.0.0.1:${port2}/mcp/beta`, token, {
      jsonrpc: "2.0", id: 4, method: "ping",
    }, initAlpha.sessionId);
    assert.equal(crossSlug.status, 404, "signed session must not cross slug boundary");

    // 4b. Cross-target reuse rejected
    const crossTarget = await postRpc(`http://127.0.0.1:${port2}/mcp?target=codex`, token, {
      jsonrpc: "2.0", id: 5, method: "ping",
    }, initUnified.sessionId);
    assert.equal(crossTarget.status, 404, "signed session must not cross target boundary");

    // 4c. Forged / tampered session ID rejected
    const forged = await postRpc(`http://127.0.0.1:${port2}/mcp/alpha`, token, {
      jsonrpc: "2.0", id: 6, method: "ping",
    }, `${initAlpha.sessionId.slice(0, -4)}AAAA`);
    assert.equal(forged.status, 404, "tampered session signature must return 404");

    const unknownUuid = await postRpc(`http://127.0.0.1:${port2}/mcp/alpha`, token, {
      jsonrpc: "2.0", id: 7, method: "ping",
    }, "28e60116-a40a-4e35-81da-9ead89e3db03");
    assert.equal(unknownUuid.status, 404, "unknown unsigned session ID must return 404");

    // 4d. Explicit DELETE revokes the session so later reuse returns 404
    const delResp = await fetch(`http://127.0.0.1:${port2}/mcp/alpha`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}`, "Mcp-Session-Id": initAlpha.sessionId },
    });
    assert.equal(delResp.status, 204);
    const afterDelete = await postRpc(`http://127.0.0.1:${port2}/mcp/alpha`, token, {
      jsonrpc: "2.0", id: 8, method: "ping",
    }, initAlpha.sessionId);
    assert.equal(afterDelete.status, 404, "explicitly deleted session must not self-heal");

    // 4e. Token rotation invalidates previously signed sessions
    const rotatedToken = generateGatewayToken();
    await gw2.reconcile({ gatewayConfig: { ...cfg2, token: rotatedToken }, servers });
    const afterRotate = await postRpc(`http://127.0.0.1:${port2}/mcp?target=antigravity`, rotatedToken, {
      jsonrpc: "2.0", id: 9, method: "ping",
    }, initUnified.sessionId);
    assert.equal(afterRotate.status, 404, "token rotation must invalidate old signed sessions");
  } finally {
    if (gw1) await gw1.dispose();
    if (gw2) await gw2.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("probeUpstreamTools bounds slow probes below IPC timeout, defers sleep, and handles in-flight join timeout", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-probe-timeout-"));
  let releaseList;
  let serverDelayMs = 1500;
  const httpServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const msg = JSON.parse(body || "{}");
      res.setHeader("Content-Type", "application/json");
      if (msg.method === "initialize") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }));
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (msg.method === "tools/list") {
        const timer = setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "slow_tool", inputSchema: { type: "object" } }] } }));
          }
        }, serverDelayMs);
        releaseList = () => { clearTimeout(timer); if (!res.writableEnded) res.end(); };
        req.on("close", () => clearTimeout(timer));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  const slowPort = httpServer.address().port;

  const fastStdioScript = path.join(dir, "fast-stdio.mjs");
  await writeFile(fastStdioScript, `
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }) + "\\n");
        } else if (msg.method === "tools/list") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping_tool", inputSchema: { type: "object" } }] } }) + "\\n");
        }
      }
    });
  `, "utf8");

  const gw = new LocalMcpGateway({ home: dir });
  const gwPort = await getFreePort();
  const slowServer = {
    id: "srv-slow",
    name: "slow-http",
    enabled: true,
    transport: { type: "http", url: `http://127.0.0.1:${slowPort}/mcp` },
  };
  const stdioServer = {
    id: "srv-fast-stdio",
    name: "fast-stdio",
    enabled: true,
    transport: { type: "stdio", command: process.execPath, args: [fastStdioScript], env: {} },
  };
  t.after(async () => {
    releaseList?.();
    await gw.dispose();
    httpServer.closeAllConnections?.();
    await new Promise((r) => httpServer.close(r));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await gw.reconcile({
    gatewayConfig: { enabled: true, port: gwPort, token: generateGatewayToken(), routingMode: "per-server", hostedServerIds: [slowServer.id, stdioServer.id] },
    servers: [slowServer, stdioServer],
  });

  // 1. Bounded probeUpstreamTools times out promptly instead of waiting 25s
  const t0 = Date.now();
  await assert.rejects(
    gw.probeUpstreamTools(slowServer.id, { force: true, sleepAfterProbe: true, timeoutMs: 250, deferSleep: true }),
    /timed out after 250ms/i,
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `Expected bounded timeout < 1000ms, got ${elapsed}ms`);

  // 2. Joining an already in-flight slow probe with a shorter timeout still returns promptly
  const longProbe = gw.probeUpstreamTools(slowServer.id, { force: true, sleepAfterProbe: false, timeoutMs: 3000 });
  const tJoin = Date.now();
  await assert.rejects(
    gw.probeUpstreamTools(slowServer.id, { force: true, sleepAfterProbe: true, timeoutMs: 180, deferSleep: true }),
    /timed out after 180ms/i,
  );
  assert.ok(Date.now() - tJoin < 900, "Joined probe must honor its own tighter timeout");
  releaseList?.();
  await longProbe.catch(() => {});

  // 3. deferSleep immediately transitions stdio worker to sleeping without blocking on process teardown
  const stdioEntry = await gw.probeUpstreamTools(stdioServer.id, {
    force: true,
    sleepAfterProbe: true,
    timeoutMs: 3000,
    deferSleep: true,
  });
  assert.equal(stdioEntry.tools.length, 1);
  assert.equal(gw.workers.get(stdioServer.id).status, "sleeping");
  assert.equal(gw.workers.get(stdioServer.id).child, null);

  // 4. Backend IPC handlers return structured { ok: false, error } instead of throwing
  const handlers = new Map();
  const dispose = await activateHub({
    dataDir: path.join(dir, "ext-data"),
    readSettings: async () => ({ enableLocalGateway: false, enableAutoSync: false, enableBuiltinOAuth: false }),
    handle: (name, fn) => { handlers.set(name, fn); },
  });
  t.after(async () => { await dispose?.(); });
  const missingProbe = await handlers.get("servers/probe")({ id: "non-existent" });
  assert.equal(missingProbe.ok, false);
  assert.match(missingProbe.error, /Server not found/i);
  const disabledGwProbe = await handlers.get("gateway/probe-upstream")({ id: "non-existent" });
  assert.equal(disabledGwProbe.ok, false);
  assert.match(disabledGwProbe.error, /disabled/i);
});
