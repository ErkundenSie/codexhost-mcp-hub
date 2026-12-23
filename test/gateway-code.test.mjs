import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHubController as createRealHubController } from "../backend/index.mjs";
import {
  buildCodeRunnerNodeArgs,
  classifyCodeModeReadOnly,
  formatCompactParamsSignature,
  formatSchemaType,
  generateGatewayToken,
  LocalMcpGateway,
  tokenizeSearchTerms,
} from "../backend/gateway-core.mjs";
import { HubStore } from "../backend/store.mjs";
import { isValidGatewayPort } from "../shared/models.mjs";

// Isolate gateway tests from host env vars (e.g. WORKBUDDY_CONFIG_DIR) so applySync
// never reads or overwrites the developer's real AI config files.
const createHubController = (options) => createRealHubController({
  environment: {},
  ...options,
});

async function listen(server) {
  for (let attempt = 0; attempt < 100; attempt++) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
    });
    const port = server.address().port;
    if (isValidGatewayPort(port)) return port;
    await new Promise((resolve) => server.close(resolve));
  }
  throw new Error("No Fetch-compatible test port available");
}

async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Condition not reached before deadline");
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

async function fixture(t, { onTool, config = {}, stdio = false, legacySse = false, initialize = null, resolveAuthHeaders = null } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-code-hardening-"));
  const token = generateGatewayToken();
  const tools = [];
  const sseStreams = new Set();
  let stream;
  const upstream = http.createServer(async (req, res) => {
    if (legacySse && req.method === "GET") {
      stream = res;
      sseStreams.add(res);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: endpoint\ndata: /messages\n\n");
      res.on("close", () => sseStreams.delete(res));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result) => {
      if (legacySse) {
        stream?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
        res.writeHead(202).end();
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      }
    };
    if (msg.method === "initialize") {
      if (initialize) await initialize();
      reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    } else if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
    } else if (msg.method === "tools/list") {
      reply({ tools: [{ name: "read", inputSchema: { type: "object" } }] });
    } else if (msg.method === "tools/call") {
      tools.push(msg.params.name);
      if (onTool) await onTool({ msg, req, res, reply });
      else reply({ content: [{ type: "text", text: JSON.stringify(msg.params.arguments || {}) }] });
    } else {
      res.writeHead(202).end();
    }
  });
  const gateway = new LocalMcpGateway({ home: dir, overflowDir: path.join(dir, "overflow"), resolveAuthHeaders });
  t.after(async () => {
    await gateway.dispose();
    for (const res of sseStreams) res.end();
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  });
  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const script = path.join(dir, "stdio.mjs");
  if (stdio) {
    await writeFile(script, `
      import readline from 'node:readline';
      import { appendFileSync } from 'node:fs';
      const reply = (msg, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') reply(msg, { protocolVersion: '2025-03-26', capabilities: { tools: {} } });
        if (msg.method === 'tools/call') {
          appendFileSync(${JSON.stringify(path.join(dir, "calls.txt"))}, msg.params.name + '\\n');
          if (msg.params.name !== 'hang') reply(msg, { content: [{ type: 'text', text: 'ok' }] });
        }
        if (msg.method === 'notifications/cancelled') appendFileSync(${JSON.stringify(path.join(dir, "cancel.txt"))}, String(msg.params.requestId));
      });
    `);
  }
  const servers = ["one", "two"].map((id) => ({
    id, name: id, enabled: true, targets: ["codex"],
    transport: stdio ? { type: "stdio", command: process.execPath, args: [script] }
      : { type: legacySse ? "sse" : "http", url: `http://127.0.0.1:${upstreamPort}/${legacySse ? "sse" : id}` },
  }));
  const cfg = { enabled: true, port, token, routingMode: "code", hostedServerIds: ["one", "two"], ...config };
  await gateway.reconcile({ gatewayConfig: cfg, servers });
  const url = `http://127.0.0.1:${port}/mcp/code?target=codex`;
  const rpc = async (body, { sessionId, signal, bearer = token } = {}) => {
    const response = await fetch(url, {
      method: "POST", signal: signal || AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}`, ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { response, json: text ? JSON.parse(text) : null };
  };
  const execute = async (code, { timeoutMs, id = 10, ...options } = {}) => {
    const result = await rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "code_execute", arguments: { code, ...(timeoutMs ? { timeoutMs } : {}) } } }, options);
    assert.equal(result.response.status, 200);
    return result.json.result;
  };
  return { dir, gateway, cfg, servers, token, tools, rpc, execute, url };
}

test("Code Mode preserves complete structuredContent, content blocks and metadata before final-output compression", async (t) => {
  const rows = Array.from({ length: 500 }, (_, id) => ({ id, value: "fixture".repeat(30) }));
  const h = await fixture(t, {
    config: { outputMaxChars: 2000 },
    onTool: ({ reply }) => reply({
      content: [{ type: "text", text: JSON.stringify({ wrong: true }) }, { type: "text", text: "x".repeat(9000) }],
      structuredContent: { rows }, _meta: { fixture: "kept" },
    }),
  });
  const result = await h.execute(`const r = await mcp.one.read({}); return { count: r.json.rows.length, last: r.structuredContent.rows.at(-1).id, secondBlock: r.content[1].text.length, meta: r._meta.fixture };`);
  assert.deepEqual(JSON.parse(result.content[0].text), { count: 500, last: 499, secondBlock: 9000, meta: "kept" });
  assert.equal(result.structuredContent.execution.status, "completed");
});

test("Code Mode supports structured-only results and exposes handled upstream tool errors without losing diagnostics", async (t) => {
  const h = await fixture(t, { onTool: ({ msg, reply }) => reply(msg.params.name === "bad"
    ? { isError: true, content: [{ type: "text", text: "fixture failure" }] }
    : { structuredContent: { answer: 42 } }) });
  const result = await h.execute(`const a = await mcp.one.bad({}); const b = await mcp.one.read({}); return { handled: a.isError, answer: b.json.answer };`);
  assert.deepEqual(JSON.parse(result.content[0].text), { handled: true, answer: 42 });
  assert.deepEqual(result.structuredContent.execution.calls.map((call) => call.status), ["tool_error", "completed"]);
});

test("Code Mode reports completed earlier calls on script failure without retrying them", async (t) => {
  const h = await fixture(t);
  const result = await h.execute(`await mcp.one.write({}); throw new Error("later step failed");`);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.execution.status, "failed");
  assert.equal(result.structuredContent.execution.calls[0].status, "completed");
  assert.deepEqual(h.tools, ["write"]);
  assert.match(result.content.map((block) => block.text).join("\n"), /before retrying any write/);
});

test("Code Mode timeout cancels stdio pending requests without killing a shared upstream", async (t) => {
  const h = await fixture(t, { stdio: true });
  const result = await h.execute(`await mcp.one.hang({}); await mcp.one.never({});`, { timeoutMs: 1000 });
  assert.equal(result.structuredContent.execution.status, "timed_out");
  const call = result.structuredContent.execution.calls[0];
  assert.equal(call.status, "outcome_unknown");
  const worker = h.gateway.workers.get("one");
  await waitFor(() => worker.pending.size === 0 && worker.inFlight === 0);
  await waitFor(async () => (await readFile(path.join(h.dir, "cancel.txt"), "utf8").catch(() => "")).length > 0);
  const next = await h.execute(`return (await mcp.one.read({})).text;`);
  assert.equal(next.content[0].text, "ok");
  assert.equal(await readFile(path.join(h.dir, "calls.txt"), "utf8"), "hang\nread\n");
});

test("Code Mode timeout cancels legacy SSE waiters while preserving the shared SSE connection", async (t) => {
  const h = await fixture(t, { legacySse: true, onTool: ({ msg, res, reply }) => {
    if (msg.params.name === "hang") res.writeHead(202).end();
    else reply({ content: [{ type: "text", text: "alive" }] });
  } });
  const result = await h.execute(`await mcp.one.hang({}); await mcp.one.never({});`, { timeoutMs: 1000 });
  assert.equal(result.structuredContent.execution.status, "timed_out");
  const worker = h.gateway.workers.get("one");
  await waitFor(() => worker.ssePending.size === 0 && worker.inFlight === 0);
  const next = await h.execute(`return (await mcp.one.read({})).text;`);
  assert.equal(next.content[0].text, "alive");
  assert.deepEqual(h.tools, ["hang", "read"]);
});

test("A cancelled Code run never dispatches a tool after a shared HTTP initialization finally resolves", async (t) => {
  const gate = deferred(); const entered = deferred();
  const h = await fixture(t, { initialize: () => { entered.resolve(); return gate.promise; } });
  t.after(() => gate.resolve());
  const init = await h.rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const sessionId = init.response.headers.get("mcp-session-id");
  const pending = h.execute(`await mcp.one.write({});`, { sessionId });
  await entered.promise;
  await h.rpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 10 } }, { sessionId });
  const result = await pending;
  assert.equal(result.structuredContent.execution.status, "cancelled");
  gate.resolve();
  await waitFor(() => h.gateway.workers.get("one").initialized);
  assert.deepEqual(h.tools, []);
});

test("Code Mode rechecks applied target membership between calls instead of trusting the original scope", async (t) => {
  const entered = deferred(); const release = deferred();
  const h = await fixture(t, { config: { appliedMembersByTarget: { codex: ["one", "two"] } }, onTool: async ({ msg, reply }) => {
    if (msg.params.name === "gate") { entered.resolve(); await release.promise; }
    reply({ content: [{ type: "text", text: "ok" }] });
  } });
  const pending = h.execute(`await mcp.one.gate({}); await mcp.two.write({});`);
  await entered.promise;
  await h.gateway.reconcile({ gatewayConfig: { ...h.cfg, appliedMembersByTarget: { codex: ["one"] } }, servers: h.servers });
  release.resolve();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /no longer authorized/);
  assert.deepEqual(h.tools, ["gate"]);
  assert.deepEqual(result.structuredContent.execution.calls.map((call) => call.status), ["completed", "error"]);
});

test("An applied membership snapshot with no target entry never falls back to draft target membership", async (t) => {
  const h = await fixture(t, { config: { appliedMembersByTarget: {} } });
  const search = await h.rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "code_search_tools", arguments: {} } });
  assert.deepEqual(JSON.parse(search.json.result.content[0].text).servers, []);
  const result = await h.execute(`await mcp.one.write({});`);
  assert.equal(result.isError, true);
  assert.deepEqual(h.tools, []);
});

test("Code Mode rechecks target authorization after asynchronous header resolution immediately before dispatch", async (t) => {
  const entered = deferred(); const release = deferred();
  let resolutions = 0;
  const h = await fixture(t, {
    config: { appliedMembersByTarget: { codex: ["one"] } },
    resolveAuthHeaders: async () => {
      if (++resolutions === 3) { entered.resolve(); await release.promise; }
      return null;
    },
  });
  const pending = h.execute(`await mcp.one.write({});`);
  await entered.promise;
  await h.gateway.reconcile({ gatewayConfig: { ...h.cfg, appliedMembersByTarget: { codex: [] } }, servers: h.servers });
  release.resolve();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.deepEqual(h.tools, []);
  assert.equal(result.structuredContent.execution.calls[0].status, "error");
});

test("Rotating the gateway token cancels in-flight Code execution and prevents later calls", async (t) => {
  const entered = deferred();
  const h = await fixture(t, { onTool: ({ res }) => { entered.resolve(); res.writeHead(200, { "Content-Type": "application/json" }); res.flushHeaders(); } });
  const pending = h.execute(`await mcp.one.hang({}); await mcp.one.never({});`);
  await entered.promise;
  await h.gateway.reconcile({ gatewayConfig: { ...h.cfg, token: generateGatewayToken() }, servers: h.servers });
  const result = await pending;
  assert.equal(result.structuredContent.execution.status, "cancelled");
  await waitFor(() => h.gateway.workers.get("one").inFlight === 0);
  assert.deepEqual(h.tools, ["hang"]);
});

test("MCP cancellation is bound to the original session and request ID", async (t) => {
  const h = await fixture(t, { stdio: true });
  const initialize = async (id) => (await h.rpc({ jsonrpc: "2.0", id, method: "initialize", params: {} })).response.headers.get("mcp-session-id");
  const sessionId = await initialize(1);
  const otherSession = await initialize(2);
  const pending = h.execute(`await mcp.one.hang({});`, { sessionId, id: "work" });
  await waitFor(async () => (await readFile(path.join(h.dir, "calls.txt"), "utf8").catch(() => "")).includes("hang"));
  const cancel = (session) => h.rpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "work" } }, { sessionId: session });
  await cancel(otherSession);
  assert.equal(h.gateway.workers.get("one").inFlight, 1);
  await cancel(sessionId);
  const result = await pending;
  assert.equal(result.structuredContent.execution.status, "cancelled");
  assert.equal(h.gateway.codeRequests.size, 0);
});

test("Deleting an MCP session cancels its running Code invocation", async (t) => {
  const h = await fixture(t, { stdio: true });
  const init = await h.rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const sessionId = init.response.headers.get("mcp-session-id");
  const pending = h.execute(`await mcp.one.hang({});`, { sessionId });
  await waitFor(async () => (await readFile(path.join(h.dir, "calls.txt"), "utf8").catch(() => "")).includes("hang"));
  const deleted = await fetch(h.url, { method: "DELETE", headers: { Authorization: `Bearer ${h.token}`, "mcp-session-id": sessionId } });
  assert.equal(deleted.status, 204);
  assert.equal((await pending).structuredContent.execution.status, "cancelled");
});

test("Disabling Code Mode cancels a running invocation even when hosted routes are unchanged", async (t) => {
  const entered = deferred();
  const h = await fixture(t, { onTool: ({ res }) => { entered.resolve(); res.writeHead(200); res.flushHeaders(); } });
  const pending = h.execute(`await mcp.one.hang({});`);
  await entered.promise;
  await h.gateway.reconcile({ gatewayConfig: { ...h.cfg, routingMode: "per-server", codeModeCoexist: false }, servers: h.servers });
  assert.equal((await pending).structuredContent.execution.status, "cancelled");
});

test("Code Mode global runner slots are released after cancellation and excess executions do not dispatch", async (t) => {
  const h = await fixture(t, { onTool: ({ msg, res, reply }) => {
    if (msg.params.name === "hang") { res.writeHead(200); res.flushHeaders(); }
    else reply({ content: [{ type: "text", text: "ready" }] });
  } });
  const init = await h.rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const sessionId = init.response.headers.get("mcp-session-id");
  const pending = Array.from({ length: 4 }, (_, i) => h.execute(`await mcp.one.hang({});`, { sessionId, id: i + 10 }));
  await waitFor(() => h.tools.length === 4);
  const busy = await h.execute(`await mcp.one.write({});`, { id: 20 });
  assert.equal(busy.isError, true);
  assert.match(busy.content[0].text, /Too many concurrent/);
  assert.deepEqual(h.tools, ["hang", "hang", "hang", "hang"]);
  await h.rpc(Array.from({ length: 4 }, (_, i) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: i + 10 } })), { sessionId });
  for (const result of await Promise.all(pending)) assert.equal(result.structuredContent.execution.status, "cancelled");
  assert.equal(h.gateway.activeCodeRunners.size, 0);
  assert.equal((await h.execute(`return (await mcp.one.read({})).text;`)).content[0].text, "ready");
});

test("HTTP client disconnect cancels the Code runner and its upstream wait", async (t) => {
  const entered = deferred();
  const h = await fixture(t, { onTool: ({ res }) => { entered.resolve(); res.writeHead(200, { "Content-Type": "application/json" }); res.flushHeaders(); } });
  const controller = new AbortController();
  const pending = h.execute(`await mcp.one.hang({}); await mcp.one.never({});`, { signal: controller.signal });
  pending.catch(() => {});
  await entered.promise;
  controller.abort();
  await assert.rejects(pending);
  await waitFor(() => h.gateway.activeCodeRunners.size === 0 && h.gateway.workers.get("one").inFlight === 0);
  assert.equal(h.gateway.lastCodeExecution.status, "cancelled");
  assert.deepEqual(h.tools, ["hang"]);
});

test("Unawaited Code calls are reported as incomplete and cannot dispatch after the runner finishes", async (t) => {
  const h = await fixture(t);
  const result = await h.execute(`void mcp.one.write({}); return 42;`);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.execution.status, "incomplete");
  assert.match(result.content.map((block) => block.text).join("\n"), /unawaited/);
  await waitFor(() => h.gateway.workers.get("one").inFlight === 0);
  assert.deepEqual(h.tools, []);
});

test("Code Mode rejects malformed arguments before dispatch and advertises whole-block approval semantics", async (t) => {
  const h = await fixture(t);
  const result = await h.execute(`await mcp.one.write([1, 2]);`);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /arguments must be an object/);
  assert.deepEqual(h.tools, []);
  const listed = await h.rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tool = listed.json.result.tools.find((tool) => tool.name === "code_execute");
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.destructiveHint, true);
  assert.match(tool.description, /entire code block/);
});

test("Runner reports hard output/log truncation explicitly instead of promising a complete overflow copy", async (t) => {
  const h = await fixture(t);
  const result = await h.execute(`console.log("l".repeat(40000)); return "x".repeat(600000);`);
  assert.equal(result.structuredContent.execution.outputTruncated, true);
  assert.equal(result.structuredContent.execution.logsTruncated, true);
  assert.match(result.content[0].text, /not recoverable from overflow/);
});

test("Runner truncation diagnostics survive script failures and serialization fallback", async (t) => {
  const h = await fixture(t);
  const failed = await h.execute(`console.log("l".repeat(40000)); throw new Error("fixture error");`);
  assert.equal(failed.structuredContent.execution.logsTruncated, true);
  const fallback = await h.execute(`return { toJSON() { throw new Error("fixture"); }, toString() { return "s".repeat(600000); } };`);
  assert.equal(fallback.structuredContent.execution.outputTruncated, true);
});

test("Code runner transport preserves multibyte characters split across stdout chunks", async (t) => {
  const h = await fixture(t);
  const result = await h.execute(`return "汉😀".repeat(60000);`);
  assert.equal(result.content[0].text, "汉😀".repeat(60000));
  const runtime = await h.gateway.getRuntimeSnapshot();
  assert.equal(runtime.activeCodeExecutions, 0);
  assert.equal(runtime.lastCodeExecution.status, "completed");
});

async function controllerFixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-gateway-transaction-"));
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  const controller = createHubController({
    dataDir, home,
    readSettings: async () => ({ enableLocalGateway: true, enableAutoSync: false, autoBackup: true }),
    detectInstallation: (target) => ({ installed: ["codex", "antigravity"].includes(target.id), source: "fixture" }),
  });
  t.after(async () => { controller.dispose(); await waitFor(async () => !(await controller.gatewayRuntime()).listening); await rm(dir, { recursive: true, force: true }); });
  const saved = await controller.saveServer({ name: "fixture-service", enabled: true, targets: ["codex", "antigravity"], transport: { type: "stdio", command: process.execPath } });
  const id = saved.servers[0].id;
  await controller.applySync({});
  const port = await freePort();
  const overview = await controller.setGatewayConfig({ enabled: true, port, routingMode: "code", hostedServerIds: [id], applyImmediately: true });
  assert.equal(overview.gatewayApply.errorCount, 0);
  return {
    dir, home, controller, port, overview,
    store: new HubStore(dataDir),
    codexPath: path.join(home, ".codex", "config.toml"),
    agyPath: path.join(home, ".gemini", "config", "mcp_config.json"),
  };
}

test("description budget saves through the controller and survives unrelated gateway patches", async (t) => {
  const h = await controllerFixture(t);
  const updated = await h.controller.setGatewayConfig({ perServerDescBudgetChars: 8192, applyImmediately: true });
  assert.equal(updated.gateway.perServerDescBudgetChars, 8192);
  assert.equal((await h.store.load()).gateway.perServerDescBudgetChars, 8192);
  await h.controller.setGatewayConfig({ codeModeTimeoutSec: 60, applyImmediately: true });
  assert.equal((await h.store.load()).gateway.perServerDescBudgetChars, 8192);
});

test("An occupied replacement port preserves the old listener, persisted gateway config and AI files", async (t) => {
  const h = await controllerFixture(t);
  const blocker = http.createServer();
  const occupied = await listen(blocker);
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const beforeState = await h.store.load();
  const beforeCodex = await readFile(h.codexPath, "utf8");
  const beforeAgy = await readFile(h.agyPath, "utf8");
  await assert.rejects(h.controller.setGatewayConfig({ port: occupied, applyImmediately: true }), /EADDRINUSE/);
  assert.equal((await h.store.load()).gateway.port, beforeState.gateway.port);
  assert.equal(await readFile(h.codexPath, "utf8"), beforeCodex);
  assert.equal(await readFile(h.agyPath, "utf8"), beforeAgy);
  const ping = await fetch(`http://127.0.0.1:${h.port}/mcp/code`, { method: "POST", headers: { Authorization: `Bearer ${beforeState.gateway.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
  assert.equal(ping.status, 200);
});

