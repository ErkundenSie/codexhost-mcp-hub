/**
 * Restricted Node child-process runner for MCP Sync Hub Gateway Code Mode.
 *
 * Runs user/AI-provided JavaScript (with automatic Markdown fence unwrapping,
 * standalone function invocation, bare expression return, and lazy TypeScript
 * type stripping on Node 22.13+/24+) inside a restricted `node:vm` context with
 * `codeGeneration: { strings: false, wasm: false }`, VM-realm RPC/console/web-API
 * wrappers (so returned Promises, utilities, and objects never expose host-realm
 * constructors), and Node.js Permission Model (`--permission`, denying fs
 * read/write, subprocesses, and worker threads) enforced by the parent gateway.
 * Every MCP tool invocation is bridged over NDJSON stdin/stdout back to the
 * gateway host, which enforces target scope, call quotas, and wall-clock timeouts.
 * This is not an OS security sandbox; node:vm is not a security boundary.
 */

import * as nodeModule from "node:module";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const MAX_LOG_CHARS = 32 * 1024;
const MAX_RESULT_CHARS = 512 * 1024;
const MAX_MULTIMODAL_BYTES = 6 * 1024 * 1024;
const MAX_TEXT_DECODERS = 128;
const CONTENT_SENTINEL = "__msh_mcp_content__";
const HOST_BRIDGE_FALLBACK_ERROR_JSON = '{"ok":false,"errorType":"Error","error":"Host bridge error"}';
const URL_MUTABLE_PROPS = new Set([
  "href",
  "protocol",
  "username",
  "password",
  "host",
  "hostname",
  "port",
  "pathname",
  "search",
  "hash",
]);

const stripTsFn = typeof nodeModule.stripTypeScriptTypes === "function"
  ? nodeModule.stripTypeScriptTypes
  : null;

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
  if (text.length > MAX_RESULT_CHARS) {
    outputTruncated = true;
    return `${text.slice(0, MAX_RESULT_CHARS)}...[truncated]`;
  }
  return text;
}

export function validateMcpContentBlock(block, index = 0) {
  const prefix = `Invalid MCP content block at index ${index}`;
  const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const validateMeta = (meta, pathLabel) => {
    if (meta === undefined) return;
    if (!isPlainObject(meta)) {
      throw new TypeError(`${prefix} (${pathLabel}): "_meta" must be an object`);
    }
  };
  const validateAnnotations = (ann, pathLabel) => {
    if (ann === undefined) return;
    if (!isPlainObject(ann)) {
      throw new TypeError(`${prefix} (${pathLabel}): "annotations" must be an object`);
    }
    if (ann.audience !== undefined) {
      if (!Array.isArray(ann.audience)) {
        throw new TypeError(`${prefix} (${pathLabel}): "annotations.audience" must be an array`);
      }
      for (let j = 0; j < ann.audience.length; j++) {
        const role = ann.audience[j];
        if (role !== "user" && role !== "assistant") {
          throw new TypeError(
            `${prefix} (${pathLabel}): "annotations.audience[${j}]" must be "user" or "assistant"`,
          );
        }
      }
    }
    if (ann.priority !== undefined) {
      if (typeof ann.priority !== "number" || !Number.isFinite(ann.priority) || ann.priority < 0 || ann.priority > 1) {
        throw new TypeError(`${prefix} (${pathLabel}): "annotations.priority" must be a finite number between 0 and 1`);
      }
    }
    if (ann.lastModified !== undefined && typeof ann.lastModified !== "string") {
      throw new TypeError(`${prefix} (${pathLabel}): "annotations.lastModified" must be a string`);
    }
  };

  if (!isPlainObject(block)) {
    throw new TypeError(`${prefix}: expected a content block object`);
  }
  const type = block.type;
  if (
    type !== "text" &&
    type !== "image" &&
    type !== "audio" &&
    type !== "resource" &&
    type !== "resource_link"
  ) {
    throw new TypeError(
      `${prefix}: unsupported content block type ${JSON.stringify(type)} (expected one of: text, image, audio, resource, resource_link)`,
    );
  }
  const typeLabel = `type "${type}"`;
  validateAnnotations(block.annotations, typeLabel);
  validateMeta(block._meta, typeLabel);

  if (type === "text") {
    if (typeof block.text !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "text" must be a string`);
    }
    return;
  }
  if (type === "image" || type === "audio") {
    if (typeof block.data !== "string" || block.data.length === 0) {
      throw new TypeError(`${prefix} (${typeLabel}): "data" must be a non-empty string`);
    }
    if (typeof block.mimeType !== "string" || block.mimeType.length === 0) {
      throw new TypeError(`${prefix} (${typeLabel}): "mimeType" must be a non-empty string`);
    }
    return;
  }
  if (type === "resource") {
    const res = block.resource;
    if (!isPlainObject(res)) {
      throw new TypeError(`${prefix} (${typeLabel}): "resource" must be an object`);
    }
    if (typeof res.uri !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "resource.uri" must be a string`);
    }
    if (res.text !== undefined && typeof res.text !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "resource.text" must be a string`);
    }
    if (res.blob !== undefined && typeof res.blob !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "resource.blob" must be a string`);
    }
    if (typeof res.text !== "string" && typeof res.blob !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "resource.text" or "resource.blob" must be a string`);
    }
    if (res.mimeType !== undefined && typeof res.mimeType !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "resource.mimeType" must be a string`);
    }
    validateAnnotations(res.annotations, `${typeLabel} resource`);
    validateMeta(res._meta, `${typeLabel} resource`);
    return;
  }
  if (type === "resource_link") {
    if (typeof block.uri !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "uri" must be a string`);
    }
    if (typeof block.name !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "name" must be a string`);
    }
    if (block.description !== undefined && typeof block.description !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "description" must be a string`);
    }
    if (block.title !== undefined && typeof block.title !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "title" must be a string`);
    }
    if (block.mimeType !== undefined && typeof block.mimeType !== "string") {
      throw new TypeError(`${prefix} (${typeLabel}): "mimeType" must be a string`);
    }
    if (block.size !== undefined && (typeof block.size !== "number" || !Number.isInteger(block.size) || block.size < 0)) {
      throw new TypeError(`${prefix} (${typeLabel}): "size" must be a non-negative integer`);
    }
  }
}

