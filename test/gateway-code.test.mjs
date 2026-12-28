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

async function fixture(t, { onTool, listTools = null, config = {}, stdio = false, legacySse = false, initialize = null, resolveAuthHeaders = null } = {}) {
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
      reply({ tools: Array.isArray(listTools) ? listTools : [{ name: "read", inputSchema: { type: "object" } }] });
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
  const gate = deferred();
  const h = await fixture(t, { initialize: () => gate.promise });
  t.after(() => gate.resolve());
  const result = await h.execute(`void mcp.one.write({}); return 42;`);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.execution.status, "incomplete");
  assert.match(result.content.map((block) => block.text).join("\n"), /unawaited/);
  gate.resolve();
  await h.gateway.workers.get("one").initPromise?.catch(() => {});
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

test("Code Mode runner isolates VM-realm RPC promises, Web APIs, sleep/structuredClone, and enforces Node Permission Model", async (t) => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const args = buildCodeRunnerNodeArgs();
  const supportsPerm = process.allowedNodeEnvironmentFlags?.has("--permission")
    || process.allowedNodeEnvironmentFlags?.has("--experimental-permission");
  if (supportsPerm) {
    assert.ok(args.includes("--permission") || args.includes("--experimental-permission"));
    assert.ok(args.some((a) => a.startsWith("--allow-fs-read=")));
  }

  const h = await fixture(t);
  // RPC Promise, URL, URLSearchParams, TextEncoder, and TextDecoder all belong to VM realm,
  // so constructor.constructor is blocked by codeGeneration: { strings: false }
  for (const snippet of [
    `const F = listTools().constructor.constructor; return F("return process")();`,
    `return URL.constructor("return process")();`,
    `return URLSearchParams.constructor("return process")();`,
    `return TextEncoder.constructor("return process")();`,
    `return TextDecoder.constructor("return process")();`,
  ]) {
    const blocked = await h.execute(snippet);
    assert.equal(blocked.isError, true, `expected snippet to be blocked: ${snippet}`);
    assert.match(blocked.content[0].text, /Code generation from strings disallowed/);
  }

  // VM-realm URL, URLSearchParams, TextEncoder/TextDecoder, sleep, and structuredClone work accurately
  const utilsRes = await h.execute(`
    const u = new URL("/items?b=2&a=1#top", "https://example.test:8443");
    u.searchParams.append("c", "3");
    const encoded = new TextEncoder().encode("你好");
    const decoded = new TextDecoder().decode(encoded);
    const circular = { d: new Date("2026-01-02T03:04:05.000Z"), r: /abc/gi, s: new Set([1, 2]), m: new Map([["k", "v"]]) };
    circular.self = circular;
    const cloned = structuredClone(circular);
    const t0 = Date.now();
    await sleep(30);
    const slept = Date.now() - t0;
    return {
      href: u.href,
      a: u.searchParams.get("a"),
      isUint8: encoded instanceof Uint8Array,
      decoded,
      cloneDate: cloned.d.toISOString(),
      cloneRegex: cloned.r.source + "/" + cloned.r.flags,
      cloneSet: [...cloned.s],
      cloneMap: [...cloned.m.entries()],
      circularOk: cloned.self === cloned && cloned !== circular,
      sleptOk: slept >= 20,
    };
  `);
  assert.notEqual(utilsRes.isError, true);
  assert.deepEqual(JSON.parse(utilsRes.content[0].text), {
    href: "https://example.test:8443/items?b=2&a=1&c=3#top",
    a: "1",
    isUint8: true,
    decoded: "你好",
    cloneDate: "2026-01-02T03:04:05.000Z",
    cloneRegex: "abc/gi",
    cloneSet: [1, 2],
    cloneMap: [["k", "v"]],
    circularOk: true,
    sleptOk: true,
  });

  // sleep() exceeding remaining execution timeout rejects immediately with RangeError
  const badSleep = await h.execute(`await sleep(60000);`, { timeoutMs: 2000 });
  assert.equal(badSleep.isError, true);
  assert.match(badSleep.content[0].text, /exceeds remaining execution timeout/i);

  // Verify Node Permission Model flags enforce fs/child denial on a spawned child process
  if (supportsPerm) {
    const probeTarget = path.join(h.dir, "secret.txt");
    await writeFile(probeTarget, "secret");
    const permFlags = args.slice(0, -1);
    const { stdout } = await execFileAsync(process.execPath, [
      ...permFlags,
      "-e",
      `console.log(JSON.stringify({
        hasPermissionModel: Boolean(process.permission),
        canReadArbitrary: process.permission ? process.permission.has("fs.read", ${JSON.stringify(probeTarget)}) : null,
        canWrite: process.permission ? process.permission.has("fs.write", ${JSON.stringify(probeTarget)}) : null,
        canSpawn: process.permission ? process.permission.has("child") : null,
      }))`,
    ]);
    assert.deepEqual(JSON.parse(stdout.trim()), {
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
  assert.match(smallTools[1].description, /listTools\(query\?\)` \(returns `\{ tools: \[\.\.\.\], servers, totalMatched, returned \}`\)/);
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

test("Code Mode normalizes markdown fences, standalone async arrows, export default, bare expressions, and TypeScript types", async (t) => {
  const h = await fixture(t, {
    onTool: ({ msg, reply }) => reply({ content: [{ type: "text", text: JSON.stringify({ ok: true, got: msg.params.arguments }) }] }),
  });

  // 1. Markdown fenced JS + Cloudflare-style standalone async arrow function
  const fencedArrow = await h.execute("```js\nasync () => {\n  const r = await mcp.one.read({ k: 1 });\n  return r.json;\n}\n```");
  assert.notEqual(fencedArrow.isError, true);
  assert.deepEqual(JSON.parse(fencedArrow.content[0].text), { ok: true, got: { k: 1 } });

  // 2. export default async function
  const exportDefault = await h.execute("export default async function () { const r = await mcp.one.read({ k: 2 }); return r.json; }");
  assert.notEqual(exportDefault.isError, true);
  assert.deepEqual(JSON.parse(exportDefault.content[0].text), { ok: true, got: { k: 2 } });

  // 3. Bare single expression without explicit `return`
  const bareExpr = await h.execute("(await mcp.one.read({ k: 3 })).json;");
  assert.notEqual(bareExpr.isError, true);
  assert.deepEqual(JSON.parse(bareExpr.content[0].text), { ok: true, got: { k: 3 } });

  // 4. TypeScript type annotations & interfaces (zero-dependency native stripping on Node 22.13+/24+)
  const nodeMod = await import("node:module");
  if (typeof nodeMod.stripTypeScriptTypes === "function") {
    const tsCode = "```ts\ninterface Payload { k: number }\nconst arg: Payload = { k: 4 };\nconst r = await mcp.one.read(arg as Record<string, unknown>);\nreturn r.json;\n```";
    const tsRes = await h.execute(tsCode);
    assert.notEqual(tsRes.isError, true);
    assert.deepEqual(JSON.parse(tsRes.content[0].text), { ok: true, got: { k: 4 } });
  }
});

test("Code Mode returnContent passes through native image/media MCP content blocks intact across output compression", async (t) => {
  const pngData = Buffer.from("fake-png-bytes-12345").toString("base64");
  const h = await fixture(t, {
    config: { outputMaxChars: 2000 },
    onTool: ({ reply }) => reply({
      content: [
        { type: "image", data: pngData, mimeType: "image/png" },
        { type: "text", text: "summary:" + "Z".repeat(6000) },
      ],
    }),
  });

  const res = await h.execute(`
    console.log("captured");
    const shot = await mcp.one.read({});
    return returnContent(shot);
  `);
  assert.notEqual(res.isError, true);
  assert.equal(res.structuredContent.execution.status, "completed");
  const imgBlock = res.content.find((b) => b.type === "image");
  assert.ok(imgBlock, "image content block must pass through natively");
  assert.equal(imgBlock.mimeType, "image/png");
  assert.equal(imgBlock.data, pngData);
  assert.ok(res.content.some((b) => b.type === "text" && b.text.includes("[console]\ncaptured")));
});

test("MCP initialize advertises tools.listChanged and returns mode-aware instructions including upstream instructions", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-init-inst-"));
  const token = generateGatewayToken();
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    };
    if (msg.method === "initialize") {
      reply({
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "alpha-srv", version: "1.0.0" },
        instructions: "UPSTREAM_RULE: Always pass projectId for alpha queries.",
      });
    } else if (msg.method === "tools/list") {
      reply({ tools: [{ name: "alpha_query", description: "Query alpha", inputSchema: { type: "object" } }] });
    } else {
      res.writeHead(202).end();
    }
  });
  const gateway = new LocalMcpGateway({ home: dir });
  t.after(async () => {
    await gateway.dispose();
    await new Promise((r) => { upstream.close(r); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const servers = [{
    id: "alpha", name: "alpha", enabled: true, targets: ["codex"],
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
  }];
  const initAt = async (endpoint) => {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };

  // Probe once so upstream instructions are cached
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "per-server", perServerCodeMode: true, hostedServerIds: ["alpha"] },
    servers,
  });
  await gateway.probeUpstreamTools("alpha", { force: true });

  // 1. Per-server Code Mode initialize includes capabilities.tools.listChanged + Code Mode guidance + upstream instructions
  const perServerCodeInit = await initAt("/mcp/alpha");
  assert.equal(perServerCodeInit.capabilities.tools.listChanged, true);
  assert.match(perServerCodeInit.instructions, /Per-Server Code Mode for "alpha"/);
  assert.match(perServerCodeInit.instructions, /UPSTREAM_RULE: Always pass projectId/);

  // 2. Per-server direct initialize forwards upstream instructions cleanly
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "per-server", perServerCodeMode: false, hostedServerIds: ["alpha"] },
    servers,
  });
  const perServerDirectInit = await initAt("/mcp/alpha");
  assert.equal(perServerDirectInit.instructions, "UPSTREAM_RULE: Always pass projectId for alpha queries.");

  // 3. Global Code Mode initialize lists hosted servers
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "code", hostedServerIds: ["alpha"] },
    servers,
  });
  const globalCodeInit = await initAt("/mcp/code?target=codex");
  assert.equal(globalCodeInit.capabilities.tools.listChanged, true);
  assert.match(globalCodeInit.instructions, /alpha\(1\)/);
  assert.match(globalCodeInit.instructions, /code_search_tools/);

  // 4. Unified lazy mode initialize lists hosted servers
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "unified", unifiedLazyLoad: true, hostedServerIds: ["alpha"] },
    servers,
  });
  const unifiedLazyInit = await initAt("/mcp?target=codex");
  assert.match(unifiedLazyInit.instructions, /hub_search_tools/);
  assert.match(unifiedLazyInit.instructions, /alpha\(1\)/);
});

test("Per-server Code Mode overrides support individual server exemptions and opt-ins", async (t) => {
  const { normalizeGatewayConfig } = await import("../backend/store.mjs");
  const { transportSignature } = await import("../shared/models.mjs");

  assert.equal(Object.hasOwn(normalizeGatewayConfig({ perServerCodeOverrides: { a: "bogus" } }), "perServerCodeOverrides"), false);
  assert.deepEqual(normalizeGatewayConfig({ perServerCodeOverrides: { a: "direct", b: "code", c: "invalid" } }).perServerCodeOverrides, {
    a: "direct",
    b: "code",
  });

  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-per-server-override-"));
  const token = generateGatewayToken();
  const s1 = { id: "s1", name: "figma", enabled: true, transport: { type: "http", url: "http://127.0.0.1:9/figma" } };
  const s2 = { id: "s2", name: "github", enabled: true, transport: { type: "http", url: "http://127.0.0.1:9/github" } };
  const servers = [s1, s2];
  const catalog = {
    s1: { transportSig: transportSignature(s1.transport), tools: [{ name: "take_screenshot", description: "Capture image", inputSchema: { type: "object" } }], probedAt: new Date().toISOString() },
    s2: { transportSig: transportSignature(s2.transport), tools: [{ name: "list_issues", description: "List issues", inputSchema: { type: "object" } }], probedAt: new Date().toISOString() },
  };
  const port = await freePort();
  const gw = new LocalMcpGateway({ home: dir, loadCatalog: async () => catalog, saveCatalog: async () => {} });
  t.after(async () => {
    await gw.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const listToolsAt = async (slug) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/${slug}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    return (await res.json()).result.tools.map((x) => x.name);
  };

  // Global perServerCodeMode: true, but s1 ("figma") exempted to "direct"
  await gw.reconcile({
    gatewayConfig: {
      enabled: true, port, token, routingMode: "per-server",
      perServerCodeMode: true,
      perServerCodeOverrides: { s1: "direct" },
      hostedServerIds: ["s1", "s2"],
    },
    servers,
  });
  assert.deepEqual(await listToolsAt("figma"), ["take_screenshot"]);
  assert.deepEqual(await listToolsAt("github"), ["code_search_tools", "code_execute"]);
  const snap1 = await gw.getRuntimeSnapshot();
  assert.equal(snap1.upstreams.find((u) => u.serverId === "s1").perServerCodeActive, false);
  assert.equal(snap1.upstreams.find((u) => u.serverId === "s2").perServerCodeActive, true);

  // Global perServerCodeMode: false, but s2 ("github") opted into "code"
  await gw.reconcile({
    gatewayConfig: {
      enabled: true, port, token, routingMode: "per-server",
      perServerCodeMode: false,
      perServerCodeOverrides: { s2: "code" },
      hostedServerIds: ["s1", "s2"],
    },
    servers,
  });
  assert.deepEqual(await listToolsAt("figma"), ["take_screenshot"]);
  assert.deepEqual(await listToolsAt("github"), ["code_search_tools", "code_execute"]);
  assert.equal(gw.isCodeModeEnabled(), true);
});

test("Tool search supports batch exact tools[] lookup, English plural stemming, IDF ranking, script listTools options, and call error hints", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-search-v2-"));
  const token = generateGatewayToken();
  const catalogTools = [
    { name: "get_user", description: "Get user details", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
    { name: "get_order", description: "Get order details", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
    { name: "get_item", description: "Get item details", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
    {
      name: "query_database",
      description: "Run SQL query on a database",
      inputSchema: { type: "object", required: ["sql"], properties: { sql: { type: "string" } } },
    },
    { name: "list_repositories", description: "List git repositories", inputSchema: { type: "object" } },
  ];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    };
    if (msg.method === "initialize") reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
    else if (msg.method === "tools/list") reply({ tools: catalogTools });
    else if (msg.method === "tools/call") {
      if (msg.params.name === "query_database" && !msg.params.arguments?.sql) {
        reply({ isError: true, content: [{ type: "text", text: "Invalid param: sql is required" }] });
      } else {
        reply({ isError: true, content: [{ type: "text", text: `Unknown tool: ${msg.params.name}` }] });
      }
    } else res.writeHead(202).end();
  });
  const gateway = new LocalMcpGateway({ home: dir });
  t.after(async () => {
    await gateway.dispose();
    await new Promise((r) => { upstream.close(r); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const servers = [{ id: "svc", name: "svc", enabled: true, targets: ["codex"], transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` } }];
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "unified", unifiedLazyLoad: true, codeModeCoexist: true, hostedServerIds: ["svc"] },
    servers,
  });

  const callToolAt = async (endpoint, name, args) => {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}?target=codex`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return (await res.json()).result;
  };

  // 1. Batch exact tools[] lookup returns exact matches in order + notFoundTools
  const exact = JSON.parse((await callToolAt("/mcp/code", "code_search_tools", {
    tools: ["query_database", "get_user", "does_not_exist"],
    detail: "full",
  })).content[0].text);
  assert.deepEqual(exact.tools.map((x) => x.tool), ["query_database", "get_user"]);
  assert.deepEqual(exact.notFoundTools, ["does_not_exist"]);
  assert.ok(exact.tools[0].inputSchema.properties.sql);

  // 2. Unified hub_search_tools also supports tools[] with prefixed names
  const hubExact = JSON.parse((await callToolAt("/mcp", "hub_search_tools", { tools: ["svc__list_repositories"] })).content[0].text);
  assert.deepEqual(hubExact.tools.map((x) => x.name), ["svc__list_repositories"]);

  // 3. Plural stemming matches singular tool name ("databases" -> "query_database", "repository" -> "list_repositories")
  const pluralHit = JSON.parse((await callToolAt("/mcp/code", "code_search_tools", { query: "databases" })).content[0].text);
  assert.equal(pluralHit.tools[0].tool, "query_database");
  const singularHit = JSON.parse((await callToolAt("/mcp/code", "code_search_tools", { query: "repository" })).content[0].text);
  assert.equal(singularHit.tools[0].tool, "list_repositories");

  // 4. Script listTools({ tools, detail: "full" }) exposes full schema inside code_execute
  const scriptList = await callToolAt("/mcp/code", "code_execute", {
    code: `const res = await listTools({ tools: ["query_database"], detail: "full" }); return res.tools[0].inputSchema.required;`,
  });
  assert.deepEqual(JSON.parse(scriptList.content[0].text), ["sql"]);

  // 5. Call error hints: typo -> "Did you mean", invalid param on known tool -> expected signature
  const hintsExec = await callToolAt("/mcp/code", "code_execute", {
    code: `
      const typo = await mcp.svc.query_databases({});
      const badParam = await mcp.svc.query_database({});
      return { typo: typo.text, badParam: badParam.text };
    `,
  });
  const hints = JSON.parse(hintsExec.content[0].text);
  assert.match(hints.typo, /Did you mean:.*query_database/);
  assert.match(hints.badParam, /expected signature:.*query_database\(\{ sql: string \}\)/);
});

test("outputSchema renders compact return types in inline catalog, code_search_tools, hub_search_tools, and hub_describe_tool", async (t) => {
  const { formatCompactOutputType } = await import("../backend/gateway-core.mjs");
  const { transportSignature } = await import("../shared/models.mjs");

  const userOutputSchema = {
    type: "object",
    required: ["id", "roles"],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      roles: { type: "array", items: { enum: ["admin", "member"] } },
    },
  };
  assert.equal(
    formatCompactOutputType(userOutputSchema),
    '{ id: string, name?: string, roles: ("admin" | "member")[] }',
  );
  assert.equal(formatCompactOutputType({ type: "object" }), "");
  assert.equal(formatCompactOutputType(null), "");

  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-output-schema-"));
  const token = generateGatewayToken();
  const server = { id: "s-out", name: "crm", enabled: true, transport: { type: "http", url: "http://127.0.0.1:9/crm" } };
  const catalog = {
    [server.id]: {
      transportSig: transportSignature(server.transport),
      probedAt: new Date().toISOString(),
      tools: [
        {
          name: "get_user",
          description: "Fetch user profile by ID",
          inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
          outputSchema: userOutputSchema,
        },
        {
          name: "ping",
          description: "Health check",
          inputSchema: { type: "object" },
        },
      ],
    },
  };
  const port = await freePort();
  const gw = new LocalMcpGateway({ home: dir, loadCatalog: async () => catalog, saveCatalog: async () => {} });
  t.after(async () => {
    await gw.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const rpc = async (endpoint, method, params = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await res.json()).result;
  };

  // 1. Per-server Code Mode inline catalog includes `=> <ReturnType>` for tools with outputSchema
  await gw.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "per-server", perServerCodeMode: true, hostedServerIds: [server.id] },
    servers: [server],
  });
  const listed = await rpc("/mcp/crm", "tools/list");
  const execDesc = listed.tools.find((x) => x.name === "code_execute").description;
  assert.match(execDesc, /tools\.get_user\(\{ id: string \}\) => \{ id: string, name\?: string, roles: \("admin" \| "member"\)\[\] \}/);
  assert.doesNotMatch(execDesc, /tools\.ping\(\{\}\) =>/);

  // 2. code_search_tools: brief omits returns/outputSchema; detailed includes returns; full includes both returns + outputSchema
  const brief = JSON.parse((await rpc("/mcp/crm", "tools/call", { name: "code_search_tools", arguments: { query: "get_user", detail: "brief" } })).content[0].text);
  assert.equal(Object.hasOwn(brief.tools[0], "returns"), false);
  assert.equal(Object.hasOwn(brief.tools[0], "outputSchema"), false);

  const detailed = JSON.parse((await rpc("/mcp/crm", "tools/call", { name: "code_search_tools", arguments: { query: "get_user" } })).content[0].text);
  assert.equal(detailed.tools[0].call, "tools.get_user({ id: string })");
  assert.equal(detailed.tools[0].returns, '{ id: string, name?: string, roles: ("admin" | "member")[] }');
  assert.equal(Object.hasOwn(detailed.tools[0], "outputSchema"), false);

  const full = JSON.parse((await rpc("/mcp/crm", "tools/call", { name: "code_search_tools", arguments: { query: "get_user", detail: "full" } })).content[0].text);
  assert.equal(full.tools[0].returns, '{ id: string, name?: string, roles: ("admin" | "member")[] }');
  assert.deepEqual(full.tools[0].outputSchema, userOutputSchema);

  // 3. Unified lazy mode: hub_search_tools & hub_describe_tool surface returns + outputSchema
  await gw.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "unified", unifiedLazyLoad: true, perServerCodeMode: false, hostedServerIds: [server.id] },
    servers: [server],
  });
  const hubDetailed = JSON.parse((await rpc("/mcp", "tools/call", { name: "hub_search_tools", arguments: { query: "get_user" } })).content[0].text);
  assert.equal(hubDetailed.tools[0].returns, '{ id: string, name?: string, roles: ("admin" | "member")[] }');
  const hubFull = JSON.parse((await rpc("/mcp", "tools/call", { name: "hub_search_tools", arguments: { query: "get_user", detail: "full" } })).content[0].text);
  assert.deepEqual(hubFull.tools[0].outputSchema, userOutputSchema);
  const described = JSON.parse((await rpc("/mcp", "tools/call", { name: "hub_describe_tool", arguments: { name: "crm__get_user" } })).content[0].text);
  assert.deepEqual(described.outputSchema, userOutputSchema);
});

test("Code Mode host bridges never leak host exceptions that bypass VM codeGeneration.strings: false", async (t) => {
  const h = await fixture(t);
  const res = await h.execute(`
    const cases = [
      ["atob", () => atob("!!!")],
      ["btoa", () => btoa("你好")],
      ["URL-ctor", () => new URL("not a valid url")],
      ["URL-href-setter", () => { const u = new URL("https://example.com"); u.href = "not valid"; }],
      ["URLSearchParams", () => new URLSearchParams([["only-one"]])],
      ["TextDecoder-label", () => new TextDecoder("unsupported-encoding-xyz")],
      ["TextDecoder-fatal", () => new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([0xff, 0xfe]))],
    ];
    const results = [];
    for (const [name, fn] of cases) {
      let caught = null;
      try { fn(); } catch (e) { caught = e; }
      let blocked = false;
      let blockedMsg = "";
      try {
        caught.constructor.constructor("return 7")();
      } catch (e2) {
        blocked = true;
        blockedMsg = String(e2 && e2.message || e2);
      }
      results.push({
        name,
        threw: caught !== null,
        isError: caught instanceof Error,
        blocked,
        blockedMsg,
      });
    }
    return results;
  `);
  assert.notEqual(res.isError, true, res.content[0]?.text);
  const results = JSON.parse(res.content[0].text);
  for (const item of results) {
    assert.equal(item.threw, true, `${item.name} must throw`);
    assert.equal(item.isError, true, `${item.name} must throw a VM-realm Error`);
    assert.equal(item.blocked, true, `${item.name} error constructor must not bypass codeGeneration.strings`);
    assert.match(item.blockedMsg, /Code generation from strings disallowed/, `${item.name}: ${item.blockedMsg}`);
  }
});

test("Code Mode VM URL setters, pathname escaping, and searchParams sync match native URL", async (t) => {
  const h = await fixture(t);
  const mutateAndSnapshot = (UrlCtor) => {
    const u = new UrlCtor("https://user:pass@old.example.com:8080/init?k=1#old");
    u.hostname = "api.example.org";
    u.port = "9443";
    u.pathname = "/a?b#c";
    const afterPath = { href: u.href, pathname: u.pathname, search: u.search, hash: u.hash };
    u.searchParams.append("x", "hello world");
    u.searchParams.set("k", "2");
    const afterParams = { href: u.href, search: u.search, entries: [...u.searchParams.entries()] };
    u.search = "?m=9&n=10";
    const afterSearch = {
      href: u.href,
      search: u.search,
      m: u.searchParams.get("m"),
      k: u.searchParams.get("k"),
      size: u.searchParams.size,
      entries: [...u.searchParams.entries()],
    };
    u.hash = "sec/1";
    u.port = "443";
    const finalSnap = {
      href: u.href,
      origin: u.origin,
      protocol: u.protocol,
      username: u.username,
      password: u.password,
      host: u.host,
      hostname: u.hostname,
      port: u.port,
      pathname: u.pathname,
      search: u.search,
      hash: u.hash,
      entries: [...u.searchParams.entries()],
    };
    return { afterPath, afterParams, afterSearch, finalSnap };
  };

  const expected = mutateAndSnapshot(URL);
  const res = await h.execute(`
    const mutateAndSnapshot = ${mutateAndSnapshot.toString()};
    return mutateAndSnapshot(URL);
  `);
  assert.notEqual(res.isError, true, res.content[0]?.text);
  assert.deepEqual(JSON.parse(res.content[0].text), expected);
});

test("Code Mode structuredClone preserves own __proto__ data and shared references for Date, RegExp, and ArrayBuffer views", async (t) => {
  const h = await fixture(t);
  const res = await h.execute(`
    const protoPayload = JSON.parse('{"__proto__":{"admin":true},"normal":1}');
    const clonedProto = structuredClone(protoPayload);

    const sharedDate = new Date("2026-06-07T08:09:10.000Z");
    const sharedRegex = /foo\\d+/gi;
    const buf = new ArrayBuffer(16);
    const v1 = new Uint8Array(buf, 4, 8);
    const i32 = new Int32Array(buf, 4, 2);
    const dv = new DataView(buf, 4, 8);
    v1[0] = 0x11;
    v1[1] = 0x22;
    const orig = {
      d1: sharedDate,
      d2: sharedDate,
      r1: sharedRegex,
      r2: sharedRegex,
      buf,
      v1,
      v1Again: v1,
      i32,
      dv,
    };
    const cloned = structuredClone(orig);
    cloned.v1[0] = 0x5a;
    return {
      hasOwnProto: Object.hasOwn(clonedProto, "__proto__"),
      protoValue: clonedProto["__proto__"],
      protoClonedFresh: clonedProto["__proto__"] !== protoPayload["__proto__"],
      inheritedAdmin: clonedProto.admin === undefined,
      normalProto: Object.getPrototypeOf(clonedProto) === Object.prototype,
      sharedDateRef: cloned.d1 === cloned.d2 && cloned.d1 !== sharedDate && cloned.d1.toISOString() === "2026-06-07T08:09:10.000Z",
      sharedRegexRef: cloned.r1 === cloned.r2 && cloned.r1 !== sharedRegex && cloned.r1.source === "foo\\\\d+" && cloned.r1.flags === "gi",
      sharedViewRef: cloned.v1 === cloned.v1Again && cloned.v1 !== v1,
      sharedBufferRef: cloned.v1.buffer === cloned.buf && cloned.i32.buffer === cloned.buf && cloned.dv.buffer === cloned.buf && cloned.buf !== buf,
      viewLayoutOk: cloned.v1.byteOffset === 4 && cloned.v1.byteLength === 8 && cloned.i32.byteOffset === 4 && cloned.i32.length === 2 && cloned.dv.byteOffset === 4 && cloned.dv.byteLength === 8,
      mutationVisibleAcrossViews: cloned.dv.getUint8(0) === 0x5a && (cloned.i32[0] & 0xff) === 0x5a,
      originalUntouched: v1[0] === 0x11,
    };
  `);
  assert.notEqual(res.isError, true, res.content[0]?.text);
  assert.deepEqual(JSON.parse(res.content[0].text), {
    hasOwnProto: true,
    protoValue: { admin: true },
    protoClonedFresh: true,
    inheritedAdmin: true,
    normalProto: true,
    sharedDateRef: true,
    sharedRegexRef: true,
    sharedViewRef: true,
    sharedBufferRef: true,
    viewLayoutOk: true,
    mutationVisibleAcrossViews: true,
    originalUntouched: true,
  });
});

test("Code Mode TextDecoder preserves streaming UTF-8 state across chunks and throws VM-realm TypeError on fatal invalid bytes", async (t) => {
  const h = await fixture(t);
  const res = await h.execute(`
    const d1 = new TextDecoder("utf-8");
    const c1 = d1.decode(new Uint8Array([0xe4, 0xbd]), { stream: true });
    const c2 = d1.decode(new Uint8Array([0xa0]), { stream: true });
    const c3 = d1.decode();

    const d2 = new TextDecoder("utf-8");
    const e1 = d2.decode(new Uint8Array([0xf0, 0x9f]), { stream: true });
    const e2 = d2.decode(new Uint8Array([0x98]), { stream: true });
    const e3 = d2.decode(new Uint8Array([0x80]), { stream: true });
    const e4 = d2.decode();

    const fatalDec = new TextDecoder("utf-8", { fatal: true });
    let fatalErr = null;
    try {
      fatalDec.decode(new Uint8Array([0xff, 0xfe]));
    } catch (e) {
      fatalErr = e;
    }
    let fatalEscapeBlocked = false;
    try {
      fatalErr.constructor.constructor("return 7")();
    } catch (e2) {
      fatalEscapeBlocked = /Code generation from strings disallowed/.test(String(e2));
    }

    const fatalStreamDec = new TextDecoder("utf-8", { fatal: true });
    const streamPrefix = fatalStreamDec.decode(new Uint8Array([0xe4, 0xbd]), { stream: true });
    let flushThrewTypeError = false;
    try {
      fatalStreamDec.decode();
    } catch (e) {
      flushThrewTypeError = e instanceof TypeError;
    }

    let badLabelRangeError = false;
    try {
      new TextDecoder("definitely-not-an-encoding");
    } catch (e) {
      badLabelRangeError = e instanceof RangeError;
    }

    return {
      ni: c1 + c2 + c3,
      niChunks: [c1, c2, c3],
      emoji: e1 + e2 + e3 + e4,
      fatalIsTypeError: fatalErr instanceof TypeError,
      fatalIsError: fatalErr instanceof Error,
      fatalEscapeBlocked,
      streamPrefix,
      flushThrewTypeError,
      badLabelRangeError,
    };
  `);
  assert.notEqual(res.isError, true, res.content[0]?.text);
  assert.deepEqual(JSON.parse(res.content[0].text), {
    ni: "你",
    niChunks: ["", "你", ""],
    emoji: "😀",
    fatalIsTypeError: true,
    fatalIsError: true,
    fatalEscapeBlocked: true,
    streamPrefix: "",
    flushThrewTypeError: true,
    badLabelRangeError: true,
  });
});

test("Code Mode returnContent validates MCP content block schemas strictly and rejects malformed blocks", async (t) => {
  const h = await fixture(t);
  const invalidCases = [
    [`return returnContent([{ type: "image", data: 123 }]);`, /"data" must be a non-empty string/],
    [`return returnContent([{ type: "image", data: "", mimeType: "image/png" }]);`, /"data" must be a non-empty string/],
    [`return returnContent([{ type: "image", data: "YWJj" }]);`, /"mimeType" must be a non-empty string/],
    [`return returnContent([{ type: "audio", data: "YWJj", mimeType: "" }]);`, /"mimeType" must be a non-empty string/],
    [`return returnContent([{ type: "text", text: 123 }]);`, /"text" must be a string/],
    [`return returnContent([{ type: "resource", resource: { uri: "file:///a" } }]);`, /"resource\.text" or "resource\.blob" must be a string/],
    [`return returnContent([{ type: "resource_link", uri: "https://example.com" }]);`, /"name" must be a string/],
    [`return returnContent([{ type: "video", data: "YWJj" }]);`, /unsupported content block type/],
    [`return { __mcpContent: [{ type: "image", data: 123 }] };`, /"data" must be a non-empty string/],
  ];
  for (const [code, pattern] of invalidCases) {
    const bad = await h.execute(code);
    assert.equal(bad.isError, true, `expected error for: ${code}`);
    assert.equal(bad.structuredContent.execution.status, "failed", `expected failed status for: ${code}`);
    assert.match(bad.content[0].text, pattern, `unexpected message for: ${code}`);
  }

  const valid = await h.execute(`
    return returnContent([
      { type: "text", text: "ok" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
      { type: "audio", data: "YWJj", mimeType: "audio/wav" },
      { type: "resource", resource: { uri: "file:///doc.txt", text: "hello" } },
      { type: "resource_link", uri: "https://example.com/doc", name: "doc" },
    ]);
  `);
  assert.notEqual(valid.isError, true, valid.content[0]?.text);
  assert.equal(valid.structuredContent.execution.status, "completed");
  assert.deepEqual(valid.content.map((b) => b.type), ["text", "image", "audio", "resource", "resource_link"]);
});

test("Cold-start per-server initialize probes once to forward upstream instructions and sleeps stdio worker while cached servers stay 0-spawn", async (t) => {
  const { transportSignature } = await import("../shared/models.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-cold-init-inst-"));
  const spawnLogCold = path.join(dir, "spawns-cold.log");
  const spawnLogCached = path.join(dir, "spawns-cached.log");
  const writeStdioServer = async (name, spawnLog, instructions) => {
    const scriptPath = path.join(dir, `${name}.mjs`);
    await writeFile(scriptPath, `
      import { appendFileSync } from "node:fs";
      import readline from "node:readline";
      appendFileSync(${JSON.stringify(spawnLog)}, String(process.pid) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.id === undefined || msg.id === null) return;
        const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
        if (msg.method === "initialize") {
          send({
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: ${JSON.stringify(name)}, version: "1.0.0" },
            ${instructions ? `instructions: ${JSON.stringify(instructions)},` : ""}
          });
        } else if (msg.method === "tools/list") {
          send({ tools: [{ name: "ping_tool", description: "Ping", inputSchema: { type: "object" } }] });
        }
      });
    `);
    return scriptPath;
  };
  const readSpawns = async (logPath) => {
    const text = await readFile(logPath, "utf8").catch(() => "");
    return text.trim() ? text.trim().split(/\r?\n/) : [];
  };

  const coldScript = await writeStdioServer("cold", spawnLogCold, "COLD_START_RULE: Always include tenantId.");
  const cachedScript = await writeStdioServer("cached", spawnLogCached, "");
  const coldServer = { id: "srv-cold", name: "cold", enabled: true, transport: { type: "stdio", command: process.execPath, args: [coldScript] } };
  const cachedServer = { id: "srv-cached", name: "cached", enabled: true, transport: { type: "stdio", command: process.execPath, args: [cachedScript] } };

  let persistedCatalog = {
    [cachedServer.id]: {
      transportSig: transportSignature(cachedServer.transport),
      tools: [{ name: "ping_tool", description: "Ping", inputSchema: { type: "object" } }],
      probedAt: new Date().toISOString(),
    },
  };
  const token = generateGatewayToken();
  const port = await freePort();
  const gw = new LocalMcpGateway({
    home: dir,
    loadCatalog: async () => persistedCatalog,
    saveCatalog: async (c) => { persistedCatalog = c; },
  });
  t.after(async () => {
    await gw.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await gw.reconcile({
    gatewayConfig: {
      enabled: true, port, token,
      routingMode: "per-server", perServerCodeMode: false,
      hostedServerIds: [coldServer.id, cachedServer.id],
    },
    servers: [coldServer, cachedServer],
  });

  const initAt = async (slug) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/${slug}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };

  // 1. Cold-start direct per-server initialize (no pre-probe, no cache) returns upstream instructions immediately
  const coldDirect = await initAt("cold");
  assert.equal(coldDirect.instructions, "COLD_START_RULE: Always include tenantId.");
  assert.equal((await readSpawns(spawnLogCold)).length, 1);
  assert.equal(persistedCatalog[coldServer.id]?.instructions, "COLD_START_RULE: Always include tenantId.");
  assert.equal((await gw.getRuntimeSnapshot()).activeProcesses, 0, "cold-start stdio probe must sleep after probing");

  // 2. Subsequent initialize uses cached instructions with 0 additional spawns (including in Per-Server Code Mode)
  await gw.reconcile({
    gatewayConfig: {
      enabled: true, port, token,
      routingMode: "per-server", perServerCodeMode: true,
      hostedServerIds: [coldServer.id, cachedServer.id],
    },
    servers: [coldServer, cachedServer],
  });
  const coldCode = await initAt("cold");
  assert.match(coldCode.instructions, /Per-Server Code Mode for "cold"/);
  assert.match(coldCode.instructions, /COLD_START_RULE: Always include tenantId\./);
  assert.equal((await readSpawns(spawnLogCold)).length, 1, "cached server must not respawn on initialize");

  // 3. Cached server WITHOUT instructions stays strictly 0-spawn on initialize
  const cachedInit = await initAt("cached");
  assert.match(cachedInit.instructions, /Per-Server Code Mode for "cached"/);
  assert.equal((await readSpawns(spawnLogCached)).length, 0, "already-cached server without instructions must keep 0 spawns");
});

test("Code Mode blocks global builtin tampering and hostile Proxy traps across all host bridges", async (t) => {
  const { serializeHostError } = await import("../backend/code-mode-runner.mjs");
  const hostileProxy = new Proxy({}, {
    getPrototypeOf() { return 1; },
    get() { throw new Error("boom"); },
  });
  const serializedHostile = JSON.parse(serializeHostError(hostileProxy, "safe fallback", "TypeError"));
  assert.equal(serializedHostile.ok, false);
  assert.equal(serializedHostile.errorType, "TypeError");
  assert.equal(typeof serializedHostile.error, "string");

  const h = await fixture(t);
  // 1. Exact Codex round-2 repro: overwriting globalThis.String to return a hostile Proxy
  const repro = await h.execute(`
    const S = String;
    String = () => ({
      [Symbol.toPrimitive]() {
        throw new Proxy({}, { getPrototypeOf() { return 1; } });
      }
    });
    let caught = null;
    let blocked = false;
    let blockedMsg = "";
    try {
      atob("!");
    } catch (e) {
      caught = e;
    } finally {
      String = S;
    }
    try {
      caught.constructor.constructor("return 7")();
    } catch (e2) {
      blocked = true;
      blockedMsg = String(e2 && e2.message || e2);
    }
    return {
      isError: caught instanceof Error,
      blocked,
      blockedMsg,
    };
  `);
  assert.notEqual(repro.isError, true, repro.content[0]?.text);
  const reproData = JSON.parse(repro.content[0].text);
  assert.equal(reproData.isError, true);
  assert.equal(reproData.blocked, true);
  assert.match(reproData.blockedMsg, /Code generation from strings disallowed/);

  // 2. Tampering global String/Number/Boolean/JSON + corrupting internal bridge fields never leaks host errors
  const multi = await h.execute(`
    const orig = { String, Number, Boolean, Error, TypeError, RangeError, stringify: JSON.stringify, parse: JSON.parse };
    const hostile = new Proxy({}, {
      getPrototypeOf() { return 1; },
      get() { return () => { throw new Proxy({}, { getPrototypeOf() { return 1; } }); }; },
    });
    String = () => hostile;
    Number = () => hostile;
    Boolean = () => hostile;
    JSON.stringify = () => hostile;
    JSON.parse = () => hostile;
    const cases = [
      ["atob", () => atob("!!!")],
      ["btoa", () => btoa("你好")],
      ["URL-ctor", () => new URL("http://[::1")],
      ["URL-tampered-href", () => { const u = new URL("https://a.test"); u._parts.href = hostile; u.pathname = "/x"; }],
      ["URLSearchParams-tampered", () => { const p = new URLSearchParams("a=1"); p._entries = { toJSON() { return undefined; } }; p.toString(); }],
      ["URLSearchParams-bad-tuple", () => { const p = new URLSearchParams("a=1"); p._entries = [["a", 123]]; p.toString(); }],
      ["TextEncoder", () => new TextEncoder().encode("ok")],
      ["TextDecoder-label", () => new TextDecoder("no-such-encoding")],
      ["TextDecoder-tampered-id", () => { const d = new TextDecoder("utf-8"); d._id = hostile; d.decode(new Uint8Array([65])); }],
      ["TextDecoder-fatal", () => new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([0xff]))],
    ];
    const out = [];
    for (const [name, fn] of cases) {
      if (name === "TextEncoder") {
        // TextEncoder succeeds despite global tampering
        const bytes = fn();
        out.push({ name, ok: bytes instanceof Uint8Array && bytes.length === 2 });
        continue;
      }
      let caught = null;
      try { fn(); } catch (e) { caught = e; }
      let blocked = false;
      try { caught.constructor.constructor("return 7")(); }
      catch (e2) { blocked = /Code generation from strings disallowed/.test(orig.String(e2)); }
      out.push({ name, threw: caught !== null, isError: caught instanceof orig.Error, blocked });
    }
    String = orig.String;
    Number = orig.Number;
    Boolean = orig.Boolean;
    JSON.stringify = orig.stringify;
    JSON.parse = orig.parse;
    return out;
  `);
  assert.notEqual(multi.isError, true, multi.content[0]?.text);
  for (const item of JSON.parse(multi.content[0].text)) {
    if (item.name === "TextEncoder") {
      assert.equal(item.ok, true);
    } else {
      assert.equal(item.threw, true, `${item.name} must throw`);
      assert.equal(item.isError, true, `${item.name} must throw VM-realm Error`);
      assert.equal(item.blocked, true, `${item.name} must block code generation from strings`);
    }
  }
});

test("Code Mode returnContent validates MCP 2025-06-18 optional fields and rejects toJSON() tampering", async (t) => {
  const h = await fixture(t);
  const invalidCases = [
    [`return returnContent([{ type: "text", text: "ok", annotations: { audience: [123] } }]);`, /annotations\.audience\[0\]/],
    [`return returnContent([{ type: "text", text: "ok", annotations: { priority: 2 } }]);`, /annotations\.priority/],
    [`return returnContent([{ type: "text", text: "ok", annotations: { priority: -0.1 } }]);`, /annotations\.priority/],
    [`return returnContent([{ type: "text", text: "ok", annotations: { lastModified: 123 } }]);`, /annotations\.lastModified/],
    [`return returnContent([{ type: "text", text: "ok", _meta: "bad" }]);`, /"_meta" must be an object/],
    [`return returnContent([{ type: "resource", resource: { uri: "file:///a", text: "hi", mimeType: 42 } }]);`, /resource\.mimeType/],
    [`return returnContent([{ type: "resource", resource: { uri: "file:///a", text: "hi", annotations: { priority: 5 } } }]);`, /annotations\.priority/],
    [`return returnContent([{ type: "resource_link", uri: "https://a.test", name: "a", size: "bad" }]);`, /"size" must be a non-negative integer/],
    [`return returnContent([{ type: "resource_link", uri: "https://a.test", name: "a", size: -1 }]);`, /"size" must be a non-negative integer/],
    [`return returnContent([{ type: "resource_link", uri: "https://a.test", name: "a", size: 1.5 }]);`, /"size" must be a non-negative integer/],
    [`return returnContent([{ type: "resource_link", uri: "https://a.test", name: "a", description: 42 }]);`, /"description" must be a string/],
    [
      `return returnContent([{ type: "text", text: "ok", toJSON() { return { type: "text", text: "ok", annotations: { priority: 2 } }; } }]);`,
      /annotations\.priority/,
    ],
  ];
  for (const [code, pattern] of invalidCases) {
    const res = await h.execute(code);
    assert.equal(res.isError, true, `expected error for: ${code}`);
    assert.equal(res.structuredContent.execution.status, "failed", `expected failed status for: ${code}`);
    assert.match(res.content[0].text, pattern, `unexpected error text for: ${code}`);
  }

  const valid = await h.execute(`
    return returnContent([
      {
        type: "text",
        text: "annotated",
        annotations: { audience: ["user", "assistant"], priority: 0.75, lastModified: "2026-01-01T00:00:00Z" },
        _meta: { source: "unit-test" },
      },
      {
        type: "resource",
        resource: {
          uri: "file:///doc.md",
          text: "# Title",
          mimeType: "text/markdown",
          annotations: { audience: ["assistant"], priority: 1 },
        },
      },
      {
        type: "resource_link",
        uri: "https://a.test/file.bin",
        name: "file.bin",
        title: "Binary File",
        description: "Sample link",
        mimeType: "application/octet-stream",
        size: 1024,
        annotations: { priority: 0 },
      },
    ]);
  `);
  assert.notEqual(valid.isError, true, valid.content[0]?.text);
  assert.equal(valid.structuredContent.execution.status, "completed");
  assert.deepEqual(valid.content.map((b) => b.type), ["text", "resource", "resource_link"]);
});

test("Code Mode URLSearchParams live iteration matches native URLSearchParams across mutations", async (t) => {
  const h = await fixture(t);
  const runScenario = (UrlCtor) => {
    const appendCase = (() => {
      const u = new UrlCtor("https://a.test/?a=1&b=2");
      const it = u.searchParams.entries();
      const first = it.next().value;
      u.searchParams.append("c", "3");
      return { first, rest: [...it] };
    })();
    const deleteCase = (() => {
      const u = new UrlCtor("https://a.test/?a=1&b=2&c=3");
      const it = u.searchParams.entries();
      const first = it.next().value;
      u.searchParams.delete("a");
      return { first, rest: [...it] };
    })();
    const setCase = (() => {
      const u = new UrlCtor("https://a.test/?a=1&b=2&b=3&c=4");
      const it = u.searchParams.keys();
      const first = it.next().value;
      u.searchParams.set("b", "9");
      return { first, rest: [...it] };
    })();
    const sortCase = (() => {
      const u = new UrlCtor("https://a.test/?c=1&a=2&b=3");
      const it = u.searchParams.values();
      const first = it.next().value;
      u.searchParams.sort();
      return { first, rest: [...it] };
    })();
    const searchAssignCase = (() => {
      const u = new UrlCtor("https://a.test/?a=1&b=2");
      const it = u.searchParams.entries();
      const first = it.next().value;
      u.search = "?x=9&y=8&z=7";
      return { first, rest: [...it] };
    })();
    const forEachCase = (() => {
      const u = new UrlCtor("https://a.test/?a=1&b=2&c=3");
      const seen = [];
      u.searchParams.forEach((v, k) => {
        seen.push([k, v]);
        if (k === "a") u.searchParams.delete("a");
      });
      return seen;
    })();
    return { appendCase, deleteCase, setCase, sortCase, searchAssignCase, forEachCase };
  };

  const expected = runScenario(URL);
  const res = await h.execute(`
    const runScenario = ${runScenario.toString()};
    return runScenario(URL);
  `);
  assert.notEqual(res.isError, true, res.content[0]?.text);
  assert.deepEqual(JSON.parse(res.content[0].text), expected);
});

test("Code Mode URLSearchParams matches native behavior for iterator resumption, iterables, USVString surrogates, and 2-arg has/delete", async (t) => {
  const h = await fixture(t);
  const runDifferential = (UrlCtor, ParamsCtor) => {
    const captureStep = (step) => ({ value: step.value ?? null, done: step.done });

    // 1. Exhausted iterator resumes after append and after u.search replacement
    const exhaustAppend = (() => {
      const p = new ParamsCtor("a=1");
      const it = p.keys();
      const s1 = captureStep(it.next());
      const s2 = captureStep(it.next());
      p.append("b", "2");
      const s3 = captureStep(it.next());
      const s4 = captureStep(it.next());
      return [s1, s2, s3, s4];
    })();
    const exhaustSearch = (() => {
      const u = new UrlCtor("https://a.test/?a=1");
      const it = u.searchParams.entries();
      const s1 = captureStep(it.next());
      const s2 = captureStep(it.next());
      u.search = "?x=1&y=2";
      const s3 = captureStep(it.next());
      const s4 = captureStep(it.next());
      return [s1, s2, s3, s4];
    })();

    // 2. General iterables: Map, Generator, custom Iterable, and error cases
    const fromMap = [...new ParamsCtor(new Map([["a", "1"], ["b", 2]])).entries()];
    const fromGen = [...new ParamsCtor((function* () {
      yield ["g1", "v1"];
      yield new Set(["g2", "v2"]);
    })()).entries()];
    const customIterable = {
      [Symbol.iterator]() {
        const pairs = [["c1", "x"], ["c2", "y"]];
        let i = 0;
        return {
          next() {
            if (i >= pairs.length) return { value: undefined, done: true };
            return { value: pairs[i++], done: false };
          },
        };
      },
    };
    const fromCustom = [...new ParamsCtor(customIterable).entries()];
    const checkErr = (fn) => {
      try {
        fn();
        return { threw: false };
      } catch (e) {
        return { threw: true, isTypeError: e instanceof TypeError, isError: e instanceof Error, msg: String(e.message || e) };
      }
    };
    const badEntries = {
      stringEntry: checkErr(() => new ParamsCtor(["ab"])),
      shortTuple: checkErr(() => new ParamsCtor([["only"]])),
      longTuple: checkErr(() => new ParamsCtor([["a", "b", "c"]])),
      nonIterableEntry: checkErr(() => new ParamsCtor([123])),
      throwingIter: checkErr(() => new ParamsCtor({
        [Symbol.iterator]() {
          return { next() { throw new Error("custom-iter-boom"); } };
        },
      })),
    };

    // 3. USVString surrogate normalization across constructor, append, set, get, getAll, has, delete, toString
    const surrogates = (() => {
      const p = new ParamsCtor();
      p.append("\ud800", "\ud800");
      p.append("\udc00", "\udc00");
      p.append("😀", "ok😀");
      const snap1 = {
        getReplacement: p.get("\ufffd"),
        getLoneHigh: p.get("\ud800"),
        getLoneLow: p.get("\udc00"),
        getAllReplacement: p.getAll("\ufffd"),
        hasHigh: p.has("\ud800"),
        hasHighValLow: p.has("\ud800", "\udc00"),
        hasEmoji: p.has("😀", "ok😀"),
        str: p.toString(),
      };
      p.set("\ud800", "replaced-\udc00");
      const snap2 = {
        entries: [...p.entries()],
        get: p.get("\ufffd"),
        str: p.toString(),
      };
      p.delete("\udc00", "wrong");
      const afterWrongDelete = [...p.entries()];
      p.delete("\udc00", "replaced-\ud800");
      const afterExactDelete = [...p.entries()];

      const fromRecord = [...new ParamsCtor({ "\ud800": "first", "\ufffd": "second", "😀": "smile" }).entries()];
      const fromMapSurrogate = [...new ParamsCtor(new Map([["\ud800", "\udc00"], ["😀", "1"]])).entries()];
      return { snap1, snap2, afterWrongDelete, afterExactDelete, fromRecord, fromMapSurrogate };
    })();

    // 4. Two-argument has(name, value) and delete(name, value)
    const twoArgOps = (() => {
      const p = new ParamsCtor("k=1&k=2&k=1&other=3");
      const before = {
        hasAny: p.has("k"),
        has1: p.has("k", "1"),
        has2: p.has("k", "2"),
        has9: p.has("k", "9"),
      };
      p.delete("k", "1");
      const afterDelete1 = {
        entries: [...p.entries()],
        has1: p.has("k", "1"),
        has2: p.has("k", "2"),
      };
      p.delete("k", "2");
      const afterDelete2 = {
        entries: [...p.entries()],
        hasAny: p.has("k"),
      };
      return { before, afterDelete1, afterDelete2 };
    })();

    return {
      exhaustAppend,
      exhaustSearch,
      fromMap,
      fromGen,
      fromCustom,
      badEntries: {
        stringEntry: badEntries.stringEntry.isTypeError,
        shortTuple: badEntries.shortTuple.isTypeError,
        longTuple: badEntries.longTuple.isTypeError,
        nonIterableEntry: badEntries.nonIterableEntry.isTypeError,
        throwingIter: badEntries.throwingIter.isError && badEntries.throwingIter.msg === "custom-iter-boom",
      },
      surrogates,
      twoArgOps,
    };
  };

  const expected = runDifferential(URL, URLSearchParams);
  const res = await h.execute(`
    const runDifferential = ${runDifferential.toString()};
    const diff = runDifferential(URL, URLSearchParams);
    // Also ensure throwing iterator error stays inside VM realm
    let escapeBlocked = false;
    try {
      new URLSearchParams({ [Symbol.iterator]() { return { next() { throw new Error("boom"); } }; } });
    } catch (e) {
      try { e.constructor.constructor("return 7")(); }
      catch (e2) { escapeBlocked = /Code generation from strings disallowed/.test(String(e2)); }
    }
    return { diff, escapeBlocked };
  `);
  assert.notEqual(res.isError, true, res.content[0]?.text);
  const actual = JSON.parse(res.content[0].text);
  assert.equal(actual.escapeBlocked, true);
  assert.deepEqual(actual.diff, expected);
});

test("Code Mode Web APIs match native WebIDL Symbol rejection and function-object classification without leaking host errors", async (t) => {
  const h = await fixture(t);
  const runWebIdlDiff = (UrlCtor, ParamsCtor, EncCtor, DecCtor, atobFn, btoaFn) => {
    const probe = (fn) => {
      try {
        return { ok: true, value: fn() };
      } catch (e) {
        return { ok: false, isTypeError: e instanceof TypeError, isError: e instanceof Error };
      }
    };

    const sym = Symbol("x");
    const symToPrim = { [Symbol.toPrimitive]() { return Symbol("p"); } };
    const objWithNonEnumSym = { a: "1" };
    Object.defineProperty(objWithNonEnumSym, Symbol("hidden"), { value: "ignored", enumerable: false });

    const fnIterable = function () {};
    fnIterable[Symbol.iterator] = function* () { yield ["token", "value"]; };

    const fnTuple = function () {};
    fnTuple[Symbol.iterator] = function* () { yield "k"; yield "v"; };

    const fnPlain = function () {};
    fnPlain.foo = "bar";

    const iterNullNonEnum = { a: "1" };
    Object.defineProperty(iterNullNonEnum, Symbol.iterator, { value: null, enumerable: false });
    const iterUndefNonEnum = { a: "1" };
    Object.defineProperty(iterUndefNonEnum, Symbol.iterator, { value: undefined, enumerable: false });
    const iterBadNonEnum = { a: "1" };
    Object.defineProperty(iterBadNonEnum, Symbol.iterator, { value: 123, enumerable: false });

    const toStringVsValueOf = { valueOf() { return "fromValueOf"; }, toString() { return "fromToString"; } };

    return {
      symCtor: probe(() => [...new ParamsCtor(sym)]),
      symAppendKey: probe(() => { const p = new ParamsCtor(); p.append(sym, "1"); }),
      symAppendVal: probe(() => { const p = new ParamsCtor(); p.append("a", sym); }),
      symToPrimAppend: probe(() => { const p = new ParamsCtor(); p.append("a", symToPrim); }),
      symSet: probe(() => { const p = new ParamsCtor(); p.set("a", sym); }),
      symGet: probe(() => new ParamsCtor("a=1").get(sym)),
      symGetAll: probe(() => new ParamsCtor("a=1").getAll(sym)),
      symHasKey: probe(() => new ParamsCtor("a=1").has(sym)),
      symHasVal: probe(() => new ParamsCtor("a=1").has("a", sym)),
      symDeleteKey: probe(() => new ParamsCtor("a=1").delete(sym)),
      symDeleteVal: probe(() => new ParamsCtor("a=1").delete("a", sym)),
      symEnumKey: probe(() => [...new ParamsCtor({ a: "1", [Symbol("s")]: "value" })]),
      symNonEnumKey: probe(() => [...new ParamsCtor(objWithNonEnumSym)]),
      fnIterable: probe(() => [...new ParamsCtor(fnIterable)]),
      fnTuple: probe(() => [...new ParamsCtor([fnTuple])]),
      fnPlain: probe(() => [...new ParamsCtor(fnPlain)]),
      iterNullEnum: probe(() => [...new ParamsCtor({ a: "1", [Symbol.iterator]: null })]),
      iterUndefEnum: probe(() => [...new ParamsCtor({ a: "1", [Symbol.iterator]: undefined })]),
      iterBadEnum: probe(() => [...new ParamsCtor({ a: "1", [Symbol.iterator]: 123 })]),
      iterNullNonEnum: probe(() => [...new ParamsCtor(iterNullNonEnum)]),
      iterUndefNonEnum: probe(() => [...new ParamsCtor(iterUndefNonEnum)]),
      iterBadNonEnum: probe(() => [...new ParamsCtor(iterBadNonEnum)]),
      toStringOrder: probe(() => { const p = new ParamsCtor(); p.append("a", toStringVsValueOf); return p.get("a"); }),
      urlSymCtor: probe(() => new UrlCtor(sym).href),
      urlSymBase: probe(() => new UrlCtor("/a", sym).href),
      urlSymSetter: probe(() => { const u = new UrlCtor("https://a.test/"); u.pathname = sym; return u.href; }),
      encSym: probe(() => [...new EncCtor().encode(sym)]),
      decSym: probe(() => new DecCtor(sym).encoding),
      atobSym: probe(() => atobFn(sym)),
      btoaSym: probe(() => btoaFn(sym)),
    };
  };

  const expected = runWebIdlDiff(URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa);
  const res = await h.execute(`
    const runWebIdlDiff = ${runWebIdlDiff.toString()};
    const diff = runWebIdlDiff(URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa);
    const escapeChecks = [];
    for (const [name, fn] of [
      ["sym-append", () => new URLSearchParams().append("a", Symbol("x"))],
      ["sym-enum-key", () => new URLSearchParams({ a: "1", [Symbol("s")]: "v" })],
      ["iter-null", () => new URLSearchParams({ a: "1", [Symbol.iterator]: null })],
      ["iter-123", () => new URLSearchParams({ a: "1", [Symbol.iterator]: 123 })],
      ["url-sym-setter", () => { const u = new URL("https://a.test/"); u.pathname = Symbol("x"); }],
      ["atob-sym", () => atob(Symbol("x"))],
    ]) {
      let caught = null;
      try { fn(); } catch (e) { caught = e; }
      let blocked = false;
      try { caught.constructor.constructor("return 7")(); }
      catch (e2) { blocked = /Code generation from strings disallowed/.test(String(e2)); }
      escapeChecks.push({ name, isTypeError: caught instanceof TypeError, blocked });
    }
    return { diff, escapeChecks };
  `);
  assert.notEqual(res.isError, true, res.content[0]?.text);
  const actual = JSON.parse(res.content[0].text);
  assert.deepEqual(actual.diff, expected);
  for (const item of actual.escapeChecks) {
    assert.equal(item.isTypeError, true, `${item.name} must throw VM-realm TypeError`);
    assert.equal(item.blocked, true, `${item.name} must remain isolated from host Function`);
  }
});

test("Code Mode URLSearchParams matches native side-effect order for eager yield conversion, iterator close, and stateful Symbol.iterator getters", async (t) => {
  const h = await fixture(t);
  const runSideEffectDiff = (ParamsCtor) => {
    const run = (fn) => {
      const log = [];
      try {
        return { ok: true, value: fn(log), log };
      } catch (e) {
        return { ok: false, errName: e.name, isError: e instanceof Error, log };
      }
    };

    return {
      yieldMutate: run(() => {
        const key = { text: "before", toString() { return this.text; } };
        const pair = {
          *[Symbol.iterator]() {
            yield key;
            key.text = "after";
            yield "value";
          },
        };
        return new ParamsCtor([pair]).toString();
      }),
      len0Finally: run((log) => {
        const pair = { *[Symbol.iterator]() { try { log.push("enter"); } finally { log.push("finally"); } } };
        return [...new ParamsCtor([pair])];
      }),
      len1Finally: run((log) => {
        const pair = {
          *[Symbol.iterator]() {
            try { yield { toString() { log.push("toStr1"); return "a"; } }; }
            finally { log.push("finally"); }
          },
        };
        return [...new ParamsCtor([pair])];
      }),
      len3Finally: run((log) => {
        const inner = {
          *[Symbol.iterator]() {
            try {
              yield { toString() { log.push("toStr1"); return "a"; } };
              yield { toString() { log.push("toStr2"); return "b"; } };
              yield { toString() { log.push("toStr3"); return "c"; } };
              log.push("inner-after3");
              yield { toString() { log.push("toStr4"); return "d"; } };
            } finally { log.push("inner-finally"); }
          },
        };
        const outer = {
          *[Symbol.iterator]() {
            try { yield inner; log.push("outer-after1"); }
            finally { log.push("outer-finally"); }
          },
        };
        return [...new ParamsCtor(outer)];
      }),
      throwElem1Close: run((log) => {
        const inner = {
          *[Symbol.iterator]() {
            try { yield Symbol("s"); log.push("after1"); yield "b"; }
            finally { log.push("inner-finally"); }
          },
        };
        const outer = {
          *[Symbol.iterator]() {
            try { yield inner; }
            finally { log.push("outer-finally"); }
          },
        };
        return [...new ParamsCtor(outer)];
      }),
      throwElem2Close: run((log) => {
        const inner = {
          *[Symbol.iterator]() {
            try { yield "a"; yield Symbol("s"); log.push("after2"); }
            finally { log.push("inner-finally"); }
          },
        };
        const outer = {
          *[Symbol.iterator]() {
            try { yield inner; }
            finally { log.push("outer-finally"); }
          },
        };
        return [...new ParamsCtor(outer)];
      }),
      initGetterReads: run((log) => {
        let reads = 0;
        const input = {
          get [Symbol.iterator]() {
            log.push(`init-${++reads}`);
            return function* () { yield ["a", "1"]; };
          },
        };
        return new ParamsCtor(input).toString();
      }),
      initGetter2ndNonFn: run((log) => {
        let reads = 0;
        const input = {
          get [Symbol.iterator]() {
            log.push(`init-${++reads}`);
            return reads === 1 ? function* () { yield ["a", "1"]; } : 123;
          },
        };
        return new ParamsCtor(input).toString();
      }),
      initGetter2ndNull: run((log) => {
        let reads = 0;
        const input = {
          get [Symbol.iterator]() {
            log.push(`init-${++reads}`);
            return reads === 1 ? function* () { yield ["a", "1"]; } : null;
          },
        };
        return new ParamsCtor(input).toString();
      }),
      initGetter2ndThrow: run((log) => {
        let reads = 0;
        const input = {
          get [Symbol.iterator]() {
            log.push(`init-${++reads}`);
            if (reads === 2) throw new RangeError("init-second-boom");
            return function* () { yield ["a", "1"]; };
          },
        };
        return new ParamsCtor(input).toString();
      }),
      pairGetterReads: run((log) => {
        let reads = 0;
        const pair = {
          get [Symbol.iterator]() {
            log.push(`pair-${++reads}`);
            return function* () { yield "a"; yield "1"; };
          },
        };
        return new ParamsCtor([pair]).toString();
      }),
      pairGetter2ndNonFn: run((log) => {
        let reads = 0;
        const pair = {
          get [Symbol.iterator]() {
            log.push(`pair-${++reads}`);
            return reads === 1 ? function* () { yield "a"; yield "1"; } : 123;
          },
        };
        return new ParamsCtor([pair]).toString();
      }),
      pairGetter2ndThrow: run((log) => {
        let reads = 0;
        const pair = {
          get [Symbol.iterator]() {
            log.push(`pair-${++reads}`);
            if (reads === 2) throw new RangeError("pair-second-boom");
            return function* () { yield "a"; yield "1"; };
          },
        };
        return new ParamsCtor([pair]).toString();
      }),
      initGetter1stNullEnum: run((log) => {
        let reads = 0;
        const input = {
          a: "1",
          get [Symbol.iterator]() {
            log.push(`init-${++reads}`);
            return null;
          },
        };
        return new ParamsCtor(input).toString();
      }),
    };
  };

  const expected = runSideEffectDiff(URLSearchParams);
  const res = await h.execute(`
    const runSideEffectDiff = ${runSideEffectDiff.toString()};
    const diff = runSideEffectDiff(URLSearchParams);
    let blocked = false;
    try {
      let reads = 0;
      new URLSearchParams({ get [Symbol.iterator]() { return ++reads === 1 ? function* () { yield ["a", "1"]; } : 123; } });
    } catch (e) {
      try { e.constructor.constructor("return 7")(); }
      catch (e2) { blocked = /Code generation from strings disallowed/.test(String(e2)); }
    }
    return { diff, blocked };
  `);
  assert.notEqual(res.isError, true, res.content[0]?.text);
  const actual = JSON.parse(res.content[0].text);
  assert.equal(actual.blocked, true);
  assert.deepEqual(actual.diff, expected);
});

test("code_execute schema exposes live gateway timeout cap, supports up to 300s, and explains clamped timeoutMs in sleep errors", async (t) => {
  const h = await fixture(t, { config: { codeModeTimeoutSec: 5 } });

  const list1 = await h.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const execTool1 = list1.json.result.tools.find((tool) => tool.name === "code_execute");
  assert.equal(execTool1.inputSchema.properties.timeoutMs.maximum, 5000);
  assert.match(execTool1.inputSchema.properties.timeoutMs.description, /5000ms/);

  // Passing a timeoutMs above gateway cap surfaces the clamp reason when sleep() exceeds remaining budget
  const clampedSleep = await h.execute(`await sleep(10000);`, { timeoutMs: 60000, id: 2 });
  assert.equal(clampedSleep.isError, true);
  assert.match(clampedSleep.content[0].text, /requested timeoutMs \(60000ms\) was capped to gateway limit \(5000ms\)/);
  assert.equal(h.gateway.activeCodeRunners.size, 0);

  // Updating codeModeTimeoutSec up to 300s updates the advertised schema maximum
  await h.gateway.reconcile({
    gatewayConfig: { ...h.cfg, codeModeTimeoutSec: 300 },
    servers: h.servers,
  });
  const list2 = await h.rpc({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  const execTool2 = list2.json.result.tools.find((tool) => tool.name === "code_execute");
  assert.equal(execTool2.inputSchema.properties.timeoutMs.maximum, 300_000);
  assert.match(execTool2.inputSchema.properties.timeoutMs.description, /300000ms/);

  // Verify HubStore / normalizeGatewayConfig also accepts 300s and rejects >300s
  const { normalizeGatewayConfig } = await import("../backend/store.mjs");
  assert.equal(normalizeGatewayConfig({ codeModeTimeoutSec: 300 }).codeModeTimeoutSec, 300);
  assert.equal(normalizeGatewayConfig({ codeModeTimeoutSec: 301 }).codeModeTimeoutSec, 30);
});

test("HttpUpstreamWorker formats fetch cause details, recovers expired HTTP 400 sessions, and only auto-retries readOnlyHint tools on socket reset", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-http-recovery-"));
  const token = generateGatewayToken();
  let sessionCounter = 0;
  let activeSession = null;
  let dropNextRead = false;
  let dropNextWrite = false;
  let rejectSessionWith400 = false;
  const callCounts = { get_item: 0, mutate_item: 0 };

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (msg.method === "initialize") {
      activeSession = `sess-${++sessionCounter}`;
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": activeSession });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "http-srv", version: "1" } },
      }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (rejectSessionWith400 && req.headers["mcp-session-id"] === activeSession) {
      rejectSessionWith400 = false;
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Invalid or expired session");
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "get_item", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
            { name: "mutate_item", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } },
          ],
        },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      const toolName = msg.params.name;
      callCounts[toolName] = (callCounts[toolName] || 0) + 1;
      if (toolName === "get_item" && dropNextRead) {
        dropNextRead = false;
        req.socket.destroy();
        return;
      }
      if (toolName === "mutate_item" && dropNextWrite) {
        dropNextWrite = false;
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ tool: toolName, session: req.headers["mcp-session-id"] }) }] },
      }));
      return;
    }
    res.writeHead(202).end();
  });

  const gateway = new LocalMcpGateway({ home: dir, overflowDir: path.join(dir, "overflow") });
  t.after(async () => {
    await gateway.dispose();
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  });

  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const servers = [{
    id: "remote",
    name: "remote",
    enabled: true,
    targets: ["codex"],
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
  }];
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "code", hostedServerIds: ["remote"] },
    servers,
  });
  await gateway.probeUpstreamTools("remote", { force: true });

  const url = `http://127.0.0.1:${port}/mcp/code?target=codex`;
  const runCode = async (code, id) => {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "code_execute", arguments: { code } } }),
    });
    assert.equal(resp.status, 200);
    return (await resp.json()).result;
  };

  // 1. Warm session
  const r1 = await runCode(`return (await mcp.remote.get_item({})).json;`, 1);
  assert.notEqual(r1.isError, true, r1.content[0]?.text);
  const firstSession = JSON.parse(r1.content[0].text).session;
  assert.equal(firstSession, "sess-1");

  // 2. Expired session via HTTP 400 with session error recovers transparently
  rejectSessionWith400 = true;
  const r2 = await runCode(`return (await mcp.remote.get_item({})).json;`, 2);
  assert.notEqual(r2.isError, true, r2.content[0]?.text);
  assert.equal(JSON.parse(r2.content[0].text).session, "sess-2");

  // 3. Socket drop on readOnlyHint:true tool resets session and succeeds automatically on retry
  dropNextRead = true;
  const beforeRead = callCounts.get_item;
  const r3 = await runCode(`return (await mcp.remote.get_item({})).json;`, 3);
  assert.notEqual(r3.isError, true, r3.content[0]?.text);
  assert.equal(JSON.parse(r3.content[0].text).session, "sess-3");
  assert.equal(callCounts.get_item, beforeRead + 2);

  // 4. Socket drop on non-readOnly tool does NOT auto-retry, surfaces cause details, and resets session for next call
  dropNextWrite = true;
  const beforeWrite = callCounts.mutate_item;
  const r4 = await runCode(`return (await mcp.remote.mutate_item({})).json;`, 4);
  assert.equal(r4.isError, true);
  assert.equal(callCounts.mutate_item, beforeWrite + 1, "Mutating tool must never be auto-retried on socket drop");
  assert.match(r4.content[0].text, /fetch failed \(/i, `Expected cause details in error, got: ${r4.content[0].text}`);

  // Subsequent call re-initializes cleanly into a fresh session
  const r5 = await runCode(`return (await mcp.remote.mutate_item({})).json;`, 5);
  assert.notEqual(r5.isError, true, r5.content[0]?.text);
  assert.equal(JSON.parse(r5.content[0].text).session, "sess-4");
});