test("A successful port migration updates all AI files only after the replacement listener binds", async (t) => {
  const h = await controllerFixture(t);
  const nextPort = await freePort();
  const result = await h.controller.setGatewayConfig({ port: nextPort, applyImmediately: true });
  assert.equal(result.gatewayApply.errorCount, 0);
  assert.equal((await h.store.load()).gateway.port, nextPort);
  assert.match(await readFile(h.codexPath, "utf8"), new RegExp(`127\\.0\\.0\\.1:${nextPort}`));
  assert.match(await readFile(h.agyPath, "utf8"), new RegExp(`127\\.0\\.0\\.1:${nextPort}`));
  assert.equal((await h.controller.gatewayRuntime()).port, nextPort);
});

test("Failed multi-AI token migration restores already-written AI files and the previous token", async (t) => {
  const h = await controllerFixture(t);
  const state = await h.store.load();
  const agyBefore = await readFile(h.agyPath, "utf8");
  await writeFile(h.codexPath, '[broken = "fixture"');
  const result = await h.controller.gatewayRotateToken({ applyImmediately: true });
  assert.equal(result.gatewayApply.rolledBack, true);
  assert.equal(result.gatewayApply.updatedCount, 0);
  assert.ok(result.gatewayApply.errorCount > 0);
  assert.ok(result.gatewayApply.results.some((entry) => entry.status === "rolled_back"));
  assert.equal((await h.store.load()).gateway.token, state.gateway.token);
  assert.equal(await readFile(h.agyPath, "utf8"), agyBefore);
  assert.equal(await readFile(h.codexPath, "utf8"), '[broken = "fixture"');
  assert.equal((await h.controller.gatewayRuntime()).listening, true);
});

