/**
 * Standalone Local Streamable HTTP MCP Gateway core (zero external dependencies).
 *
 * Shared by the built-in gateway and the standalone CLI.
 *
 * Exposes:
 *  - `GET /health`                        (loopback health check)
 *  - `POST/GET/DELETE /mcp`               (Unified endpoint, optional `?target=<id>`)
 *  - `POST/GET/DELETE /mcp/<slug>`        (Per-server transparent endpoint)
 *  - `GET /admin/runtime?memory=1`        (Bearer-authenticated runtime & memory telemetry)
 *  - `POST /admin/reload`                 (Bearer-authenticated config hot-reload)
 *  - `POST /admin/sleep`                  (Bearer-authenticated single upstream sleep)
 *  - `POST /admin/sleep-all`              (Bearer-authenticated sleep all upstreams)
 *  - `POST /admin/probe`                  (Bearer-authenticated upstream tool catalog probe)
 */

import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  detectBuiltinMcp,
  expandVscodeUserHome,
  gatewaySlugForServer,
  gatewaySlugsById,
  transportSignature,
} from "../shared/models.mjs";

const execFileAsync = promisify(execFile);

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const DEFAULT_INIT_TIMEOUT_MS = 20_000;
const MAX_STDERR_TAIL = 4096;
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);

function readExtensionVersion() {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    if (typeof version === "string" && version.trim()) return version.trim();
  } catch {
    // Ignore when running outside package root
  }
  return "0.0.0";
}

const GATEWAY_VERSION = readExtensionVersion();

export function generateGatewayToken() {
  return `msh_${randomBytes(24).toString("hex")}`;
}

function safeTokenEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !provided || !expected) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Terminate an entire child process tree cleanly so NVM shims / `cmd.exe` wrappers
 * never leave orphan `node.exe` grandchildren behind.
 */
export async function killProcessTree(child) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      const systemRoot = process.env.SystemRoot || "C:\\Windows";
      const taskkill = path.win32.join(systemRoot, "System32", "taskkill.exe");
      await execFileAsync(taskkill, ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 4000,
      }).catch(() => {});
    } catch {
      // Fallback below
    }
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch {
      // Already exited
    }
    return;
  }

  let signaledGroup = false;
  try {
    process.kill(-pid, "SIGTERM");
    signaledGroup = true;
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }
  await new Promise((resolve) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve();
    };
    const onExit = () => {
      if (!signaledGroup) cleanup();
      else {
        try { process.kill(-pid, 0); } catch { cleanup(); }
      }
    };
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      cleanup();
    }, 800);
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) onExit();
  });
}

/**
 * Measure total WorkingSet / RSS bytes for a set of root PIDs (including descendants).
 */
async function measureProcessTreeMemory(rootPids) {
  const result = new Map();
  const validPids = [...new Set((rootPids || []).map(Number).filter((p) => Number.isInteger(p) && p > 0))];
  if (validPids.length === 0) return result;

  if (process.platform === "win32") {
    try {
      const script = [
        "$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize",
        "$children = @{}",
        "foreach ($p in $all) { if (-not $children.ContainsKey($p.ParentProcessId)) { $children[$p.ParentProcessId] = @() }; $children[$p.ParentProcessId] += $p }",
        "$byId = @{}",
        "foreach ($p in $all) { $byId[$p.ProcessId] = $p }",
        `foreach ($root in @(${validPids.join(",")})) {`,
        "  $sum = 0; $q = New-Object System.Collections.Queue; $seen = @{}; $q.Enqueue($root)",
        "  while ($q.Count -gt 0) {",
        "    $cur = $q.Dequeue(); if ($seen[$cur]) { continue }; $seen[$cur] = $true",
        "    if ($byId.ContainsKey($cur)) { $sum += [int64]$byId[$cur].WorkingSetSize }",
        "    if ($children.ContainsKey($cur)) { foreach ($c in $children[$cur]) { $q.Enqueue($c.ProcessId) } }",
        "  }",
        "  Write-Output \"$root=$sum\"",
        "}",
      ].join("; ");
      const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script], {
        windowsHide: true,
        timeout: 4000,
      });
      for (const line of String(stdout || "").split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)=(\d+)$/);
        if (m) result.set(Number(m[1]), Number(m[2]));
      }
    } catch {
      // Best-effort telemetry only
    }
    return result;
  }

  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,rss="], { timeout: 2000 });
    const rows = [];
    for (const line of String(stdout || "").split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      rows.push({ pid: Number(parts[0]), ppid: Number(parts[1]), bytes: Number(parts[2]) * 1024 });
    }
    const byId = new Map(rows.map((r) => [r.pid, r]));
    const byParent = new Map();
    for (const r of rows) {
      if (!byParent.has(r.ppid)) byParent.set(r.ppid, []);
      byParent.get(r.ppid).push(r.pid);
    }
    for (const root of validPids) {
      let sum = 0;
      const queue = [root];
      const seen = new Set();
      while (queue.length > 0) {
        const cur = queue.shift();
        if (seen.has(cur)) continue;
        seen.add(cur);
        const row = byId.get(cur);
        if (row) sum += row.bytes;
        for (const c of byParent.get(cur) || []) queue.push(c);
      }
      result.set(root, sum);
    }
  } catch {
    // Best-effort telemetry only
  }
  return result;
}