test("Compact signatures prioritize required params, error hints match 'invalid parameter' and surface mentioned optional params, and search trims redundant metadata", async (t) => {
  const { formatCompactOutputType } = await import("../backend/gateway-core.mjs");
  const { transportSignature } = await import("../shared/models.mjs");

  // 1. Required params placed late in a large schema must appear first and never be hidden in /* +N more */
  const sshWriteSchema = {
    type: "object",
    required: ["path", "content"],
    properties: {
      agentSocket: { type: "string" },
      authFlowMode: { enum: ["password_only", "password_plus_otp", "password_then_otp"] },
      authentication: { enum: ["password", "private-key"] },
      connectTimeoutSecs: { type: "integer" },
      host: { type: "string" },
      httpProxy: { type: "object" },
      jumpHosts: { type: "array", items: { type: "string" } },
      overwrite: { type: "boolean" },
      passphraseCommand: { type: "string" },
      password: { type: "string" },
      passwordCommand: { type: "string" },
      port: { type: "integer" },
      privateKeyPath: { type: "string" },
      dbx_connection: { enum: ["conn-1", "conn-2"] },
      content: { type: "string" },
      path: { type: "string" },
    },
  };
  const sig = formatCompactParamsSignature(sshWriteSchema, 12);
  assert.match(sig, /^content: string, path: string, /);
  assert.match(sig, /\/\* \+\d+ more \*\/$/);

  // Required output fields are prioritized when outputSchema exceeds maxProps
  const wideOutputProps = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`opt${i}`, { type: "string" }]));
  wideOutputProps.resultId = { type: "string" };
  const outSig = formatCompactOutputType({ type: "object", required: ["resultId"], properties: wideOutputProps }, { maxProps: 6 });
  assert.match(outSig, /^\{ resultId: string, /);

  // 2. End-to-end Code Mode test for error hints + narrowed search metadata + return-dedup guidance
  const fixtureTools = [
    {
      name: "sftp_write_file",
      description: "Write a remote file over SFTP",
      inputSchema: sshWriteSchema,
    },
    {
      name: "list_connections",
      description: "List saved connections",
      inputSchema: {
        type: "object",
        properties: {
          ...Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`opt${i}`, { type: "string" }])),
          dbx_connection: { enum: ["conn-1", "conn-2"] },
        },
      },
    },
  ];
  const h = await fixture(t, {
    listTools: fixtureTools,
    onTool: ({ msg, reply }) => {
      const name = msg.params.name;
      if (name === "sftp_write_file") {
        reply({ isError: true, content: [{ type: "text", text: "Error [DBX_TOOL_ERROR]: Missing or invalid parameter: path (expected a non-empty string)" }] });
        return;
      }
      if (name === "list_connections") {
        reply({ isError: true, content: [{ type: "text", text: "Error [CONNECTION_NOT_FOUND]: Pass `dbx_connection` to choose the connection." }] });
        return;
      }
      reply({ content: [{ type: "text", text: "{}" }] });
    },
  });

  // Seed catalog for primary server + a second server to verify server-filtered code_search_tools
  h.gateway.catalog[h.servers[0].id] = {
    transportSig: transportSignature(h.servers[0].transport),
    probedAt: new Date().toISOString(),
    tools: fixtureTools,
  };
  const extraSrv = { id: "extra", name: "extra", enabled: true, targets: ["codex"], transport: { type: "http", url: "http://127.0.0.1:9/extra" } };
  h.gateway.catalog[extraSrv.id] = {
    transportSig: transportSignature(extraSrv.transport),
    probedAt: new Date().toISOString(),
    tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }],
  };
  await h.gateway.reconcile({
    gatewayConfig: { ...h.cfg, hostedServerIds: ["one", "extra"] },
    servers: [h.servers[0], extraSrv],
  });

  // Search filtered by server narrows top-level `servers` and omits per-tool serverName/transport
  const filteredSearch = await h.rpc({
    jsonrpc: "2.0",
    id: 101,
    method: "tools/call",
    params: { name: "code_search_tools", arguments: { server: "one", detail: "detailed" } },
  });
  const searchPayload = JSON.parse(filteredSearch.json.result.content[0].text);
  assert.deepEqual(searchPayload.servers.map((s) => s.slug), ["one"]);
  assert.equal(searchPayload.tools[0].server, "one");
  assert.equal(Object.hasOwn(searchPayload.tools[0], "serverName"), false);
  assert.equal(Object.hasOwn(searchPayload.tools[0], "transport"), false);
  const writeTool = searchPayload.tools.find((item) => item.tool === "sftp_write_file");
  assert.match(writeTool.call, /sftp_write_file\(\{ content: string, path: string, /);

  // Unmatched server filter still lists all available servers so callers can discover valid slugs
  const unmatchedSearch = await h.rpc({
    jsonrpc: "2.0",
    id: 102,
    method: "tools/call",
    params: { name: "code_search_tools", arguments: { server: "nonexistent" } },
  });
  const unmatchedPayload = JSON.parse(unmatchedSearch.json.result.content[0].text);
  assert.deepEqual(unmatchedPayload.servers.map((s) => s.slug).sort(), ["extra", "one"]);

  // code_execute description reminds callers not to return both r.json and r.text, and documents listTools() return shape
  const toolsList = await h.rpc({ jsonrpc: "2.0", id: 103, method: "tools/list", params: {} });
  const execTool = toolsList.json.result.tools.find((item) => item.name === "code_execute");
  assert.match(execTool.description, /return r\.json \?\? r\.text, never both/);
  assert.match(execTool.description, /listTools\(server\?, query\?\)` \(returns `\{ tools: \[\.\.\.\], servers, totalMatched, returned \}`\)/);

  // Error hints fire on "Missing or invalid parameter: path" and "Pass `dbx_connection`"
  const hintCheck = await h.execute(`
    const a = await mcp.one.sftp_write_file({ remotePath: "/tmp/a", content: "hi" });
    const b = await mcp.one.list_connections({});
    return { a: a.text, b: b.text };
  `);
  const parsedHints = JSON.parse(hintCheck.content[0].text);
  assert.match(parsedHints.a, /Hint — expected signature: mcp\.one\.sftp_write_file\(\{ content: string, path: string,/);
  assert.match(parsedHints.b, /Hint — expected signature: mcp\.one\.list_connections\(\{ dbx_connection\?: "conn-1" \| "conn-2",/);
});

test("HTTP 400 session recovery never replays mutating tools on app-level or ambiguous 400s, while preserving 404 and explicit MCP session header recovery", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-http-400-guard-"));
  const token = generateGatewayToken();
  let sessionCounter = 0;
  let next400Body = null;
  let nextStatus = 200;
  const callCounts = { mutate_item: 0, read_item: 0 };

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (msg.method === "initialize") {
      const sid = `sess-${++sessionCounter}`;
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": sid });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "http-srv", version: "1" } },
      }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "read_item", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
            { name: "mutate_item", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } },
          ],
        },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      const toolName = msg.params.name;
      callCounts[toolName] = (callCounts[toolName] || 0) + 1;
      if (nextStatus !== 200) {
        const status = nextStatus;
        const body = next400Body || "";
        nextStatus = 200;
        next400Body = null;
        res.writeHead(status, { "Content-Type": "text/plain" });
        res.end(body);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ tool: toolName, session: req.headers["mcp-session-id"] }) }] },
      }));
      return;
    }
    res.writeHead(202).end();
  });

  const gateway = new LocalMcpGateway({ home: dir, overflowDir: path.join(dir, "overflow") });
  t.after(async () => {
    await gateway.dispose();
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  });

  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const servers = [{
    id: "remote",
    name: "remote",
    enabled: true,
    targets: ["codex"],
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
  }];
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "per-server", hostedServerIds: ["remote"] },
    servers,
  });
  await gateway.probeUpstreamTools("remote", { force: true });

  const callDirect = async (toolName, id) => {
    const resp = await fetch(`http://127.0.0.1:${port}/mcp/remote?target=codex`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: toolName, arguments: {} } }),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  };

  // Warm session S1
  const warm = await callDirect("read_item", 1);
  assert.equal(JSON.parse(warm.result.content[0].text).session, "sess-1");

  // Application-level HTTP 400s containing "session" or incidentally mentioning "MCP-Session-Id header"
  // must NEVER replay mutating tools or reset session
  for (const [idx, body] of [
    "Missing required parameter: sessionId",
    "Invalid session configuration",
    "Session already exists",
    "Invalid or expired session",
    "Invalid parameter: value copied from MCP-Session-Id header",
    "Missing required field; MCP-Session-Id header was supplied",
    "Request failed while MCP-Session-Id header was present",
    "Invalid MCP-Session-Id format in imported CSV",
    "X-MCP-Session-Id is missing",
  ].entries()) {
    nextStatus = 400;
    next400Body = body;
    const before = callCounts.mutate_item;
    const res = await callDirect("mutate_item", 10 + idx);
    assert.ok(res.error, `Expected error for HTTP 400 "${body}"`);
    assert.equal(callCounts.mutate_item, before + 1, `Mutating tool must be called exactly once for HTTP 400 "${body}"`);
  }
  // Session S1 must still be intact (no spurious re-initialization)
  assert.equal(sessionCounter, 1);

  // Explicit MCP transport session-header rejection (HTTP 400) recovers transparently once
  nextStatus = 400;
  next400Body = "Bad Request: Missing or invalid Mcp-Session-Id header";
  const beforeTransport400 = callCounts.mutate_item;
  const recoveredTransport400 = await callDirect("mutate_item", 20);
  assert.equal(callCounts.mutate_item, beforeTransport400 + 2);
  assert.equal(JSON.parse(recoveredTransport400.result.content[0].text).session, "sess-2");

  // Standard MCP HTTP 404 session expiration still recovers transparently once
  nextStatus = 404;
  next400Body = "Session not found";
  const before404 = callCounts.mutate_item;
  const recovered404 = await callDirect("mutate_item", 21);
  assert.equal(callCounts.mutate_item, before404 + 2);
  assert.equal(JSON.parse(recovered404.result.content[0].text).session, "sess-3");
});

test("Concurrent disconnect recovery uses session generations so delayed S1 failure never invalidates S2", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-http-gen-"));
  const token = generateGatewayToken();
  let initCount = 0;
  const requestBArrived = deferred();
  const releaseDelayedB = deferred();
  const s2Established = deferred();
  let armConcurrentDrop = false;
  let bDroppedOnce = false;

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (msg.method === "initialize") {
      const sid = `sess-${++initCount}`;
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": sid });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "gen-srv", version: "1" } },
      }));
      if (initCount === 2) s2Established.resolve();
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "read_a", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
            { name: "read_b", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
          ],
        },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      const sid = req.headers["mcp-session-id"];
      const toolName = msg.params.name;
      if (armConcurrentDrop && sid === "sess-1" && toolName === "read_b" && !bDroppedOnce) {
        bDroppedOnce = true;
        requestBArrived.resolve();
        // Hold B on S1 until A has already failed, re-initialized S2, and completed on S2
        await releaseDelayedB.promise;
        req.socket.destroy();
        return;
      }
      if (armConcurrentDrop && sid === "sess-1" && toolName === "read_a") {
        // Wait until B is also in flight on S1, then drop A immediately
        await requestBArrived.promise;
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ tool: toolName, session: sid }) }] },
      }));
      return;
    }
    res.writeHead(202).end();
  });

  const gateway = new LocalMcpGateway({ home: dir, overflowDir: path.join(dir, "overflow") });
  t.after(async () => {
    requestBArrived.resolve();
    releaseDelayedB.resolve();
    s2Established.resolve();
    await gateway.dispose();
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  });

  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const servers = [{
    id: "gen",
    name: "gen",
    enabled: true,
    targets: ["codex"],
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
  }];
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "per-server", hostedServerIds: ["gen"] },
    servers,
  });
  await gateway.probeUpstreamTools("gen", { force: true });

  const callDirect = async (toolName, id) => {
    const resp = await fetch(`http://127.0.0.1:${port}/mcp/gen?target=codex`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: toolName, arguments: {} } }),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  };

  // Establish S1
  const warm = await callDirect("read_a", 1);
  assert.equal(JSON.parse(warm.result.content[0].text).session, "sess-1");
  assert.equal(initCount, 1);

  // Start B and A concurrently on S1
  armConcurrentDrop = true;
  const reqB = callDirect("read_b", 2);
  await requestBArrived.promise;
  const reqA = callDirect("read_a", 3);

  // A drops on S1, establishes S2, and finishes on S2
  const resA = await reqA;
  assert.equal(JSON.parse(resA.result.content[0].text).session, "sess-2");
  await s2Established.promise;
  assert.equal(initCount, 2);

  // Now release B's delayed disconnect from S1; B must NOT invalidate S2 and must reuse S2 directly
  releaseDelayedB.resolve();
  const resB = await reqB;
  assert.equal(JSON.parse(resB.result.content[0].text).session, "sess-2");
  assert.equal(initCount, 2, "Delayed failure from S1 must not clear S2 or trigger a 3rd initialize");

  // Follow-up request still uses S2
  const resC = await callDirect("read_a", 4);
  assert.equal(JSON.parse(resC.result.content[0].text).session, "sess-2");
  assert.equal(initCount, 2);
});