function extractMultimodalBlocks(value) {
  if (!value || typeof value !== "object") return null;
  let rawBlocks = null;
  if (value[CONTENT_SENTINEL] === true) {
    if (!Array.isArray(value.blocks)) {
      throw new TypeError("returnContent expects an array of MCP content blocks");
    }
    rawBlocks = value.blocks;
  } else if (Object.hasOwn(value, "__mcpContent")) {
    if (!Array.isArray(value.__mcpContent)) {
      throw new TypeError("__mcpContent must be an array of MCP content blocks");
    }
    rawBlocks = value.__mcpContent;
  }
  if (!rawBlocks) return null;

  const blocks = [];
  let totalBytes = 0;
  for (let i = 0; i < rawBlocks.length; i++) {
    const raw = rawBlocks[i];
    validateMcpContentBlock(raw, i);
    let cloned;
    try {
      const serialized = JSON.stringify(raw);
      if (serialized === undefined) {
        throw new TypeError(`Invalid MCP content block at index ${i}: block is not JSON-serializable`);
      }
      cloned = JSON.parse(serialized);
    } catch (err) {
      throw new TypeError(
        `Invalid MCP content block at index ${i}: ${err instanceof Error ? err.message : "failed to serialize content block"}`,
      );
    }
    validateMcpContentBlock(cloned, i);
    if (cloned.type === "text" && cloned.text.length > MAX_RESULT_CHARS) {
      outputTruncated = true;
      cloned.text = `${cloned.text.slice(0, MAX_RESULT_CHARS)}...[truncated]`;
    }
    const blockBytes = Buffer.byteLength(JSON.stringify(cloned), "utf8");
    if (totalBytes + blockBytes > MAX_MULTIMODAL_BYTES) {
      outputTruncated = true;
      break;
    }
    totalBytes += blockBytes;
    blocks.push(cloned);
  }
  return blocks;
}

/**
 * Normalize LLM-generated Code Mode input before VM compilation:
 *  - Strips outer Markdown code fences (```js / ```ts / ```)
 *  - Strips leading `export default`
 */
