/**
 * Shared MCP data normalization, JSON import parsing, and comparison helpers.
 * Zero dependencies — safe for both Node backend and Browser/Desktop ESM frontend.
 */

export const TRANSPORT_TYPES = ["stdio", "http", "sse"];

/** Store user-supplied dictionary keys as data, including the legacy __proto__ accessor. */
export function setOwnValue(record, key, value) {
  Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
  return value;
}

/**
 * Clean a string-to-string map (env or headers).
 */
export function cleanStringMap(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    const key = String(k).trim();
    if (!key || v === undefined || v === null) continue;
    setOwnValue(out, key, String(v));
  }
  return out;
}

/**
 * Normalize a raw transport definition (from JSON import, Codex TOML, OpenCode, Antigravity, etc.)
 * into canonical MCP Hub transport format.
 */
export function normalizeTransport(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid MCP server configuration object");
  }

  // OpenCode style: { type: "local", command: ["npx", "-y", "..."], environment: {...} }
  if (raw.type === "local" && Array.isArray(raw.command) && raw.command.length > 0) {
    const [cmd, ...rest] = raw.command.map((x) => String(x));
    return {
      type: "stdio",
      command: cmd.trim(),
      args: rest,
      env: cleanStringMap(raw.environment ?? raw.env),
      ...(typeof raw.cwd === "string" && raw.cwd.trim() ? { cwd: raw.cwd.trim() } : {}),
    };
  }

  // OpenCode remote style or standard http/sse/streamable_http/streamable-http (supports `type` or `transport`)
  const rawType =
    typeof raw.type === "string" && raw.type.trim()
      ? raw.type.trim().toLowerCase()
      : typeof raw.transport === "string"
        ? raw.transport.trim().toLowerCase()
        : "";
  const urlCandidate =
    (typeof raw.url === "string" && raw.url.trim()) ||
    (typeof raw.serverUrl === "string" && raw.serverUrl.trim()) ||
    (typeof raw.httpUrl === "string" && raw.httpUrl.trim()) ||
    "";

  if (
    urlCandidate &&
    (!raw.command ||
      rawType === "http" ||
      rawType === "sse" ||
      rawType === "remote" ||
      rawType === "streamable_http" ||
      rawType === "streamable-http")
  ) {
    const type =
      rawType === "sse" || ((!rawType || rawType === "remote") && isLikelySseUrl(urlCandidate))
        ? "sse"
        : "http";
    const headers = cleanStringMap(raw.headers ?? raw.http_headers);
    const result = { type, url: urlCandidate };
    if (Object.keys(headers).length > 0) result.headers = headers;
    if (typeof raw.bearer_token_env_var === "string" && raw.bearer_token_env_var.trim()) {
      result.bearerTokenEnvVar = raw.bearer_token_env_var.trim();
    } else if (typeof raw.bearerTokenEnvVar === "string" && raw.bearerTokenEnvVar.trim()) {
      result.bearerTokenEnvVar = raw.bearerTokenEnvVar.trim();
    }
    return result;
  }

  // Standard stdio: { command: "npx", args: [...], env: {...}, cwd?: "..." }
  if (typeof raw.command === "string" && raw.command.trim()) {
    const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [];
    const env = cleanStringMap(raw.env ?? raw.environment);
    const result = {
      type: "stdio",
      command: raw.command.trim(),
      args,
    };
    if (Object.keys(env).length > 0) result.env = env;
    if (typeof raw.cwd === "string" && raw.cwd.trim()) result.cwd = raw.cwd.trim();
    return result;
  }

  // Array command without explicit type: "local"
  if (Array.isArray(raw.command) && raw.command.length > 0) {
    const [cmd, ...rest] = raw.command.map((x) => String(x));
    const env = cleanStringMap(raw.env ?? raw.environment);
    const result = { type: "stdio", command: cmd.trim(), args: rest };
    if (Object.keys(env).length > 0) result.env = env;
    if (typeof raw.cwd === "string" && raw.cwd.trim()) result.cwd = raw.cwd.trim();
    return result;
  }

  throw new Error("MCP config must specify either 'command' (stdio) or 'url'/'serverUrl' (http/sse)");
}

/**
 * Validate and normalize an MCP server name.
 */
