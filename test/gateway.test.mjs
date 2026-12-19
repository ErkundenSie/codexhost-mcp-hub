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
import { createHubController } from "../backend/index.mjs";
import { buildDaemonLaunchCommand, resolveDaemonScriptPath } from "../backend/gateway-client.mjs";
import { generateGatewayToken, LocalMcpGateway } from "../backend/gateway-core.mjs";
import { HubStore } from "../backend/store.mjs";
import { renderGatewayTab } from "../page/tabs/gateway.mjs";
import { renderServersTab } from "../page/tabs/servers.mjs";
import { renderTargetsTab } from "../page/tabs/targets.mjs";
import { createTranslator } from "../shared/i18n.mjs";
import { isValidGatewayPort } from "../shared/models.mjs";
import { installFixtureDom } from "./dom-fixture.mjs";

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
  assert.ok(text.includes("托管本地 stdio MCP，多个 AI 共用同一服务进程，减少重复启动与内存占用"));
  assert.equal(text.includes("减少重复启动与内存占用。"), false, "Hero description must not end with trailing period");
  assert.ok(text.includes("本地服务托管"));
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
  assert.ok(drawerText.includes("分服务独立端点"));
  assert.ok(drawerText.includes("统一单入口"));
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
  const rotate = drawer.querySelector('[aria-expanded="false"]');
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
  await segButtons2[3].fire("click"); // select 统一单入口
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
    assert.ok((await controller.buildOverview()).gateway.connectionErrors.length > 0, "failed updates remain visible after reload");
    assert.equal((await native())["local-service"].command, process.execPath);
    next = await controller.setGatewayConfig({ runtimeMode: "builtin", applyImmediately: true });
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
  assert.ok(srvText.includes("网关休眠"));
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