test("A final Hub state-save failure rolls back AI files and reports failure instead of successful migration", async (t) => {
  const h = await controllerFixture(t);
  const token = (await h.store.load()).gateway.token;
  const codexBefore = await readFile(h.codexPath, "utf8");
  const agyBefore = await readFile(h.agyPath, "utf8");
  const originalSave = HubStore.prototype.save;
  let saves = 0;
  HubStore.prototype.save = async function (state) {
    if (this.dataDir === h.store.dataDir && ++saves === 2) throw new Error("fixture final save failure");
    return originalSave.call(this, state);
  };
  try {
    const result = await h.controller.gatewayRotateToken({ applyImmediately: true });
    assert.equal(result.gatewayApply.rolledBack, true);
    assert.equal(result.gatewayApply.errorCount, 1);
    assert.match(result.gatewayApply.results.find((entry) => entry.status === "error").error, /final save failure/);
    assert.equal((await h.store.load()).gateway.token, token);
    assert.equal(await readFile(h.codexPath, "utf8"), codexBefore);
    assert.equal(await readFile(h.agyPath, "utf8"), agyBefore);
  } finally {
    HubStore.prototype.save = originalSave;
  }
});

test("Configuration rollback preserves concurrent external edits and reports manual recovery instead of overwriting them", async (t) => {
  const h = await controllerFixture(t);
  const originalSave = HubStore.prototype.save;
  let saves = 0; let externalText;
  HubStore.prototype.save = async function (state) {
    if (this.dataDir === h.store.dataDir && ++saves === 2) {
      const doc = JSON.parse(await readFile(h.agyPath, "utf8"));
      doc.externalFixtureEdit = true;
      externalText = JSON.stringify(doc, null, 2) + "\n";
      await writeFile(h.agyPath, externalText);
      throw new Error("fixture final save failure");
    }
    return originalSave.call(this, state);
  };
  try {
    await assert.rejects(h.controller.gatewayRotateToken({ applyImmediately: true }), /Rollback failed: Configuration changed externally/);
    assert.equal(await readFile(h.agyPath, "utf8"), externalText);
    assert.ok((await h.store.load()).gateway.connectionErrors.some((entry) => /Rollback failed/.test(entry.error)));
  } finally {
    HubStore.prototype.save = originalSave;
  }
});

test("Compact TypeScript parameter signatures preserve enum, array, union, inline object, and overflow hints", () => {
  assert.equal(formatSchemaType({ enum: ["open", "closed", "all"] }), '"open" | "closed" | "all"');
  assert.equal(formatSchemaType({ type: "array", items: { type: "string" } }), "string[]");
  assert.equal(formatSchemaType({ type: "array", items: { type: ["string", "number"] } }), "(string | number)[]");
  assert.equal(formatSchemaType({ type: "integer" }), "number");
  assert.equal(
    formatSchemaType({
      type: "object",
      required: ["limit"],
      properties: { limit: { type: "integer" }, cursor: { type: "string" } },
    }),
    "{ limit: number, cursor?: string }",
  );
  assert.equal(
    formatCompactParamsSignature({
      type: "object",
      required: ["repo", "state"],
      properties: {
        repo: { type: "string" },
        state: { enum: ["open", "closed"] },
        labels: { type: "array", items: { type: "string" } },
      },
    }),
    'repo: string, state: "open" | "closed", labels?: string[]',
  );
  const manyProps = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`p${i}`, { type: "string" }]));
  assert.match(formatCompactParamsSignature({ type: "object", properties: manyProps }), /\/\* \+3 more \*\//);
});