export function normalizeServerName(name) {
  const trimmed = String(name ?? "").trim();
  if (!trimmed) throw new Error("Server name cannot be empty");
  if (trimmed.length > 100) throw new Error("Server name is too long (max 100 chars)");
  if (/[\r\n\t\\]/.test(trimmed)) {
    throw new Error("Server name must not contain backslashes or line breaks");
  }
  return trimmed;
}

const STRICT_SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const VSCODE_INPUT_PLACEHOLDER_RE = /\$\{input:[^}]+\}/g;

/**
 * Detect legacy SSE endpoint URLs whose path ends with `/sse` (e.g. `https://mcp.notion.com/sse`).
 */
export function isLikelySseUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? "").trim());
    return /\/sse\/?$/i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * Sanitize an MCP server name (e.g. VS Code Gallery `microsoft/playwright-mcp` or
 * `io.github.upstash/context7`) for strict AI targets that only allow `[A-Za-z0-9_-]`.
 */
export function sanitizeServerNameForStrictTarget(name) {
  const raw = String(name ?? "").trim();
  if (STRICT_SERVER_NAME_RE.test(raw)) return raw;
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  return cleaned || "mcp-server";
}

/**
 * Resolve the native key name written into a specific AI target config.
 * Preserves original namespaced IDs on VS Code and permissive targets, while mapping
 * invalid characters to `-` for strict targets (`namePolicy: "strict-id"`).
 */
export function resolveTargetServerName(name, target) {
  const trimmed = String(name ?? "").trim();
  if (!trimmed) return "";
  if (target?.namePolicy === "strict-id") {
    return sanitizeServerNameForStrictTarget(trimmed);
  }
  return trimmed;
}

/**
 * Expand VS Code's `${userHome}` placeholder into an actual home directory path.
 * Preserves forward-slash style when the surrounding path uses `/` (e.g. `${userHome}/.ssh-mcp/...`).
 */
export function expandVscodeUserHome(value, homeDir) {
  const str = String(value ?? "");
  if (!homeDir || !str.includes("${userHome}")) return str;
  const posixHome = String(homeDir).replaceAll("\\", "/").replace(/\/+$/, "");
  const nativeHome = String(homeDir).replace(/[\\/]+$/, "");
  return str.replace(/\$\{userHome\}([\\/]?)/g, (_match, sep) => {
    if (sep === "/") return `${posixHome}/`;
    if (sep === "\\") return `${nativeHome}\\`;
    return str.includes("/") && !str.includes("\\") ? posixHome : nativeHome;
  });
}

/** Keep user-profile-rooted file paths portable in VS Code's editor-managed MCP configuration. */
export function toVscodeUserHomePath(value, homeDir) {
  const raw = String(value ?? "");
  if (!homeDir || raw.includes("${")) return raw;
  const windowsHome = /^[a-z]:[\\/]/i.test(homeDir) || String(homeDir).includes("\\");
  const normalize = (s) => windowsHome ? String(s).replaceAll("\\", "/") : String(s);
  const root = normalize(homeDir).replace(/\/+$/, "");
  const candidate = normalize(raw);
  if (!root) return raw;
  const prefix = candidate.slice(0, root.length);
  const matches = windowsHome ? prefix.toLowerCase() === root.toLowerCase() : prefix === root;
  const suffix = candidate.slice(root.length);
  return matches && (!suffix || suffix.startsWith("/")) ? `\${userHome}${suffix}` : raw;
}

/**
 * Produce the effective transport written to / compared against a specific AI target:
 *  - Expands VS Code `${userHome}` when syncing to non-VS Code targets.
 *  - Uses `${userHome}` for file paths under this machine's home when writing back to VS Code.
 *  - Drops Codex-only `bearerTokenEnvVar` when comparing against non-Codex targets.
 */
