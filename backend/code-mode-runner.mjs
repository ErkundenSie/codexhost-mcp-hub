/**
 * Restricted Node child-process runner for MCP Sync Hub Gateway Code Mode.
 *
 * Runs user/AI-provided JavaScript inside a restricted `node:vm` context with
 * `codeGeneration: { strings: false, wasm: false }` and NO `process`, `require`,
 * `fs`, `fetch`, or subprocess bindings. Every MCP tool invocation is bridged
 * over NDJSON stdin/stdout back to the gateway host, which enforces target scope,
 * call quotas, and wall-clock timeouts.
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

function appendLog(level, args) {
  if (logChars >= MAX_LOG_CHARS) { logsTruncated = true; return; }
  const parts = args.map((v) => {
    if (typeof v === "string") return v;
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  });
  const line = level === "log" ? parts.join(" ") : `[${level}] ${parts.join(" ")}`;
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

function toolArguments(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("MCP tool arguments must be an object");
  }
  return value;
}

function buildMcpProxy(slugs) {
  const serverCache = new Map();
  const makeServerProxy = (serverSlug) => {
    if (serverCache.has(serverSlug)) return serverCache.get(serverSlug);
    const proxy = new Proxy(Object.create(null), {
      get(_target, prop) {
        if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
        return (args = {}) =>
          hostRequest("callTool", {
            server: serverSlug,
            tool: prop,
            arguments: toolArguments(args),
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

  return new Proxy(base, {
    get(target, prop) {
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
      if (prop in target) return target[prop];
      return makeServerProxy(prop);
    },
  });
}

async function runCode({ code, slugs = [], timeoutMs = 30_000 }) {
  const mcp = buildMcpProxy(slugs);
  const callTool = (server, tool, args = {}) =>
    hostRequest("callTool", {
      server: String(server || ""),
      tool: String(tool || ""),
      arguments: toolArguments(args),
    });
  const listTools = (server = "", query = "") =>
    hostRequest("listTools", {
      server: String(server || ""),
      query: String(query || ""),
    });
  const sandboxConsole = Object.freeze({
    log: (...args) => appendLog("log", args),
    info: (...args) => appendLog("info", args),
    warn: (...args) => appendLog("warn", args),
    error: (...args) => appendLog("error", args),
  });

  const sandbox = Object.assign(Object.create(null), {
    console: sandboxConsole,
    mcp,
    callTool,
    listTools,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    structuredClone,
  });

  const context = vm.createContext(sandbox, {
    name: "mcp-code-mode",
    codeGeneration: { strings: false, wasm: false },
  });

  const wrapped = `(async (mcp, callTool, listTools, console) => {\n"use strict";\n${String(code || "")}\n})`;
  const script = new vm.Script(wrapped, { filename: "code-mode.js" });
  const fn = script.runInContext(context, { timeout: Math.min(5000, timeoutMs) });
  const value = await fn(mcp, callTool, listTools, sandboxConsole);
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