test("Automatic retry rejects conflicting readOnlyHint+destructiveHint and expired catalog entries across Code Mode, unified, and direct routing", async (t) => {
  const { transportSignature } = await import("../shared/models.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-retry-trust-"));
  const token = generateGatewayToken();
  let dropNext = false;
  const callCounts = { conflicting_tool: 0, clean_read: 0 };

  const upstreamTools = [
    { name: "conflicting_tool", annotations: { readOnlyHint: true, destructiveHint: true }, inputSchema: { type: "object" } },
    { name: "clean_read", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
  ];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (msg.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "s-trust" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "trust-srv", version: "1" } },
      }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: upstreamTools } }));
      return;
    }
    if (msg.method === "tools/call") {
      const name = msg.params.name;
      callCounts[name] = (callCounts[name] || 0) + 1;
      if (dropNext) {
        dropNext = false;
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `ok:${name}` }] } }));
      return;
    }
    res.writeHead(202).end();
  });

  const gateway = new LocalMcpGateway({ home: dir, catalogTtlMs: 60_000 });
  t.after(async () => {
    await gateway.dispose();
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  });

  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const server = {
    id: "srv",
    name: "srv",
    enabled: true,
    targets: ["codex"],
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
  };
  const sig = transportSignature(server.transport);
  const seedCatalog = (probedAt) => {
    gateway.catalog[server.id] = { transportSig: sig, probedAt, tools: upstreamTools };
  };

  const rpc = async (endpoint, body) => {
    const resp = await fetch(`http://127.0.0.1:${port}${endpoint}?target=codex`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  };

  // Exercise all three routing surfaces: Code Mode, Unified Lazy, Direct Per-Server
  const routes = [
    {
      label: "code",
      config: { enabled: true, port, token, routingMode: "code", hostedServerIds: ["srv"] },
      invoke: (toolName, id) => rpc("/mcp/code", {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "code_execute", arguments: { code: `return (await mcp.srv.${toolName}({})).text;` } },
      }),
      isFailure: (res) => res?.result?.isError === true || Boolean(res?.error),
    },
    {
      label: "unified-lazy",
      config: { enabled: true, port, token, routingMode: "unified", unifiedLazyLoad: true, hostedServerIds: ["srv"] },
      invoke: (toolName, id) => rpc("/mcp", {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "hub_call_tool", arguments: { server: "srv", tool: toolName, arguments: {} } },
      }),
      isFailure: (res) => Boolean(res?.error) || res?.result?.isError === true,
    },
    {
      label: "direct",
      config: { enabled: true, port, token, routingMode: "per-server", hostedServerIds: ["srv"] },
      invoke: (toolName, id) => rpc("/mcp/srv", {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: toolName, arguments: {} },
      }),
      isFailure: (res) => Boolean(res?.error) || res?.result?.isError === true,
    },
  ];

  let nextId = 1;
  for (const route of routes) {
    await gateway.reconcile({ gatewayConfig: route.config, servers: [server] });
    // 1. Fresh catalog + conflicting annotations (readOnlyHint:true + destructiveHint:true) => NO auto-retry
    seedCatalog(new Date().toISOString());
    await route.invoke("clean_read", nextId++);
    dropNext = true;
    const beforeConflict = callCounts.conflicting_tool;
    const conflictRes = await route.invoke("conflicting_tool", nextId++);
    assert.equal(route.isFailure(conflictRes), true, `${route.label}: conflicting tool must fail on drop`);
    assert.equal(callCounts.conflicting_tool, beforeConflict + 1, `${route.label}: conflicting annotations must never auto-retry`);

    // 2. Expired catalog entry (older than catalogTtlMs) even on clean readOnlyHint:true => NO auto-retry
    seedCatalog(new Date(Date.now() - 120_000).toISOString());
    await route.invoke("clean_read", nextId++);
    dropNext = true;
    const beforeStale = callCounts.clean_read;
    const staleRes = await route.invoke("clean_read", nextId++);
    assert.equal(route.isFailure(staleRes), true, `${route.label}: stale catalog tool must fail on drop`);
    assert.equal(callCounts.clean_read, beforeStale + 1, `${route.label}: expired catalog entry must never auto-retry`);

    // 3. Fresh catalog + unambiguous readOnlyHint:true => auto-retries once and succeeds
    seedCatalog(new Date().toISOString());
    await route.invoke("clean_read", nextId++);
    dropNext = true;
    const beforeFresh = callCounts.clean_read;
    const freshRes = await route.invoke("clean_read", nextId++);
    assert.equal(route.isFailure(freshRes), false, `${route.label}: fresh readOnlyHint:true tool should auto-retry`);
    assert.equal(callCounts.clean_read, beforeFresh + 2, `${route.label}: expected exactly one retry on fresh readOnlyHint:true`);
  }
});

