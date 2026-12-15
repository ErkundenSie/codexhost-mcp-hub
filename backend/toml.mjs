/**
 * Surgical TOML parser & updater specifically for Codex's `~/.codex/config.toml`
 * `[mcp_servers.<name>]` sections.
 *
 * Preserves all unrelated sections, comments, formatting, and unmanaged `[mcp_servers.*]` blocks
 * byte-for-byte when updating or removing managed MCP server entries.
 */

import { cleanStringMap, normalizeTransport, setOwnValue } from "../shared/models.mjs";

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const MANAGED_MCP_KEYS = new Set([
  "enabled",
  "command",
  "args",
  "cwd",
  "env",
  "url",
  "http_headers",
  "bearer_token_env_var",
]);
const MANAGED_MCP_SUBTABLES = new Set(["env", "http_headers"]);
const TOML_NUMBER_RE =
  /^(?:[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?|0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*|[+-]?(?:inf|nan))$/;
const TOML_DATETIME_RE =
  /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

// TOML basic strings differ from JSON: they allow \UXXXXXXXX scalar escapes
// and multiline whitespace folding, but never unknown escapes or surrogates.
function decodeBasicString(body, multiline = false, lineNo = 1) {
  const fail = (detail) => { throw new Error(`TOML syntax error at line ${lineNo}: ${detail}`); };
  const escapes = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
  let value = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") {
      const code = body.charCodeAt(i);
      if ((code < 0x20 && ch !== "\t" && !(multiline && (ch === "\n" || ch === "\r"))) || code === 0x7f) {
        fail("unescaped control character in string");
      }
      value += ch;
      continue;
    }
    const next = body[++i];
    if (Object.hasOwn(escapes, next)) {
      value += escapes[next];
    } else if (next === "u" || next === "U") {
      const size = next === "u" ? 4 : 8;
      const digits = body.slice(i + 1, i + 1 + size);
      if (digits.length !== size || !/^[0-9a-fA-F]+$/.test(digits)) fail("invalid Unicode escape");
      const scalar = Number.parseInt(digits, 16);
      if (scalar > 0x10ffff || (scalar >= 0xd800 && scalar <= 0xdfff)) fail("invalid Unicode scalar value");
      value += String.fromCodePoint(scalar);
      i += size;
    } else if (multiline && /[ \t\r\n]/.test(next || "")) {
      const continuation = /^[ \t]*\r?\n[ \t\r\n]*/.exec(body.slice(i));
      if (!continuation) fail("invalid multiline continuation");
      i += continuation[0].length - 1;
    } else {
      fail(next === undefined ? "unclosed string escape" : `invalid string escape \\${next}`);
    }
  }
  return value;
}

function parseTomlKeySegmentsStrict(rawKey, lineNo) {
  const s = String(rawKey ?? "").trim();
  if (!s) throw new Error(`TOML syntax error at line ${lineNo}: empty key`);
  const segments = [];
  let i = 0;
  let expectSeg = true;
  while (i < s.length) {
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (i >= s.length) break;
    if (!expectSeg) {
      throw new Error(`TOML syntax error at line ${lineNo}: unexpected token in key "${s}"`);
    }
    if (s[i] === '"') {
      let end = i + 1;
      let closed = false;
      while (end < s.length) {
        if (s[end] === "\\" && end + 1 < s.length) {
          end += 2;
        } else if (s[end] === '"') {
          closed = true;
          break;
        } else {
          end++;
        }
      }
      if (!closed) throw new Error(`TOML syntax error at line ${lineNo}: unclosed quoted key`);
      segments.push(decodeBasicString(s.slice(i + 1, end), false, lineNo));
      i = end + 1;
    } else if (s[i] === "'") {
      const end = s.indexOf("'", i + 1);
      if (end === -1) throw new Error(`TOML syntax error at line ${lineNo}: unclosed literal key`);
      segments.push(s.slice(i + 1, end));
      i = end + 1;
    } else {
      let end = i;
      while (end < s.length && s[end] !== "." && s[end] !== " " && s[end] !== "\t") end++;
      const seg = s.slice(i, end);
      if (!BARE_KEY_RE.test(seg)) {
        throw new Error(`TOML syntax error at line ${lineNo}: invalid bare key "${seg}"`);
      }
      segments.push(seg);
      i = end;
    }
    expectSeg = false;
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (i < s.length && s[i] === ".") {
      i++;
      expectSeg = true;
    }
  }
  if (expectSeg || segments.length === 0) {
    throw new Error(`TOML syntax error at line ${lineNo}: trailing dot or empty key "${s}"`);
  }
  return segments;
}

