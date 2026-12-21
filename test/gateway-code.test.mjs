import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHubController } from "../backend/index.mjs";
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