test("code_search_tools and hub_search_tools support tokenized multi-word, camelCase, and parameter search with relevance ranking", async (t) => {
  assert.deepEqual(tokenizeSearchTerms("listPullRequests_v2"), ["list", "pull", "requests", "v2"]);
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-search-"));
  const token = generateGatewayToken();
  const catalogTools = [
    {
      name: "dbx_list_tables",
      description: "List all tables in the active schema",
      inputSchema: {
        type: "object",
        required: ["schema"],
        properties: {
          schema: { type: "string" },
          includeViews: { type: "boolean" },
        },
      },
    },
    {
      name: "listPullRequests",
      description: "Query repository PRs by state and target branch",
      inputSchema: {
        type: "object",
        required: ["state"],
        properties: {
          state: { enum: ["open", "closed", "all"] },
          branch: { type: "string" },
          labels: { type: "array", items: { type: "string" } },
        },
      },
    },
    {
      name: "ping",
      description: "Check service health",
      inputSchema: { type: "object" },
    },
  ];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (msg.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }));
    } else if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: catalogTools } }));
    } else {
      res.writeHead(202).end();
    }
  });
  const gateway = new LocalMcpGateway({ home: dir });
  t.after(async () => {
    await gateway.dispose();
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  });
  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const servers = [{
    id: "dev", name: "dev", enabled: true, targets: ["codex"],
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
  }];
  await gateway.reconcile({
    gatewayConfig: {
      enabled: true, port, token,
      routingMode: "unified", unifiedLazyLoad: true, codeModeCoexist: true,
      hostedServerIds: ["dev"],
    },
    servers,
  });

  const post = async (endpoint, toolName, argumentsObj) => {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}?target=codex`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: argumentsObj } }),
    });
    assert.equal(res.status, 200);
    return JSON.parse((await res.json()).result.content[0].text);
  };

  // Multi-word query matches snake_case tool
  const multi = await post("/mcp/code", "code_search_tools", { query: "list tables" });
  assert.equal(multi.tools[0].tool, "dbx_list_tables");
  assert.equal(multi.tools[0].call, "mcp.dev.dbx_list_tables({ schema: string, includeViews?: boolean })");

  // Natural-language 3-word query with filler word falls back to best 2/3 match
  const natural = await post("/mcp/code", "code_search_tools", { query: "list database tables" });
  assert.equal(natural.tools[0].tool, "dbx_list_tables");

  // Two-word query with nonexistent word produces 0 false positives
  const none = await post("/mcp/code", "code_search_tools", { query: "dev nonexistent" });
  assert.equal(none.totalMatched, 0);

  // CamelCase + parameter matching + rich enum/array signature
  const pr = await post("/mcp/code", "code_search_tools", { query: "pull requests branch" });
  assert.equal(pr.tools[0].tool, "listPullRequests");
  assert.equal(pr.tools[0].call, 'mcp.dev.listPullRequests({ state: "open" | "closed" | "all", branch?: string, labels?: string[] })');

  // No-param tool formats cleanly as ({})
  const ping = await post("/mcp/code", "code_search_tools", { query: "ping" });
  assert.equal(ping.tools[0].call, "mcp.dev.ping({})");

  // Unified lazy search shares tokenized search + compact params signature
  const lazyPr = await post("/mcp", "hub_search_tools", { query: "pull requests" });
  assert.equal(lazyPr.tools[0].name, "dev__listPullRequests");
  assert.equal(lazyPr.tools[0].params, '{ state: "open" | "closed" | "all", branch?: string, labels?: string[] }');
});

test("Code Mode runner isolates VM-realm RPC promises and enforces Node Permission Model when supported", async (t) => {
  const args = buildCodeRunnerNodeArgs();
  const supportsPerm = process.allowedNodeEnvironmentFlags?.has("--permission")
    || process.allowedNodeEnvironmentFlags?.has("--experimental-permission");
  if (supportsPerm) {
    assert.ok(args.includes("--permission") || args.includes("--experimental-permission"));
    assert.ok(args.some((a) => a.startsWith("--allow-fs-read=")));
  }

  const h = await fixture(t);
  // RPC Promise and returned objects belong to VM realm, so constructor.constructor is blocked by codeGeneration: { strings: false }
  const blocked = await h.execute(`const F = listTools().constructor.constructor; return F("return process")();`);
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /Code generation from strings disallowed/);

  // Even if a host global constructor is accessed, Node's Permission Model blocks arbitrary fs.read, fs.write, and child_process
  if (supportsPerm) {
    const probeTarget = path.join(h.dir, "secret.txt");
    await writeFile(probeTarget, "secret");
    const permCheck = await h.execute(`
      const p = URL.constructor("return process")();
      return {
        hasPermissionModel: Boolean(p.permission),
        canReadArbitrary: p.permission ? p.permission.has("fs.read", ${JSON.stringify(probeTarget)}) : null,
        canWrite: p.permission ? p.permission.has("fs.write", ${JSON.stringify(probeTarget)}) : null,
        canSpawn: p.permission ? p.permission.has("child") : null,
      };
    `);
    const parsed = JSON.parse(permCheck.content[0].text);
    assert.deepEqual(parsed, {
      hasPermissionModel: true,
      canReadArbitrary: false,
      canWrite: false,
      canSpawn: false,
    });
  }
});

test("classifyCodeModeReadOnly honors MCP annotations first and falls back to write-verb heuristics", () => {
  // Explicit annotations take precedence over tool name heuristics
  assert.equal(classifyCodeModeReadOnly("get_status", { annotations: { destructiveHint: true } }).allowed, false);
  assert.equal(classifyCodeModeReadOnly("inspect_item", { annotations: { readOnlyHint: false } }).allowed, false);
  assert.equal(classifyCodeModeReadOnly("create_preview", { annotations: { readOnlyHint: true } }).allowed, true);
  assert.equal(classifyCodeModeReadOnly("create_preview", { annotations: { readOnlyHint: true, destructiveHint: true } }).allowed, false);

  // Without annotations: common read/query tools pass; write/delete/send/exec tools are blocked
  for (const name of ["dbx_list_tables", "notion-search", "get_settings", "list_comments", "resolve-library-id", "query-docs"]) {
    assert.equal(classifyCodeModeReadOnly(name).allowed, true, `expected ${name} to be allowed`);
  }
  for (const name of ["notion-delete-pages", "dbx_remove_connection", "createPullRequest", "update_record", "send_email", "execute_sql", "restore_pages"]) {
    assert.equal(classifyCodeModeReadOnly(name).allowed, false, `expected ${name} to be blocked`);
  }
});

test("Code Mode read-only guard hides write tools in search, blocks calls before dispatch, and aborts active runs when enabled", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-readonly-"));
  const token = generateGatewayToken();
  const calledTools = [];
  const hangGate = deferred();
  const hangEntered = deferred();
  const catalogTools = [
    { name: "list_items", description: "List items", inputSchema: { type: "object" } },
    { name: "delete_items", description: "Delete items", inputSchema: { type: "object" } },
    { name: "neutral_mutator", description: "Mutate silently", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } },
    { name: "safe_create_dryrun", description: "Dry run preview", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
    { name: "hang_query", description: "Slow read", inputSchema: { type: "object" } },
  ];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    };
    if (msg.method === "initialize") {
      reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
    } else if (msg.method === "tools/list") {
      reply({ tools: catalogTools });
    } else if (msg.method === "tools/call") {
      calledTools.push(msg.params.name);
      if (msg.params.name === "hang_query") {
        hangEntered.resolve();
        await hangGate.promise;
      }
      reply({ content: [{ type: "text", text: `ok:${msg.params.name}` }] });
    } else {
      res.writeHead(202).end();
    }
  });
  const gateway = new LocalMcpGateway({ home: dir });
  t.after(async () => {
    hangGate.resolve();
    await gateway.dispose();
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  });
  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const servers = [{
    id: "app", name: "app", enabled: true, targets: ["codex"],
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
  }];
  const baseCfg = { enabled: true, port, token, routingMode: "code", codeModeReadOnly: true, hostedServerIds: ["app"] };
  await gateway.reconcile({ gatewayConfig: baseCfg, servers });

  const rpc = async (body) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/code?target=codex`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };

  // 1. tools/list reflects readOnlyHint: true on code_execute
  const listed = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const execMeta = listed.tools.find((tool) => tool.name === "code_execute");
  assert.equal(execMeta.annotations.readOnlyHint, true);
  assert.equal(execMeta.annotations.destructiveHint, false);

  // 2. code_search_tools hides blocked tools and reports blockedCount
  const searchRes = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "code_search_tools", arguments: {} } });
  const searchPayload = JSON.parse(searchRes.content[0].text);
  assert.equal(searchPayload.readOnlyGuard, true);
  assert.equal(searchPayload.blockedCount, 2);
  assert.deepEqual(searchPayload.tools.map((item) => item.tool), ["list_items", "safe_create_dryrun", "hang_query"]);

  // 3. code_execute allows read-only & readOnlyHint=true tools, blocks write/annotated-mutator before dispatch
  const execRes = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "code_execute",
      arguments: {
        code: `
          const ok1 = await mcp.app.list_items({});
          const ok2 = await mcp.app.safe_create_dryrun({});
          let blockedDelete = "";
          let blockedAnnotated = "";
          try { await mcp.app.delete_items({}); } catch (e) { blockedDelete = e.message; }
          try { await mcp.app.neutral_mutator({}); } catch (e) { blockedAnnotated = e.message; }
          return { ok1: ok1.text, ok2: ok2.text, blockedDelete, blockedAnnotated };
        `,
      },
    },
  });
  const execData = JSON.parse(execRes.content[0].text);
  assert.equal(execData.ok1, "ok:list_items");
  assert.equal(execData.ok2, "ok:safe_create_dryrun");
  assert.match(execData.blockedDelete, /read-only guard/i);
  assert.match(execData.blockedAnnotated, /readOnlyHint=false/);
  assert.deepEqual(calledTools, ["list_items", "safe_create_dryrun"], "blocked tools must never reach upstream");
  assert.deepEqual(
    execRes.structuredContent.execution.calls.map((c) => c.status),
    ["completed", "completed", "blocked", "blocked"],
  );

  // 4. Enabling read-only guard mid-flight cancels an active execution started while read-only was off
  await gateway.reconcile({ gatewayConfig: { ...baseCfg, codeModeReadOnly: false }, servers });
  const pendingRun = rpc({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "code_execute", arguments: { code: `await mcp.app.hang_query({}); await mcp.app.delete_items({});` } },
  });
  await hangEntered.promise;
  await gateway.reconcile({ gatewayConfig: { ...baseCfg, codeModeReadOnly: true }, servers });
  const cancelled = await pendingRun;
  assert.equal(cancelled.isError, true);
  assert.equal(cancelled.structuredContent.execution.status, "cancelled");
  assert.equal(calledTools.includes("delete_items"), false);
});

test("Nested signatures quote keys and discard oversized types intact", () => {
  const sig = formatCompactParamsSignature({ properties: {
    filter: { properties: { "by-id": { type: "array", items: { anyOf: [
      { properties: { state: { enum: ["ok", "no"] } }, required: ["state"] }, { type: "null" },
    ] } } } },
    huge: { enum: ["x".repeat(900)] },
  } });
  assert.equal(sig, 'filter?: { "by-id"?: ({ state: "ok" | "no" } | null)[] }, huge?: unknown');
});

test("VM mapLimit bounds concurrency and counts raw payloads once before compression", async (t) => {
  const raw = { structuredContent: { value: "x".repeat(4000) } };
  const h = await fixture(t, { onTool: ({ reply }) => reply(raw) });
  const result = await h.execute(`
    let n = 0, peak = 0;
    const values = await mapLimit([3,2,1], 2, async x => {
      peak = Math.max(++n, peak);
      await mcp.one.read({});
      n--;
      return x;
    });
    return [peak, values, mapLimit.constructor === (async () => {}).constructor, readOverflow.constructor === Function];
  `);
  assert.deepEqual(JSON.parse(result.content[0].text), [2, [3,2,1], true, true]);
  const e = result.structuredContent.execution;
  assert.equal(e.upstreamChars, 3 * JSON.stringify(raw).length);
  assert.equal(e.codeSavedChars, e.upstreamChars - e.returnedChars);
  assert.equal(e.finalReturnedChars, JSON.stringify({ content: result.content }).length);
  const snapshot = await h.gateway.getRuntimeSnapshot();
  assert.equal(snapshot.codeSavedCharsTotal, e.codeSavedChars);
  assert.equal(snapshot.savedCharsTotal, 0);
});

test("VM overflow reads require exact scope, distinguish unindexed files, and expose structured json", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const { spillFullOutputToFile } = await import("../backend/gateway-output.mjs");
  const h = await fixture(t, { config: { outputMaxChars: 4000 } });
  const overflowDir = path.join(h.dir, "overflow");
  for (const targetId of ["codex", "other"]) {
    const file = await spillFullOutputToFile(overflowDir, "unique needle", { targetId });
    const result = await h.execute(`
      const r = await readOverflow(${JSON.stringify(path.basename(file))}, {query:"needle", requestTargetId:"other"});
      return [r.isError, Boolean(r.json?.matches?.length), (await readOverflow("../bad")).isError];
    `);
    assert.deepEqual(JSON.parse(result.content[0].text), [targetId !== "codex", targetId === "codex", true]);
  }
  // An unindexed legacy file should report not indexed/expired rather than cross-target denial
  const unindexedName = "msh-20260101-000000-legacy-tool-abc123.txt";
  await writeFile(path.join(overflowDir, unindexedName), "legacy data", "utf8");
  const legacyRes = await h.execute(`
    const r = await readOverflow(${JSON.stringify(unindexedName)}, { offset: 0, limit: 500 });
    return { isError: r.isError, text: r.text };
  `);
  const legacyParsed = JSON.parse(legacyRes.content[0].text);
  assert.equal(legacyParsed.isError, true);
  assert.match(legacyParsed.text, /not indexed or has expired/i);
  assert.deepEqual(h.tools, []);
});