function validateTomlValueStrict(rawVal, lineNo) {
  const s = String(rawVal ?? "").trim();
  if (!s) throw new Error(`TOML syntax error at line ${lineNo}: missing value`);
  if (s === "true" || s === "false") return;
  if (TOML_NUMBER_RE.test(s) || TOML_DATETIME_RE.test(s)) return;
  if (s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) {
    decodeBasicString(s.slice(3, -3), true, lineNo);
    return;
  }
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) return;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    // Ensure no unescaped closing quote before the final character
    let escaped = false;
    for (let i = 1; i < s.length - 1; i++) {
      if (escaped) {
        escaped = false;
      } else if (s[i] === "\\") {
        escaped = true;
      } else if (s[i] === '"') {
        throw new Error(`TOML syntax error at line ${lineNo}: unexpected trailing content after string`);
      }
    }
    if (escaped) throw new Error(`TOML syntax error at line ${lineNo}: unclosed string escape`);
    decodeBasicString(s.slice(1, -1), false, lineNo);
    return;
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    if (s.indexOf("'", 1) !== s.length - 1) {
      throw new Error(`TOML syntax error at line ${lineNo}: unexpected trailing content after literal string`);
    }
    return;
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return;
    for (const item of splitTopLevel(inner, ",")) {
      validateTomlValueStrict(item, lineNo);
    }
    return;
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return;
    const seen = new Set();
    for (const pair of splitTopLevel(inner, ",")) {
      const eq = findTopLevelChar(pair, "=");
      if (eq === -1) {
        throw new Error(`TOML syntax error at line ${lineNo}: invalid inline table entry "${pair.slice(0, 32)}"`);
      }
      const segs = parseTomlKeySegmentsStrict(pair.slice(0, eq), lineNo);
      const keyPath = segs.join("\u0000");
      if (seen.has(keyPath)) {
        throw new Error(`TOML syntax error at line ${lineNo}: duplicate inline table key "${segs.join(".")}"`);
      }
      seen.add(keyPath);
      validateTomlValueStrict(pair.slice(eq + 1), lineNo);
    }
    return;
  }
  throw new Error(`TOML syntax error at line ${lineNo}: invalid value "${s.slice(0, 32)}"`);
}

/**
 * Format a TOML key segment (quote if needed).
 */
export function formatTomlKey(key) {
  return BARE_KEY_RE.test(key) ? key : JSON.stringify(key);
}

/**
 * Parse a dotted TOML header path like:
 *   mcp_servers.node_repl.env
 *   mcp_servers."my.server".http_headers
 * Returns array of unescaped key segments.
 */
export function parseTomlHeaderPath(headerInner) {
  const segments = [];
  let i = 0;
  const s = headerInner.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (i >= s.length) break;
    if (s[i] === '"') {
      let end = i + 1;
      while (end < s.length) {
        if (s[end] === "\\" && end + 1 < s.length) {
          end += 2;
        } else if (s[end] === '"') {
          break;
        } else {
          end++;
        }
      }
      segments.push(decodeBasicString(s.slice(i + 1, end)));
      i = end + 1;
    } else if (s[i] === "'") {
      const end = s.indexOf("'", i + 1);
      if (end === -1) {
        segments.push(s.slice(i + 1));
        break;
      }
      segments.push(s.slice(i + 1, end));
      i = end + 1;
    } else {
      let end = i;
      while (end < s.length && s[end] !== "." && s[end] !== " " && s[end] !== "\t") end++;
      segments.push(s.slice(i, end));
      i = end;
    }
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (s[i] === ".") i++;
  }
  return segments;
}