test("JSON-RPC and HTTP application errors containing ECONNRESET or socket hang up never trigger retry or session reset", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-rpc-econnreset-"));
  const token = generateGatewayToken();
  let initCount = 0;
  let mode = "ok";
  let callCount = 0;

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (msg.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": `sess-${++initCount}` });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "app-err", version: "1" } },
      }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: [{ name: "query_db", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }] },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      callCount += 1;
      if (mode === "rpc-econnreset") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "Upstream database query failed: read ECONNRESET" },
        }));
        return;
      }
      if (mode === "http-500-hangup") {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Downstream proxy socket hang up");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ session: req.headers["mcp-session-id"] }) }] },
      }));
      return;
    }
    res.writeHead(202).end();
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
    id: "db",
    name: "db",
    enabled: true,
    targets: ["codex"],
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
  }];
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "per-server", hostedServerIds: ["db"] },
    servers,
  });
  await gateway.probeUpstreamTools("db", { force: true });

  const callDirect = async (id) => {
    const resp = await fetch(`http://127.0.0.1:${port}/mcp/db?target=codex`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "query_db", arguments: {} } }),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  };

  // Warm session
  const warm = await callDirect(1);
  assert.equal(JSON.parse(warm.result.content[0].text).session, "sess-1");
  assert.equal(initCount, 1);

  // JSON-RPC error containing ECONNRESET must neither retry nor reset session
  mode = "rpc-econnreset";
  const beforeRpc = callCount;
  const rpcErrRes = await callDirect(2);
  assert.match(rpcErrRes.error?.message || "", /ECONNRESET/);
  assert.equal(callCount, beforeRpc + 1, "JSON-RPC error containing ECONNRESET must not retry");
  assert.equal(initCount, 1, "JSON-RPC error containing ECONNRESET must not reset session");

  // HTTP 500 containing "socket hang up" must neither retry nor reset session
  mode = "http-500-hangup";
  const beforeHttp = callCount;
  const httpErrRes = await callDirect(3);
  assert.match(httpErrRes.error?.message || "", /socket hang up/);
  assert.equal(callCount, beforeHttp + 1, "HTTP 500 error containing socket hang up must not retry");
  assert.equal(initCount, 1, "HTTP 500 error containing socket hang up must not reset session");

  // Next call still reuses sess-1 cleanly
  mode = "ok";
  const after = await callDirect(4);
  assert.equal(JSON.parse(after.result.content[0].text).session, "sess-1");
  assert.equal(initCount, 1);
});