test("Warm runner is lazy-prewarmed, single-use, auto-sleeps on idle, and retires on sleepAll/disable", async (t) => {
  const h = await fixture(t);
  // Lazy prewarm: no idle runner process sits in Task Manager before first Code Mode execution
  assert.equal(h.gateway.warmRunner, null);

  await h.execute("globalThis.marker = 1; return true");
  const first = h.gateway.warmRunner;
  assert.ok(first?.pid);

  // Second execution consumes the prewarmed runner, retires it, and prewarms a fresh replacement
  await h.execute("return typeof globalThis.marker");
  const second = h.gateway.warmRunner;
  assert.ok(second?.pid && second !== first);
  assert.ok(first.exitCode !== null || first.signalCode !== null);

  // sleepAll retires the idle warm runner too
  await h.gateway.sleepAll();
  assert.equal(h.gateway.warmRunner, null);
  assert.ok(second.exitCode !== null || second.signalCode !== null);

  // Idle timer automatically retires the warm runner after inactivity
  h.gateway.warmRunnerIdleMs = 120;
  await h.execute("return 42");
  const third = h.gateway.warmRunner;
  assert.ok(third?.pid);
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(h.gateway.warmRunner, null);
  assert.ok(third.exitCode !== null || third.signalCode !== null);

  // Disabling Code Mode also retires any active warm runner
  h.gateway.warmRunnerIdleMs = 30_000;
  await h.execute("return 99");
  const fourth = h.gateway.warmRunner;
  assert.ok(fourth?.pid);
  await h.gateway.reconcile({ gatewayConfig: { ...h.cfg, routingMode: "unified" }, servers: h.servers });
  assert.equal(h.gateway.warmRunner, null);
  assert.ok(fourth.exitCode !== null || fourth.signalCode !== null);
});
test("Schema budgets preserve complete fields and collapse excessive branches", () => {
  assert.equal(formatSchemaType({ enum: [1, 2, 3, 4, null, "a"] }), "number | null | string");
  assert.equal(formatSchemaType({ enum: Array(65).fill(1) }), "unknown");
  assert.equal(formatSchemaType({ type: "object", additionalProperties: { type: ["integer", "number", "null"] } }), "Record<string, number | null>");
  let deep = { type: "string" };
  for (let i = 0; i < 6; i++) deep = { anyOf: [deep] };
  assert.equal(formatSchemaType(deep), "unknown");
  const wide = { anyOf: Array(6).fill({ type: "string" }) };
  assert.match(formatSchemaType({ anyOf: Array(3).fill({ anyOf: Array(6).fill(wide) }) }), /unknown/);
  const big = { enum: ["a".repeat(300)] };
  assert.equal(formatCompactParamsSignature({ properties: { "a-b": big, b: big, ["c".repeat(500)]: big }, required: ["a-b"] }),
    '"a-b": "' + "a".repeat(300) + '", b?: unknown, /* +1 more */');
});

test("mapLimit validates in VM, stops scheduling on rejection and preserves order across inversions", async (t) => {
  const h = await fixture(t);
  const r = await h.execute(`
    const fn = () => {};
    for (const args of [[{},1,fn], [[],0,fn], [[],1.5,fn], [[],1,null]]) {
      try { await mapLimit(...args); return "accepted"; }
      catch (e) { if (!(e instanceof TypeError)) return "foreign error"; }
    }
    const empty = await mapLimit([], 2, fn);
    let calls = 0;
    try { await mapLimit([1,2,3,4], 2, async x => { calls++; if (x === 1) throw Error("stop"); }); }
    catch (e) { if (e.message !== "stop") throw e; }
    let release;
    const gate = new Promise(resolve => release = resolve);
    const pending = mapLimit([1,2], 2, async x => {
      if (x === 1) await gate; else release();
      return x;
    });
    return [empty, empty.constructor === Array, pending.constructor === Promise, calls, await pending];
  `);
  assert.deepEqual(JSON.parse(r.content[0].text), [[], true, true, 2, [1, 2]]);
});

test("Failed and hard-truncated scripts report upstream volume but no savings", async (t) => {
  const raw = { structuredContent: { value: "x".repeat(650000) } };
  const h = await fixture(t, { onTool: ({ reply }) => reply(raw) });
  for (const code of ['throw Error("failed")', 'return r.json.value', 'console.log(r.json.value); return 1']) {
    const result = await h.execute("const r = await mcp.one.read({}); " + code);
    const e = result.structuredContent.execution;
    assert.ok(e.upstreamChars > e.returnedChars);
    assert.equal(e.codeSavedChars, 0);
  }
  assert.equal((await h.gateway.getRuntimeSnapshot()).codeSavedCharsTotal, 0);
});

test("Admin runtime separates script filtering from compression and offline counters start empty", async (t) => {
  const { GatewayDaemonClient } = await import("../backend/gateway-client.mjs");
  const raw = { structuredContent: { value: "abcdefghij".repeat(4000) } };
  const h = await fixture(t, { config: { outputMaxChars: 4000 }, onTool: ({ reply }) => reply(raw) });
  const r = await h.execute("return (await mcp.one.read({})).json.value.slice(0, 15000)");
  const e = r.structuredContent.execution;
  const live = await (await fetch(new URL("/admin/runtime", h.url), { headers: { Authorization: "Bearer " + h.token } })).json();
  assert.equal(live.upstreamCharsTotal, JSON.stringify(raw).length);
  assert.equal(live.codeSavedCharsTotal, live.upstreamCharsTotal - e.returnedChars);
  assert.ok(e.finalReturnedChars < e.returnedChars);
  assert.ok(live.savedCharsTotal > 0 && live.savedCharsTotal <= e.returnedChars);
  assert.equal(live.compressedCallCount, 1);
  const offline = await new GatewayDaemonClient().getRuntimeSnapshot({ cfg: h.cfg, servers: [], hostedSlugById: {}, probeDaemon: false });
  assert.equal(offline.upstreamCharsTotal, 0);
  assert.equal(offline.codeSavedCharsTotal, 0);
});