/**
 * Strip unquoted `# ...` comment from a single TOML line.
 */
function stripInlineComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === "#") return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Parse a basic TOML value (string, literal string, boolean, number, array, inline table).
 */
function parseTomlValue(raw) {
  const s = raw.trim();
  if (!s) return "";
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) {
    let body = s.slice(3, -3);
    if (body.startsWith("\r\n")) body = body.slice(2);
    else if (body.startsWith("\n")) body = body.slice(1);
    return decodeBasicString(body, true);
  }
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) {
    let body = s.slice(3, -3);
    if (body.startsWith("\r\n")) body = body.slice(2);
    else if (body.startsWith("\n")) body = body.slice(1);
    return body;
  }
  if (s.startsWith('"') && s.endsWith('"')) {
    return decodeBasicString(s.slice(1, -1));
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map((item) => parseTomlValue(item));
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const pair of splitTopLevel(inner, ",")) {
      const eq = findTopLevelChar(pair, "=");
      if (eq === -1) continue;
      const keySegs = parseTomlHeaderPath(pair.slice(0, eq));
      const key = keySegs[0] ?? pair.slice(0, eq).trim();
      setOwnValue(obj, key, parseTomlValue(pair.slice(eq + 1)));
    }
    return obj;
  }
  return s;
}

function findTopLevelChar(str, target) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
      else if (depth === 0 && ch === target) return i;
    }
  }
  return -1;
}

function splitTopLevel(str, delimiter) {
  const parts = [];
  let start = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
      else if (depth === 0 && ch === delimiter) {
        const piece = str.slice(start, i).trim();
        if (piece) parts.push(piece);
        start = i + 1;
      }
    }
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Parse all `[mcp_servers.<name>]` entries from a Codex `config.toml` text.
 * Returns Map-like plain object: `{ [name]: { enabled, transport } }`.
 */