test("Compact output and input signatures preserve required fields under tight character budgets and degrade verbose enums cleanly", async () => {
  const { formatCompactOutputType } = await import("../backend/gateway-core.mjs");

  // P2 #4: Output schema with <= maxProps properties where character budget truncates optional fields before required `id`
  const charTruncatedOutput = {
    type: "object",
    required: ["id"],
    properties: {
      longOptionalDescriptionAlpha: { type: "string" },
      longOptionalDescriptionBeta: { type: "string" },
      id: { type: "string" },
    },
  };
  const tightOut = formatCompactOutputType(charTruncatedOutput, { maxProps: 10, maxChars: 48 });
  assert.match(tightOut, /^\{ id: string, /);
  assert.ok(tightOut.length <= 48, `Expected <= 48 chars, got ${tightOut.length}: ${tightOut}`);
  // When all properties fit, declared order is preserved
  const fullOut = formatCompactOutputType(charTruncatedOutput, { maxProps: 10, maxChars: 240 });
  assert.equal(fullOut, "{ longOptionalDescriptionAlpha?: string, longOptionalDescriptionBeta?: string, id: string }");

  // P2 #5: Verbose enum on earlier required field degrades to `unknown` so later required fields remain visible
  const verboseEnumSchema = {
    type: "object",
    required: ["mode", "path", "content"],
    properties: {
      mode: { enum: ["alpha_option_one", "beta_option_two", "gamma_option_three", "delta_option_four"] },
      path: { type: "string" },
      content: { type: "string" },
      extra: { type: "boolean" },
    },
  };
  const degradedSig = formatCompactParamsSignature(verboseEnumSchema, 12, { maxChars: 80 });
  assert.ok(degradedSig.length <= 80, `Expected <= 80 chars, got ${degradedSig.length}: ${degradedSig}`);
  assert.match(degradedSig, /\bmode: unknown\b/);
  assert.match(degradedSig, /\bpath: string\b/);
  assert.match(degradedSig, /\bcontent: string\b/);

  // Many required properties under a tight budget strictly respect maxChars and report omitted required count
  const manyRequired = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`requiredField${i}`, { type: "string" }]));
  const manyReqSig = formatCompactParamsSignature(
    { type: "object", required: Object.keys(manyRequired), properties: manyRequired },
    12,
    { maxChars: 120 },
  );
  assert.ok(manyReqSig.length <= 120, `Expected <= 120 chars, got ${manyReqSig.length}: ${manyReqSig}`);
  assert.match(manyReqSig, /\/\* \+\d+ more \(\d+ required\) \*\/$/);

  // Oversized required property name does not drop a shorter required field or return empty string
  const longNameSchema = {
    type: "object",
    required: ["very_long_required_parameter_name_".repeat(3), "id"],
    properties: {
      ["very_long_required_parameter_name_".repeat(3)]: { type: "string" },
      id: { type: "string" },
    },
  };
  const longNameSig = formatCompactParamsSignature(longNameSchema, 12, { maxChars: 72 });
  assert.ok(longNameSig.length <= 72, `Expected <= 72 chars, got ${longNameSig.length}: ${longNameSig}`);
  assert.match(longNameSig, /\bid: string\b/);
  assert.match(longNameSig, /\(1 required\)/);

  // P2-1: 5 required fields with verbose enums fit completely once degraded without reserving an unnecessary marker
  const fiveVerboseSchema = {
    type: "object",
    required: ["a", "b", "c", "d", "e"],
    properties: Object.fromEntries(
      ["a", "b", "c", "d", "e"].map((k) => [k, { enum: [`${k}_verbose_option_alpha`, `${k}_verbose_option_beta`] }]),
    ),
  };
  const fiveIn = formatCompactParamsSignature(fiveVerboseSchema, 12, { maxChars: 64 });
  assert.equal(fiveIn, "a: unknown, b: unknown, c: unknown, d: unknown, e: unknown");
  assert.ok(fiveIn.length <= 64);
  const fiveOut = formatCompactOutputType(fiveVerboseSchema, { maxProps: 10, maxChars: 68 });
  assert.equal(fiveOut, "{ a: unknown, b: unknown, c: unknown, d: unknown, e: unknown }");
  assert.ok(fiveOut.length <= 68);

  // P2-2: Wide required schema (1000 verbose required properties) degrades in O(N log N) and stays bounded
  const wideRequiredProps = Object.fromEntries(
    Array.from({ length: 1000 }, (_, i) => [`req_${i}`, { enum: [`long_enum_value_${i}_a`, `long_enum_value_${i}_b`] }]),
  );
  const wideRequiredSchema = {
    type: "object",
    required: Object.keys(wideRequiredProps),
    properties: wideRequiredProps,
  };
  const tWide = Date.now();
  const wideIn = formatCompactParamsSignature(wideRequiredSchema, 12, { maxChars: 240 });
  const wideOut = formatCompactOutputType(wideRequiredSchema, { maxProps: 10, maxChars: 240 });
  assert.ok(Date.now() - tWide < 1000, `Expected fast O(N log N) wide schema formatting, took ${Date.now() - tWide}ms`);
  assert.ok(wideIn.length <= 240, `Expected <= 240 chars, got ${wideIn.length}`);
  assert.match(wideIn, /\/\* \+\d+ more \(\d+ required\) \*\/$/);
  assert.ok(wideOut.length <= 240, `Expected <= 240 chars, got ${wideOut.length}`);
  assert.match(wideOut, /\/\* \+\d+ more \(\d+ required\) \*\/ \}$/);
});