export function resolveTransportForTarget(transport, target, homeDir) {
  if (!transport || typeof transport !== "object") return transport;
  const isVscode = target?.format === "vscode-json";
  const isCodexToml = target?.format === "codex-toml";
  const expandStr = isVscode || !homeDir ? (s) => s : (s) => expandVscodeUserHome(s, homeDir);
  const resolvePath = isVscode ? (s) => toVscodeUserHomePath(s, homeDir) : expandStr;
  const expandMap = (obj) => {
    if (!obj || typeof obj !== "object") return undefined;
    const out = {};
    let changed = false;
    for (const [k, v] of Object.entries(obj)) {
      const next = expandStr(v);
      if (next !== v) changed = true;
      setOwnValue(out, k, next);
    }
    return changed ? out : obj;
  };

  if (transport.type === "stdio") {
    const command = resolvePath(transport.command);
    const args = Array.isArray(transport.args) ? transport.args.map(resolvePath) : [];
    const env = expandMap(transport.env);
    const cwd = transport.cwd ? resolvePath(transport.cwd) : undefined;
    const result = { type: "stdio", command, args };
    if (env && Object.keys(env).length > 0) result.env = env;
    if (cwd) result.cwd = cwd;
    return result;
  }

  const url = expandStr(transport.url);
  const headers = expandMap(transport.headers);
  const isDshYaml = target?.format === "dsh-cordis-yaml";
  const allowSseInfer = !isVscode && !isDshYaml && target?.supportsSse !== false;
  const resolvedType =
    transport.type === "sse" || (allowSseInfer && isLikelySseUrl(url)) ? "sse" : "http";
  const result = {
    type: resolvedType,
    url,
  };
  if (headers && Object.keys(headers).length > 0) result.headers = headers;
  if (isCodexToml && transport.bearerTokenEnvVar) {
    result.bearerTokenEnvVar = transport.bearerTokenEnvVar;
  }
  return result;
}

/**
 * Detect VS Code interactive `${input:...}` placeholders in a transport definition.
 */
export function detectVscodeInputPlaceholders(transport) {
  if (!transport || typeof transport !== "object") return [];
  const found = new Set();
  const scan = (val) => {
    if (typeof val !== "string" || !val.includes("${input:")) return;
    for (const m of val.matchAll(VSCODE_INPUT_PLACEHOLDER_RE)) {
      found.add(m[0]);
    }
  };
  if (transport.type === "stdio") {
    scan(transport.command);
    if (Array.isArray(transport.args)) transport.args.forEach(scan);
    scan(transport.cwd);
    if (transport.env && typeof transport.env === "object") {
      Object.values(transport.env).forEach(scan);
    }
  } else {
    scan(transport.url);
    if (transport.headers && typeof transport.headers === "object") {
      Object.values(transport.headers).forEach(scan);
    }
  }
  return [...found];
}

/**
 * Detect whether an MCP server is an AI-vendor built-in / bundled internal tool
 * (e.g. OpenAI Codex Desktop's `node_repl` inside WindowsApps\OpenAI.Codex_* or openai-bundled)
 * that should be excluded from cross-AI import/distribution by default.
 */
export function detectBuiltinMcp(name, transport) {
  const lowerName = String(name ?? "").trim().toLowerCase();
  const cmd = String(transport?.command ?? "");
  const args = Array.isArray(transport?.args) ? transport.args.map(String) : [];
  const joined = [cmd, ...args].join(" ");

  // OpenAI Codex Desktop bundled MCPs (Windows MSIX, macOS app bundle, openai-bundled plugin cache)
  if (
    /WindowsApps[\\/]+OpenAI\.Codex_/i.test(joined) ||
    /Codex\.app[\\/]+Contents[\\/]+Resources/i.test(joined) ||
    /\.codex[\\/]+plugins[\\/]+cache[\\/]+openai-bundled/i.test(joined) ||
    /cua_node[\\/]+bin[\\/]+node_repl/i.test(joined) ||
    (lowerName === "node_repl" && /node_repl(?:\.exe)?$/i.test(cmd.trim()))
  ) {
    return { isBuiltin: true, vendor: "Codex", ownerTargetId: "codex" };
  }

  // Claude plugin-managed bundled cache
  if (/\.claude[\\/]+plugins[\\/]+cache[\\/]/i.test(joined)) {
    return { isBuiltin: true, vendor: "Claude", ownerTargetId: "claude-code" };
  }

  // Antigravity bundled builtin MCPs
  if (/\.gemini[\\/]+antigravity(?:-cli)?[\\/]+builtin[\\/]/i.test(joined)) {
    return { isBuiltin: true, vendor: "Antigravity", ownerTargetId: "antigravity" };
  }

  return { isBuiltin: false, vendor: null, ownerTargetId: null };
}

