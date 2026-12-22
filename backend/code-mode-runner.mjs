/**
 * Restricted Node child-process runner for MCP Sync Hub Gateway Code Mode.
 *
 * Runs user/AI-provided JavaScript inside a restricted `node:vm` context with
 * `codeGeneration: { strings: false, wasm: false }`, VM-realm RPC/console wrappers
 * (so returned Promises and objects never expose host-realm constructors), and
 * Node.js Permission Model (`--permission`, denying fs read/write, subprocesses,
 * and worker threads) enforced by the parent gateway on Node 22+.
 * Every MCP tool invocation is bridged over NDJSON stdin/stdout back to the
 * gateway host, which enforces target scope, call quotas, and wall-clock timeouts.
 * This is not an OS security sandbox; node:vm is not a security boundary.
 */

import readline from "node:readline";
import vm from "node:vm";

const MAX_LOG_CHARS = 32 * 1024;
const MAX_RESULT_CHARS = 512 * 1024;

let nextCallId = 1;
const pendingCalls = new Map();
const logs = [];
let logChars = 0;
let logsTruncated = false;
let outputTruncated = false;

function sendHostMessage(msg, onWritten) {
  process.stdout.write(`${JSON.stringify(msg)}\n`, onWritten);
}

function appendFormattedLog(level, text) {
  if (logChars >= MAX_LOG_CHARS) { logsTruncated = true; return; }
  const line = level === "log" ? text : `[${level}] ${text}`;
  const remaining = MAX_LOG_CHARS - logChars;
  const clipped = line.length > remaining ? `${line.slice(0, Math.max(0, remaining - 3))}...` : line;
  if (line.length > remaining) logsTruncated = true;
  logs.push(clipped);
  logChars += clipped.length + 1;
}

function hostRequest(op, payload) {
  const id = nextCallId++;
  return new Promise((resolve, reject) => {
    pendingCalls.set(id, { resolve, reject });
    sendHostMessage({ type: "rpc", id, op, ...payload });
  });
}