export function parseCodexMcpServers(tomlText, options = {}) {
  const { strict = false, onInvalidEntry = null } = options ?? {};
  const lines = String(tomlText ?? "").split(/\r?\n/);
  const rawMap = Object.create(null);
  let currentPath = [];
  let currentScopePrefix = "";
  const arrayTableCounters = new Map();
  const explicitTables = new Set();
  const definedKeys = new Set();

  for (let idx = 0; idx < lines.length; idx++) {
    const startLineNo = idx + 1;
    const { text: line, end } = readTomlStatement(lines, idx);
    idx = end;
    if (!line) continue;

    if (line.startsWith("[")) {
      if (line.startsWith("[[")) {
        const inner = line.slice(2, -2);
        const segs = strict ? parseTomlKeySegmentsStrict(inner, startLineNo) : parseTomlHeaderPath(inner);
        const arrKey = segs.join("\u0000");
        const count = (arrayTableCounters.get(arrKey) ?? 0) + 1;
        arrayTableCounters.set(arrKey, count);
        currentScopePrefix = `${arrKey}#${count}\u0000`;
        currentPath = [];
        continue;
      }
      const inner = line.slice(1, -1);
      const segs = strict ? parseTomlKeySegmentsStrict(inner, startLineNo) : parseTomlHeaderPath(inner);
      if (strict) {
        const tableKey = segs.join("\u0000");
        if (explicitTables.has(tableKey)) {
          throw new Error(`TOML syntax error at line ${startLineNo}: duplicate table "[${segs.join(".")}]"`);
        }
        explicitTables.add(tableKey);
        currentScopePrefix = `${tableKey}\u0000`;
      }
      currentPath = segs;
      if (currentPath[0] === "mcp_servers" && currentPath.length >= 2) {
        const serverName = currentPath[1];
        rawMap[serverName] ??= Object.create(null);
        if (currentPath.length === 3) {
          rawMap[serverName][currentPath[2]] ??= Object.create(null);
        }
      }
      continue;
    }

    const eq = findTopLevelChar(line, "=");
    if (eq === -1) {
      if (strict) {
        throw new Error(`TOML syntax error at line ${startLineNo}: expected "key = value"`);
      }
      continue;
    }

    const keyPart = line.slice(0, eq);
    const valPart = line.slice(eq + 1);
    const keySegments = strict ? parseTomlKeySegmentsStrict(keyPart, startLineNo) : parseTomlHeaderPath(keyPart);
    if (strict) {
      validateTomlValueStrict(valPart, startLineNo);
      const fullKey = `${currentScopePrefix}${keySegments.join("\u0000")}`;
      if (definedKeys.has(fullKey)) {
        throw new Error(`TOML syntax error at line ${startLineNo}: duplicate key "${keySegments.join(".")}"`);
      }
      definedKeys.add(fullKey);
    }

    if (currentPath[0] !== "mcp_servers" || currentPath.length < 2) continue;

    const key = keySegments[0];
    if (!key) continue;

    const val = parseTomlValue(valPart);
    const serverName = currentPath[1];
    rawMap[serverName] ??= Object.create(null);
    if (currentPath.length === 2) {
      if (keySegments.length === 2) {
        rawMap[serverName][key] =
          rawMap[serverName][key] && typeof rawMap[serverName][key] === "object"
            ? rawMap[serverName][key]
            : Object.create(null);
        setOwnValue(rawMap[serverName][key], keySegments[1], val);
      } else {
        rawMap[serverName][key] = val;
      }
    } else if (currentPath.length === 3) {
      const subKey = currentPath[2];
      rawMap[serverName][subKey] ??= Object.create(null);
      if (typeof rawMap[serverName][subKey] === "object") {
        setOwnValue(rawMap[serverName][subKey], key, val);
      }
    }
  }

  const servers = {};
  for (const [name, obj] of Object.entries(rawMap)) {
    try {
      const transport = normalizeTransport({
        command: obj.command,
        args: obj.args,
        env: obj.env,
        cwd: obj.cwd,
        url: obj.url,
        http_headers: obj.http_headers,
        bearer_token_env_var: obj.bearer_token_env_var,
      });
      setOwnValue(servers, name, {
        name,
        enabled: obj.enabled !== false,
        transport,
      });
    } catch (err) {
      if (strict) {
        throw new Error(`Invalid MCP "${name}": ${err instanceof Error ? err.message : String(err)}`);
      }
      if (typeof onInvalidEntry === "function") onInvalidEntry(name);
      // Skip incomplete or non-standard entries gracefully.
    }
  }
  return servers;
}

// Check delimiters across logical statements without treating comments or string
// contents as syntax. Full TOML value validation is outside this parser's scope.
function readTomlStatement(lines, start) {
  const header = lines[start].trimStart().startsWith("[");
  const closing = [];
  const parts = [];
  let quote = "";
  const fail = (line, detail) => {
    throw new Error(`TOML parse error at line ${line + 1}: ${detail}`);
  };

  for (let end = start; end < lines.length; end++) {
    const line = lines[end];
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (quote) {
        if (quote[0] === '"' && ch === "\\") {
          i += 2;
          continue;
        }
        if (line.startsWith(quote, i)) {
          i += quote.length;
          if (quote.length === 3) {
            // A closing triple quote can be preceded by up to two literal quotes.
            for (let extra = 0; extra < 2 && line[i] === quote[0]; extra++) i++;
          }
          quote = "";
          continue;
        }
      } else if (ch === "#") {
        break;
      } else if (ch === '"' || ch === "'") {
        quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length;
        continue;
      } else if (ch === "[" || ch === "{") {
        closing.push(ch === "[" ? "]" : "}");
      } else if ((ch === "]" || ch === "}") && closing.pop() !== ch) {
        fail(end, `unexpected "${ch}"`);
      }
      i++;
    }

    if (quote.length === 1 || (header && quote)) fail(end, "unclosed quoted string");
    parts.push(line.slice(0, i));
    if (header) {
      const text = parts[0].trim();
      if (closing.length || !text.endsWith(text.startsWith("[[") ? "]]" : "]")) {
        fail(end, "malformed section header");
      }
      return { text, end };
    }
    if (!quote && closing.length === 0) return { text: parts.join("\n").trim(), end };
  }

  fail(start, quote ? "unclosed multiline string" : `missing closing "${closing.at(-1)}"`);
}