/**
 * Detect whether an MCP server looks like CodexHost's own loopback MCP endpoint.
 */
export function isCodexhostLoopbackServer(name, transport) {
  const lowerName = String(name ?? "").toLowerCase();
  if (transport?.type === "http" || transport?.type === "sse") {
    const url = String(transport.url ?? "").toLowerCase();
    if (/^https?:\/\/(127\.0\.0\.1|localhost):4398\/mcp\b/.test(url)) return true;
  }
  if (transport?.type === "stdio") {
    const joined = [transport.command, ...(transport.args ?? [])].join(" ").toLowerCase();
    if (joined.includes("127.0.0.1:4398/mcp") || joined.includes("localhost:4398/mcp")) return true;
  }
  return lowerName === "codexhost" && Boolean(transport?.url?.includes(":4398"));
}

/**
 * Produce a URL-safe, stable slug for a Hub MCP server hosted by the built-in local gateway.
 */
// Fetch port blocking (https://fetch.spec.whatwg.org/#port-blocking), plus
// CodexHost's bridge port. Only ports in the gateway's valid range are listed.
const RESERVED_GATEWAY_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 4398, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export function isValidGatewayPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535 && !RESERVED_GATEWAY_PORTS.has(port);
}

export function gatewaySlugForServer(name, fallbackId = "") {
  const cleaned = String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (cleaned) return cleaned;
  const suffix = String(fallbackId ?? "").replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
  return suffix ? `mcp-${suffix}` : "mcp-server";
}

/**
 * Check whether a Hub MCP server is eligible to be hosted behind the built-in local gateway.
 * Supports `stdio`, `http`, and `sse` while excluding vendor built-ins, CodexHost loopback,
 * and our own gateway endpoints.
 */
export function isGatewayHostableServer(server, gatewayCfg = null) {
  if (!server?.id || !server.transport) return false;
  if (!TRANSPORT_TYPES.includes(server.transport.type)) return false;
  if (detectBuiltinMcp(server.name, server.transport).isBuiltin) return false;
  if (isCodexhostLoopbackServer(server.name, server.transport)) return false;
  if (isHubGatewayServer(server.name, server.transport, gatewayCfg)) return false;
  return true;
}

const RESERVED_GATEWAY_SLUGS = new Set(["code"]);

// Reserve routes for disabled/unhosted services too. Toggling one service must
// not change the URL of another service with the same normalized name.
export function gatewaySlugsById(servers, gatewayCfg = null) {
  const groups = new Map();
  for (const s of servers ?? []) {
    if (!isGatewayHostableServer(s, gatewayCfg)) continue;
    let base = gatewaySlugForServer(s.name, s.id);
    if (RESERVED_GATEWAY_SLUGS.has(base)) base = `${base}-mcp`;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(s.id);
  }
  const routes = new Map();
  const used = new Set([...groups.keys(), ...RESERVED_GATEWAY_SLUGS]);
  for (const [base, ids] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (ids.length === 1) {
      routes.set(ids[0], base);
      continue;
    }
    for (const id of [...new Set(ids)].sort()) {
      const key = `${base}-${gatewaySlugForServer(id).slice(0, 12)}`;
      let slug = key;
      let n = 2;
      while (used.has(slug)) slug = `${key}-${n++}`;
      used.add(slug);
      routes.set(id, slug);
    }
  }
  return routes;
}

/**
 * Detect whether a native MCP entry points to MCP Sync Hub's own built-in local HTTP gateway.
 */
export function isHubGatewayServer(name, transport, gatewayCfg = null) {
  if (!transport || (transport.type !== "http" && transport.type !== "sse")) return false;
  const rawUrl = String(transport.url ?? "").trim();
  if (!rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost") return false;
  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname !== "/mcp" && !pathname.startsWith("/mcp/")) return false;
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  if (port === 4398) return false;
  const configuredPort = Number(gatewayCfg?.port) || 18766;
  const endpointName = String(gatewayCfg?.endpointName || "mcp-sync-hub").trim().toLowerCase();
  const codeEndpointName = String(gatewayCfg?.codeModeEndpointName || "mcp-code").trim().toLowerCase();
  const authorization = Object.entries(transport.headers || {}).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  // Recognize our generated credentials even after port, name or token rotation.
  if (/^Bearer msh_[a-f0-9]{48}$/i.test(String(authorization || ""))) return true;
  if (port !== configuredPort || !gatewayCfg?.token) return false;
  const lowerName = String(name ?? "").trim().toLowerCase();
  return (pathname.startsWith("/mcp/") || lowerName === endpointName || lowerName === codeEndpointName) &&
    authorization === `Bearer ${gatewayCfg.token}`;
}