function safeSerializeValue(value) {
  if (value === undefined) return null;
  let text = value;
  if (typeof value !== "string") {
    try {
      text = JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  outputTruncated = text.length > MAX_RESULT_CHARS;
  return outputTruncated ? `${text.slice(0, MAX_RESULT_CHARS)}...[truncated]` : text;
}

const VM_BOOTSTRAP_SOURCE = `((hostCall, hostLog, hostAt, hostBt, slugsJson, defaultSlugJson) => {
  "use strict";
  const slugs = JSON.parse(slugsJson);
  const defaultSlug = JSON.parse(defaultSlugJson);

  const ensureArgs = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new TypeError("MCP tool arguments must be an object");
    }
    return value;
  };

  const rpc = (op, payload) =>
    new Promise((resolve, reject) => {
      let serialized;
      try {
        serialized = JSON.stringify(payload);
      } catch (err) {
        reject(new TypeError(err && err.message ? err.message : "Failed to serialize MCP arguments"));
        return;
      }
      hostCall(op, serialized, (ok, data) => {
        if (ok) {
          try {
            resolve(data ? JSON.parse(data) : null);
          } catch {
            resolve(data);
          }
        } else {
          reject(new Error(data || "Tool call failed"));
        }
      });
    });

  const serverCache = new Map();
  const makeServerProxy = (serverSlug) => {
    if (serverCache.has(serverSlug)) return serverCache.get(serverSlug);
    const proxy = new Proxy(Object.create(null), {
      get(_target, prop) {
        if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
        return (args = {}) => rpc("callTool", {
          server: serverSlug,
          tool: prop,
          arguments: ensureArgs(args),
        });
      },
      ownKeys() {
        return [];
      },
    });
    serverCache.set(serverSlug, proxy);
    return proxy;
  };

  const base = Object.create(null);
  const exactLower = new Set(slugs.map((s) => s.toLowerCase()));
  const aliasCounts = new Map();
  const aliasCandidates = [];

  for (const slug of slugs) {
    base[slug] = makeServerProxy(slug);
    const camel = slug.replace(/-([a-z0-9])/gi, (_, ch) => ch.toUpperCase());
    const snake = slug.replace(/-/g, "_");
    for (const alias of [camel, snake]) {
      const lower = alias.toLowerCase();
      if (alias === slug || exactLower.has(lower)) continue;
      aliasCounts.set(lower, (aliasCounts.get(lower) || 0) + 1);
      aliasCandidates.push([alias, lower, slug]);
    }
  }
  for (const [alias, lower, slug] of aliasCandidates) {
    if (aliasCounts.get(lower) === 1 && !(alias in base)) {
      base[alias] = makeServerProxy(slug);
    }
  }

  const mcp = new Proxy(base, {
    get(target, prop) {
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
      if (prop in target) return target[prop];
      return makeServerProxy(prop);
    },
  });

  const callTool = (...args) => {
    if (defaultSlug && (args.length === 1 || (args.length === 2 && typeof args[1] !== "string"))) {
      return rpc("callTool", {
        server: defaultSlug,
        tool: String(args[0] || ""),
        arguments: ensureArgs(args.length === 1 || args[1] === undefined ? {} : args[1]),
      });
    }
    const [server, tool, toolArgs = {}] = args;
    return rpc("callTool", {
      server: String(server || ""),
      tool: String(tool || ""),
      arguments: ensureArgs(toolArgs),
    });
  };

  const listTools = (...args) => {
    if (defaultSlug && args.length === 1) {
      const arg = String(args[0] || "");
      return rpc("listTools", {
        server: defaultSlug,
        query: arg.trim().toLowerCase() === defaultSlug.toLowerCase() ? "" : arg,
      });
    }
    const [server = "", query = ""] = args;
    return rpc("listTools", {
      server: defaultSlug || String(server || ""),
      query: String(query || ""),
    });
  };

  const formatLogArgs = (args) =>
    args.map((v) => {
      if (typeof v === "string") return v;
      try {
        return JSON.stringify(v);
      } catch {
        return String(v);
      }
    }).join(" ");

  const sandboxConsole = Object.freeze({
    log: (...args) => hostLog("log", formatLogArgs(args)),
    info: (...args) => hostLog("info", formatLogArgs(args)),
    warn: (...args) => hostLog("warn", formatLogArgs(args)),
    error: (...args) => hostLog("error", formatLogArgs(args)),
  });

  globalThis.readOverflow = (fileId, { query, offset, limit } = {}) =>
    rpc("readOverflow", { fileId, query, offset, limit });
  globalThis.mapLimit = async (items, concurrency, fn) => {
    if (!Array.isArray(items) || !Number.isSafeInteger(concurrency) || concurrency < 1 || typeof fn !== "function")
      throw new TypeError("Expected array, positive integer concurrency and function");
    const size = items.length;
    const results = new Array(size);
    let next = 0;
    async function worker() {
      while (next < size) {
        const i = next++;
        try { results[i] = await fn(items[i], i); }
        catch (err) { next = size; throw err; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(size, concurrency, 64) }, worker));
    return results;
  };
  if (defaultSlug) {
    globalThis.tools = makeServerProxy(defaultSlug);
  }
  globalThis.mcp = mcp;
  globalThis.callTool = callTool;
  globalThis.listTools = listTools;
  globalThis.console = sandboxConsole;
  globalThis.atob = (s) => hostAt(String(s));
  globalThis.btoa = (s) => hostBt(String(s));
  globalThis.structuredClone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  return { mcp, callTool, listTools, console: sandboxConsole };
})`;

async function runCode({ code, slugs = [], defaultSlug = "", timeoutMs = 30_000 }) {
  const sandbox = Object.assign(Object.create(null), {
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
  });

  const context = vm.createContext(sandbox, {
    name: "mcp-code-mode",
    codeGeneration: { strings: false, wasm: false },
  });

  const hostCall = (op, payloadJson, cb) => {
    let payload;
    try {
      payload = JSON.parse(String(payloadJson || "{}"));
    } catch {
      cb(false, "Invalid RPC payload");
      return;
    }
    hostRequest(String(op || ""), payload).then(
      (res) => {
        try {
          cb(true, res === undefined ? "" : JSON.stringify(res));
        } catch {
          cb(true, JSON.stringify(String(res)));
        }
      },
      (err) => cb(false, err instanceof Error ? err.message : String(err)),
    );
  };
  const hostLog = (level, text) => appendFormattedLog(String(level || "log"), String(text ?? ""));
  const hostAt = (s) => atob(String(s));
  const hostBt = (s) => btoa(String(s));

  const bootstrap = new vm.Script(VM_BOOTSTRAP_SOURCE, { filename: "code-mode-bootstrap.js" })
    .runInContext(context, { timeout: 2000 });
  const bindings = bootstrap(hostCall, hostLog, hostAt, hostBt, JSON.stringify(slugs), JSON.stringify(String(defaultSlug || "")));

  const wrapped = `(async (mcp, callTool, listTools, console) => {\n"use strict";\n${String(code || "")}\n})`;
  const script = new vm.Script(wrapped, { filename: "code-mode.js" });
  const fn = script.runInContext(context, { timeout: Math.min(5000, timeoutMs) });
  const value = await fn(bindings.mcp, bindings.callTool, bindings.listTools, bindings.console);
  return {
    ok: true,
    output: safeSerializeValue(value),
    logs,
    logsTruncated,
    outputTruncated,
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.type === "rpc-result" && pendingCalls.has(msg.id)) {
    const entry = pendingCalls.get(msg.id);
    pendingCalls.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || "Tool call failed"));
    return;
  }

  if (msg.type === "run") {
    void runCode(msg)
      .then((res) => {
        sendHostMessage({ type: "done", ...res }, () => process.exit(0));
      })
      .catch((err) => {
        sendHostMessage({
          type: "done",
          ok: false,
          error: safeSerializeValue(err instanceof Error ? err.message : String(err)),
          logs,
          logsTruncated,
          outputTruncated,
        }, () => process.exit(0));
      });
  }
});