class StdioUpstreamWorker {
  constructor({ server, home, getIdleSleepSeconds, onStateChange }) {
    this.server = server;
    this.home = home;
    this.getIdleSleepSeconds = getIdleSleepSeconds;
    this.onStateChange = onStateChange;
    this.child = null;
    this.status = "sleeping";
    this.startPromise = null;
    this.stopPromise = null;
    this.retired = false;
    this.nextRpcId = 1;
    this.pending = new Map();
    this.stdoutBuffer = Buffer.alloc(0);
    this.stderrTail = "";
    this.lastError = null;
    this.startedAt = null;
    this.lastActivityAt = null;
    this.callCount = 0;
    this.inFlight = 0;
    this.idleTimer = null;
    this.serverCapabilities = null;
    this.serverInfo = null;
    this.transportSig = transportSignature(server.transport);
  }

  updateServer(server) {
    const nextSig = transportSignature(server.transport);
    this.server = server;
    if (nextSig !== this.transportSig) {
      this.transportSig = nextSig;
      return this.sleep();
    }
  }

  #clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  resetIdleTimer() {
    this.#clearIdleTimer();
    if (this.inFlight > 0 || !this.child || this.status !== "running") return;
    const sec = Number(this.getIdleSleepSeconds?.() ?? 900);
    if (!Number.isFinite(sec) || sec <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight === 0 && this.child) {
        void this.sleep();
      }
    }, Math.max(0, sec * 1000 - (Date.now() - this.lastActivityAt)));
    this.idleTimer.unref?.();
  }

  getIdleRemainingSec() {
    if (this.status !== "running" || !this.lastActivityAt) return null;
    const sec = Number(this.getIdleSleepSeconds?.() ?? 900);
    if (!Number.isFinite(sec) || sec <= 0) return null;
    if (this.inFlight > 0) return sec;
    const elapsedSec = Math.floor((Date.now() - this.lastActivityAt) / 1000);
    return Math.max(0, sec - elapsedSec);
  }

  #rejectAllPending(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  #handleStdoutChunk(chunk) {
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    while (this.stdoutBuffer.length) {
      if (/^Content-Length:/i.test(this.stdoutBuffer.subarray(0, 15).toString("ascii"))) {
        const headerEnd = this.stdoutBuffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const header = this.stdoutBuffer.subarray(0, headerEnd).toString("ascii");
        const match = header.match(/Content-Length:\s*(\d+)/i);
        const len = match ? Number(match[1]) : 0;
        if (!len || len > MAX_BODY_BYTES) return void this.sleep();
        const bodyStart = headerEnd + 4;
        const bodyBytes = this.stdoutBuffer.subarray(bodyStart);
        if (bodyBytes.length < len) break;
        const payload = bodyBytes.subarray(0, len).toString("utf8");
        this.stdoutBuffer = bodyBytes.subarray(len);
        this.#dispatchRawMessage(payload);
        continue;
      }

      const nl = this.stdoutBuffer.indexOf("\n");
      if (nl === -1) break;
      if (nl > MAX_BODY_BYTES) return void this.sleep();
      const line = this.stdoutBuffer.subarray(0, nl).toString("utf8").trim();
      this.stdoutBuffer = this.stdoutBuffer.subarray(nl + 1);
      if (!line) continue;
      this.#dispatchRawMessage(line);
    }
    if (this.stdoutBuffer.length > MAX_BODY_BYTES) void this.sleep();
  }

  #dispatchRawMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const list = Array.isArray(msg) ? msg : [msg];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      if (item.method === undefined && item.id != null && this.pending.has(item.id)) {
        const entry = this.pending.get(item.id);
        this.pending.delete(item.id);
        clearTimeout(entry.timer);
        if (item.error) {
          const err = new Error(item.error.message || "Upstream MCP error");
          err.rpcError = item.error;
          entry.reject(err);
        } else {
          entry.resolve(item.result);
        }
      }
    }
  }

  #sendRaw(payload) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error(`Upstream "${this.server.name}" stdin is not writable`);
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #sendRequestRaw(method, params, timeoutMs) {
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Upstream "${this.server.name}" timed out on ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#sendRaw({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async ensureStarted() {
    if (this.stopPromise) await this.stopPromise;
    if (this.retired) throw new Error("Upstream is no longer hosted");
    if (this.status === "running" && this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return;
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.#doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async #doStart() {
    this.#clearIdleTimer();
    const tr = this.server?.transport;
    if (!tr || tr.type !== "stdio" || !tr.command) {
      throw new Error(`Server "${this.server?.name || "unknown"}" is not a valid stdio MCP server`);
    }

    const command = expandVscodeUserHome(String(tr.command).trim(), this.home);
    const args = (Array.isArray(tr.args) ? tr.args : []).map((a) => expandVscodeUserHome(String(a), this.home));
    const cwd = tr.cwd ? expandVscodeUserHome(String(tr.cwd).trim(), this.home) : undefined;
    const env = { ...process.env };
    if (tr.env && typeof tr.env === "object") {
      for (const [k, v] of Object.entries(tr.env)) {
        env[k] = expandVscodeUserHome(String(v), this.home);
      }
    }

    this.status = "starting";
    this.lastError = null;
    this.stderrTail = "";
    this.stdoutBuffer = Buffer.alloc(0);
    this.onStateChange?.();

    const isWinCmdScript = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      shell: isWinCmdScript,
    });
    this.child = child;
    this.startedAt = Date.now();
    this.lastActivityAt = Date.now();

    const spawnFailure = new Promise((_, reject) => {
      child.once("error", (err) => reject(err));
      child.once("exit", (code, signal) => {
        const detail = this.stderrTail.trim();
        const reason = `Upstream "${this.server.name}" exited (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail.slice(-300)}` : ""}`;
        const exitErr = new Error(reason);
        if (this.child === child) {
          this.#rejectAllPending(exitErr);
          this.child = null;
          this.#clearIdleTimer();
          if (this.status !== "sleeping") {
            this.status = this.status === "starting" ? "error" : "sleeping";
            if (this.status === "error") this.lastError = reason;
            this.onStateChange?.();
          }
        }
        reject(exitErr);
      });
    });
    spawnFailure.catch(() => {});

    child.stdin.on("error", (err) => {
      if (this.child === child) this.#rejectAllPending(err);
    });
    child.stdout.on("data", (chunk) => {
      if (this.child === child) this.#handleStdoutChunk(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (this.child === child) this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-MAX_STDERR_TAIL);
    });

    try {
      const initResult = await Promise.race([
        this.#sendRequestRaw(
          "initialize",
          {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "mcp-sync-hub-gateway", version: GATEWAY_VERSION },
          },
          DEFAULT_INIT_TIMEOUT_MS,
        ),
        spawnFailure,
      ]);
      if (this.child !== child) throw new Error("Upstream initialization interrupted");
      this.serverCapabilities = initResult?.capabilities ?? {};
      this.serverInfo = initResult?.serverInfo ?? null;
      this.#sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });
      this.status = "running";
      this.lastActivityAt = Date.now();
      this.onStateChange?.();
      this.resetIdleTimer();
    } catch (err) {
      if (this.child === child) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.status = "error";
        this.child = null;
        this.#clearIdleTimer();
        this.#rejectAllPending(err);
        await killProcessTree(child);
      }
      this.onStateChange?.();
      throw err;
    }
  }

  async request(method, params, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, countCall = false } = {}) {
    const generation = this.generation;
    this.#clearIdleTimer();
    this.inFlight++;
    if (countCall) this.callCount++;
    try {
      await this.ensureStarted();
      if (this.generation !== generation) throw new Error("Upstream request interrupted");
      this.lastActivityAt = Date.now();
      const result = await this.#sendRequestRaw(method, params, timeoutMs);
      this.lastActivityAt = Date.now();
      return result;
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.resetIdleTimer();
    }
  }

  sleep({ retire = false } = {}) {
    if (retire) this.retired = true;
    if (this.stopPromise) return this.stopPromise;
    if (!this.child && !this.startPromise && this.status === "sleeping") return Promise.resolve();
    this.generation = (this.generation || 0) + 1;
    this.#clearIdleTimer();
    const toKill = this.child;
    this.child = null;
    this.status = "sleeping";
    this.#rejectAllPending(new Error(`Upstream "${this.server.name}" was put to sleep`));
    const starting = this.startPromise;
    this.stopPromise = Promise.allSettled([killProcessTree(toKill), starting]).then(() => {
      this.stopPromise = null;
      this.onStateChange?.();
    });
    return this.stopPromise;
  }
}

export class LocalMcpGateway {
  constructor({
    home = os.homedir(),
    loadCatalog,
    saveCatalog,
    onReloadRequest,
    onChange,
    runtimeKind = "builtin",
  } = {}) {
    this.home = home;
    this.loadCatalog = loadCatalog || (async () => ({}));
    this.saveCatalog = saveCatalog || (async () => {});
    this.onReloadRequest = onReloadRequest || null;
    this.onChange = onChange;
    this.runtimeKind = runtimeKind;

    this.server = null;
    this.listening = false;
    this.boundPort = null;
    this.listenError = null;
    this.config = {
      enabled: false,
      port: 18766,
      idleSleepSeconds: 900,
      routingMode: "per-server",
      endpointName: "mcp-sync-hub",
      token: "",
      hostedServerIds: [],
    };
    this.hostedServers = [];
    this.slugByServerId = new Map();
    this.serverBySlug = new Map();
    this.workers = new Map();
    this.catalog = {};
    this.catalogLoaded = false;
    this.catalogLoad = null;
    this.catalogWrites = Promise.resolve();
    this.probeInFlight = new Map();
    this.sessions = new Map();
    this.sseStreams = new Set();
    this.reconcileChain = Promise.resolve();
    this.disposed = false;
  }

  async ensureCatalogLoaded() {
    if (this.catalogLoaded) return;
    this.catalogLoad ??= (async () => {
      const loaded = await Promise.resolve().then(() => this.loadCatalog()).catch(() => null);
      if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
        this.catalog = loaded;
      }
      this.catalogLoaded = true;
    })();
    await this.catalogLoad;
  }

  async #persistCatalog() {
    const snapshot = { ...this.catalog };
    this.catalogWrites = this.catalogWrites.then(() => this.saveCatalog(snapshot)).catch(() => {});
    await this.catalogWrites;
  }

  getGatewayUrl(slug = null, targetId = null) {
    const port = this.boundPort || this.config.port || 18766;
    if (slug) {
      return `http://127.0.0.1:${port}/mcp/${encodeURIComponent(slug)}`;
    }
    const qs = targetId ? `?target=${encodeURIComponent(targetId)}` : "";
    return `http://127.0.0.1:${port}/mcp${qs}`;
  }

  #rebuildRoutingTables(servers, hostedServerIds) {
    const hostedSet = new Set(hostedServerIds || []);
    const hosted = (servers || []).filter(
      (s) => s && s.enabled && s.transport?.type === "stdio" && hostedSet.has(s.id) &&
        !detectBuiltinMcp(s.name, s.transport).isBuiltin,
    );
    this.hostedServers = hosted;

    const nextSlugById = new Map();
    const nextServerBySlug = new Map();
    const allSlugs = gatewaySlugsById(servers);
    const cleanups = [];

    for (const s of hosted) {
      const slug = allSlugs.get(s.id);
      nextSlugById.set(s.id, slug);
      nextServerBySlug.set(slug, s);

      const existing = this.workers.get(s.id);
      if (existing) {
        cleanups.push(existing.updateServer(s));
      } else {
        this.workers.set(
          s.id,
          new StdioUpstreamWorker({
            server: s,
            home: this.home,
            getIdleSleepSeconds: () => this.config.idleSleepSeconds,
            onStateChange: () => this.onChange?.(),
          }),
        );
      }
    }

    for (const [id, worker] of [...this.workers.entries()]) {
      if (!nextSlugById.has(id)) {
        this.workers.delete(id);
        cleanups.push(worker.sleep({ retire: true }));
      }
    }

    const routesChanged = nextSlugById.size !== this.slugByServerId.size ||
      [...nextSlugById].some(([id, slug]) => this.slugByServerId.get(id) !== slug);
    if (routesChanged) this.#clearSessions();
    this.slugByServerId = nextSlugById;
    this.serverBySlug = nextServerBySlug;
    return Promise.all(cleanups);
  }

  reconcile({ gatewayConfig, servers, featureEnabled = true }) {
    const next = this.reconcileChain.then(
      () => this.#doReconcile({ gatewayConfig, servers, featureEnabled }),
      () => this.#doReconcile({ gatewayConfig, servers, featureEnabled }),
    );
    this.reconcileChain = next.then(() => undefined, () => undefined);
    return next;
  }

  async #doReconcile({ gatewayConfig, servers, featureEnabled }) {
    if (this.disposed) return;
    const prevPort = this.boundPort;
    const prevIdle = this.config.idleSleepSeconds;
    const prevToken = this.config.token;
    this.config = { ...this.config, ...(gatewayConfig || {}) };
    const shouldListen = Boolean(featureEnabled && this.config.enabled);

    if (prevToken !== this.config.token) this.#clearSessions();
    await this.#rebuildRoutingTables(servers, this.config.hostedServerIds);

    if (!shouldListen || !this.config.token) {
      await this.stopListening();
      await this.sleepAll();
      await this.catalogWrites;
      this.catalogLoaded = false;
      this.catalogLoad = null;
      this.listenError = shouldListen ? "Gateway access token is missing" : null;
      return;
    }
    await this.ensureCatalogLoaded();
    if (this.disposed) return;

    if (this.listening && prevPort !== this.config.port) {
      await this.stopListening();
    }

    if (!this.listening) {
      await this.#startListening(this.config.port);
      if (!this.listening) await this.sleepAll();
    }
    if (prevIdle !== this.config.idleSleepSeconds) {
      for (const worker of this.workers.values()) worker.resetIdleTimer();
    }
  }

  async #startListening(port) {
    this.listenError = null;
    const srv = http.createServer((req, res) => {
      void this.#handleHttpRequest(req, res).catch(() => {
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) return res.destroy();
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Gateway request failed" }));
      });
    });
    srv.keepAliveTimeout = 60_000;
    try {
      await new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(port, "127.0.0.1", () => {
          srv.off("error", reject);
          resolve();
        });
      });
      this.server = srv;
      this.listening = true;
      const addr = srv.address();
      this.boundPort = typeof addr === "object" && addr ? addr.port : port;
      this.listenError = null;
      this.onChange?.();
    } catch (err) {
      this.listening = false;
      this.boundPort = null;
      this.listenError = err instanceof Error ? err.message : String(err);
      try { srv.close(); } catch { /* ignore */ }
      this.onChange?.();
    }
  }

  #clearSessions() {
    for (const res of [...this.sseStreams]) {
      try { res.end(); } catch { /* ignore */ }
    }
    this.sseStreams.clear();
    this.sessions.clear();
  }

  async stopListening() {
    this.#clearSessions();
    const srv = this.server;
    this.server = null;
    this.listening = false;
    this.boundPort = null;
    if (!srv) return;
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      } catch {
        resolve();
      }
    });
  }

  async sleepUpstream(serverId) {
    const worker = this.workers.get(serverId);
    if (!worker) return false;
    await worker.sleep();
    return true;
  }

  async sleepAll() {
    await Promise.all([...this.workers.values()].map((w) => w.sleep().catch(() => {})));
  }

  async probeUpstreamTools(serverId, { force = false, sleepAfterProbe = false } = {}) {
    await this.ensureCatalogLoaded();
    const worker = this.workers.get(serverId);
    if (!worker) throw new Error("Server is not hosted by the local gateway");

    const sig = transportSignature(worker.server.transport);
    const cached = this.catalog[serverId];
    if (!force && cached && cached.transportSig === sig && Array.isArray(cached.tools)) {
      return cached;
    }

    const pending = this.probeInFlight.get(serverId);
    if (pending?.sig === sig && pending.worker === worker) {
      return pending.promise;
    }

    const promise = (async () => {
      const wasActive = worker.status === "running" || worker.status === "starting" || worker.inFlight > 0;
      const callsBeforeProbe = worker.callCount;
      const allTools = [];
      const deadline = Date.now() + 25_000;
      let cursor = undefined;
      try {
        for (let page = 0; page < 10; page++) {
          if (Date.now() >= deadline) throw new Error("Upstream tool discovery timed out");
          const res = await worker.request(
            "tools/list",
            cursor ? { cursor } : {},
            { timeoutMs: Math.min(DEFAULT_INIT_TIMEOUT_MS, deadline - Date.now()), countCall: false },
          );
          const batch = Array.isArray(res?.tools) ? res.tools : [];
          for (const tool of batch) {
            if (tool && typeof tool.name === "string" && tool.name.trim()) {
              allTools.push(tool);
            }
          }
          cursor = typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
          if (!cursor) break;
        }
        if (cursor) throw new Error("Upstream tool catalog exceeds the page limit");
      } finally {
        // A failed discovery must also release a live worker started just for probing.
        // Never overwrite a startup error state or interrupt an active process/new transport.
        if (sleepAfterProbe && !wasActive && worker.child && worker.inFlight === 0 &&
            worker.callCount === callsBeforeProbe && worker.transportSig === sig) {
          await worker.sleep();
        }
      }

      const entry = {
        transportSig: sig,
        tools: allTools,
        probedAt: new Date().toISOString(),
      };
      if (this.disposed || !this.listening || this.workers.get(serverId) !== worker || worker.transportSig !== sig) {
        throw new Error("Upstream configuration changed during probe");
      }
      this.catalog = { ...this.catalog, [serverId]: entry };
      await this.#persistCatalog();
      this.onChange?.();
      return entry;
    })().finally(() => {
      if (this.probeInFlight.get(serverId)?.promise === promise) this.probeInFlight.delete(serverId);
    });

    this.probeInFlight.set(serverId, { sig, worker, promise });
    return promise;
  }

  async getRuntimeSnapshot({ includeMemory = false } = {}) {
    await this.ensureCatalogLoaded();
    const runningPids = [];
    for (const w of this.workers.values()) {
      if (w.child?.pid && w.status === "running") runningPids.push(w.child.pid);
    }
    const memMap = includeMemory && runningPids.length > 0
      ? await measureProcessTreeMemory(runningPids)
      : new Map();

    let upstreamsMemoryBytes = 0;
    const upstreams = this.hostedServers.map((s) => {
      const worker = this.workers.get(s.id);
      const pid = worker?.child?.pid || null;
      const memoryBytes = pid && memMap.has(pid) ? memMap.get(pid) : 0;
      upstreamsMemoryBytes += memoryBytes;
      const sig = transportSignature(s.transport);
      const cached = this.catalog[s.id];
      const hasValidCache = Boolean(cached && cached.transportSig === sig && Array.isArray(cached.tools));
      return {
        serverId: s.id,
        name: s.name,
        slug: this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id),
        status: worker?.status || "sleeping",
        pid,
        callCount: worker?.callCount || 0,
        inFlight: worker?.inFlight || 0,
        idleRemainingSec: worker?.getIdleRemainingSec() ?? null,
        memoryBytes,
        cachedToolCount: hasValidCache ? cached.tools.length : null,
        cachedTools: hasValidCache
          ? cached.tools.map((tool) => ({
              name: String(tool?.name || ""),
              description: String(tool?.description || ""),
            }))
          : [],
        probedAt: hasValidCache ? cached.probedAt : null,
        lastError: worker?.lastError || null,
      };
    });

    const activeProcesses = upstreams.filter((u) => u.status === "running" || u.status === "starting").length;
    return {
      listening: this.listening,
      daemonOnline: this.listening,
      port: this.boundPort || this.config.port,
      url: this.getGatewayUrl(),
      listenError: this.listenError,
      activeProcesses,
      hostedCount: upstreams.length,
      gatewayMemoryBytes: process.memoryUsage().rss,
      upstreamsMemoryBytes,
      upstreams,
    };
  }

  #verifyHostAndOrigin(req) {
    const port = this.boundPort || this.config.port;
    const rawHost = String(req.headers.host || "").trim().toLowerCase();
    const allowedHosts = new Set([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
    ]);
    if (rawHost && !allowedHosts.has(rawHost)) {
      return { ok: false, status: 403, message: `Rejected non-loopback Host header: ${rawHost}` };
    }
    const rawOrigin = String(req.headers.origin || "").trim();
    if (rawOrigin) {
      try {
        const u = new URL(rawOrigin);
        const h = u.hostname.toLowerCase();
        if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1") {
          return { ok: false, status: 403, message: `Rejected non-loopback Origin: ${rawOrigin}` };
        }
      } catch {
        return { ok: false, status: 403, message: "Malformed Origin header" };
      }
    }
    return { ok: true };
  }

  #verifyBearerAuth(req) {
    if (!this.config.token) return false;
    const auth = String(req.headers.authorization || "").trim();
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match) return false;
    return safeTokenEqual(match[1].trim(), this.config.token);
  }

  #resolveScopeServers(slug, targetId) {
    if (slug) {
      const srv = this.serverBySlug.get(slug);
      return srv ? [srv] : null;
    }
    if (!targetId) return [...this.hostedServers];
    const members = this.config.appliedMembersByTarget?.[targetId];
    if (Array.isArray(members)) {
      const ids = new Set(members);
      return this.hostedServers.filter((s) => ids.has(s.id));
    }
    return this.hostedServers.filter(
      (s) => Array.isArray(s.targets) && s.targets.includes(targetId),
    );
  }

  #buildExposedToolsForScope(scopeServers, isUnified) {
    const tools = [];
    const routeMap = new Map();
    const usedNames = new Set();

    for (const s of scopeServers) {
      const slug = this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id);
      const cached = this.catalog[s.id];
      const list = cached?.transportSig === transportSignature(s.transport) && Array.isArray(cached.tools)
        ? cached.tools
        : [];
      for (const tool of list) {
        const origName = String(tool.name || "").trim();
        if (!origName) continue;
        let exposedName = isUnified ? `${slug}__${origName}` : origName;
        if (usedNames.has(exposedName)) {
          let i = 2;
          while (usedNames.has(`${exposedName}_${i}`)) i++;
          exposedName = `${exposedName}_${i}`;
        }
        usedNames.add(exposedName);
        routeMap.set(exposedName, { serverId: s.id, originalName: origName });
        tools.push({ ...tool, name: exposedName });
      }
    }
    return { tools, routeMap };
  }

  async #handleJsonRpcMessage(msg, { slug, targetId, sessionId }) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        response: {
          jsonrpc: "2.0",
          id: msg?.id ?? null,
          error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
        },
      };
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return { response: null };
    }
    if (method === "ping") {
      return { response: isNotification ? null : { jsonrpc: "2.0", id, result: {} } };
    }
    if (method === "initialize") {
      if (isNotification) return { response: null };
      const requestedVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion.trim() : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : "2025-03-26";
      const newSessionId = sessionId || randomUUID();
      // Bound session metadata even when clients do not send DELETE.
      if (this.sessions.size >= 1024 && !this.sessions.has(newSessionId)) {
        this.sessions.delete(this.sessions.keys().next().value);
      }
      this.sessions.set(newSessionId, { slug, targetId, token: this.config.token });
      return {
        sessionId: newSessionId,
        response: isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion,
                capabilities: { tools: {}, prompts: {}, resources: {} },
                serverInfo: {
                  name: slug ? `mcp-sync-hub:${slug}` : "mcp-sync-hub-gateway",
                  version: GATEWAY_VERSION,
                },
              },
            },
      };
    }

    const scopeServers = this.#resolveScopeServers(slug, targetId);
    if (scopeServers === null) {
      return {
        response: isNotification
          ? null
          : { jsonrpc: "2.0", id, error: { code: -32004, message: `Unknown gateway MCP upstream: ${slug}` } },
      };
    }

    const isUnified = !slug;

    if (method === "tools/list") {
      await Promise.all(
        scopeServers.map(async (s) => {
          const sig = transportSignature(s.transport);
          const cached = this.catalog[s.id];
          if (!cached || cached.transportSig !== sig || !Array.isArray(cached.tools)) {
            try {
              await this.probeUpstreamTools(s.id, { force: false, sleepAfterProbe: false });
            } catch {
              // Keep listing healthy upstreams
            }
          }
        }),
      );
      const { tools } = this.#buildExposedToolsForScope(scopeServers, isUnified);
      return { response: isNotification ? null : { jsonrpc: "2.0", id, result: { tools } } };
    }

    if (method === "tools/call") {
      const requestedTool = typeof params?.name === "string" ? params.name.trim() : "";
      if (!requestedTool) {
        return {
          response: isNotification
            ? null
            : { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } },
        };
      }

      let targetServerId = null;
      let upstreamToolName = requestedTool;

      if (!isUnified) {
        targetServerId = scopeServers[0]?.id || null;
      } else {
        const { routeMap } = this.#buildExposedToolsForScope(scopeServers, true);
        let hit = routeMap.get(requestedTool);
        if (!hit) {
          const sep = requestedTool.indexOf("__");
          if (sep > 0) {
            const candidateSlug = requestedTool.slice(0, sep);
            const candidateServer = scopeServers.find(
              (s) => (this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id)) === candidateSlug,
            );
            if (candidateServer) {
              hit = { serverId: candidateServer.id, originalName: requestedTool.slice(sep + 2) };
            }
          }
        }
        if (hit) {
          targetServerId = hit.serverId;
          upstreamToolName = hit.originalName;
        }
      }

      const worker = targetServerId ? this.workers.get(targetServerId) : null;
      if (!worker) {
        return {
          response: isNotification
            ? null
            : { jsonrpc: "2.0", id, error: { code: -32602, message: `Tool not found on gateway: ${requestedTool}` } },
        };
      }

      try {
        const result = await worker.request(
          "tools/call",
          {
            name: upstreamToolName,
            arguments: params?.arguments && typeof params.arguments === "object" ? params.arguments : {},
          },
          { countCall: true },
        );
        return { response: isNotification ? null : { jsonrpc: "2.0", id, result } };
      } catch (err) {
        if (err?.rpcError) {
          return { response: isNotification ? null : { jsonrpc: "2.0", id, error: err.rpcError } };
        }
        return {
          response: isNotification
            ? null
            : { jsonrpc: "2.0", id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } },
        };
      }
    }

    if (!isUnified && scopeServers.length === 1 && /^(?:prompts|resources)\//.test(method)) {
      const worker = this.workers.get(scopeServers[0].id);
      if (worker) {
        try {
          const result = await worker.request(method, params ?? {}, {
            countCall: method !== "prompts/list" && method !== "resources/list",
          });
          return { response: isNotification ? null : { jsonrpc: "2.0", id, result } };
        } catch (err) {
          if (err?.rpcError) {
            return { response: isNotification ? null : { jsonrpc: "2.0", id, error: err.rpcError } };
          }
          return {
            response: isNotification
              ? null
              : { jsonrpc: "2.0", id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } },
          };
        }
      }
    }

    if (method === "prompts/list") return { response: isNotification ? null : { jsonrpc: "2.0", id, result: { prompts: [] } } };
    if (method === "resources/list") return { response: isNotification ? null : { jsonrpc: "2.0", id, result: { resources: [] } } };
    if (method === "resources/templates/list") {
      return { response: isNotification ? null : { jsonrpc: "2.0", id, result: { resourceTemplates: [] } } };
    }

    return {
      response: isNotification
        ? null
        : { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } },
    };
  }

  async #readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      const onData = (chunk) => {
        total += chunk.length;
        if (total <= MAX_BODY_BYTES) {
          chunks.push(chunk);
          return;
        }
        req.off("data", onData);
        chunks.length = 0;
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
      };
      req.on("data", onData);
      req.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.once("error", reject);
    });
  }

  async #handleAdminRequest(req, res, pathname, url) {
    if (!this.#verifyBearerAuth(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const sendJson = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    try {
      if (req.method === "GET" && pathname === "/admin/runtime") {
        const includeMemory = url.searchParams.get("memory") === "1";
        return sendJson(200, await this.getRuntimeSnapshot({ includeMemory }));
      }
      if (req.method === "POST" && pathname === "/admin/reload") {
        if (this.onReloadRequest) await this.onReloadRequest();
        return sendJson(200, { ok: true, runtime: await this.getRuntimeSnapshot({ includeMemory: false }) });
      }
      if (req.method === "POST" && pathname === "/admin/sleep-all") {
        await this.sleepAll();
        return sendJson(200, { ok: true, runtime: await this.getRuntimeSnapshot({ includeMemory: true }) });
      }
      if (req.method === "POST" && pathname === "/admin/sleep") {
        const body = JSON.parse((await this.#readBody(req)) || "{}");
        if (typeof body?.serverId !== "string" || !body.serverId) return sendJson(400, { error: "Missing serverId" });
        if (!(await this.sleepUpstream(body.serverId))) return sendJson(404, { error: "Upstream not hosted" });
        return sendJson(200, { ok: true, runtime: await this.getRuntimeSnapshot({ includeMemory: true }) });
      }
      if (req.method === "POST" && pathname === "/admin/probe") {
        const body = JSON.parse((await this.#readBody(req)) || "{}");
        if (typeof body?.serverId !== "string" || !body.serverId) return sendJson(400, { error: "Missing serverId" });
        const entry = await this.probeUpstreamTools(body.serverId, {
          force: body.force !== false,
          sleepAfterProbe: body.sleepAfterProbe !== false,
        });
        return sendJson(200, {
          ok: true,
          toolCount: entry.tools.length,
          probedAt: entry.probedAt,
          runtime: await this.getRuntimeSnapshot({ includeMemory: true }),
        });
      }
      return sendJson(404, { error: "Unknown admin route" });
    } catch (err) {
      if (res.destroyed || res.writableEnded) return;
      return sendJson(err?.statusCode || (err instanceof SyntaxError ? 400 : 500), {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async #handleHttpRequest(req, res) {
    const guard = this.#verifyHostAndOrigin(req);
    if (!guard.ok) {
      res.writeHead(guard.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: guard.message }));
      return;
    }

    let url;
    try {
      url = new URL(req.url || "/", `http://127.0.0.1:${this.boundPort || this.config.port}`);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid URL" }));
      return;
    }

    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "GET" && pathname === "/health") {
      const activeProcesses = [...this.workers.values()].filter(
        (w) => w.status === "running" || w.status === "starting",
      ).length;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "mcp-sync-hub-gateway",
          runtimeKind: this.runtimeKind,
          status: "running",
          version: GATEWAY_VERSION,
          port: this.boundPort || this.config.port,
          hostedCount: this.hostedServers.length,
          activeProcesses,
          gatewayMemoryBytes: process.memoryUsage().rss,
        }),
      );
      return;
    }

    if (pathname.startsWith("/admin/")) {
      return this.#handleAdminRequest(req, res, pathname, url);
    }

    if (pathname !== "/mcp" && !pathname.startsWith("/mcp/")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    if (!this.#verifyBearerAuth(req)) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer realm="mcp-sync-hub-gateway"',
      });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    let slug = null;
    try {
      if (pathname !== "/mcp") slug = decodeURIComponent(pathname.slice(5));
    } catch {
      res.writeHead(400).end();
      return;
    }
    const targetId = url.searchParams.get("target") || null;
    const sessionId = String(req.headers["mcp-session-id"] || "").trim() || null;
    const session = sessionId && this.sessions.get(sessionId);
    if ((slug !== null && !this.serverBySlug.has(slug)) ||
        (sessionId && (!session || session.slug !== slug || session.targetId !== targetId))) {
      res.writeHead(404).end();
      return;
    }

    if (req.method === "DELETE") {
      if (sessionId) this.sessions.delete(sessionId);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET") {
      const accept = String(req.headers.accept || "").toLowerCase();
      if (!accept.includes("text/event-stream")) {
        res.writeHead(405, { Allow: "POST, GET, DELETE" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      this.sseStreams.add(res);
      const heartbeat = setInterval(() => {
        try {
          res.write(": keepalive\n\n");
        } catch {
          clearInterval(heartbeat);
          this.sseStreams.delete(res);
        }
      }, 25_000);
      heartbeat.unref?.();
      res.on("close", () => {
        clearInterval(heartbeat);
        this.sseStreams.delete(res);
      });
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, GET, DELETE" });
      res.end();
      return;
    }

    let payload;
    const requestToken = this.config.token;
    try {
      const text = await this.#readBody(req);
      payload = JSON.parse(text);
    } catch (err) {
      const code = err?.statusCode === 413 ? 413 : 400;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
        }),
      );
      return;
    }

    const isBatch = Array.isArray(payload);
    if (isBatch && payload.length === 0) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Empty batch" } }));
      return;
    }
    const messages = isBatch ? payload : [payload];
    const responses = [];
    let responseSessionId = sessionId;

    for (const msg of messages) {
      if (requestToken !== this.config.token) {
        res.writeHead(401).end();
        return;
      }
      const out = await this.#handleJsonRpcMessage(msg, { slug, targetId, sessionId: responseSessionId });
      if (out.sessionId) responseSessionId = out.sessionId;
      if (out.response) responses.push(out.response);
    }

    const headers = {
      "Content-Type": "application/json",
      ...(responseSessionId ? { "Mcp-Session-Id": responseSessionId } : {}),
    };

    if (responses.length === 0) {
      res.writeHead(202, headers);
      res.end();
      return;
    }

    res.writeHead(200, headers);
    res.end(JSON.stringify(isBatch ? responses : responses[0]));
  }

  async dispose() {
    this.disposed = true;
    await this.reconcileChain;
    await this.stopListening();
    await Promise.all([...this.workers.values()].map((worker) => worker.sleep({ retire: true })));
    await this.catalogWrites;
  }
}