test("Session invalidation during async resolveAuthHeaders re-initializes or reuses active session instead of dispatching uninitialized", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mh-http-header-race-"));
  const token = generateGatewayToken();
  let initCount = 0;
  let dropMutateB = false;
  let dropReadB = false;
  const dispatchedSessions = [];
  const headerGateEntered = deferred();
  const releaseHeaderGate = deferred();
  const headerGate2Entered = deferred();
  const releaseHeaderGate2 = deferred();
  let pauseMode = null;

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (msg.method === "initialize") {
      const sid = `sess-${++initCount}`;
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": sid });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "hdr-race", version: "1" } },
      }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "mutate_a", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } },
            { name: "mutate_b", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } },
            { name: "read_b", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
          ],
        },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      const sid = req.headers["mcp-session-id"] || null;
      const toolName = msg.params.name;
      dispatchedSessions.push({ toolName, sid });
      if (!sid) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Uninitialized request without session");
        return;
      }
      if (toolName === "mutate_b" && dropMutateB) {
        dropMutateB = false;
        req.socket.destroy();
        return;
      }
      if (toolName === "read_b" && dropReadB) {
        dropReadB = false;
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ toolName, sid }) }] },
      }));
      return;
    }
    res.writeHead(202).end();
  });

  const gateway = new LocalMcpGateway({
    home: dir,
    resolveAuthHeaders: async () => {
      if (pauseMode === "phase1") {
        pauseMode = null;
        headerGateEntered.resolve();
        await releaseHeaderGate.promise;
      } else if (pauseMode === "phase2") {
        pauseMode = null;
        headerGate2Entered.resolve();
        await releaseHeaderGate2.promise;
      }
      return { "X-Test-Auth": "ok" };
    },
  });
  t.after(async () => {
    headerGateEntered.resolve();
    releaseHeaderGate.resolve();
    headerGate2Entered.resolve();
    releaseHeaderGate2.resolve();
    await gateway.dispose();
    await new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  });

  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const servers = [{
    id: "hdr",
    name: "hdr",
    enabled: true,
    targets: ["codex"],
    transport: { type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp` },
  }];
  await gateway.reconcile({
    gatewayConfig: { enabled: true, port, token, routingMode: "per-server", hostedServerIds: ["hdr"] },
    servers,
  });
  await gateway.probeUpstreamTools("hdr", { force: true });

  const callDirect = async (toolName, id) => {
    const resp = await fetch(`http://127.0.0.1:${port}/mcp/hdr?target=codex`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: toolName, arguments: {} } }),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  };

  // Warm session S1
  const warm = await callDirect("mutate_a", 1);
  assert.equal(JSON.parse(warm.result.content[0].text).sid, "sess-1");
  assert.equal(initCount, 1);

  // Phase 1: Request A pauses in resolveAuthHeaders on S1 while mutating Request B drops and leaves worker uninitialized
  pauseMode = "phase1";
  const reqA1 = callDirect("mutate_a", 2);
  await headerGateEntered.promise;
  dropMutateB = true;
  const resB1 = await callDirect("mutate_b", 3);
  assert.ok(resB1.error, "Mutating B should fail on socket drop without retrying");
  // Release A; A must detect invalidation before fetch, re-initialize S2, and dispatch once with S2
  releaseHeaderGate.resolve();
  const resA1 = await reqA1;
  assert.equal(JSON.parse(resA1.result.content[0].text).sid, "sess-2");
  assert.equal(initCount, 2);

  // Phase 2: Request A pauses in resolveAuthHeaders on S2 while read-only Request B drops and establishes S3
  pauseMode = "phase2";
  const reqA2 = callDirect("mutate_a", 4);
  await headerGate2Entered.promise;
  dropReadB = true;
  const resB2 = await callDirect("read_b", 5);
  assert.equal(JSON.parse(resB2.result.content[0].text).sid, "sess-3");
  assert.equal(initCount, 3);
  // Release A; A must detect S2 -> S3 generation change, reuse S3 without re-initializing, and never send S2 or null
  releaseHeaderGate2.resolve();
  const resA2 = await reqA2;
  assert.equal(JSON.parse(resA2.result.content[0].text).sid, "sess-3");
  assert.equal(initCount, 3);

  // Verify zero uninitialized requests were ever dispatched to upstream
  assert.equal(dispatchedSessions.some((entry) => !entry.sid), false, `Found uninitialized dispatch: ${JSON.stringify(dispatchedSessions)}`);
  assert.equal(dispatchedSessions.filter((entry) => entry.toolName === "mutate_a").length, 3);
});

test("Parameter error hints match 1-char keys cleanly without false-matching articles and stay fast on large schemas", async (t) => {
  const { transportSignature } = await import("../shared/models.mjs");
  const bigProps = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`opt_${i}`, { type: "string" }]));
  bigProps.q = { type: "string" };
  bigProps.x = { type: "number" };
  bigProps.a = { type: "string" };
  bigProps.path = { type: "string" };

  const largeTools = [
    {
      name: "search_grid",
      description: "Search grid coordinates",
      inputSchema: { type: "object", properties: bigProps },
    },
  ];
  const h = await fixture(t, {
    listTools: largeTools,
    onTool: ({ msg, reply }) => {
      const mode = msg.params.arguments?.mode;
      if (mode === "q") {
        reply({ isError: true, content: [{ type: "text", text: "Missing required parameter: q" }] });
        return;
      }
      if (mode === "x") {
        reply({ isError: true, content: [{ type: "text", text: "Invalid arguments: Pass `x` as a coordinate" }] });
        return;
      }
      if (mode === "huge") {
        reply({
          isError: true,
          content: [{ type: "text", text: `Missing parameter: path (expected a non-empty string)\n${"noise ".repeat(10_000)}` }],
        });
        return;
      }
      reply({ content: [{ type: "text", text: "{}" }] });
    },
  });
  h.gateway.catalog[h.servers[0].id] = {
    transportSig: transportSignature(h.servers[0].transport),
    probedAt: new Date().toISOString(),
    tools: largeTools,
  };

  const t0 = Date.now();
  const res = await h.execute(`
    const qErr = await mcp.one.search_grid({ mode: "q" });
    const xErr = await mcp.one.search_grid({ mode: "x" });
    const hugeErr = await mcp.one.search_grid({ mode: "huge" });
    return { q: qErr.text, x: xErr.text, huge: hugeErr.text };
  `);
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 5000, `Expected fast large-schema hint matching, took ${elapsedMs}ms`);
  const data = JSON.parse(res.content[0].text);
  assert.match(data.q, /Hint — expected signature: mcp\.one\.search_grid\(\{ q\?: string,/);
  assert.match(data.x, /Hint — expected signature: mcp\.one\.search_grid\(\{ x\?: number,/);
  assert.match(data.huge, /Hint — expected signature: mcp\.one\.search_grid\(\{ path\?: string,/);
  assert.doesNotMatch(data.huge, /expected signature: mcp\.one\.search_grid\(\{[^}]*\ba\?: string/);
});