export function stripCodeFencesAndExport(rawCode) {
  let source = String(rawCode ?? "").trim();
  const fenced = /^```(?:js|javascript|ts|typescript|mjs|cjs)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i;
  const fenceMatch = source.match(fenced);
  if (fenceMatch) {
    source = fenceMatch[1].trim();
  }
  if (/^export\s+default\s+/i.test(source)) {
    source = source.replace(/^export\s+default\s+/i, "").trim();
  }
  return source;
}

function looksLikeStandaloneFunctionExpr(expr) {
  const unwrapped = expr.replace(/^\(\s*/, "").trim();
  return /^(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.test(unwrapped);
}

function tryStripTypeScript(source) {
  if (!stripTsFn) return null;
  const prefix = "async function __msh_ts_wrapper__() {\n";
  const suffix = "\n}";
  try {
    const stripped = stripTsFn(`${prefix}${source}${suffix}`, { mode: "strip" });
    if (stripped.startsWith(prefix) && stripped.endsWith(suffix)) {
      return stripped.slice(prefix.length, stripped.length - suffix.length);
    }
  } catch {
    // Also try standalone expression/module stripping when wrapping as function body fails
    try {
      return stripTsFn(source, { mode: "strip" });
    } catch {
      return null;
    }
  }
  return null;
}

function tryCompileJsSource(source) {
  const noTrailingSemi = source.replace(/;\s*$/, "").trim();
  if (noTrailingSemi) {
    if (looksLikeStandaloneFunctionExpr(noTrailingSemi)) {
      const fnWrapped =
        `(async (mcp, callTool, listTools, console) => {\n"use strict";\n` +
        `const __msh_entry__ = (\n${noTrailingSemi}\n);\n` +
        `if (typeof __msh_entry__ === "function") return await __msh_entry__(mcp, callTool, listTools, console);\n` +
        `return __msh_entry__;\n})`;
      try {
        return new vm.Script(fnWrapped, { filename: "code-mode.js" });
      } catch {
        // Fall through to expression / body compilation
      }
    }
    const exprWrapped =
      `(async (mcp, callTool, listTools, console) => {\n"use strict";\n` +
      `return (\n${noTrailingSemi}\n);\n})`;
    try {
      return new vm.Script(exprWrapped, { filename: "code-mode.js" });
    } catch {
      // Not a single expression; compile as async function body below
    }
  }
  const bodyWrapped = `(async (mcp, callTool, listTools, console) => {\n"use strict";\n${source}\n})`;
  return new vm.Script(bodyWrapped, { filename: "code-mode.js" });
}

export function compileNormalizedCode(rawCode) {
  const cleaned = stripCodeFencesAndExport(rawCode);
  try {
    return tryCompileJsSource(cleaned);
  } catch (jsErr) {
    const stripped = tryStripTypeScript(cleaned);
    if (stripped !== null && stripped !== cleaned) {
      try {
        return tryCompileJsSource(stripped.trim());
      } catch {
        // Re-throw the original compilation error if stripped TS still fails
      }
    }
    throw jsErr;
  }
}

const VM_BOOTSTRAP_SOURCE = `((hostCall, hostLog, hostAt, hostBt, hostSleep, hostParseUrl, hostSetUrlProp, hostFormatQuery, hostEncodeUtf8, hostCreateDecoder, hostDecodeUtf8, slugsJson, defaultSlugJson, contentSentinel) => {
  "use strict";
  // Snapshot VM-realm builtins at bootstrap time so user mutations to globalThis.*
  // cannot corrupt VM wrappers or smuggle non-primitive objects into host bridges.
  const _Error = Error;
  const _TypeError = TypeError;
  const _RangeError = RangeError;
  const _String = String;
  const _Number = Number;
  const _Boolean = Boolean;
  const _ObjectCreate = Object.create;
  const _ObjectDefineProperty = Object.defineProperty;
  const _ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const _ObjectKeys = Object.keys;
  const _ReflectOwnKeys = Reflect.ownKeys;
  const _Array = Array;
  const _ArrayIsArray = Array.isArray;
  const _ArrayBuffer = ArrayBuffer;
  const _ArrayBufferIsView = ArrayBuffer.isView;
  const _DataView = DataView;
  const _Uint8Array = Uint8Array;
  const _Date = Date;
  const _RegExp = RegExp;
  const _Map = Map;
  const _Set = Set;
  const _WeakMap = WeakMap;
  const _Promise = Promise;
  const _Proxy = Proxy;
  const _JSONParse = JSON.parse;
  const _JSONStringify = JSON.stringify;
  const _NumberIsFinite = Number.isFinite;
  const _NumberIsSafeInteger = Number.isSafeInteger;
  const _NumberIsInteger = Number.isInteger;
  const _SymbolIterator = Symbol.iterator;
  const _MathMin = Math.min;
  const _StringToWellFormed = typeof String.prototype.toWellFormed === "function"
    ? Function.prototype.call.bind(String.prototype.toWellFormed)
    : null;

  const isObjectLike = (value) => (typeof value === "object" && value !== null) || typeof value === "function";

  // ECMAScript ToString semantics: invokes ToPrimitive(v, "string") and rejects Symbols with VM TypeError.
  const toWebIdlString = (value) => \`\${value}\`;

  const toUSVString = (value) => {
    const str = \`\${value}\`;
    if (_StringToWellFormed) return _StringToWellFormed(str);
    let out = "";
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += str[i] + str[i + 1];
          i++;
        } else {
          out += "\\ufffd";
        }
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        out += "\\ufffd";
      } else {
        out += str[i];
      }
    }
    return out;
  };

  const slugs = _JSONParse(slugsJson);
  const defaultSlug = _JSONParse(defaultSlugJson);

  const throwVmError = (errorType, message, DefaultErr = _Error) => {
    const ErrCtor = errorType === "TypeError"
      ? _TypeError
      : errorType === "RangeError"
        ? _RangeError
        : DefaultErr;
    throw new ErrCtor(message || "Operation failed");
  };

  const unwrapHostJson = (raw, DefaultErr = _Error) => {
    const res = _JSONParse(raw);
    if (!res.ok) throwVmError(res.errorType, res.error, DefaultErr);
    return res.value;
  };

  const unwrapUrlParts = (raw) => {
    const res = _JSONParse(raw);
    if (!res.ok) throwVmError(res.errorType, res.error, _TypeError);
    return res.parts;
  };

  const ensureArgs = (value) => {
    if (!value || typeof value !== "object" || _ArrayIsArray(value)) {
      throw new _TypeError("MCP tool arguments must be an object");
    }
    return value;
  };

  const rpc = (op, payload) =>
    new _Promise((resolve, reject) => {
      let serialized;
      try {
        serialized = _JSONStringify(payload);
      } catch (err) {
        reject(new _TypeError(err && err.message ? err.message : "Failed to serialize MCP arguments"));
        return;
      }
      if (typeof serialized !== "string") {
        reject(new _TypeError("Failed to serialize MCP arguments"));
        return;
      }
      hostCall(_String(op), serialized, (ok, data) => {
        if (ok) {
          try {
            resolve(data ? _JSONParse(data) : null);
          } catch {
            resolve(data);
          }
        } else {
          reject(new _Error(data || "Tool call failed"));
        }
      });
    });

  const serverCache = new _Map();
  const makeServerProxy = (serverSlug) => {
    if (serverCache.has(serverSlug)) return serverCache.get(serverSlug);
    const proxy = new _Proxy(_ObjectCreate(null), {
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

  const base = _ObjectCreate(null);
  const exactLower = new _Set(slugs.map((s) => s.toLowerCase()));
  const aliasCounts = new _Map();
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

  const mcp = new _Proxy(base, {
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
        tool: _String(args[0] || ""),
        arguments: ensureArgs(args.length === 1 || args[1] === undefined ? {} : args[1]),
      });
    }
    const [server, tool, toolArgs = {}] = args;
    return rpc("callTool", {
      server: _String(server || ""),
      tool: _String(tool || ""),
      arguments: ensureArgs(toolArgs),
    });
  };

  const listTools = (...args) => {
    if (args.length === 1 && args[0] && typeof args[0] === "object" && !_ArrayIsArray(args[0])) {
      const opts = args[0];
      let toolsOpt;
      if (_ArrayIsArray(opts.tools)) {
        toolsOpt = [];
        for (let i = 0; i < opts.tools.length; i++) toolsOpt.push(_String(opts.tools[i] || ""));
      }
      return rpc("listTools", {
        server: defaultSlug || _String(opts.server || ""),
        query: _String(opts.query || ""),
        ...(toolsOpt ? { tools: toolsOpt } : {}),
        ...(typeof opts.detail === "string" ? { detail: opts.detail } : {}),
        ...(opts.includeSchema !== undefined ? { includeSchema: _Boolean(opts.includeSchema) } : {}),
        ...(opts.limit !== undefined ? { limit: _Number(opts.limit) } : {}),
      });
    }
    if (defaultSlug && args.length === 1) {
      const arg = _String(args[0] || "");
      return rpc("listTools", {
        server: defaultSlug,
        query: arg.trim().toLowerCase() === defaultSlug.toLowerCase() ? "" : arg,
      });
    }
    const [server = "", query = ""] = args;
    return rpc("listTools", {
      server: defaultSlug || _String(server || ""),
      query: _String(query || ""),
    });
  };

  const formatLogArgs = (args) => {
    let out = "";
    for (let i = 0; i < args.length; i++) {
      const v = args[i];
      let part;
      if (typeof v === "string") {
        part = v;
      } else {
        try {
          const s = _JSONStringify(v);
          part = typeof s === "string" ? s : _String(v);
        } catch {
          part = _String(v);
        }
      }
      out += (i > 0 ? " " : "") + part;
    }
    return out;
  };

  const sandboxConsole = Object.freeze({
    log: (...args) => hostLog("log", formatLogArgs(args)),
    info: (...args) => hostLog("info", formatLogArgs(args)),
    warn: (...args) => hostLog("warn", formatLogArgs(args)),
    error: (...args) => hostLog("error", formatLogArgs(args)),
  });

  // VM-realm URLSearchParams & URL (no host constructors exposed to VM)
  class URLSearchParams {
    constructor(init = "", onChange = null) {
      this._entries = [];
      this._onChange = typeof onChange === "function" ? onChange : null;
      if (isObjectLike(init)) {
        const iteratorMethod = init[_SymbolIterator];
        if (iteratorMethod !== undefined && iteratorMethod !== null) {
          if (typeof iteratorMethod !== "function") {
            throw new _TypeError("Query pairs must be iterable");
          }
          for (const pair of init) {
            if (!isObjectLike(pair) || typeof pair[_SymbolIterator] !== "function") {
              throw new _TypeError("Each query pair must be an iterable [name, value] tuple");
            }
            const tuple = [];
            for (const part of pair) {
              tuple.push(toUSVString(part));
            }
            if (tuple.length !== 2) {
              throw new _TypeError("Each query pair must be an iterable [name, value] tuple");
            }
            this._entries.push([tuple[0], tuple[1]]);
          }
        } else {
          const rec = new _Map();
          const keys = _ReflectOwnKeys(init);
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const desc = _ObjectGetOwnPropertyDescriptor(init, k);
            if (!desc || !desc.enumerable) continue;
            rec.set(toUSVString(k), toUSVString(init[k]));
          }
          for (const [k, v] of rec.entries()) {
            this._entries.push([k, v]);
          }
        }
      } else if (init !== undefined && init !== "") {
        const raw = toUSVString(init);
        const parsed = unwrapHostJson(hostFormatQuery("parse", raw), _TypeError);
        for (let i = 0; i < parsed.length; i++) {
          this._entries.push([toUSVString(parsed[i][0]), toUSVString(parsed[i][1])]);
        }
      }
    }
    _replaceEntries(next) {
      this._entries.length = 0;
      for (let i = 0; i < next.length; i++) this._entries.push(next[i]);
    }
    _notify() { if (this._onChange) this._onChange(this.toString()); }
    append(name, value) { this._entries.push([toUSVString(name), toUSVString(value)]); this._notify(); }
    delete(name, value = undefined) {
      const k = toUSVString(name);
      const next = [];
      if (value === undefined) {
        for (let i = 0; i < this._entries.length; i++) {
          if (this._entries[i][0] !== k) next.push(this._entries[i]);
        }
      } else {
        const v = toUSVString(value);
        for (let i = 0; i < this._entries.length; i++) {
          if (!(this._entries[i][0] === k && this._entries[i][1] === v)) next.push(this._entries[i]);
        }
      }
      this._replaceEntries(next);
      this._notify();
    }
    get(name) {
      const k = toUSVString(name);
      for (let i = 0; i < this._entries.length; i++) {
        if (this._entries[i][0] === k) return this._entries[i][1];
      }
      return null;
    }
    getAll(name) {
      const k = toUSVString(name);
      const out = [];
      for (let i = 0; i < this._entries.length; i++) {
        if (this._entries[i][0] === k) out.push(this._entries[i][1]);
      }
      return out;
    }
    has(name, value = undefined) {
      const k = toUSVString(name);
      if (value === undefined) {
        for (let i = 0; i < this._entries.length; i++) {
          if (this._entries[i][0] === k) return true;
        }
        return false;
      }
      const v = toUSVString(value);
      for (let i = 0; i < this._entries.length; i++) {
        if (this._entries[i][0] === k && this._entries[i][1] === v) return true;
      }
      return false;
    }
    set(name, value) {
      const k = toUSVString(name);
      const v = toUSVString(value);
      let replaced = false;
      const next = [];
      for (let i = 0; i < this._entries.length; i++) {
        const entry = this._entries[i];
        if (entry[0] === k) {
          if (!replaced) { next.push([k, v]); replaced = true; }
        } else {
          next.push(entry);
        }
      }
      if (!replaced) next.push([k, v]);
      this._replaceEntries(next);
      this._notify();
    }
    sort() {
      this._entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      this._notify();
    }
    _makeIterator(kind) {
      const entries = this._entries;
      let index = 0;
      return {
        next() {
          if (index >= entries.length) {
            return { value: undefined, done: true };
          }
          const pair = entries[index++];
          const value = kind === "keys" ? pair[0] : kind === "values" ? pair[1] : [pair[0], pair[1]];
          return { value, done: false };
        },
        [_SymbolIterator]() {
          return this;
        },
      };
    }
    entries() { return this._makeIterator("entries"); }
    keys() { return this._makeIterator("keys"); }
    values() { return this._makeIterator("values"); }
    forEach(cb, thisArg) {
      for (let i = 0; i < this._entries.length; i++) {
        const pair = this._entries[i];
        cb.call(thisArg, pair[1], pair[0], this);
      }
    }
    [_SymbolIterator]() { return this.entries(); }
    get size() { return this._entries.length; }
    toString() { return unwrapHostJson(hostFormatQuery("stringify", _JSONStringify(this._entries)), _TypeError); }
  }

  class URL {
    constructor(input, baseUrl) {
      const parts = unwrapUrlParts(hostParseUrl(toWebIdlString(input), baseUrl === undefined ? null : toWebIdlString(baseUrl)));
      this._parts = parts;
      this._searchParams = new URLSearchParams("", (qs) => {
        this._setProp("search", qs);
      });
      const initial = [];
      for (let i = 0; i < parts.searchEntries.length; i++) {
        initial.push([parts.searchEntries[i][0], parts.searchEntries[i][1]]);
      }
      this._searchParams._replaceEntries(initial);
    }
    _setProp(prop, value) {
      const parts = unwrapUrlParts(hostSetUrlProp(this._parts.href, prop, toWebIdlString(value)));
      this._parts = parts;
      if (this._searchParams) {
        const next = [];
        for (let i = 0; i < parts.searchEntries.length; i++) {
          next.push([parts.searchEntries[i][0], parts.searchEntries[i][1]]);
        }
        this._searchParams._replaceEntries(next);
      }
    }
    get searchParams() { return this._searchParams; }
    get href() { return this._parts.href; }
    set href(v) { this._setProp("href", v); }
    get origin() { return this._parts.origin; }
    get protocol() { return this._parts.protocol; }
    set protocol(v) { this._setProp("protocol", v); }
    get username() { return this._parts.username; }
    set username(v) { this._setProp("username", v); }
    get password() { return this._parts.password; }
    set password(v) { this._setProp("password", v); }
    get host() { return this._parts.host; }
    set host(v) { this._setProp("host", v); }
    get hostname() { return this._parts.hostname; }
    set hostname(v) { this._setProp("hostname", v); }
    get port() { return this._parts.port; }
    set port(v) { this._setProp("port", v); }
    get pathname() { return this._parts.pathname; }
    set pathname(v) { this._setProp("pathname", v); }
    get search() { return this._parts.search; }
    set search(v) { this._setProp("search", v); }
    get hash() { return this._parts.hash; }
    set hash(v) { this._setProp("hash", v); }
    toString() { return this.href; }
    toJSON() { return this.href; }
  }

  class TextEncoder {
    get encoding() { return "utf-8"; }
    encode(input = "") {
      const bytes = unwrapHostJson(hostEncodeUtf8(toUSVString(input)), _TypeError);
      return new _Uint8Array(bytes);
    }
  }

  class TextDecoder {
    constructor(label = "utf-8", options = undefined) {
      if (options !== undefined && options !== null && typeof options !== "object") {
        throw new _TypeError('The "options" argument must be of type object');
      }
      const info = unwrapHostJson(
        hostCreateDecoder(
          label === undefined ? "utf-8" : toWebIdlString(label),
          _Boolean(options && options.fatal),
          _Boolean(options && options.ignoreBOM),
        ),
        _RangeError,
      );
      this._id = info.id;
      this._encoding = info.encoding;
      this._fatal = info.fatal;
      this._ignoreBOM = info.ignoreBOM;
    }
    get encoding() { return this._encoding; }
    get fatal() { return this._fatal; }
    get ignoreBOM() { return this._ignoreBOM; }
    decode(input = undefined, options = undefined) {
      if (options !== undefined && options !== null && typeof options !== "object") {
        throw new _TypeError('The "options" argument must be of type object');
      }
      const arr = [];
      if (input === undefined) {
        // empty flush buffer
      } else if (input instanceof _ArrayBuffer) {
        const view = new _Uint8Array(input);
        for (let i = 0; i < view.length; i++) arr.push(view[i]);
      } else if (_ArrayBufferIsView(input)) {
        const view = new _Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        for (let i = 0; i < view.length; i++) arr.push(view[i]);
      } else {
        throw new _TypeError("TextDecoder.decode expects an ArrayBuffer or TypedArray");
      }
      const stream = _Boolean(options && options.stream);
      return unwrapHostJson(hostDecodeUtf8(this._id, _JSONStringify(arr), stream), _TypeError);
    }
  }

  const deepClone = (value, seen = new _WeakMap()) => {
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof _Date) {
      const out = new _Date(value.getTime());
      seen.set(value, out);
      return out;
    }
    if (value instanceof _RegExp) {
      const out = new _RegExp(value.source, value.flags);
      seen.set(value, out);
      return out;
    }
    if (_ArrayBufferIsView(value)) {
      const clonedBuffer = deepClone(value.buffer, seen);
      const out = value instanceof _DataView
        ? new _DataView(clonedBuffer, value.byteOffset, value.byteLength)
        : new value.constructor(clonedBuffer, value.byteOffset, value.length);
      seen.set(value, out);
      return out;
    }
    if (value instanceof _ArrayBuffer) {
      const out = value.slice(0);
      seen.set(value, out);
      return out;
    }
    if (_ArrayIsArray(value)) {
      const out = new _Array(value.length);
      seen.set(value, out);
      for (let i = 0; i < value.length; i++) out[i] = deepClone(value[i], seen);
      return out;
    }
    if (value instanceof _Map) {
      const out = new _Map();
      seen.set(value, out);
      for (const [k, v] of value.entries()) out.set(deepClone(k, seen), deepClone(v, seen));
      return out;
    }
    if (value instanceof _Set) {
      const out = new _Set();
      seen.set(value, out);
      for (const v of value.values()) out.add(deepClone(v, seen));
      return out;
    }
    const out = {};
    seen.set(value, out);
    const keys = _ObjectKeys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      _ObjectDefineProperty(out, k, {
        value: deepClone(value[k], seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  };

  const sleep = (ms) => {
    const n = _Number(ms);
    if (!_NumberIsFinite(n) || n < 0) {
      return _Promise.reject(new _RangeError("sleep(ms) requires a non-negative finite number"));
    }
    return new _Promise((resolve, reject) => {
      hostSleep(n, (ok, errMsg) => {
        if (ok) resolve();
        else reject(new _RangeError(errMsg || "sleep failed"));
      });
    });
  };

  const validateContentBlockVm = ((TypeError, Array, Number, JSON) => {
    ${validateMcpContentBlock.toString()}
    return validateMcpContentBlock;
  })(
    _TypeError,
    { isArray: _ArrayIsArray },
    { isFinite: _NumberIsFinite, isInteger: _NumberIsInteger },
    { stringify: _JSONStringify },
  );

  const returnContent = (blocksOrResult) => {
    const blocks = _ArrayIsArray(blocksOrResult)
      ? blocksOrResult
      : (blocksOrResult && typeof blocksOrResult === "object" && _ArrayIsArray(blocksOrResult.content)
          ? blocksOrResult.content
          : null);
    if (!blocks) {
      throw new _TypeError("returnContent expects an array of MCP content blocks or a tool result object");
    }
    for (let i = 0; i < blocks.length; i++) {
      validateContentBlockVm(blocks[i], i);
    }
    return { [contentSentinel]: true, blocks };
  };

  globalThis.readOverflow = (fileId, { query, offset, limit } = {}) =>
    rpc("readOverflow", { fileId, query, offset, limit });
  globalThis.mapLimit = async (items, concurrency, fn) => {
    if (!_ArrayIsArray(items) || !_NumberIsSafeInteger(concurrency) || concurrency < 1 || typeof fn !== "function")
      throw new _TypeError("Expected array, positive integer concurrency and function");
    const size = items.length;
    const results = new _Array(size);
    let next = 0;
    async function worker() {
      while (next < size) {
        const i = next++;
        try { results[i] = await fn(items[i], i); }
        catch (err) { next = size; throw err; }
      }
    }
    const workers = [];
    const count = _MathMin(size, concurrency, 64);
    for (let i = 0; i < count; i++) workers.push(worker());
    await _Promise.all(workers);
    return results;
  };
  if (defaultSlug) {
    globalThis.tools = makeServerProxy(defaultSlug);
  }
  globalThis.mcp = mcp;
  globalThis.callTool = callTool;
  globalThis.listTools = listTools;
  globalThis.console = sandboxConsole;
  globalThis.URL = URL;
  globalThis.URLSearchParams = URLSearchParams;
  globalThis.TextEncoder = TextEncoder;
  globalThis.TextDecoder = TextDecoder;
  globalThis.sleep = sleep;
  globalThis.returnContent = returnContent;
  globalThis.atob = function atob(s) {
    if (arguments.length < 1) throw new _TypeError("atob requires 1 argument");
    return unwrapHostJson(hostAt(toWebIdlString(s)), _Error);
  };
  globalThis.btoa = function btoa(s) {
    if (arguments.length < 1) throw new _TypeError("btoa requires 1 argument");
    return unwrapHostJson(hostBt(toWebIdlString(s)), _Error);
  };
  globalThis.structuredClone = (v) => deepClone(v);

  return { mcp, callTool, listTools, console: sandboxConsole };
})`;

function extractUrlParts(u) {
  return {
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
    searchEntries: [...u.searchParams.entries()],
  };
}

function safeErrorMessage(err, fallback = "Host operation failed") {
  try {
    if (err && (typeof err === "object" || typeof err === "function")) {
      const msg = err.message;
      if (typeof msg === "string" && msg.length > 0) return msg;
    }
  } catch {
    // Ignore hostile Proxy / getter errors
  }
  try {
    if (typeof err === "string" && err.length > 0) return err;
    const str = String(err);
    if (typeof str === "string" && str.length > 0) return str;
  } catch {
    // Ignore hostile toPrimitive / toString errors
  }
  return typeof fallback === "string" && fallback.length > 0 ? fallback : "Host operation failed";
}

export function serializeHostError(err, fallback = "Host operation failed", fallbackType = "Error") {
  let errorType = fallbackType === "TypeError" || fallbackType === "RangeError" ? fallbackType : "Error";
  try {
    if (err instanceof RangeError) errorType = "RangeError";
    else if (err instanceof TypeError) errorType = "TypeError";
  } catch {
    // Ignore hostile Proxy getPrototypeOf traps
  }
  const message = safeErrorMessage(err, fallback);
  try {
    return JSON.stringify({ ok: false, errorType, error: message });
  } catch {
    return HOST_BRIDGE_FALLBACK_ERROR_JSON;
  }
}

async function runCode({ code, slugs = [], defaultSlug = "", timeoutMs = 30_000, cappedFromTimeoutMs = null }) {
  const startedAt = Date.now();
  const maxTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 30_000;
  const clampedFromMs = Number.isFinite(Number(cappedFromTimeoutMs)) && Number(cappedFromTimeoutMs) > maxTimeoutMs
    ? Math.round(Number(cappedFromTimeoutMs))
    : null;
  const sandbox = Object.create(null);
  const decoders = new Map();
  let nextDecoderId = 1;

  const context = vm.createContext(sandbox, {
    name: "mcp-code-mode",
    codeGeneration: { strings: false, wasm: false },
  });

  const safeCallback = (cb, ...args) => {
    try {
      if (typeof cb === "function") cb(...args);
    } catch {
      // Never leak exceptions across host/VM boundary
    }
  };

  const hostCall = (op, payloadJson, cb) => {
    try {
      if (typeof cb !== "function") return;
      if (typeof op !== "string" || typeof payloadJson !== "string") {
        safeCallback(cb, false, "Invalid RPC arguments");
        return;
      }
      let payload;
      try {
        payload = JSON.parse(payloadJson || "{}");
      } catch {
        safeCallback(cb, false, "Invalid RPC payload");
        return;
      }
      hostRequest(op, payload).then(
        (res) => {
          let serialized;
          try {
            serialized = res === undefined ? "" : JSON.stringify(res);
          } catch {
            serialized = JSON.stringify(safeErrorMessage(res, ""));
          }
          safeCallback(cb, true, serialized);
        },
        (err) => safeCallback(cb, false, safeErrorMessage(err, "Tool call failed")),
      );
    } catch (err) {
      safeCallback(cb, false, safeErrorMessage(err, "RPC bridge error"));
    }
  };
  const hostLog = (level, text) => {
    try {
      if (typeof level !== "string" || typeof text !== "string") return;
      appendFormattedLog(level || "log", text);
    } catch {
      // Never throw host errors into VM
    }
  };
  const hostAt = (s) => {
    try {
      if (typeof s !== "string") {
        return '{"ok":false,"errorType":"TypeError","error":"atob expects a string"}';
      }
      return JSON.stringify({ ok: true, value: atob(s) });
    } catch (err) {
      return serializeHostError(err, "Invalid base64 string");
    }
  };
  const hostBt = (s) => {
    try {
      if (typeof s !== "string") {
        return '{"ok":false,"errorType":"TypeError","error":"btoa expects a string"}';
      }
      return JSON.stringify({ ok: true, value: btoa(s) });
    } catch (err) {
      return serializeHostError(err, "Invalid character");
    }
  };
  const hostSleep = (ms, cb) => {
    try {
      if (typeof cb !== "function") return;
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
        safeCallback(cb, false, "sleep(ms) requires a non-negative finite number");
        return;
      }
      const remaining = Math.max(0, maxTimeoutMs - (Date.now() - startedAt));
      if (ms > remaining) {
        const clampNote = clampedFromMs
          ? `; requested timeoutMs (${clampedFromMs}ms) was capped to gateway limit (${maxTimeoutMs}ms)`
          : "";
        safeCallback(cb, false, `sleep(${ms}) exceeds remaining execution timeout (${remaining}ms of ${maxTimeoutMs}ms${clampNote})`);
        return;
      }
      const timer = setTimeout(() => safeCallback(cb, true, ""), Math.round(ms));
      timer.unref?.();
    } catch (err) {
      safeCallback(cb, false, safeErrorMessage(err, "sleep failed"));
    }
  };
  const hostParseUrl = (input, baseUrl) => {
    try {
      if (typeof input !== "string" || (baseUrl !== null && baseUrl !== undefined && typeof baseUrl !== "string")) {
        return '{"ok":false,"errorType":"TypeError","error":"Invalid URL arguments"}';
      }
      const u = baseUrl !== null && baseUrl !== undefined
        ? new URL(input, baseUrl)
        : new URL(input);
      return JSON.stringify({ ok: true, parts: extractUrlParts(u) });
    } catch (err) {
      return serializeHostError(err, "Invalid URL", "TypeError");
    }
  };
  const hostSetUrlProp = (currentHref, prop, value) => {
    try {
      if (typeof currentHref !== "string" || typeof prop !== "string" || typeof value !== "string") {
        return '{"ok":false,"errorType":"TypeError","error":"Invalid URL property arguments"}';
      }
      if (!URL_MUTABLE_PROPS.has(prop)) {
        return JSON.stringify({ ok: false, errorType: "TypeError", error: `Unsupported URL property: ${prop}` });
      }
      const u = new URL(currentHref);
      u[prop] = value;
      return JSON.stringify({ ok: true, parts: extractUrlParts(u) });
    } catch (err) {
      return serializeHostError(err, "Invalid URL", "TypeError");
    }
  };
  const hostFormatQuery = (op, raw) => {
    try {
      if (typeof op !== "string" || typeof raw !== "string") {
        return '{"ok":false,"errorType":"TypeError","error":"Invalid URLSearchParams arguments"}';
      }
      if (op === "parse") {
        const params = new URLSearchParams(raw);
        return JSON.stringify({ ok: true, value: [...params.entries()] });
      }
      if (op !== "stringify") {
        return '{"ok":false,"errorType":"TypeError","error":"Unsupported URLSearchParams op"}';
      }
      const entries = JSON.parse(raw || "[]");
      if (!Array.isArray(entries)) {
        return '{"ok":false,"errorType":"TypeError","error":"Invalid URLSearchParams entries"}';
      }
      const params = new URLSearchParams();
      for (const pair of entries) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
          return '{"ok":false,"errorType":"TypeError","error":"Invalid URLSearchParams tuple"}';
        }
        params.append(pair[0], pair[1]);
      }
      return JSON.stringify({ ok: true, value: params.toString() });
    } catch (err) {
      return serializeHostError(err, "Invalid URLSearchParams", "TypeError");
    }
  };
  const hostEncodeUtf8 = (str) => {
    try {
      if (typeof str !== "string") {
        return '{"ok":false,"errorType":"TypeError","error":"TextEncoder.encode expects a string"}';
      }
      return JSON.stringify({ ok: true, value: Array.from(new TextEncoder().encode(str)) });
    } catch (err) {
      return serializeHostError(err, "UTF-8 encode failed");
    }
  };
  const hostCreateDecoder = (label, fatal, ignoreBOM) => {
    try {
      if (typeof label !== "string" || typeof fatal !== "boolean" || typeof ignoreBOM !== "boolean") {
        return '{"ok":false,"errorType":"TypeError","error":"Invalid TextDecoder arguments"}';
      }
      if (decoders.size >= MAX_TEXT_DECODERS) {
        return JSON.stringify({
          ok: false,
          errorType: "RangeError",
          error: `TextDecoder instance limit exceeded (max ${MAX_TEXT_DECODERS})`,
        });
      }
      const decoder = new TextDecoder(label, { fatal, ignoreBOM });
      const id = nextDecoderId++;
      decoders.set(id, decoder);
      return JSON.stringify({
        ok: true,
        value: {
          id,
          encoding: decoder.encoding,
          fatal: decoder.fatal,
          ignoreBOM: decoder.ignoreBOM,
        },
      });
    } catch (err) {
      return serializeHostError(err, "Invalid TextDecoder options", "RangeError");
    }
  };
  const hostDecodeUtf8 = (decoderId, bytesJson, stream) => {
    try {
      if (
        typeof decoderId !== "number" ||
        !Number.isSafeInteger(decoderId) ||
        typeof bytesJson !== "string" ||
        typeof stream !== "boolean"
      ) {
        return '{"ok":false,"errorType":"TypeError","error":"Invalid TextDecoder.decode arguments"}';
      }
      const decoder = decoders.get(decoderId);
      if (!decoder) {
        return '{"ok":false,"errorType":"TypeError","error":"Invalid TextDecoder instance"}';
      }
      const parsed = JSON.parse(bytesJson || "[]");
      if (!Array.isArray(parsed)) {
        return '{"ok":false,"errorType":"TypeError","error":"Invalid byte buffer"}';
      }
      const bytes = new Uint8Array(parsed);
      const text = decoder.decode(bytes, { stream });
      return JSON.stringify({ ok: true, value: text });
    } catch (err) {
      return serializeHostError(err, "Decode error", "TypeError");
    }
  };

  const bootstrap = new vm.Script(VM_BOOTSTRAP_SOURCE, { filename: "code-mode-bootstrap.js" })
    .runInContext(context, { timeout: 2000 });
  const bindings = bootstrap(
    hostCall,
    hostLog,
    hostAt,
    hostBt,
    hostSleep,
    hostParseUrl,
    hostSetUrlProp,
    hostFormatQuery,
    hostEncodeUtf8,
    hostCreateDecoder,
    hostDecodeUtf8,
    JSON.stringify(slugs),
    JSON.stringify(String(defaultSlug || "")),
    CONTENT_SENTINEL,
  );

  const script = compileNormalizedCode(code);
  const fn = script.runInContext(context, { timeout: Math.min(5000, maxTimeoutMs) });
  const value = await fn(bindings.mcp, bindings.callTool, bindings.listTools, bindings.console);
  const contentBlocks = extractMultimodalBlocks(value);
  if (contentBlocks !== null) {
    return {
      ok: true,
      contentBlocks,
      logs,
      logsTruncated,
      outputTruncated,
    };
  }
  return {
    ok: true,
    output: safeSerializeValue(value),
    logs,
    logsTruncated,
    outputTruncated,
  };
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  const argvPath = path.resolve(process.argv[1]);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32"
    ? argvPath.toLowerCase() === selfPath.toLowerCase()
    : argvPath === selfPath;
})();

if (isEntrypoint) {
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
            error: safeSerializeValue(safeErrorMessage(err, "Execution failed")),
            logs,
            logsTruncated,
            outputTruncated,
          }, () => process.exit(0));
        });
    }
  });
}