/**
 * Serialize a single MCP server into Codex TOML table block(s),
 * preserving any extra non-transport fields and unknown subtables.
 */
export function serializeCodexMcpServer(name, server, eol = "\n", preserved = null) {
  const key = formatTomlKey(name);
  const t = server.transport;
  const lines = [`[mcp_servers.${key}]`];

  if (server.enabled === false) {
    lines.push("enabled = false");
  }

  if (t.type === "stdio") {
    lines.push(`command = ${JSON.stringify(t.command)}`);
    if (t.args && t.args.length > 0) {
      lines.push(`args = [${t.args.map((a) => JSON.stringify(a)).join(", ")}]`);
    }
    if (t.cwd) {
      lines.push(`cwd = ${JSON.stringify(t.cwd)}`);
    }
    if (preserved?.extraLines?.length) {
      lines.push(...preserved.extraLines);
    }
    const env = cleanStringMap(t.env);
    const envKeys = Object.keys(env);
    if (envKeys.length > 0) {
      lines.push("");
      lines.push(`[mcp_servers.${key}.env]`);
      for (const ek of envKeys) {
        lines.push(`${formatTomlKey(ek)} = ${JSON.stringify(env[ek])}`);
      }
    }
  } else {
    lines.push(`url = ${JSON.stringify(t.url)}`);
    if (t.bearerTokenEnvVar) {
      lines.push(`bearer_token_env_var = ${JSON.stringify(t.bearerTokenEnvVar)}`);
    }
    if (preserved?.extraLines?.length) {
      lines.push(...preserved.extraLines);
    }
    const headers = cleanStringMap(t.headers);
    const headerKeys = Object.keys(headers);
    if (headerKeys.length > 0) {
      lines.push("");
      lines.push(`[mcp_servers.${key}.http_headers]`);
      for (const hk of headerKeys) {
        lines.push(`${formatTomlKey(hk)} = ${JSON.stringify(headers[hk])}`);
      }
    }
  }

  if (preserved?.extraSubtables?.length) {
    for (const subLines of preserved.extraSubtables) {
      if (subLines.length === 0) continue;
      lines.push("");
      lines.push(...subLines);
    }
  }

  return lines.join(eol);
}

/**
 * Surgically update Codex `config.toml`:
 *  - `upserts`: Map/Object of `{ [name]: server }` to add or replace
 *  - `removals`: Set/Array of server names to remove
 * Leaves every unrelated section, multiline string, comment, extension field, and unmanaged `[mcp_servers.*]` intact.
 */