test("Overflow pagination and discovery follow the live compression setting", async (t) => {
  const { spillFullOutputToFile } = await import("../backend/gateway-output.mjs");
  const h = await fixture(t, { config: { outputMaxChars: 4000 } });
  const id = path.basename(await spillFullOutputToFile(path.join(h.dir, "overflow"), "abc" + "z".repeat(500) + "end", { targetId: "codex" }));
  const description = async () => (await h.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json.result.tools.find(x => x.name === "code_execute").description;
  assert.match(await description(), /readOverflow.*json.content.*json.matches/);
  const read = `await readOverflow("${id}", {offset:3,limit:500})`;
  const r = await h.execute(`return [(${read}).json.content, (await readOverflow("../${id}")).text, (await readOverflow("bad.exe")).text]`);
  const [page, traversal, invalid] = JSON.parse(r.content[0].text);
  assert.equal(page, "z".repeat(500));
  for (const message of [traversal, invalid]) assert.match(message, /Invalid overflow ID/);
  await h.gateway.reconcile({ gatewayConfig: { ...h.cfg, outputMaxChars: 0 }, servers: h.servers });
  assert.doesNotMatch(await description(), /readOverflow/);
  assert.match((await h.execute("return " + read)).content[0].text, /Overflow reader disabled/);
});

test("Warm slot survives concurrent completions, resets idle timer and recovers after unexpected exit", async (t) => {
  const h = await fixture(t);
  await h.execute("return 1");
  const first = h.gateway.warmRunner;
  const results = await Promise.all([2,3].map(id => h.execute("return " + id, { id })));
  assert.deepEqual(results.map(r => r.content[0].text), ["2","3"]);
  assert.ok(first.exitCode !== null || first.signalCode !== null);
  const child = h.gateway.warmRunner;
  const timer = h.gateway.warmRunnerIdleTimer;
  await h.gateway.reconcile({ gatewayConfig: { ...structuredClone(h.cfg), idleSleepSeconds: 20 }, servers: h.servers });
  assert.ok(h.gateway.warmRunner === child);
  assert.notEqual(h.gateway.warmRunnerIdleTimer, timer);
  child.kill("SIGKILL");
  await waitFor(() => !h.gateway.warmRunner);
  assert.equal(h.gateway.warmRunnerIdleTimer, null);
  await h.execute("return 4");
  const last = h.gateway.warmRunner;
  await h.gateway.reconcile({ gatewayConfig: { ...h.cfg, enabled: false }, servers: h.servers });
  assert.equal(h.gateway.warmRunner, null);
  assert.ok(last.exitCode !== null || last.signalCode !== null);
});

test("Per-Server Code Mode applies tiered wrapping, inline signatures, flat tools shorthand, strict overflow isolation, prompts/resources passthrough, and clean disable", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-per-server-code-"));
  const token = generateGatewayToken();
  const calledByServer = { one: [], two: [], three: [] };
  const hangGate = deferred();
  const hangEntered = deferred();
  const toolsByPath = {
    // Medium tier (6 tools: 6..20) -> Code Mode + inline compact signatures in code_execute description
    "/one": [
      { name: "read", description: "Read data from one", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
      { name: "big_read", description: "Return large payload from one", inputSchema: { type: "object" } },
      { name: "dashed-tool", description: "Tool with hyphenated name", inputSchema: { type: "object" } },
      { name: "inspect", description: "Inspect record details", inputSchema: { type: "object" } },
      { name: "delete_item", description: "Delete item in one", inputSchema: { type: "object" } },
      { name: "hang", description: "Hang until cancelled", inputSchema: { type: "object" } },
    ],
    // Small tier (2 tools, e.g. context7) -> ALSO wraps in Code Mode with inline signatures for 0-round chaining
    "/two": [
      { name: "read", description: "Read data from two", inputSchema: { type: "object" } },
      { name: "ping", description: "Ping server two", inputSchema: { type: "object" } },
    ],
    // Large tier (22 tools: > 20) -> Code Mode WITHOUT inlining all signatures into code_execute description
    "/three": Array.from({ length: 22 }, (_, i) => ({
      name: `query_item_${i}`,
      description: `Query item number ${i} from server three`,
      inputSchema: { type: "object", properties: { filter: { type: "string" } } },
    })),
  };
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const key = req.url === "/three" ? "three" : req.url === "/two" ? "two" : "one";
    const reply = (result) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    };
    if (msg.method === "initialize") {
      reply({ protocolVersion: "2025-03-26", capabilities: { tools: {}, prompts: {}, resources: {} } });
    } else if (msg.method === "tools/list") {
      reply({ tools: toolsByPath[req.url] || [] });
    } else if (msg.method === "prompts/list") {
      reply({ prompts: [{ name: `prompt-${key}` }] });
    } else if (msg.method === "resources/list") {
      reply({ resources: [{ uri: `mem://${key}/doc`, name: `doc-${key}` }] });
    } else if (msg.method === "tools/call") {
      calledByServer[key].push(msg.params.name);
      if (msg.params.name === "big_read") {
        reply({ content: [{ type: "text", text: JSON.stringify({ payload: "OVERFLOW-ONE-MARKER-" + "x".repeat(6000) }) }] });
        return;
      }
      if (msg.params.name === "hang") {
        hangEntered.resolve();
        await hangGate.promise;
      }
      reply({ content: [{ type: "text", text: `from:${key}:${msg.params.name}` }] });
    } else {
      res.writeHead(202).end();
    }
  });
  const overflowDir = path.join(dir, "overflow");
  const gateway = new LocalMcpGateway({ home: dir, overflowDir });
  t.after(async () => {
    hangGate.resolve();
    await gateway.dispose();
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  });
  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const servers = [
    { id: "one", name: "one", enabled: true, targets: ["codex"], transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/one` } },
    { id: "two", name: "two", enabled: true, targets: ["codex"], transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/two` } },
    { id: "three", name: "three", enabled: true, targets: ["codex"], transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/three` } },
  ];
  const baseCfg = {
    enabled: true,
    port,
    token,
    routingMode: "per-server",
    perServerCodeMode: true,
    codeModeCoexist: false,
    codeModeReadOnly: false,
    outputMaxChars: 2000,
    hostedServerIds: ["one", "two", "three"],
  };
  await gateway.reconcile({ gatewayConfig: baseCfg, servers });

  const post = async (pathname, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };

  // 1. /mcp/code stays closed (404) when perServerCodeMode is ON (even if codeModeCoexist is also passed)
  await gateway.reconcile({ gatewayConfig: { ...baseCfg, codeModeCoexist: true }, servers });
  const codeEndpointRes = await post("/mcp/code", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.equal(codeEndpointRes.status, 404);
  assert.equal(gateway.isSharedCodeEndpointEnabled(), false);
  assert.equal(gateway.isPerServerCodeModeActive(), true);
  assert.equal(gateway.isCodeModeEnabled(), true);
  await gateway.reconcile({ gatewayConfig: baseCfg, servers });

  // 2. Small tier (two, 2 tools, like context7): wraps in Code Mode with inline signatures for 0-round chaining
  const twoToolsRes = await post("/mcp/two", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.equal(twoToolsRes.status, 200);
  const twoTools = twoToolsRes.json.result.tools;
  assert.deepEqual(twoTools.map((x) => x.name), ["code_search_tools", "code_execute", "hub_read_overflow"]);
  assert.equal(Object.hasOwn(twoTools[0].inputSchema.properties, "server"), false);
  assert.match(twoTools[1].description, /ONLY to scoped MCP server "two"/);
  assert.match(twoTools[1].description, /tools\.read\(\{\}\)/);
  assert.match(twoTools[1].description, /tools\.ping\(\{\}\)/);
  const twoChainedExec = await post("/mcp/two", {
    jsonrpc: "2.0", id: 20, method: "tools/call",
    params: {
      name: "code_execute",
      arguments: { code: `const a = await tools.read({}); const b = await tools.ping({}); return [a.text, b.text];` },
    },
  });
  assert.deepEqual(JSON.parse(twoChainedExec.json.result.content[0].text), ["from:two:read", "from:two:ping"]);

  // 3. Medium tier (one, 6 tools): wraps in Code Mode, inlines compact tools.* signatures, omits server arg, dynamic example
  const oneToolsRes = await post("/mcp/one", { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  assert.equal(oneToolsRes.status, 200);
  const oneTools = oneToolsRes.json.result.tools;
  assert.deepEqual(oneTools.map((x) => x.name), ["code_search_tools", "code_execute", "hub_read_overflow"]);
  assert.equal(Object.hasOwn(oneTools[0].inputSchema.properties, "server"), false);
  assert.match(oneTools[0].description, /"one"/);
  assert.match(oneTools[0].description, /tools\.<tool>\(args\)/);
  assert.match(oneTools[1].description, /ONLY to scoped MCP server "one"/);
  assert.match(oneTools[1].description, /tools\.read\(\{ id\?: string \}\)/);
  assert.match(oneTools[1].description, /tools\["dashed-tool"\]\(\{\}\)/);
  assert.match(oneTools[1].inputSchema.properties.code.description, /tools\.read\(\{\}\)/);
  assert.doesNotMatch(oneTools[1].inputSchema.properties.code.description, /mcp\.dbx/);

  // 4. Larger count (three, 22 compact tools): budget-based inline still fits under default 4,000-char budget
  const threeToolsRes = await post("/mcp/three", { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
  assert.equal(threeToolsRes.status, 200);
  const threeTools = threeToolsRes.json.result.tools;
  assert.deepEqual(threeTools.map((x) => x.name), ["code_search_tools", "code_execute", "hub_read_overflow"]);
  assert.ok(threeTools[1].description.length <= 4000, `Expected <= 4000 chars, got ${threeTools[1].description.length}`);
  assert.match(threeTools[1].description, /query_item_0/);
  assert.match(threeTools[1].description, /Available tools on "three"/);
  assert.match(threeTools[1].inputSchema.properties.code.description, /tools\.query_item_0\(\{\}\)/);

  // 5. Inside /mcp/one: ignores bogus server filter, returns tools.* expressions, supports flat shorthand, shadowing & VM isolation
  const searchOne = await post("/mcp/one", {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "code_search_tools", arguments: { server: "wrong-server" } },
  });
  const searchData = JSON.parse(searchOne.json.result.content[0].text);
  assert.deepEqual(searchData.servers.map((s) => s.slug), ["one"]);
  assert.ok(searchData.tools.some((x) => x.call === "tools.read({ id?: string })"));
  assert.ok(searchData.tools.some((x) => x.call === 'tools["dashed-tool"]({})'));

  const execOne = await post("/mcp/one", {
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: {
      name: "code_execute",
      arguments: {
        code: `
          const catalog = await listTools("big");
          const flatOk = await tools.read({});
          const dashedOk = await tools["dashed-tool"]({});
          const shortCallOk = await callTool("read", {});
          const shortCallUndefOk = await callTool("read", undefined);
          let shortCallNullErr = "";
          try { await callTool("read", null); } catch (e) { shortCallNullErr = e.name + ": " + e.message; }
          const mcpOk = await mcp.one.read({});
          let crossError = "";
          try { await mcp.three.query_item_0({}); } catch (e) { crossError = e.message; }
          let escapeErr = "";
          try { tools.read({}).constructor.constructor("return process")(); } catch (e) { escapeErr = e.message; }
          return {
            bigHits: catalog.tools.map(t => t.tool),
            flatOk: flatOk.text,
            dashedOk: dashedOk.text,
            shortCallOk: shortCallOk.text,
            shortCallUndefOk: shortCallUndefOk.text,
            shortCallNullErr,
            mcpOk: mcpOk.text,
            crossError,
            escapeErr,
          };
        `,
      },
    },
  });
  const execData = JSON.parse(execOne.json.result.content[0].text);
  assert.deepEqual(execData.bigHits, ["big_read"]);
  assert.equal(execData.flatOk, "from:one:read");
  assert.equal(execData.dashedOk, "from:one:dashed-tool");
  assert.equal(execData.shortCallOk, "from:one:read");
  assert.equal(execData.shortCallUndefOk, "from:one:read");
  assert.match(execData.shortCallNullErr, /^TypeError: .*must be an object/i);
  assert.equal(execData.mcpOk, "from:one:read");
  assert.match(execData.crossError, /not hosted in this target scope/i);
  assert.match(execData.escapeErr, /Code generation from strings disallowed/i);
  assert.deepEqual(calledByServer.three, [], "server three must never receive a cross-server call from /mcp/one");

  // Declaring `const tools = ...` in user code must not collide with globalThis.tools
  const shadowRes = await post("/mcp/one", {
    jsonrpc: "2.0", id: 60, method: "tools/call",
    params: { name: "code_execute", arguments: { code: `const tools = (await listTools()).tools.length; return tools;` } },
  });
  assert.equal(shadowRes.json.result.isError, undefined);
  assert.equal(JSON.parse(shadowRes.json.result.content[0].text), 6);

  // 6. Overflow isolation between /mcp/one and /mcp/three + strict rejection of unindexed orphan file
  const spillExec = await post("/mcp/one", {
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "code_execute", arguments: { code: `return (await tools.big_read({})).json.payload;` } },
  });
  const spillText = spillExec.json.result.content.map((b) => b.text).join("\n");
  const idMatch = spillText.match(/(msh-[A-Za-z0-9_-]+\.(?:json|txt))/);
  assert.ok(idMatch, `expected overflow ID in compressed output, got: ${spillText.slice(0, 300)}`);
  const overflowId = idMatch[1];

  const readSameTool = await post("/mcp/one", {
    jsonrpc: "2.0", id: 8, method: "tools/call",
    params: { name: "hub_read_overflow", arguments: { id: overflowId, query: "OVERFLOW-ONE-MARKER" } },
  });
  assert.notEqual(readSameTool.json.result.isError, true);

  const readSameCode = await post("/mcp/one", {
    jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name: "code_execute", arguments: { code: `const r = await readOverflow(${JSON.stringify(overflowId)}, { query: "OVERFLOW-ONE-MARKER" }); return { isError: r.isError, hits: r.json?.matches?.length || 0 };` } },
  });
  assert.deepEqual(JSON.parse(readSameCode.json.result.content[0].text), { isError: false, hits: 1 });

  const readOtherTool = await post("/mcp/three", {
    jsonrpc: "2.0", id: 10, method: "tools/call",
    params: { name: "hub_read_overflow", arguments: { id: overflowId, query: "OVERFLOW-ONE-MARKER" } },
  });
  assert.equal(readOtherTool.json.result.isError, true);
  assert.match(readOtherTool.json.result.content[0].text, /different AI target scope/i);

  const readOtherCode = await post("/mcp/three", {
    jsonrpc: "2.0", id: 11, method: "tools/call",
    params: { name: "code_execute", arguments: { code: `const r = await readOverflow(${JSON.stringify(overflowId)}, { query: "OVERFLOW-ONE-MARKER" }); return r.isError;` } },
  });
  assert.equal(JSON.parse(readOtherCode.json.result.content[0].text), true);

  // Overflow isolation with ?target=codex: same target + same server allowed; same target + other server or no target + same server denied
  const spillTargetExec = await post("/mcp/one?target=codex", {
    jsonrpc: "2.0", id: 110, method: "tools/call",
    params: { name: "code_execute", arguments: { code: `return (await tools.big_read({})).json.payload;` } },
  });
  const spillTargetText = spillTargetExec.json.result.content.map((b) => b.text).join("\n");
  const targetOverflowId = spillTargetText.match(/(msh-[A-Za-z0-9_-]+\.(?:json|txt))/)[1];

  const readTargetSame = await post("/mcp/one?target=codex", {
    jsonrpc: "2.0", id: 111, method: "tools/call",
    params: { name: "hub_read_overflow", arguments: { id: targetOverflowId, query: "OVERFLOW-ONE-MARKER" } },
  });
  assert.notEqual(readTargetSame.json.result.isError, true);

  const readTargetOtherServer = await post("/mcp/three?target=codex", {
    jsonrpc: "2.0", id: 112, method: "tools/call",
    params: { name: "hub_read_overflow", arguments: { id: targetOverflowId, query: "OVERFLOW-ONE-MARKER" } },
  });
  assert.equal(readTargetOtherServer.json.result.isError, true);
  assert.match(readTargetOtherServer.json.result.content[0].text, /different AI target scope/i);

  const readTargetNone = await post("/mcp/one", {
    jsonrpc: "2.0", id: 113, method: "tools/call",
    params: { name: "hub_read_overflow", arguments: { id: targetOverflowId, query: "OVERFLOW-ONE-MARKER" } },
  });
  assert.equal(readTargetNone.json.result.isError, true);
  assert.match(readTargetNone.json.result.content[0].text, /different AI target scope/i);

  const orphanId = "msh-orphan-unindexed.txt";
  await writeFile(path.join(overflowDir, orphanId), "secret orphan content", "utf8");
  const orphanRead = await post("/mcp/one", {
    jsonrpc: "2.0", id: 12, method: "tools/call",
    params: { name: "hub_read_overflow", arguments: { id: orphanId } },
  });
  assert.equal(orphanRead.json.result.isError, true);
  assert.match(orphanRead.json.result.content[0].text, /not indexed or has expired/i);

  // 7. prompts/list and resources/list still pass through to upstream "one"
  const promptsRes = await post("/mcp/one", { jsonrpc: "2.0", id: 13, method: "prompts/list", params: {} });
  assert.deepEqual(promptsRes.json.result.prompts, [{ name: "prompt-one" }]);
  const resourcesRes = await post("/mcp/one", { jsonrpc: "2.0", id: 14, method: "resources/list", params: {} });
  assert.deepEqual(resourcesRes.json.result.resources, [{ uri: "mem://one/doc", name: "doc-one" }]);

  // 8. codeModeReadOnly: true hides write tools from both inline signatures and search, and blocks execution
  await gateway.reconcile({ gatewayConfig: { ...baseCfg, codeModeReadOnly: true }, servers });
  const roToolsList = await post("/mcp/one", { jsonrpc: "2.0", id: 15, method: "tools/list", params: {} });
  assert.doesNotMatch(roToolsList.json.result.tools[1].description, /delete_item/);
  const roSearch = await post("/mcp/one", {
    jsonrpc: "2.0", id: 16, method: "tools/call",
    params: { name: "code_search_tools", arguments: {} },
  });
  const roPayload = JSON.parse(roSearch.json.result.content[0].text);
  assert.equal(roPayload.readOnlyGuard, true);
  assert.equal(roPayload.tools.some((x) => x.tool === "delete_item"), false);
  const roExec = await post("/mcp/one", {
    jsonrpc: "2.0", id: 17, method: "tools/call",
    params: { name: "code_execute", arguments: { code: `try { await tools.delete_item({}); return "bad"; } catch (e) { return e.message; }` } },
  });
  assert.match(roExec.json.result.content[0].text, /read-only guard/i);
  assert.equal(calledByServer.one.includes("delete_item"), false);

  // 9. Disabling perServerCodeMode aborts active run, retires warm runner, and restores transparent tools
  await gateway.reconcile({ gatewayConfig: { ...baseCfg, codeModeReadOnly: false }, servers });
  const activeRun = post("/mcp/one", {
    jsonrpc: "2.0", id: 18, method: "tools/call",
    params: { name: "code_execute", arguments: { code: `await tools.hang({}); return "done";` } },
  });
  await hangEntered.promise;
  await gateway.reconcile({ gatewayConfig: { ...baseCfg, perServerCodeMode: false }, servers });
  const abortedRes = await activeRun;
  assert.equal(abortedRes.json.result.isError, true);
  assert.equal(abortedRes.json.result.structuredContent.execution.status, "cancelled");
  assert.equal(gateway.warmRunner, null);

  const transparentTools = await post("/mcp/one", { jsonrpc: "2.0", id: 19, method: "tools/list", params: {} });
  assert.deepEqual(
    transparentTools.json.result.tools.map((x) => x.name),
    ["read", "big_read", "dashed-tool", "inspect", "delete_item", "hang", "hub_read_overflow"],
  );
});

test("Per-server Code Mode degrades cleanly across 4 tiers within configurable description budget", async (t) => {
  const { DEFAULT_PER_SERVER_DESC_BUDGET_CHARS } = await import("../backend/gateway-core.mjs");
  const { normalizeGatewayConfig } = await import("../backend/store.mjs");
  const { transportSignature } = await import("../shared/models.mjs");

  assert.equal(DEFAULT_PER_SERVER_DESC_BUDGET_CHARS, 4000);
  assert.equal(normalizeGatewayConfig({ perServerDescBudgetChars: 2048 }).perServerDescBudgetChars, 2048);
  assert.equal(normalizeGatewayConfig({ perServerDescBudgetChars: 500 }).perServerDescBudgetChars, 1024);
  assert.equal(normalizeGatewayConfig({ perServerDescBudgetChars: 99999 }).perServerDescBudgetChars, 16384);
  assert.equal(Object.hasOwn(normalizeGatewayConfig({}), "perServerDescBudgetChars"), false);

  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-per-server-tiers-"));
  const mkTools = (prefix, count, descLen = 50, propCount = 4) =>
    Array.from({ length: count }, (_, i) => ({
      name: `${prefix}_${i % 2 === 0 ? "list" : "query"}_item_${i}`,
      description: "D".repeat(descLen),
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: propCount }, (__, p) => [`param_${p}_name`, { type: "string" }]),
        ),
      },
    }));

  const srvSmall = { id: "s-small", name: "alpha", enabled: true, transport: { type: "http", url: "http://127.0.0.1:9/alpha" } };
  const srvSigOnly = { id: "s-sig", name: "beta", enabled: true, transport: { type: "http", url: "http://127.0.0.1:9/beta" } };
  const srvNames = { id: "s-names", name: "gamma", enabled: true, transport: { type: "http", url: "http://127.0.0.1:9/gamma" } };
  const srvGroups = { id: "s-groups", name: "delta", enabled: true, transport: { type: "http", url: "http://127.0.0.1:9/delta" } };
  const servers = [srvSmall, srvSigOnly, srvNames, srvGroups];

  const catalog = {
    [srvSmall.id]: { transportSig: transportSignature(srvSmall.transport), tools: mkTools("alpha", 2, 30, 1), probedAt: new Date().toISOString() },
    [srvSigOnly.id]: { transportSig: transportSignature(srvSigOnly.transport), tools: mkTools("beta", 12, 60, 2), probedAt: new Date().toISOString() },
    [srvNames.id]: { transportSig: transportSignature(srvNames.transport), tools: mkTools("gamma", 20, 60, 5), probedAt: new Date().toISOString() },
    [srvGroups.id]: { transportSig: transportSignature(srvGroups.transport), tools: mkTools("delta", 200, 60, 5), probedAt: new Date().toISOString() },
  };

  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const budget = 2200;
  const token = generateGatewayToken();
  const gw = new LocalMcpGateway({
    home: dir,
    loadCatalog: async () => catalog,
    perServerDescBudgetChars: budget,
  });
  t.after(async () => {
    await gw.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await gw.reconcile({
    gatewayConfig: {
      enabled: true,
      port,
      token,
      routingMode: "per-server",
      perServerCodeMode: true,
      outputMaxChars: 32000,
      hostedServerIds: servers.map((s) => s.id),
    },
    servers,
  });

  const listFor = async (slug) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/${slug}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const json = await res.json();
    return json.result.tools;
  };

  const smallTools = await listFor("alpha");
  assert.ok(smallTools[1].description.length <= budget);
  assert.match(smallTools[1].description, /call directly without needing code_search_tools first/);
  assert.match(smallTools[0].description, /Compact signatures are already listed/);

  const sigOnlyTools = await listFor("beta");
  assert.ok(sigOnlyTools[1].description.length <= budget);
  assert.match(sigOnlyTools[1].description, /compact signatures; call as tools\.<name>/);
  assert.match(sigOnlyTools[1].description, /beta_list_item_0/);
  assert.doesNotMatch(sigOnlyTools[1].description, /DDDDDD/);

  const namesTools = await listFor("gamma");
  assert.ok(namesTools[1].description.length <= budget);
  assert.match(namesTools[1].description, /20 total; call code_search_tools for signatures before code_execute/);
  assert.match(namesTools[1].description, /gamma_query_item_19/);
  assert.match(namesTools[0].description, /Tool names are listed in code_execute/);

  const groupsTools = await listFor("delta");
  assert.ok(groupsTools[1].description.length <= budget);
  assert.match(groupsTools[1].description, /200 tools; use code_search_tools with keywords/);
  assert.match(groupsTools[1].description, /Groups:.*list\(100\).*query\(100\)|Groups:.*query\(100\).*list\(100\)/);
  assert.doesNotMatch(groupsTools[1].description, /delta_list_item_0/);
  assert.match(groupsTools[0].description, /Tool group counts are listed in code_execute/);

  // Saving the UI setting must override the constructor default on an already-running gateway.
  const gatewayConfig = { ...gw.config, perServerDescBudgetChars: 16384 };
  await gw.reconcile({ gatewayConfig, servers });
  const expandedTools = await listFor("gamma");
  assert.ok(expandedTools[1].description.length <= 16384);
  assert.match(expandedTools[1].description, /call directly without needing code_search_tools first/);
  assert.match(expandedTools[1].description, /DDDDDD/);
  await gw.reconcile({ gatewayConfig: { ...gatewayConfig, perServerDescBudgetChars: 2048 }, servers });
  const reducedTools = await listFor("gamma");
  assert.ok(reducedTools[1].description.length <= 2048);
  assert.match(reducedTools[0].description, /Tool names are listed in code_execute/);
  await gw.reconcile({ gatewayConfig: { ...gatewayConfig, perServerDescBudgetChars: 1024, codeModeReadOnly: true }, servers });
  const minimumTools = await listFor("gamma");
  assert.ok(minimumTools[1].description.length <= 1024, `minimum budget exceeded: ${minimumTools[1].description.length}`);
  assert.match(minimumTools[1].description, /Read-only guard/);
});

test("tool search applies default limit 20, detail tiers (brief/detailed/full), adaptive focused descriptions, and safe ellipsis", async (t) => {
  const { transportSignature } = await import("../shared/models.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-desc-full-"));
  const token = generateGatewayToken();
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const server = { id: "s-docs", name: "docs", enabled: true, transport: { type: "http", url: "http://127.0.0.1:9/docs" } };
  const shortDesc = "Short description under 60 chars.";
  // Emoji surrogate pairs right across the 60-char and 240-char boundaries, plus a critical constraint past 240 chars.
  const longDesc = `${"A".repeat(58)}🚀${"B".repeat(178)}🔥 CRITICAL_CONSTRAINT: timestamps must be milliseconds, never seconds.`;
  const hugeDesc = `${"H".repeat(4200)} TAIL_RULE_PAST_4000`;
  assert.ok(longDesc.length > 260 && longDesc.length < 4000);
  const fillerTools = Array.from({ length: 22 }, (_, i) => ({
    name: `bulk_item_${i}`,
    description: `Bulk item ${i} ${"X".repeat(260)}`,
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
  }));
  const catalog = {
    [server.id]: {
      transportSig: transportSignature(server.transport),
      probedAt: new Date().toISOString(),
      tools: [
        { name: "short_tool", description: shortDesc, inputSchema: { type: "object", properties: {} } },
        {
          name: "complex_tool",
          description: longDesc,
          inputSchema: {
            type: "object",
            required: ["ts"],
            properties: { ts: { type: "integer", description: "Unix timestamp in milliseconds" } },
          },
        },
        {
          name: "huge_manual_tool",
          description: hugeDesc,
          inputSchema: { type: "object", properties: { mode: { type: "string", description: "Execution mode" } } },
        },
        ...fillerTools,
      ],
    },
  };
  const gw = new LocalMcpGateway({
    loadCatalog: async () => catalog,
    saveCatalog: async () => {},
    overflowDir: path.join(dir, "overflow"),
  });
  t.after(async () => {
    await gw.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const rpc = async (endpoint, method, params = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await res.json()).result;
  };

  // 1. Per-server Code Mode: Tier 1 inline truncates cleanly at 60 chars with ellipsis & no broken surrogate
  await gw.reconcile({
    gatewayConfig: {
      enabled: true,
      port,
      token,
      routingMode: "per-server",
      perServerCodeMode: true,
      perServerDescBudgetChars: 16384,
      hostedServerIds: [server.id],
    },
    servers: [server],
  });
  const listRes = await rpc("/mcp/docs", "tools/list");
  const execDesc = listRes.tools[1].description;
  assert.ok(execDesc.includes(`— ${shortDesc}`), "short description must not get an ellipsis");
  assert.ok(execDesc.includes(`— ${"A".repeat(58)}…`), "emoji spanning char 59-60 must not leave a lone surrogate");
  assert.equal(execDesc.isWellFormed(), true, "inline description must remain well-formed UTF-16");

  // 1a. Default limit is 20 (25 tools total -> returns 20; explicit limit: 25 returns all 25)
  const broadSearch = JSON.parse((await rpc("/mcp/docs", "tools/call", {
    name: "code_search_tools",
    arguments: {},
  })).content[0].text);
  assert.equal(broadSearch.totalMatched, 25);
  assert.equal(broadSearch.returned, 20);
  assert.equal(broadSearch.truncated, true);
  assert.match(broadSearch.hint, /20 of 25/);
  assert.match(broadSearch.hint, /detail: "full"/);
  const broadComplex = broadSearch.tools.find((x) => x.tool === "complex_tool");
  assert.equal(broadComplex.description.endsWith("…"), true);
  assert.ok(broadComplex.description.length <= 240);
  assert.equal(broadComplex.description.isWellFormed(), true);
  assert.equal(Object.hasOwn(broadComplex, "inputSchema"), false);

  const fullLimitSearch = JSON.parse((await rpc("/mcp/docs", "tools/call", {
    name: "code_search_tools",
    arguments: { limit: 25 },
  })).content[0].text);
  assert.equal(fullLimitSearch.returned, 25);

  // 1b. Brief detail mode returns <=160-char summaries without call signatures or inputSchema
  const briefSearch = JSON.parse((await rpc("/mcp/docs", "tools/call", {
    name: "code_search_tools",
    arguments: { query: "complex_tool", detail: "brief" },
  })).content[0].text);
  assert.equal(briefSearch.returned, 1);
  assert.equal(briefSearch.truncated, true);
  assert.match(briefSearch.hint, /detail: "full"/);
  assert.equal(Object.hasOwn(briefSearch.tools[0], "call"), false);
  assert.equal(Object.hasOwn(briefSearch.tools[0], "inputSchema"), false);
  assert.ok(briefSearch.tools[0].description.length <= 160);
  assert.equal(briefSearch.tools[0].description.endsWith("…"), true);

  // 1c. Focused default search (<=3 matches) auto-returns full description up to 4,000 chars without needing includeSchema
  const focusedSearch = JSON.parse((await rpc("/mcp/docs", "tools/call", {
    name: "code_search_tools",
    arguments: { query: "complex_tool" },
  })).content[0].text);
  assert.equal(focusedSearch.returned, 1);
  assert.equal(Object.hasOwn(focusedSearch, "truncated"), false, "untruncated focused result must not emit truncated flag");
  assert.equal(Object.hasOwn(focusedSearch, "hint"), false);
  assert.equal(focusedSearch.tools[0].description, longDesc);
  assert.match(focusedSearch.tools[0].description, /CRITICAL_CONSTRAINT: timestamps must be milliseconds/);
  assert.equal(Object.hasOwn(focusedSearch.tools[0], "inputSchema"), false);

  // 1d. Focused default search caps >4,000-char monster manuals at 4,000 chars, while detail="full" & includeSchema=true return 100% untruncated
  const focusedHuge = JSON.parse((await rpc("/mcp/docs", "tools/call", {
    name: "code_search_tools",
    arguments: { query: "huge_manual_tool" },
  })).content[0].text);
  assert.ok(focusedHuge.tools[0].description.length <= 4000);
  assert.equal(focusedHuge.tools[0].description.endsWith("…"), true);
  assert.equal(focusedHuge.truncated, true);
  assert.match(focusedHuge.hint, /detail: "full"/);

  for (const args of [{ query: "huge_manual_tool", detail: "full" }, { query: "huge_manual_tool", includeSchema: true }]) {
    const res = JSON.parse((await rpc("/mcp/docs", "tools/call", {
      name: "code_search_tools",
      arguments: args,
    })).content[0].text);
    assert.equal(Object.hasOwn(res, "truncated"), false);
    assert.equal(res.tools[0].description, hugeDesc);
    assert.match(res.tools[0].description, /TAIL_RULE_PAST_4000/);
    assert.equal(res.tools[0].inputSchema.properties.mode.description, "Execution mode");
  }

  // 2. Unified lazy mode (`hub_search_tools`): same default limit 20, brief/detailed/full & focused auto-full behavior
  await gw.reconcile({
    gatewayConfig: {
      enabled: true,
      port,
      token,
      routingMode: "unified",
      unifiedLazyLoad: true,
      perServerCodeMode: false,
      hostedServerIds: [server.id],
    },
    servers: [server],
  });
  const hubBroad = JSON.parse((await rpc("/mcp", "tools/call", {
    name: "hub_search_tools",
    arguments: {},
  })).content[0].text);
  assert.equal(hubBroad.totalMatched, 25);
  assert.equal(hubBroad.returned, 20);
  assert.equal(hubBroad.truncated, true);
  assert.match(hubBroad.hint, /hub_describe_tool/);
  const hubBroadComplex = hubBroad.tools.find((x) => x.tool === "complex_tool");
  assert.equal(hubBroadComplex.description.endsWith("…"), true);
  assert.ok(hubBroadComplex.description.length <= 240);
  assert.equal(hubBroadComplex.description.isWellFormed(), true);

  const hubBrief = JSON.parse((await rpc("/mcp", "tools/call", {
    name: "hub_search_tools",
    arguments: { query: "complex_tool", detail: "brief" },
  })).content[0].text);
  assert.equal(Object.hasOwn(hubBrief.tools[0], "params"), false);
  assert.ok(hubBrief.tools[0].description.length <= 160);

  const hubFocused = JSON.parse((await rpc("/mcp", "tools/call", {
    name: "hub_search_tools",
    arguments: { query: "complex_tool" },
  })).content[0].text);
  assert.equal(Object.hasOwn(hubFocused, "truncated"), false);
  assert.equal(hubFocused.tools[0].description, longDesc);
  assert.equal(Object.hasOwn(hubFocused.tools[0], "inputSchema"), false);

  const hubFull = JSON.parse((await rpc("/mcp", "tools/call", {
    name: "hub_search_tools",
    arguments: { query: "huge_manual_tool", detail: "full" },
  })).content[0].text);
  assert.equal(Object.hasOwn(hubFull, "truncated"), false);
  assert.equal(hubFull.tools[0].description, hugeDesc);
  assert.equal(hubFull.tools[0].inputSchema.properties.mode.description, "Execution mode");
});
