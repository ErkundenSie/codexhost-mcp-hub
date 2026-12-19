/**
 * Pure-Node MCP OAuth 2.1 (PKCE S256 + RFC 9728 / RFC 8414 / RFC 7591) manager.
 *
 * Designed specifically for CodexHost extensions:
 * - Zero subprocess spawns so it passes registry static security scans cleanly.
 * - Non-blocking 2-phase browser flow (`startLogin` returns immediately within IPC timeout;
 *   local `127.0.0.1` loopback listener waits for redirect callback).
 * - Tokens are persisted in plugin-private `oauth-tokens.json`; raw secrets are never sent
 *   in `overview` payloads to the frontend.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { atomicWriteText } from "./adapters.mjs";

const TOKENS_FILE = "oauth-tokens.json";
const SESSION_TTL_MS = 180_000;
const TOKEN_SKEW_MS = 60_000;
const AUTO_REFRESH_THRESHOLD_MS = 5 * 60_000;
const AUTO_REFRESH_INTERVAL_MS = 60_000;

function readClientVersion() {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    if (typeof version === "string" && version.trim()) return version.trim();
  } catch {
    // Fallback when manifest.json is unavailable
  }
  return "0.0.0";
}

export class OAuthError extends Error {
  constructor(code, message, meta = null) {
    super(message);
    this.name = "OAuthError";
    this.code = code || "OAUTH_ERROR";
    if (meta && typeof meta === "object") {
      this.meta = meta;
    }
  }
}

export function normalizeOAuthServerKey(rawUrl) {
  const u = new URL(String(rawUrl ?? "").trim());
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("OAuth is only supported for http:// or https:// MCP servers");
  }
  const cleanPath = u.pathname.replace(/\/+$/, "") || "/";
  return `${u.origin}${cleanPath}`;
}

export function makeOAuthTokenKey(serverId, serverUrl) {
  const id = typeof serverId === "string" ? serverId.trim() : "";
  if (id) return `card:${id}`;
  return normalizeOAuthServerKey(serverUrl);
}

export function hasExplicitAuthHeader(headers) {
  if (!headers || typeof headers !== "object") return false;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && String(v ?? "").trim()) {
      return true;
    }
  }
  return false;
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value ?? ""));
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderCallbackHtml({ ok, title, detail }) {
  const accent = ok ? "#15803d" : "#dc2626";
  const badge = ok ? "✓" : "!";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC",sans-serif;
    background:#f8fafc; color:#0f172a; padding:24px; }
  .card { max-width:440px; width:100%; background:#fff; border:1px solid #e2e8f0;
    border-radius:14px; padding:28px 24px; text-align:center; box-shadow:0 8px 24px rgba(15,23,42,.06); }
  .icon { width:44px; height:44px; border-radius:50%; margin:0 auto 14px; display:flex;
    align-items:center; justify-content:center; font-size:20px; font-weight:700;
    color:#fff; background:${accent}; }
  h1 { margin:0 0 8px; font-size:18px; }
  p { margin:0; font-size:13.5px; color:#475569; line-height:1.55; }
</style>
</head>
<body>
  <div class="card">
    <div class="icon">${badge}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
}

function parseResourceMetadataUrl(wwwAuthHeader) {
  if (!wwwAuthHeader || typeof wwwAuthHeader !== "string") return null;
  const match = wwwAuthHeader.match(/resource_metadata\s*=\s*"([^"]+)"/i);
  if (match && isHttpUrl(match[1])) return match[1];
  const unquoted = wwwAuthHeader.match(/resource_metadata\s*=\s*([^\s,]+)/i);
  if (unquoted && isHttpUrl(unquoted[1])) return unquoted[1];
  return null;
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 5000, externalSignal = null) {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), Math.max(50, timeoutMs));
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: resp.ok, status: resp.status, headers: resp.headers, json, text };
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function discoverOAuthMetadata(serverUrl, timeoutMs = 5000, options = {}) {
  const signal = options?.signal ?? null;
  if (signal?.aborted) {
    throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
  }
  const targetUrl = new URL(serverUrl);
  const origin = targetUrl.origin;
  const pathNoSlash = targetUrl.pathname.replace(/\/+$/, "");
  const totalBudgetMs = Math.max(500, Number(timeoutMs) || 5000);
  const deadline =
    typeof options?.deadlineMs === "number" && Number.isFinite(options.deadlineMs)
      ? options.deadlineMs
      : Date.now() + totalBudgetMs;
  const remaining = (capMs) => {
    const left = deadline - Date.now();
    if (left <= 80) return 0;
    return Math.min(left, Math.max(200, capMs));
  };
  const stepCap = Math.min(2500, Math.max(500, Math.floor(totalBudgetMs * 0.4)));

  // 1. Inspect WWW-Authenticate for RFC 9728 resource_metadata hint (POST, with GET fallback for SSE)
  let resourceMetaFromHeader = null;
  const probeBudget = remaining(stepCap);
  if (probeBudget > 0) {
    try {
      const probe = await fetchJsonWithTimeout(
        serverUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "codexhost-mcp-hub", version: readClientVersion() },
            },
          }),
        },
        probeBudget,
        signal,
      );
      resourceMetaFromHeader = parseResourceMetadataUrl(probe.headers.get("www-authenticate"));
      const getBudget = remaining(Math.min(stepCap, 2000));
      if (!resourceMetaFromHeader && getBudget > 0 && (probe.status === 405 || probe.status === 404 || probe.status === 400)) {
        const getProbe = await fetchJsonWithTimeout(
          serverUrl,
          {
            method: "GET",
            headers: { Accept: "text/event-stream, application/json" },
          },
          getBudget,
          signal,
        );
        resourceMetaFromHeader = parseResourceMetadataUrl(getProbe.headers.get("www-authenticate"));
      }
    } catch {
      if (signal?.aborted) {
        throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
      }
      // Continue to well-known fallback discovery
    }
  }

  // 2. Fetch RFC 9728 Protected Resource Metadata
  const prmCandidates = [];
  if (resourceMetaFromHeader) prmCandidates.push(resourceMetaFromHeader);
  if (pathNoSlash && pathNoSlash !== "/") {
    prmCandidates.push(`${origin}/.well-known/oauth-protected-resource${pathNoSlash}`);
  }
  prmCandidates.push(`${origin}/.well-known/oauth-protected-resource`);

  let protectedMeta = null;
  for (const url of [...new Set(prmCandidates)]) {
    if (signal?.aborted) {
      throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
    }
    const budget = remaining(stepCap);
    if (budget <= 0) break;
    try {
      const res = await fetchJsonWithTimeout(url, { method: "GET", headers: { Accept: "application/json" } }, budget, signal);
      if (res.ok && res.json && typeof res.json === "object") {
        protectedMeta = res.json;
        break;
      }
    } catch {
      if (signal?.aborted) {
        throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
      }
      // Try next candidate
    }
  }

  const authServerRaw =
    Array.isArray(protectedMeta?.authorization_servers) && isHttpUrl(protectedMeta.authorization_servers[0])
      ? protectedMeta.authorization_servers[0]
      : origin;
  const authUrlObj = new URL(authServerRaw);
  const authOrigin = authUrlObj.origin;
  const authPath = authUrlObj.pathname.replace(/\/+$/, "");

  // 3. Fetch RFC 8414 / OIDC Authorization Server Metadata
  const asCandidates = [];
  if (authPath && authPath !== "/") {
    asCandidates.push(`${authOrigin}/.well-known/oauth-authorization-server${authPath}`);
    asCandidates.push(`${authOrigin}${authPath}/.well-known/openid-configuration`);
  }
  asCandidates.push(`${authOrigin}/.well-known/oauth-authorization-server`);
  asCandidates.push(`${authOrigin}/.well-known/openid-configuration`);

  let authMeta = null;
  for (const url of [...new Set(asCandidates)]) {
    if (signal?.aborted) {
      throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
    }
    const budget = remaining(stepCap);
    if (budget <= 0) break;
    try {
      const res = await fetchJsonWithTimeout(url, { method: "GET", headers: { Accept: "application/json" } }, budget, signal);
      if (
        res.ok &&
        res.json &&
        isHttpUrl(res.json.authorization_endpoint) &&
        isHttpUrl(res.json.token_endpoint)
      ) {
        authMeta = res.json;
        break;
      }
    } catch {
      if (signal?.aborted) {
        throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
      }
      // Try next candidate
    }
  }

  if (!authMeta) {
    throw new OAuthError(
      "OAUTH_NO_METADATA",
      `OAuth metadata not found for ${origin} (server does not expose RFC 9728 / RFC 8414 discovery endpoints)`,
      { origin },
    );
  }

  const scopesSupported = Array.isArray(protectedMeta?.scopes_supported) && protectedMeta.scopes_supported.length > 0
    ? protectedMeta.scopes_supported
    : Array.isArray(authMeta.scopes_supported)
      ? authMeta.scopes_supported
      : [];

  return {
    authOrigin,
    authorizationEndpoint: authMeta.authorization_endpoint,
    tokenEndpoint: authMeta.token_endpoint,
    registrationEndpoint: isHttpUrl(authMeta.registration_endpoint) ? authMeta.registration_endpoint : null,
    resource: typeof protectedMeta?.resource === "string" && isHttpUrl(protectedMeta.resource)
      ? protectedMeta.resource
      : null,
    scope: scopesSupported.filter((s) => typeof s === "string" && s.trim()).join(" "),
  };
}

async function registerDynamicClient(registrationEndpoint, redirectUri, timeoutMs = 5000, authOrigin = "", signal = null) {
  if (!registrationEndpoint) {
    throw new OAuthError(
      "OAUTH_NO_DCR",
      "Authorization server does not advertise a Dynamic Client Registration (RFC 7591) endpoint",
      { authOrigin },
    );
  }
  const res = await fetchJsonWithTimeout(
    registrationEndpoint,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_name: "CodexHost MCP Sync Hub",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
    timeoutMs,
    signal,
  );
  if (!res.ok || !res.json || typeof res.json.client_id !== "string" || !res.json.client_id.trim()) {
    const errMsg = res.json?.error_description || res.json?.error || `HTTP ${res.status}`;
    throw new OAuthError("OAUTH_DCR_FAILED", `OAuth dynamic client registration failed: ${errMsg}`, {
      authOrigin,
      status: res.status,
    });
  }
  return {
    clientId: res.json.client_id.trim(),
    clientSecret: typeof res.json.client_secret === "string" ? res.json.client_secret : "",
  };
}

function buildTokenFormBody(params) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v) !== "") {
      body.set(k, String(v));
    }
  }
  return body.toString();
}

export class OAuthManager {
  constructor({ dataDir, onChange = null, onTokenRefreshed = null }) {
    this.dataDir = dataDir;
    this.tokensPath = path.join(dataDir, TOKENS_FILE);
    this.onChange = onChange;
    this.onTokenRefreshed = onTokenRefreshed;
    /** @type {Map<string, object>} keyed by server.id */
    this.sessions = new Map();
    /** @type {Map<string, { httpServer: import("node:http").Server | null, cancelled: boolean }>} */
    this._starting = new Map();
    this._disposed = false;
    /** @type {Map<string, Promise<object>>} keyed by normalized serverKey to prevent double refresh */
    this._refreshInFlight = new Map();
    /** @type {ReturnType<typeof setInterval> | null} */
    this._autoRefreshTimer = null;
    this._autoRefreshRunning = false;
    /** @type {Record<string, object> | null} */
    this._cache = null;
    this._tokenMutex = Promise.resolve();
  }

  _withTokenLock(fn) {
    const next = this._tokenMutex.then(fn, fn);
    this._tokenMutex = next.then(() => undefined, () => undefined);
    return next;
  }

  async _loadTokens() {
    if (this._cache) return this._cache;
    const retryable = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "EMFILE"]);
    let text;
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        text = await readFile(this.tokensPath, "utf8");
        lastErr = null;
        break;
      } catch (err) {
        if (err?.code === "ENOENT") {
          this._cache = {};
          return this._cache;
        }
        lastErr = err;
        if (!retryable.has(err?.code) || attempt === 3) break;
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
      }
    }
    if (lastErr) throw lastErr;
    if (!text || !text.trim()) {
      this._cache = {};
      return this._cache;
    }
    const parsed = JSON.parse(text);
    this._cache = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    return this._cache;
  }

  async _saveTokens(map) {
    this._cache = map;
    await atomicWriteText(this.tokensPath, JSON.stringify(map, null, 2) + "\n", { mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(this.tokensPath, 0o600).catch(() => {});
    }
  }

  async migrateLegacyTokens(servers) {
    return this._withTokenLock(async () => {
      const tokens = await this._loadTokens();
      const legacyKeys = Object.keys(tokens).filter((k) => !k.startsWith("card:"));
      if (legacyKeys.length === 0 || !Array.isArray(servers) || servers.length === 0) {
        return false;
      }
      let changed = false;
      for (const legacyKey of legacyKeys) {
        const record = tokens[legacyKey];
        if (!record || !record.accessToken) continue;
        const matches = servers.filter((s) => {
          if (!s?.id || !s.transport?.url) return false;
          if (s.transport.type !== "http" && s.transport.type !== "sse") return false;
          if (tokens[`card:${s.id}`]) return false;
          try {
            return normalizeOAuthServerKey(s.transport.url) === legacyKey;
          } catch {
            return false;
          }
        });
        if (matches.length === 0) continue;
        // Prefer a card already using OAuth header sync, else unaliased primary card, else first match
        const chosen =
          matches.find((s) => s.oauthHeaderManaged) ||
          matches.find((s) => !s.alias) ||
          matches[0];
        tokens[`card:${chosen.id}`] = {
          ...record,
          serverId: chosen.id,
          serverUrl: record.serverUrl || chosen.transport.url,
        };
        delete tokens[legacyKey];
        changed = true;
      }
      if (changed) {
        await this._saveTokens(tokens);
      }
      return changed;
    });
  }

  _findRecord(tokens, serverUrl, serverId = null) {
    let urlKey;
    try {
      urlKey = normalizeOAuthServerKey(serverUrl);
    } catch {
      return null;
    }
    const id = typeof serverId === "string" ? serverId.trim() : "";
    if (id) {
      const cardKey = `card:${id}`;
      const rec = tokens[cardKey];
      if (rec && rec.accessToken) {
        try {
          if (!rec.serverUrl || normalizeOAuthServerKey(rec.serverUrl) === urlKey) {
            return { storageKey: cardKey, urlKey, record: rec };
          }
        } catch {
          return null;
        }
      }
      return null;
    }
    const legacyRec = tokens[urlKey];
    if (legacyRec && legacyRec.accessToken) {
      return { storageKey: urlKey, urlKey, record: legacyRec };
    }
    return null;
  }

  async getPublicStatus(serverUrl, serverId = null) {
    try {
      normalizeOAuthServerKey(serverUrl);
    } catch {
      return null;
    }
    const tokens = await this._loadTokens();
    const found = this._findRecord(tokens, serverUrl, serverId);
    const record = found?.record;
    if (!record || !record.accessToken) {
      return {
        authenticated: false,
        expired: false,
        expiresAt: null,
        hasRefreshToken: false,
        obtainedAt: null,
        scope: "",
      };
    }
    const expiresAt = typeof record.expiresAt === "number" ? record.expiresAt : null;
    const expired = expiresAt !== null && Date.now() >= expiresAt - TOKEN_SKEW_MS;
    return {
      authenticated: true,
      expired,
      expiresAt,
      hasRefreshToken: Boolean(record.refreshToken),
      obtainedAt: record.obtainedAt || null,
      scope: record.scope || "",
    };
  }

  getPendingStatus(serverId) {
    const sess = this.sessions.get(serverId);
    if (!sess) {
      return { status: "idle" };
    }
    if (sess.status === "pending" && Date.now() >= sess.expiresAt) {
      this._cleanupSession(serverId, "error", "OAuth login timed out waiting for browser callback");
      return {
        status: "error",
        sessionId: sess.sessionId,
        error: "OAuth login timed out waiting for browser callback",
      };
    }
    return {
      status: sess.status,
      sessionId: sess.sessionId,
      authUrl: sess.authUrl,
      redirectUri: sess.redirectUri,
      expiresAt: sess.expiresAt,
      error: sess.error || null,
    };
  }

  _cancelStarting(serverId) {
    const entry = this._starting.get(serverId);
    if (!entry) return;
    entry.cancelled = true;
    try {
      entry.abortController?.abort();
    } catch {
      // Ignore abort errors
    }
    this._starting.delete(serverId);
    if (entry.httpServer) {
      try {
        entry.httpServer.close();
      } catch {
        // Ignore close errors
      }
      entry.httpServer = null;
    }
  }

  _cleanupSession(serverId, finalStatus = null, error = null, expectedSess = null) {
    if (finalStatus === null) {
      this._cancelStarting(serverId);
    }
    const sess = this.sessions.get(serverId);
    if (!sess || (expectedSess && sess !== expectedSess)) return;
    if (finalStatus !== "completed") {
      sess.cancelled = true;
      try {
        sess.abortController?.abort();
      } catch {
        // Ignore abort errors
      }
    }
    if (sess.timer) {
      clearTimeout(sess.timer);
      sess.timer = null;
    }
    if (sess.httpServer) {
      try {
        sess.httpServer.close();
      } catch {
        // Ignore close errors
      }
      sess.httpServer = null;
    }
    if (finalStatus) {
      sess.status = finalStatus;
      sess.error = error;
      sess.authUrl = null;
      sess.codeVerifier = "";
      sess.state = "";
      sess.timer = setTimeout(() => {
        if (this.sessions.get(serverId) === sess) {
          this.sessions.delete(serverId);
        }
      }, 60_000);
      sess.timer.unref?.();
    } else {
      this.sessions.delete(serverId);
    }
  }

  async _exchangeCode(sess, code) {
    if (sess.cancelled || this.sessions.get(sess.serverId) !== sess) {
      throw new Error("OAuth login was cancelled");
    }
    const payload = buildTokenFormBody({
      grant_type: "authorization_code",
      code,
      redirect_uri: sess.redirectUri,
      client_id: sess.clientId,
      client_secret: sess.clientSecret || undefined,
      code_verifier: sess.codeVerifier,
      resource: sess.resource || undefined,
    });
    const res = await fetchJsonWithTimeout(
      sess.tokenEndpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: payload,
      },
      8000,
      sess.abortController?.signal ?? null,
    );
    if (sess.cancelled || this.sessions.get(sess.serverId) !== sess) {
      throw new Error("OAuth login was cancelled while exchanging authorization code");
    }
    if (!res.ok || !res.json || typeof res.json.access_token !== "string" || !res.json.access_token) {
      const errMsg = res.json?.error_description || res.json?.error || `HTTP ${res.status}`;
      throw new Error(`Token exchange failed: ${errMsg}`);
    }
    const expiresIn = Number(res.json.expires_in);
    const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null;
    const committed = await this._withTokenLock(async () => {
      if (sess.cancelled || this.sessions.get(sess.serverId) !== sess) {
        return false;
      }
      const tokens = await this._loadTokens();
      const storageKey = makeOAuthTokenKey(sess.serverId, sess.serverUrl);
      tokens[storageKey] = {
        serverId: sess.serverId || "",
        serverUrl: sess.serverUrl,
        accessToken: res.json.access_token,
        refreshToken: typeof res.json.refresh_token === "string" ? res.json.refresh_token : "",
        tokenType:
          typeof res.json.token_type === "string" && res.json.token_type.trim()
            ? res.json.token_type.trim()
            : "Bearer",
        expiresAt,
        scope: typeof res.json.scope === "string" ? res.json.scope : sess.scope || "",
        tokenEndpoint: sess.tokenEndpoint,
        clientId: sess.clientId,
        clientSecret: sess.clientSecret || "",
        resource: sess.resource || "",
        obtainedAt: new Date().toISOString(),
      };
      await this._saveTokens(tokens);
      return true;
    });
    if (!committed) {
      throw new Error("OAuth login was cancelled before saving token");
    }
  }

  async startLogin(server, timeoutMs = 5000) {
    if (this._disposed) {
      throw new OAuthError("OAUTH_DISPOSED", "OAuth manager has been disposed");
    }
    const url = server?.transport?.url;
    if (!url || (server.transport?.type !== "http" && server.transport?.type !== "sse")) {
      throw new OAuthError(
        "OAUTH_UNSUPPORTED_TRANSPORT",
        "OAuth is only supported for HTTP or SSE MCP servers",
      );
    }
    const serverKey = normalizeOAuthServerKey(url);
    this._cleanupSession(server.id, null);
    const startEntry = { httpServer: null, cancelled: false, abortController: new AbortController() };
    this._starting.set(server.id, startEntry);

    // 1. Bind ephemeral loopback callback server
    // Bind a loopback callback port while avoiding browser/WHATWG Fetch restricted ports
    // (e.g. 6000 X11, 6665-6669 IRC, 10080 Amanda) that browsers block with ERR_UNSAFE_PORT.
    const unsafePorts = new Set([6000, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
    let httpServer = null;
    let port = 0;
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        if (this._disposed || startEntry.cancelled) {
          throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
        }
        const candidate = http.createServer();
        await new Promise((resolve, reject) => {
          candidate.once("error", reject);
          candidate.listen(0, "127.0.0.1", resolve);
        });
        const addr = candidate.address();
        const candidatePort = typeof addr === "object" && addr ? addr.port : 0;
        if (!unsafePorts.has(candidatePort)) {
          httpServer = candidate;
          port = candidatePort;
          break;
        }
        await new Promise((resolve) => candidate.close(resolve));
      }
      if (!httpServer) {
        throw new Error("Unable to allocate a browser-safe local OAuth callback port");
      }
      startEntry.httpServer = httpServer;
      if (this._disposed || startEntry.cancelled) {
        throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
      }
    } catch (err) {
      if (this._starting.get(server.id) === startEntry) this._starting.delete(server.id);
      if (httpServer) {
        try { httpServer.close(); } catch {}
      }
      throw err;
    }
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    let meta;
    let client;
    const totalDeadline = Date.now() + Math.max(2000, Math.round((Number(timeoutMs) || 5000) * 1.4));
    try {
      const discoveryDeadline = Date.now() + Math.max(1200, Number(timeoutMs) || 5000);
      meta = await discoverOAuthMetadata(url, timeoutMs, {
        deadlineMs: Math.min(discoveryDeadline, totalDeadline),
        signal: startEntry.abortController.signal,
      });
      if (this._disposed || startEntry.cancelled) {
        throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
      }
      const dcrTimeout = Math.max(500, totalDeadline - Date.now());
      client = await registerDynamicClient(
        meta.registrationEndpoint,
        redirectUri,
        dcrTimeout,
        meta.authOrigin,
        startEntry.abortController.signal,
      );
      if (this._disposed || startEntry.cancelled || this._starting.get(server.id) !== startEntry) {
        throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
      }
    } catch (err) {
      if (this._starting.get(server.id) === startEntry) this._starting.delete(server.id);
      try {
        httpServer.close();
      } catch {
        // ignore
      }
      if (this._disposed || startEntry.cancelled) {
        throw new OAuthError("OAUTH_CANCELLED", "OAuth login was cancelled");
      }
      throw err;
    }
    if (this._starting.get(server.id) === startEntry) {
      this._starting.delete(server.id);
    }

    const sessionId = randomUUID();
    const state = randomBytes(24).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

    const authUrlObj = new URL(meta.authorizationEndpoint);
    authUrlObj.searchParams.set("response_type", "code");
    authUrlObj.searchParams.set("client_id", client.clientId);
    authUrlObj.searchParams.set("redirect_uri", redirectUri);
    authUrlObj.searchParams.set("state", state);
    authUrlObj.searchParams.set("code_challenge", codeChallenge);
    authUrlObj.searchParams.set("code_challenge_method", "S256");
    if (meta.scope) authUrlObj.searchParams.set("scope", meta.scope);
    if (meta.resource) authUrlObj.searchParams.set("resource", meta.resource);

    const sess = {
      sessionId,
      serverId: server.id,
      serverKey,
      serverUrl: url,
      authUrl: authUrlObj.toString(),
      redirectUri,
      state,
      codeVerifier,
      tokenEndpoint: meta.tokenEndpoint,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      resource: meta.resource,
      scope: meta.scope,
      httpServer,
      status: "pending",
      exchanging: false,
      cancelled: false,
      abortController: new AbortController(),
      error: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
      timer: null,
    };

    httpServer.on("request", async (req, res) => {
      try {
        const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
        if (reqUrl.pathname !== "/callback") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }
        if (sess.exchanging || sess.status !== "pending") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            renderCallbackHtml({
              ok: true,
              title: "Authorization In Progress / 正在完成授权",
              detail: "This authorization callback has already been received. You can close this tab.",
            }),
          );
          return;
        }
        const incomingState = reqUrl.searchParams.get("state");
        const errParam = reqUrl.searchParams.get("error");
        const errDesc = reqUrl.searchParams.get("error_description");
        if (incomingState !== sess.state) {
          const msg = "Invalid OAuth callback state or missing authorization code";
          if (!errParam) {
            this._cleanupSession(server.id, "error", msg, sess);
          }
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackHtml({ ok: false, title: "Invalid OAuth Callback", detail: msg }));
          this.onChange?.();
          return;
        }
        if (errParam) {
          const msg = errDesc ? `${errParam}: ${errDesc}` : errParam;
          this._cleanupSession(server.id, "error", msg, sess);
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: "OAuth Authorization Failed",
              detail: msg,
            }),
          );
          this.onChange?.();
          return;
        }
        const code = reqUrl.searchParams.get("code");
        if (!code) {
          const msg = "Invalid OAuth callback state or missing authorization code";
          this._cleanupSession(server.id, "error", msg, sess);
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackHtml({ ok: false, title: "Invalid OAuth Callback", detail: msg }));
          this.onChange?.();
          return;
        }

        sess.exchanging = true;
        await this._exchangeCode(sess, code);
        if (sess.cancelled || this.sessions.get(server.id) !== sess) {
          res.writeHead(409, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: "OAuth Cancelled",
              detail: "Authorization was cancelled before completion.",
            }),
          );
          return;
        }
        this._cleanupSession(server.id, "completed", null, sess);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          renderCallbackHtml({
            ok: true,
            title: "Authorization Complete / 授权成功",
            detail: "You can close this browser tab and return to CodexHost MCP Sync Hub. 您可以关闭此页面并返回 CodexHost。",
          }),
        );
        this.onChange?.();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (this.sessions.get(server.id) === sess && !sess.cancelled) {
          this._cleanupSession(server.id, "error", msg, sess);
        }
        if (!res.headersSent) {
          res.writeHead(sess.cancelled ? 409 : 500, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackHtml({ ok: false, title: sess.cancelled ? "OAuth Cancelled" : "OAuth Error", detail: msg }));
        }
        this.onChange?.();
      }
    });

    sess.timer = setTimeout(() => {
      if (sess.status === "pending" && this.sessions.get(server.id) === sess) {
        this._cleanupSession(server.id, "error", "OAuth login timed out waiting for browser callback", sess);
        this.onChange?.();
      }
    }, SESSION_TTL_MS);
    sess.timer.unref?.();

    this.sessions.set(server.id, sess);
    return {
      sessionId: sess.sessionId,
      authUrl: sess.authUrl,
      redirectUri: sess.redirectUri,
      expiresAt: sess.expiresAt,
    };
  }

  cancelLogin(serverId) {
    this._cleanupSession(serverId, null);
    return { ok: true };
  }

  async refreshTokenWithDetails(serverUrl, timeoutMs = 6000, serverId = null) {
    const urlKey = normalizeOAuthServerKey(serverUrl);
    const storageKey = makeOAuthTokenKey(serverId, serverUrl);
    const existingFlight = this._refreshInFlight.get(storageKey);
    if (existingFlight) {
      return existingFlight;
    }

    const work = (async () => {
      const tokens = await this._loadTokens();
      const found = this._findRecord(tokens, serverUrl, serverId);
      const record = found?.record;
      const actualKey = found?.storageKey || storageKey;
      if (!record || !record.refreshToken || !record.tokenEndpoint) {
        throw new OAuthError(
          "OAUTH_NO_REFRESH_TOKEN",
          "No refresh token available for this MCP server — please log in again",
        );
      }
      const previousAccessToken = record.accessToken || "";
      const payload = buildTokenFormBody({
        grant_type: "refresh_token",
        refresh_token: record.refreshToken,
        client_id: record.clientId,
        client_secret: record.clientSecret || undefined,
        resource: record.resource || undefined,
      });
      const res = await fetchJsonWithTimeout(
        record.tokenEndpoint,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: payload,
        },
        timeoutMs,
      );
      if (!res.ok || !res.json || typeof res.json.access_token !== "string" || !res.json.access_token) {
        const errMsg = res.json?.error_description || res.json?.error || `HTTP ${res.status}`;
        throw new OAuthError("OAUTH_REFRESH_FAILED", `Token refresh failed: ${errMsg}`);
      }
      const expiresIn = Number(res.json.expires_in);
      const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null;
      const nextTokenType =
        typeof res.json.token_type === "string" && res.json.token_type.trim()
          ? res.json.token_type.trim()
          : record.tokenType || "Bearer";
      const resolvedServerId = (typeof serverId === "string" && serverId.trim()) || record.serverId || "";
      const saved = await this._withTokenLock(async () => {
        const latestTokens = await this._loadTokens();
        // Do not resurrect a token that was concurrently logged out or deleted while refresh was in flight
        if (!(actualKey in latestTokens)) {
          return false;
        }
        latestTokens[actualKey] = {
          ...latestTokens[actualKey],
          serverId: resolvedServerId,
          accessToken: res.json.access_token,
          refreshToken:
            typeof res.json.refresh_token === "string" && res.json.refresh_token
              ? res.json.refresh_token
              : latestTokens[actualKey].refreshToken || record.refreshToken,
          tokenType: nextTokenType,
          expiresAt,
          scope: typeof res.json.scope === "string" ? res.json.scope : record.scope || "",
          obtainedAt: new Date().toISOString(),
        };
        await this._saveTokens(latestTokens);
        return true;
      });
      if (!saved) {
        throw new Error("OAuth token was cleared while refresh was in flight");
      }
      this.onChange?.();
      return {
        status: await this.getPublicStatus(serverUrl, resolvedServerId || null),
        storageKey: actualKey,
        serverId: resolvedServerId || null,
        serverKey: urlKey,
        serverUrl: record.serverUrl || serverUrl,
        previousAccessToken,
        accessToken: res.json.access_token,
        tokenType: nextTokenType,
        expiresAt,
      };
    })();

    this._refreshInFlight.set(storageKey, work);
    try {
      return await work;
    } finally {
      this._refreshInFlight.delete(storageKey);
    }
  }

  async refreshToken(serverUrl, timeoutMs = 6000, serverId = null) {
    const res = await this.refreshTokenWithDetails(serverUrl, timeoutMs, serverId);
    return res.status;
  }

  async refreshDueTokens({ thresholdMs = AUTO_REFRESH_THRESHOLD_MS, timeoutMs = 6000 } = {}) {
    const tokens = await this._loadTokens();
    const now = Date.now();
    const due = [];
    for (const [key, record] of Object.entries(tokens)) {
      if (!record || !record.refreshToken || !record.tokenEndpoint) continue;
      if (typeof record.expiresAt !== "number") continue;
      if (now >= record.expiresAt - thresholdMs) {
        const inferredId = key.startsWith("card:") ? key.slice(5) : record.serverId || null;
        due.push({ key, serverId: inferredId, serverUrl: record.serverUrl || key });
      }
    }
    const refreshed = [];
    for (const item of due) {
      if (this._disposed) break;
      try {
        const res = await this.refreshTokenWithDetails(item.serverUrl, timeoutMs, item.serverId);
        refreshed.push(res);
      } catch {
        // Ignore single-server transient refresh errors; user can still manually re-login
      }
    }
    return refreshed;
  }

  startAutoRefresh({
    intervalMs = AUTO_REFRESH_INTERVAL_MS,
    thresholdMs = AUTO_REFRESH_THRESHOLD_MS,
    timeoutMs = 6000,
    onRefreshed = null,
  } = {}) {
    if (this._disposed || this._autoRefreshTimer) return;
    const tick = async () => {
      if (this._disposed || this._autoRefreshRunning) return;
      this._autoRefreshRunning = true;
      try {
        const refreshed = await this.refreshDueTokens({ thresholdMs, timeoutMs });
        if (!this._disposed && onRefreshed && refreshed.length > 0) {
          for (const item of refreshed) {
            if (this._disposed) break;
            try {
              await onRefreshed(item);
            } catch {
              // Keep background loop resilient
            }
          }
        }
      } catch {
        // Token loading can fail before per-server refresh error handling runs.
        // Keep fire-and-forget startup/interval ticks from rejecting globally.
      } finally {
        this._autoRefreshRunning = false;
      }
    };
    this._autoRefreshTimer = setInterval(() => {
      void tick();
    }, intervalMs);
    this._autoRefreshTimer.unref?.();
    // Run an immediate startup check so tokens that expired while CodexHost was closed recover immediately
    void tick();
  }

  stopAutoRefresh() {
    if (this._autoRefreshTimer) {
      clearInterval(this._autoRefreshTimer);
      this._autoRefreshTimer = null;
    }
  }

  async getValidAccessToken(serverUrl, timeoutMs = 4000, serverId = null) {
    const tokens = await this._loadTokens();
    const found = this._findRecord(tokens, serverUrl, serverId);
    const record = found?.record;
    if (!record || !record.accessToken) return null;

    const expired = typeof record.expiresAt === "number" && Date.now() >= record.expiresAt - TOKEN_SKEW_MS;
    if (expired && record.refreshToken && record.tokenEndpoint) {
      try {
        const refreshed = await this.refreshTokenWithDetails(serverUrl, timeoutMs, serverId);
        if (refreshed?.accessToken) {
          if (typeof this.onTokenRefreshed === "function") {
            try {
              await this.onTokenRefreshed(refreshed);
            } catch {
              // Do not fail probe when propagating refreshed token to native targets
            }
          }
          return { accessToken: refreshed.accessToken, tokenType: refreshed.tokenType || "Bearer" };
        }
      } catch {
        // Fall through to return null so caller triggers re-auth
        return null;
      }
    }
    if (expired) return null;
    return { accessToken: record.accessToken, tokenType: record.tokenType || "Bearer" };
  }

  async logout(serverUrl, serverId = null) {
    const id = typeof serverId === "string" ? serverId.trim() : "";
    if (id) {
      this._cleanupSession(id, null);
    }
    return this._withTokenLock(async () => {
      const tokens = await this._loadTokens();
      let removed = false;
      if (id && `card:${id}` in tokens) {
        delete tokens[`card:${id}`];
        removed = true;
      } else if (!id) {
        const key = normalizeOAuthServerKey(serverUrl);
        if (key in tokens) {
          delete tokens[key];
          removed = true;
        }
      }
      if (removed) {
        await this._saveTokens(tokens);
        this.onChange?.();
      }
      return { ok: true };
    });
  }

  async deleteCardToken(serverId) {
    const id = typeof serverId === "string" ? serverId.trim() : "";
    if (!id) return { ok: true };
    this._cleanupSession(id, null);
    return this._withTokenLock(async () => {
      const tokens = await this._loadTokens();
      if (`card:${id}` in tokens) {
        delete tokens[`card:${id}`];
        await this._saveTokens(tokens);
        this.onChange?.();
      }
      return { ok: true };
    });
  }

  dispose() {
    this._disposed = true;
    this.stopAutoRefresh();
    for (const serverId of [...this._starting.keys()]) {
      this._cancelStarting(serverId);
    }
    for (const serverId of [...this.sessions.keys()]) {
      this._cleanupSession(serverId, null);
    }
  }
}