export function updateCodexToml(originalText, upserts, removals) {
  const text = String(originalText ?? "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const upsertMap = new Map(Object.entries(upserts ?? {}));
  const removeSet = new Set([...(removals ?? []), ...upsertMap.keys()]);
  const lines = text ? text.split(/\r?\n/) : [];

  const kept = [];
  const preservedByServer = new Map();
  const ensurePreserved = (serverName) => {
    let rec = preservedByServer.get(serverName);
    if (!rec) {
      rec = { extraLines: [], extraLineByKey: new Map(), extraSubtables: [] };
      preservedByServer.set(serverName, rec);
    }
    return rec;
  };

  let activeRemovedServer = null;
  let activeRemovedSection = null; // "root" | "managed-subtable" | "extra-subtable"
  let activePreservedSubtable = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmedRaw = rawLine.trim();
    if (!trimmedRaw || trimmedRaw.startsWith("#")) {
      if (activeRemovedServer) {
        if (activePreservedSubtable) activePreservedSubtable.push(rawLine);
      } else {
        kept.push(rawLine);
      }
      continue;
    }

    const { text: stmt, end } = readTomlStatement(lines, i);
    const rawChunk = lines.slice(i, end + 1);
    i = end;

    if (stmt.startsWith("[")) {
      activePreservedSubtable = null;
      if (stmt.startsWith("[[")) {
        activeRemovedServer = null;
        activeRemovedSection = null;
        kept.push(...rawChunk);
        continue;
      }
      const segs = parseTomlHeaderPath(stmt.slice(1, -1));
      if (segs[0] === "mcp_servers" && segs.length >= 2 && removeSet.has(segs[1])) {
        activeRemovedServer = segs[1];
        // Trim one trailing blank line right before a removed block so we don't accumulate gaps
        if (kept.length > 0 && kept[kept.length - 1].trim() === "") {
          kept.pop();
        }
        if (segs.length === 2) {
          activeRemovedSection = "root";
        } else if (MANAGED_MCP_SUBTABLES.has(segs[2])) {
          activeRemovedSection = "managed-subtable";
        } else {
          activeRemovedSection = "extra-subtable";
          // Preserve unknown subtables (e.g. [mcp_servers.foo.custom]) for upserted servers
          if (upsertMap.has(segs[1])) {
            activePreservedSubtable = [...rawChunk];
            ensurePreserved(segs[1]).extraSubtables.push(activePreservedSubtable);
          }
        }
        continue;
      }
      activeRemovedServer = null;
      activeRemovedSection = null;
      kept.push(...rawChunk);
      continue;
    }

    if (activeRemovedServer) {
      if (activePreservedSubtable) {
        activePreservedSubtable.push(...rawChunk);
      } else if (activeRemovedSection === "root" && upsertMap.has(activeRemovedServer)) {
        const eq = findTopLevelChar(stmt, "=");
        if (eq !== -1) {
          const keySegs = parseTomlHeaderPath(stmt.slice(0, eq));
          const topKey = keySegs[0];
          if (topKey && !MANAGED_MCP_KEYS.has(topKey)) {
            const rec = ensurePreserved(activeRemovedServer);
            rec.extraLineByKey.set(keySegs.join("\u0000"), rawChunk);
          }
        }
      }
      continue;
    }

    kept.push(...rawChunk);
  }

  // Finalize preserved extraLines (deduplicated by key path) and trim trailing blank lines inside subtables
  for (const rec of preservedByServer.values()) {
    for (const chunk of rec.extraLineByKey.values()) {
      rec.extraLines.push(...chunk);
    }
    for (const sub of rec.extraSubtables) {
      while (sub.length > 0 && sub[sub.length - 1].trim() === "") sub.pop();
    }
  }

  // Trim trailing blank lines
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }

  for (const [name, server] of upsertMap.entries()) {
    const serialized = serializeCodexMcpServer(name, server, eol, preservedByServer.get(name) ?? null);
    // Strict-check each generated server block to catch duplicate keys/tables or malformed values
    parseCodexMcpServers(serialized, { strict: true });
    if (kept.length > 0) kept.push("");
    kept.push(serialized);
  }

  const nextText = kept.length > 0 ? kept.join(eol) + eol : "";
  // Verify generated TOML still parses cleanly before returning (prevents corrupt output)
  parseCodexMcpServers(nextText);
  return nextText;
}