/**
 * Stable deterministic fingerprint of an MCP transport so diff comparisons are accurate.
 */
export function transportSignature(transport) {
  if (!transport || typeof transport !== "object") return "";
  const sortObj = (obj) => {
    if (!obj || typeof obj !== "object") return undefined;
    const keys = Object.keys(obj).sort();
    if (keys.length === 0) return undefined;
    const out = {};
    for (const k of keys) setOwnValue(out, k, obj[k]);
    return out;
  };
  if (transport.type === "stdio") {
    return JSON.stringify({
      type: "stdio",
      command: transport.command,
      args: transport.args ?? [],
      env: sortObj(transport.env),
      cwd: transport.cwd || undefined,
    });
  }
  return JSON.stringify({
    type: transport.type === "sse" ? "sse" : "http",
    url: transport.url,
    headers: sortObj(transport.headers),
    bearerTokenEnvVar: transport.bearerTokenEnvVar || undefined,
  });
}

/**
 * Parse arbitrary pasted JSON into an array of normalized MCP server specs:
 * Supports:
 *   1. { "mcpServers": { "name": { ... } } }
 *   2. { "mcp": { "name": { ... } } } (OpenCode)
 *   3. { "mcp_servers": { "name": { ... } } }
 *   4. { "my-server": { "command": "...", "args": [...] } }
 *   5. { "name": "my-server", "command": "...", "args": [...] }
 */
export function parseMcpJsonInput(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(String(jsonText ?? ""));
  } catch (err) {
    throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object");
  }

  // Case 5: Single server object with explicit name + command/url
  if (
    typeof parsed.name === "string" &&
    (parsed.command || parsed.url || parsed.serverUrl || parsed.transport)
  ) {
    const rawTransport = parsed.transport && typeof parsed.transport === "object" ? parsed.transport : parsed;
    return [
      {
        name: normalizeServerName(parsed.name),
        description: typeof parsed.description === "string" ? parsed.description.trim() : "",
        enabled: parsed.enabled !== false && parsed.disabled !== true,
        transport: normalizeTransport(rawTransport),
      },
    ];
  }

  // Cases 1–3: Container object
  const mapCandidate =
    (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
      ? parsed.mcpServers
      : null) ||
    (parsed.mcp_servers && typeof parsed.mcp_servers === "object" && !Array.isArray(parsed.mcp_servers)
      ? parsed.mcp_servers
      : null) ||
    (parsed.mcp && typeof parsed.mcp === "object" && !Array.isArray(parsed.mcp) ? parsed.mcp : null) ||
    parsed;

  const results = [];
  for (const [key, value] of Object.entries(mapCandidate)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const rawTransport = value.transport && typeof value.transport === "object" ? value.transport : value;
    results.push({
      name: normalizeServerName(key),
      description: typeof value.description === "string" ? value.description.trim() : "",
      enabled: value.enabled !== false && value.disabled !== true,
      transport: normalizeTransport(rawTransport),
    });
  }

  if (results.length === 0) {
    throw new Error("No valid MCP server definitions found in JSON");
  }
  return results;
}

/**
 * Format a canonical server into standard mcpServers JSON snippet for preview/copy.
 */
export function toStandardMcpJson(server) {
  const t = server.transport;
  const entry =
    t.type === "stdio"
      ? {
          command: t.command,
          ...(t.args?.length ? { args: t.args } : {}),
          ...(t.env && Object.keys(t.env).length ? { env: t.env } : {}),
          ...(t.cwd ? { cwd: t.cwd } : {}),
        }
      : {
          type: t.type,
          url: t.url,
          ...(t.headers && Object.keys(t.headers).length ? { headers: t.headers } : {}),
        };
  return JSON.stringify({ mcpServers: { [server.name]: entry } }, null, 2);
}
