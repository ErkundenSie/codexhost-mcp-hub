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

import { isDeepStrictEqual } from "node:util";
import { execFile, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  expandVscodeUserHome,
  gatewaySlugForServer,
  gatewaySlugsById,
  isGatewayHostableServer,
  transportSignature,
} from "../shared/models.mjs";
import { validateMcpContentBlock } from "./code-mode-runner.mjs";
import { compressToolCallResultWithSpill, readOverflowOutput } from "./gateway-output.mjs";
import {
  addStatsBucket,
  createEmptyGatewayStats,
  createEmptyStatsBucket,
  isStatsBucketEmpty,
  normalizeGatewayStats,
  recordGatewayStats,
  summarizeGatewayStats,
} from "./gateway-stats.mjs";

const execFileAsync = promisify(execFile);
const CODE_MODE_RUNNER_PATH = fileURLToPath(new URL("./code-mode-runner.mjs", import.meta.url));
const COLD_INIT_PROBE_TIMEOUT_MS = 4_000;
const MAX_CODE_MODE_CALLS = 50;
const DEFAULT_CODE_SEARCH_LIMIT = 20;
const DEFAULT_UNIFIED_SEARCH_LIMIT = 20;
const FOCUSED_SEARCH_FULL_DESC_MAX_MATCHES = 3;
const FOCUSED_SEARCH_DESC_MAX_CHARS = 4000;
const BRIEF_SEARCH_DESC_MAX_CHARS = 160;
const DETAILED_LIST_DESC_MAX_CHARS = 240;

function resolveSearchDetail(args = {}) {
  if (args?.includeSchema === true) return "full";
  const raw = String(args?.detail || "").trim().toLowerCase();
  if (raw === "brief" || raw === "detailed" || raw === "full") return raw;
  return "detailed";
}

function isSearchDescriptionTruncated(rawDesc, detail, matchCount) {
  if (detail === "full") return false;
  if (detail === "brief") {
    return String(rawDesc || "").replace(/\s+/g, " ").trim().length > BRIEF_SEARCH_DESC_MAX_CHARS;
  }
  const limit = matchCount <= FOCUSED_SEARCH_FULL_DESC_MAX_MATCHES
    ? FOCUSED_SEARCH_DESC_MAX_CHARS
    : DETAILED_LIST_DESC_MAX_CHARS;
  return String(rawDesc || "").length > limit;
}

function buildSearchTruncationMeta({ totalMatched, returned, descriptionsTruncated, isUnified = false }) {
  const resultsTruncated = totalMatched > returned;
  if (!resultsTruncated && !descriptionsTruncated) return {};
  let hint;
  if (resultsTruncated && descriptionsTruncated) {
    hint = isUnified
      ? `Results capped at ${returned} of ${totalMatched} and some descriptions were truncated. Narrow \`query\`, pass \`detail: "full"\`, or call \`hub_describe_tool\` for complete descriptions and schemas.`
      : `Results capped at ${returned} of ${totalMatched} and some descriptions were truncated. Narrow \`query\` (<=${FOCUSED_SEARCH_FULL_DESC_MAX_MATCHES} matches auto-expand descriptions) or pass \`detail: "full"\` / \`limit\` for complete descriptions and schemas.`;
  } else if (resultsTruncated) {
    hint = `Results capped at ${returned} of ${totalMatched}. Narrow \`query\` or increase \`limit\` to see more tools.`;
  } else {
    hint = isUnified
      ? 'Some tool descriptions were truncated. Pass `detail: "full"` or call `hub_describe_tool` for full descriptions and JSON inputSchema.'
      : `Some tool descriptions were truncated. Pass \`detail: "full"\` (or narrow \`query\` to <=${FOCUSED_SEARCH_FULL_DESC_MAX_MATCHES} tools) for full descriptions and JSON inputSchema.`;
  }
  return { truncated: true, hint };
}
// Default total character budget for a per-server Code Mode `code_execute` description.
// Aligned with Claude Code's default upfront MCP description limit (4,096 chars) minus headroom.
export const DEFAULT_PER_SERVER_DESC_BUDGET_CHARS = 4000;
const MIN_PER_SERVER_DESC_BUDGET_CHARS = 1024;
const MAX_PER_SERVER_DESC_BUDGET_CHARS = 16384;

function normalizePerServerDescBudgetChars(value, fallback = DEFAULT_PER_SERVER_DESC_BUDGET_CHARS) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(MIN_PER_SERVER_DESC_BUDGET_CHARS, Math.min(MAX_PER_SERVER_DESC_BUDGET_CHARS, Math.round(num)));
}

function truncateToolDescription(text, maxChars, { collapseWhitespace = false } = {}) {
  const normalized = collapseWhitespace
    ? String(text || "").replace(/\s+/g, " ").trim()
    : String(text || "");
  if (normalized.length <= maxChars) return normalized;
  let cut = Math.max(1, maxChars - 1);
  const lastCode = normalized.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) cut -= 1;
  return `${normalized.slice(0, cut).trimEnd()}…`;
}
const DEFAULT_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CATALOG_ERROR_COOLDOWN_MS = 60 * 1000;
const CATALOG_HEAL_ERR_RE = /\b(?:unknown tool|tool\b[^\n]{0,80}\bnot found|method not found|invalid param(?:eter)?s?|invalid arguments?|unknown method)\b/i;
const PARAM_HINT_ERR_RE = new RegExp(
  `${CATALOG_HEAL_ERR_RE.source}|\\b(?:missing(?:\\s+(?:or\\s+invalid|required))?\\s+(?:param(?:eter)?s?|arguments?|fields?|propert(?:y|ies))|required\\s+(?:param(?:eter)?s?|arguments?|fields?|propert(?:y|ies))|(?:unknown|unexpected)\\s+(?:param(?:eter)?s?|arguments?|fields?|propert(?:y|ies)))\\b|\\bpass\\s+\`[A-Za-z_][\\w-]*\``,
  "i",
);
const SESSION_ID_PREFIX = "mshs1.";
const MAX_ACTIVE_SESSIONS = 1024;
const MAX_REVOKED_SESSIONS = 2048;

export function buildCodeRunnerNodeArgs(runnerPath = CODE_MODE_RUNNER_PATH) {
  const args = ["--max-old-space-size=64"];
  const allowedFlags = process.allowedNodeEnvironmentFlags;
  const permFlag = allowedFlags?.has("--permission")
    ? "--permission"
    : allowedFlags?.has("--experimental-permission")
      ? "--experimental-permission"
      : "";
  if (permFlag) {
    args.push(permFlag);
    const readPaths = new Set([runnerPath]);
    try {
      const real = realpathSync(runnerPath);
      if (real) readPaths.add(real);
    } catch {
      // Fall back to runnerPath alone if realpath fails
    }
    for (const p of readPaths) {
      args.push(`--allow-fs-read=${p}`);
    }
  }
  args.push(runnerPath);
  return args;
}

function fieldName(key) {
  return /^[a-zA-Z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
}

export function formatSchemaType(schema, depth = 0, budget = { nodes: 80 }) {
  if (depth > 5 || --budget.nodes < 0) return "unknown";
  const type = renderType(schema, depth, budget);
  return type && type.length <= 320 ? type : "unknown";
}

function renderType(schema, depth, budget) {
  if (!schema || typeof schema !== "object") return "any";
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (schema.enum.length > 5) {
      const types = new Set(schema.enum.slice(0, 64).map(v => v === null ? "null" : typeof v));
      return schema.enum.length > 64 ? "unknown" : [...types].join(" | ");
    }
    const shown = schema.enum.slice(0, 5).map((v) => JSON.stringify(v));
    return shown.join(" | ");
  }
  if (Object.hasOwn(schema, "const")) {
    return JSON.stringify(schema.const);
  }
  const branches = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (branches && branches.length > 0) {
    const unique = [];
    if (branches.length > 6) return "unknown";
    for (const branch of branches) {
      const t = formatSchemaType(branch, depth + 1, budget);
      if (!unique.includes(t)) unique.push(t);
    }
    if (unique.length > 0) return unique.join(" | ");
  }
  if (Array.isArray(schema.type) && schema.type.length > 0) {
    const unique = [];
    if (schema.type.length > 8) return "unknown";
    for (const entry of schema.type) {
      const mapped = typeof entry === "string" ? formatSchemaType({ ...schema, type: entry }, depth + 1, budget) : "any";
      if (!unique.includes(mapped)) unique.push(mapped);
    }
    return unique.join(" | ");
  }
  const t = schema.type;
  if (t === "integer") return "number";
  if (t === "string" || t === "number" || t === "boolean" || t === "null") return t;
  if (t === "array") {
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items) && depth < 5) {
      const itemType = formatSchemaType(schema.items, depth + 1, budget);
      return itemType.includes(" | ") ? `(${itemType})[]` : `${itemType}[]`;
    }
    return "any[]";
  }
  if (t === "object" || (schema.properties && typeof schema.properties === "object")) {
    if (depth <= 4 && schema.properties && typeof schema.properties === "object") {
      const entries = Object.entries(schema.properties);
      if (entries.length > 0 && entries.length <= 8) {
        const reqSet = new Set(Array.isArray(schema.required) ? schema.required : []);
        const fields = entries.map(([k, v]) => `${fieldName(k)}${reqSet.has(k) ? "" : "?"}: ${formatSchemaType(v, depth + 1, budget)}`);
        return `{ ${fields.join(", ")} }`;
      }
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === "object" && depth < 5) {
      return `Record<string, ${formatSchemaType(schema.additionalProperties, depth + 1, budget)}>`;
    }
    return "object";
  }
  return "any";
}

function formatOmittedFieldsMarker(omittedTotal, omittedRequired = 0) {
  if (omittedTotal <= 0) return "";
  return omittedRequired > 0
    ? `/* +${omittedTotal} more (${omittedRequired} required) */`
    : `/* +${omittedTotal} more */`;
}

function degradeVerboseSignatureItems(items, maxContentChars) {
  let total = 0;
  const candidates = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    total += item.part.length + (i > 0 ? 2 : 0);
    const savings = item.part.length - item.compactPart.length;
    if (savings > 0) {
      candidates.push({ idx: i, savings, isRequired: item.isRequired });
    }
  }
  if (total <= maxContentChars || candidates.length === 0) return total;
  candidates.sort((a, b) => {
    if (b.savings !== a.savings) return b.savings - a.savings;
    if (a.isRequired !== b.isRequired) return a.isRequired ? 1 : -1;
    return a.idx - b.idx;
  });
  for (const cand of candidates) {
    if (total <= maxContentChars) break;
    items[cand.idx].part = items[cand.idx].compactPart;
    total -= cand.savings;
  }
  return total;
}

export function formatCompactParamsSignature(inputSchema, maxProps = 12, { maxChars = 480, priorityKeys = null } = {}) {
  const props = inputSchema?.properties && typeof inputSchema.properties === "object"
    ? Object.entries(inputSchema.properties)
    : [];
  if (props.length === 0) return "";
  const reqSet = new Set(Array.isArray(inputSchema?.required) ? inputSchema.required : []);
  const prioritySet = priorityKeys ? new Set(priorityKeys) : null;
  const requiredProps = [];
  const priorityOptionalProps = [];
  const otherOptionalProps = [];
  for (const entry of props) {
    const [key] = entry;
    if (reqSet.has(key)) requiredProps.push(entry);
    else if (prioritySet?.has(key)) priorityOptionalProps.push(entry);
    else otherOptionalProps.push(entry);
  }
  const priorityProps = [...requiredProps, ...priorityOptionalProps];
  const effectiveMaxProps = Math.max(maxProps, priorityProps.length);
  const budget = Math.max(64, Number(maxChars) || 480);

  const makeItem = ([key, value], isRequired) => {
    const prefix = fieldName(key) + (isRequired ? ": " : "?: ");
    const fullPart = prefix + formatSchemaType(value);
    const compactPart = prefix + "unknown";
    return {
      key,
      isRequired,
      fullPart,
      compactPart,
      part: fullPart.length <= budget ? fullPart : compactPart,
    };
  };

  const priorityItems = priorityProps.map((entry) => makeItem(entry, reqSet.has(entry[0])));
  const optionalCandidates = otherOptionalProps.slice(0, Math.max(0, effectiveMaxProps - priorityProps.length));

  if (props.length <= effectiveMaxProps) {
    const allItems = [
      ...priorityItems.map((item) => ({ ...item, part: item.fullPart })),
      ...optionalCandidates.map((entry) => {
        const item = makeItem(entry, false);
        return { ...item, part: item.fullPart };
      }),
    ];
    let allFullLen = 0;
    let allCompactLen = 0;
    for (let i = 0; i < allItems.length; i++) {
      const sep = i > 0 ? 2 : 0;
      allFullLen += sep + allItems[i].fullPart.length;
      allCompactLen += sep + Math.min(allItems[i].fullPart.length, allItems[i].compactPart.length);
    }
    if (allFullLen <= budget) {
      return allItems.map((item) => item.fullPart).join(", ");
    }
    if (allCompactLen <= budget) {
      degradeVerboseSignatureItems(allItems, budget);
      return allItems.map((item) => item.part).join(", ");
    }
  }

  const optionalMarkerReserve = otherOptionalProps.length > 0
    ? 2 + formatOmittedFieldsMarker(otherOptionalProps.length, 0).length
    : 0;
  const priorityLen = degradeVerboseSignatureItems(priorityItems, Math.max(0, budget - optionalMarkerReserve));

  const parts = [];
  let used = 0;
  let includedRequired = 0;
  const totalRequired = requiredProps.length;

  if (priorityLen + optionalMarkerReserve <= budget) {
    for (const item of priorityItems) {
      parts.push(item.part);
      if (item.isRequired) includedRequired += 1;
    }
    used = priorityLen;
  } else {
    for (const item of priorityItems) {
      const sep = parts.length > 0 ? 2 : 0;
      const remTotalAfter = props.length - (parts.length + 1);
      const remReqAfter = totalRequired - (includedRequired + (item.isRequired ? 1 : 0));
      const markerAfter = formatOmittedFieldsMarker(remTotalAfter, remReqAfter);
      const markerExtra = markerAfter ? 2 + markerAfter.length : 0;
      let candidate = item.part;
      if (used + sep + candidate.length + markerExtra > budget) {
        candidate = item.compactPart;
      }
      if (used + sep + candidate.length + markerExtra > budget) {
        continue;
      }
      parts.push(candidate);
      used += sep + candidate.length;
      if (item.isRequired) includedRequired += 1;
    }
  }

  if (includedRequired === totalRequired) {
    for (const [key, value] of optionalCandidates) {
      if (parts.length >= effectiveMaxProps) break;
      const sep = parts.length > 0 ? 2 : 0;
      const remTotalAfter = props.length - (parts.length + 1);
      const markerAfter = formatOmittedFieldsMarker(remTotalAfter, 0);
      const markerExtra = markerAfter ? 2 + markerAfter.length : 0;
      const prefix = fieldName(key) + "?: ";
      let candidate = prefix + formatSchemaType(value);
      if (used + sep + candidate.length + markerExtra > budget) {
        candidate = prefix + "unknown";
      }
      if (used + sep + candidate.length + markerExtra > budget) {
        break;
      }
      parts.push(candidate);
      used += sep + candidate.length;
    }
  }

  const omittedTotal = props.length - parts.length;
  const omittedRequired = totalRequired - includedRequired;
  if (omittedTotal > 0) {
    parts.push(formatOmittedFieldsMarker(omittedTotal, omittedRequired));
  }
  return parts.join(", ");
}

export function formatCompactOutputType(outputSchema, { maxProps = 10, maxChars = 240 } = {}) {
  if (!outputSchema || typeof outputSchema !== "object" || Array.isArray(outputSchema)) return "";
  const props = outputSchema.properties && typeof outputSchema.properties === "object"
    ? Object.entries(outputSchema.properties)
    : [];
  if (props.length > 0) {
    const reqSet = new Set(Array.isArray(outputSchema.required) ? outputSchema.required : []);
    const requiredProps = props.filter(([k]) => reqSet.has(k));
    const optionalProps = props.filter(([k]) => !reqSet.has(k));
    const totalRequired = requiredProps.length;
    const budget = Math.max(48, Number(maxChars) || 240);
    const contentBudget = budget - 4; // "{  }"

    // Preserve declared order when all properties fit (full or degraded) without truncation.
    if (props.length <= maxProps) {
      const declaredItems = props.map(([key, value]) => {
        const isRequired = reqSet.has(key);
        const prefix = fieldName(key) + (isRequired ? ": " : "?: ");
        const fullPart = prefix + formatSchemaType(value);
        const compactPart = prefix + "unknown";
        return { key, isRequired, fullPart, compactPart, part: fullPart };
      });
      let allFullLen = 0;
      let allCompactLen = 0;
      for (let i = 0; i < declaredItems.length; i++) {
        const sep = i > 0 ? 2 : 0;
        allFullLen += sep + declaredItems[i].fullPart.length;
        allCompactLen += sep + Math.min(declaredItems[i].fullPart.length, declaredItems[i].compactPart.length);
      }
      if (allFullLen <= contentBudget) {
        return `{ ${declaredItems.map((item) => item.fullPart).join(", ")} }`;
      }
      if (allCompactLen <= contentBudget) {
        degradeVerboseSignatureItems(declaredItems, contentBudget);
        return `{ ${declaredItems.map((item) => item.part).join(", ")} }`;
      }
    }

    const renderDeclaredOrder = () => {
      const parts = [];
      let used = 4; // "{  }"
      let includedRequired = 0;
      for (const [key, value] of props.slice(0, maxProps)) {
        const isRequired = reqSet.has(key);
        const sep = parts.length > 0 ? 2 : 0;
        const remTotalAfter = props.length - (parts.length + 1);
        const remReqAfter = totalRequired - (includedRequired + (isRequired ? 1 : 0));
        const markerAfter = formatOmittedFieldsMarker(remTotalAfter, remReqAfter);
        const markerExtra = markerAfter ? 2 + markerAfter.length : 0;
        const prefix = fieldName(key) + (isRequired ? ": " : "?: ");
        let part = prefix + formatSchemaType(value);
        if (used + sep + part.length + markerExtra > budget) part = prefix + "unknown";
        if (used + sep + part.length + markerExtra > budget) break;
        parts.push(part);
        used += sep + part.length;
        if (isRequired) includedRequired += 1;
      }
      return { parts, includedRequired };
    };

    const renderRequiredFirst = () => {
      const effectiveMaxProps = Math.max(maxProps, requiredProps.length);
      const requiredItems = requiredProps.map(([key, value]) => {
        const prefix = fieldName(key) + ": ";
        const fullPart = prefix + formatSchemaType(value);
        const compactPart = prefix + "unknown";
        return {
          key,
          isRequired: true,
          fullPart,
          compactPart,
          part: fullPart.length <= contentBudget ? fullPart : compactPart,
        };
      });
      const optionalCandidates = optionalProps.slice(0, Math.max(0, effectiveMaxProps - requiredProps.length));
      const optMarkerReserve = optionalProps.length > 0
        ? 2 + formatOmittedFieldsMarker(optionalProps.length, 0).length
        : 0;
      const requiredLen = degradeVerboseSignatureItems(requiredItems, Math.max(0, contentBudget - optMarkerReserve));

      const parts = [];
      let used = 4; // "{  }"
      let includedRequired = 0;
      if (requiredLen + optMarkerReserve <= contentBudget) {
        for (const item of requiredItems) {
          parts.push(item.part);
          includedRequired += 1;
        }
        used = 4 + requiredLen;
      } else {
        for (const item of requiredItems) {
          const sep = parts.length > 0 ? 2 : 0;
          const remTotalAfter = props.length - (parts.length + 1);
          const remReqAfter = totalRequired - (includedRequired + 1);
          const markerAfter = formatOmittedFieldsMarker(remTotalAfter, remReqAfter);
          const markerExtra = markerAfter ? 2 + markerAfter.length : 0;
          let candidate = item.part;
          if (used + sep + candidate.length + markerExtra > budget) {
            candidate = item.compactPart;
          }
          if (used + sep + candidate.length + markerExtra > budget) {
            continue;
          }
          parts.push(candidate);
          used += sep + candidate.length;
          includedRequired += 1;
        }
      }

      if (includedRequired === totalRequired) {
        for (const [key, value] of optionalCandidates) {
          if (parts.length >= effectiveMaxProps) break;
          const sep = parts.length > 0 ? 2 : 0;
          const remTotalAfter = props.length - (parts.length + 1);
          const markerAfter = formatOmittedFieldsMarker(remTotalAfter, 0);
          const markerExtra = markerAfter ? 2 + markerAfter.length : 0;
          const prefix = fieldName(key) + "?: ";
          let candidate = prefix + formatSchemaType(value);
          if (used + sep + candidate.length + markerExtra > budget) {
            candidate = prefix + "unknown";
          }
          if (used + sep + candidate.length + markerExtra > budget) {
            break;
          }
          parts.push(candidate);
          used += sep + candidate.length;
        }
      }
      return { parts, includedRequired };
    };

    const rendered = totalRequired > 0 ? renderRequiredFirst() : renderDeclaredOrder();
    const omittedTotal = props.length - rendered.parts.length;
    const omittedRequired = totalRequired - rendered.includedRequired;
    if (rendered.parts.length === 0 && omittedRequired === 0) return "";
    if (omittedTotal > 0) {
      rendered.parts.push(formatOmittedFieldsMarker(omittedTotal, omittedRequired));
    }
    return `{ ${rendered.parts.join(", ")} }`;
  }
  const formatted = formatSchemaType(outputSchema);
  if (!formatted || formatted === "any" || formatted === "unknown" || formatted === "object") return "";
  return formatted.length <= maxChars ? formatted : "";
}

export function tokenizeSearchTerms(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  // Split camelCase boundaries before lowercasing so `listTables` -> `list`, `tables`.
  const normalized = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase();
  const matches = normalized.match(/[a-z0-9]+|[\u4e00-\u9fff]+/g) || [];
  const seen = new Set();
  const tokens = [];
  for (const tok of matches) {
    if (!seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  }
  return tokens;
}

const CODE_MODE_WRITE_TOKENS = new Set([
  "create", "add", "insert", "append", "update", "edit", "modify", "patch", "put", "post",
  "delete", "remove", "del", "drop", "destroy", "purge", "wipe", "clear", "reset", "truncate",
  "send", "reply", "forward", "publish", "deploy", "write", "save", "set",
  "exec", "execute", "run", "eval", "close", "merge", "archive", "unarchive", "restore", "trash",
  "upload", "move", "rename", "copy", "duplicate", "clone",
  "grant", "revoke", "approve", "reject", "cancel", "trigger", "start", "stop", "restart", "kill",
  "install", "uninstall", "push", "commit", "apply", "submit", "invite", "share", "unshare",
  "lock", "unlock", "pin", "unpin", "tag", "untag", "assign", "unassign", "comment", "mark",
]);

export function classifyCodeModeReadOnly(toolName, toolMeta = null) {
  const annotations = toolMeta?.annotations && typeof toolMeta.annotations === "object"
    ? toolMeta.annotations
    : null;
  if (annotations?.destructiveHint === true) {
    return { allowed: false, reason: "destructiveHint" };
  }
  if (annotations?.readOnlyHint === false) {
    return { allowed: false, reason: "readOnlyHint=false" };
  }
  if (annotations?.readOnlyHint === true) {
    return { allowed: true, reason: "readOnlyHint=true" };
  }
  const tokens = tokenizeSearchTerms(toolName);
  for (const token of tokens) {
    if (CODE_MODE_WRITE_TOKENS.has(token)) {
      return { allowed: false, reason: `write-verb:${token}` };
    }
  }
  return { allowed: true, reason: "heuristic-read" };
}

export function stemSearchToken(token) {
  const s = String(token || "").toLowerCase();
  if (s.length < 4 || !/^[a-z]+$/.test(s)) return s;
  if (s.endsWith("ies") && s.length >= 5) return `${s.slice(0, -3)}y`;
  if (/(?:ches|shes|xes|zes|ses)$/.test(s) && s.length >= 5) return s.slice(0, -2);
  if (s.endsWith("s") && !/(?:ss|us|is)$/.test(s)) return s.slice(0, -1);
  if (s.endsWith("ing") && s.length >= 6) return s.slice(0, -3);
  if (s.endsWith("ed") && s.length >= 5) return s.slice(0, -2);
  return s;
}

function scoreToolSearchCandidate(queryTerms, rawQueryLower, { slug, serverName, toolName, description, paramNames }, termWeights = null) {
  const slugLower = slug.toLowerCase();
  const serverNameLower = serverName.toLowerCase();
  const toolLower = toolName.toLowerCase();
  const descLower = description.toLowerCase();
  const paramLower = paramNames.join(" ").toLowerCase();

  const toolTokens = tokenizeSearchTerms(toolName);
  const slugTokens = tokenizeSearchTerms(`${slug} ${serverName}`);
  const paramTokens = tokenizeSearchTerms(paramLower);
  const descTokens = tokenizeSearchTerms(description);
  const toolStems = new Set(toolTokens.map(stemSearchToken));
  const slugStems = new Set(slugTokens.map(stemSearchToken));
  const paramStems = new Set(paramTokens.map(stemSearchToken));
  const descStems = new Set(descTokens.map(stemSearchToken));

  let score = 0;
  if (rawQueryLower) {
    if (toolLower === rawQueryLower) score += 200;
    else if (toolLower.includes(rawQueryLower)) score += 100;
    if (slugLower === rawQueryLower || serverNameLower === rawQueryLower) score += 80;
    else if (slugLower.includes(rawQueryLower) || serverNameLower.includes(rawQueryLower)) score += 45;
    if (descLower.includes(rawQueryLower)) score += 30;
  }

  let matchedTerms = 0;
  for (const term of queryTerms) {
    const stem = stemSearchToken(term);
    let best = 0;
    if (toolTokens.includes(term)) best = Math.max(best, 36);
    else if (toolStems.has(stem)) best = Math.max(best, 31);
    else if (toolTokens.some((t) => t.startsWith(term) || (stem.length >= 3 && t.startsWith(stem)))) best = Math.max(best, 28);
    else if (toolLower.includes(term) || (stem.length >= 3 && toolLower.includes(stem))) best = Math.max(best, 20);

    if (slugTokens.includes(term)) best = Math.max(best, 24);
    else if (slugStems.has(stem)) best = Math.max(best, 21);
    else if (slugLower.includes(term) || serverNameLower.includes(term)) best = Math.max(best, 16);

    if (paramTokens.includes(term)) best = Math.max(best, 15);
    else if (paramStems.has(stem)) best = Math.max(best, 13);
    else if (paramLower.includes(term)) best = Math.max(best, 10);

    if (descLower.includes(term)) best = Math.max(best, 12);
    else if (descStems.has(stem)) best = Math.max(best, 10);

    if (best > 0) {
      matchedTerms++;
      const weight = termWeights?.get(term) ?? 1;
      score += best * weight;
    }
  }

  return { score, matchedTerms };
}

function searchScopedTools(candidates, rawQuery, limit, exactTools = null) {
  if (Array.isArray(exactTools) && exactTools.length > 0) {
    const requested = [...new Set(exactTools.map((x) => String(x || "").trim()).filter(Boolean))];
    if (requested.length > 0) {
      const selected = [];
      const seenIdx = new Set();
      const notFoundTools = [];
      for (const reqName of requested) {
        const needle = reqName.toLowerCase();
        let matchedAny = false;
        for (let i = 0; i < candidates.length; i++) {
          const c = candidates[i];
          const prefixed = `${c.slug}__${c.toolName}`.toLowerCase();
          if (c.toolName.toLowerCase() === needle || prefixed === needle) {
            matchedAny = true;
            if (!seenIdx.has(i)) {
              seenIdx.add(i);
              selected.push(c);
            }
          }
        }
        if (!matchedAny) notFoundTools.push(reqName);
      }
      return {
        totalMatched: selected.length,
        selected: selected.slice(0, limit),
        ...(notFoundTools.length > 0 ? { notFoundTools } : {}),
      };
    }
  }

  const rawQueryLower = String(rawQuery || "").trim().toLowerCase();
  const queryTerms = tokenizeSearchTerms(rawQuery);
  if (!rawQueryLower) {
    return {
      totalMatched: candidates.length,
      selected: candidates.slice(0, limit),
    };
  }
  // If rawQuery had only punctuation (no alphanumeric/CJK terms), fall back to literal substring check.
  if (queryTerms.length === 0) {
    const literal = candidates.filter((c) =>
      c.toolName.toLowerCase().includes(rawQueryLower) ||
      c.description.toLowerCase().includes(rawQueryLower) ||
      c.slug.toLowerCase().includes(rawQueryLower),
    );
    return {
      totalMatched: literal.length,
      selected: literal.slice(0, limit),
    };
  }

  // Gentle IDF weight so domain-specific query tokens outrank ubiquitous verbs like "get"/"list".
  const termWeights = new Map();
  if (queryTerms.length > 1 && candidates.length > 1) {
    for (const term of queryTerms) {
      const stem = stemSearchToken(term);
      let df = 0;
      for (const c of candidates) {
        const hay = `${c.toolName} ${c.slug} ${c.description} ${c.paramNames.join(" ")}`.toLowerCase();
        if (hay.includes(term) || (stem.length >= 3 && hay.includes(stem))) df++;
      }
      const idf = 1 + Math.log((candidates.length + 1) / (df + 1)) * 0.35;
      termWeights.set(term, idf);
    }
  }

  const fullMatches = [];
  const partialMatches = [];
  const minPartialTerms = Math.max(2, Math.ceil(queryTerms.length * 0.6));

  for (let index = 0; index < candidates.length; index++) {
    const c = candidates[index];
    const { score, matchedTerms } = scoreToolSearchCandidate(queryTerms, rawQueryLower, c, termWeights);
    if (matchedTerms === queryTerms.length) {
      fullMatches.push({ c, score, matchedTerms, index });
    } else if (queryTerms.length >= 3 && matchedTerms >= minPartialTerms) {
      partialMatches.push({ c, score, matchedTerms, index });
    }
  }

  const ranked = fullMatches.length > 0 ? fullMatches : partialMatches;
  ranked.sort((a, b) =>
    (b.matchedTerms - a.matchedTerms) ||
    (b.score - a.score) ||
    (a.index - b.index),
  );
  return {
    totalMatched: ranked.length,
    selected: ranked.slice(0, limit).map((item) => item.c),
  };
}
const MAX_HTTP_UPSTREAM_BYTES = 8 * 1024 * 1024;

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

function requestCancelledError() {
  return Object.assign(new Error("Request cancelled; an upstream operation already dispatched may still have taken effect"), {
    name: "AbortError",
  });
}

// Stop waiting for a shared startup/handshake without cancelling other clients.
function waitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(requestCancelledError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(requestCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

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
  constructor({ server, home, getIdleSleepSeconds, onStateChange, onCallCounted }) {
    this.server = server;
    this.home = home;
    this.getIdleSleepSeconds = getIdleSleepSeconds;
    this.onStateChange = onStateChange;
    this.onCallCounted = onCallCounted || null;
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
    this.serverInstructions = null;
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
      entry.cleanup();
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
        entry.cleanup();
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

  #sendRequestRaw(method, params, timeoutMs, signal = null) {
    if (signal?.aborted) return Promise.reject(requestCancelledError());
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const cancel = (err) => {
        if (!this.pending.delete(id)) return;
        cleanup();
        try {
          if (method !== "initialize") {
            this.#sendRaw({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: err.message } });
          }
        } catch { /* Upstream may already be closed. */ }
        reject(err);
      };
      const onAbort = () => cancel(requestCancelledError());
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        cancel(new Error(`Upstream "${this.server.name}" timed out on ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.#sendRaw({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        cleanup();
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async ensureStarted(initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS) {
    if (this.stopPromise) await this.stopPromise;
    if (this.retired) throw new Error("Upstream is no longer hosted");
    if (this.status === "running" && this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return;
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.#doStart(initTimeoutMs).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async #doStart(initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS) {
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
      const effectiveInitTimeout =
        Number.isFinite(Number(initTimeoutMs)) && Number(initTimeoutMs) > 0
          ? Math.max(100, Math.min(DEFAULT_INIT_TIMEOUT_MS, Math.round(Number(initTimeoutMs))))
          : DEFAULT_INIT_TIMEOUT_MS;
      const initResult = await Promise.race([
        this.#sendRequestRaw(
          "initialize",
          {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "mcp-sync-hub-gateway", version: GATEWAY_VERSION },
          },
          effectiveInitTimeout,
        ),
        spawnFailure,
      ]);
      if (this.child !== child) throw new Error("Upstream initialization interrupted");
      this.serverCapabilities = initResult?.capabilities ?? {};
      this.serverInfo = initResult?.serverInfo ?? null;
      this.serverInstructions = typeof initResult?.instructions === "string" && initResult.instructions.trim()
        ? truncateToolDescription(initResult.instructions.trim(), 2000)
        : null;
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

  async request(method, params, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS, countCall = false, signal = null, beforeDispatch = null } = {}) {
    if (signal?.aborted) throw requestCancelledError();
    const generation = this.generation;
    this.#clearIdleTimer();
    this.inFlight++;
    if (countCall) {
      this.callCount++;
      this.onCallCounted?.();
    }
    try {
      await waitWithSignal(this.ensureStarted(initTimeoutMs), signal);
      if (this.generation !== generation) throw new Error("Upstream request interrupted");
      beforeDispatch?.();
      this.lastActivityAt = Date.now();
      const result = await this.#sendRequestRaw(method, params, timeoutMs, signal);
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

function parseJsonRpcResponseText(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    const msgs = [];
    let dataLines = [];
    const flush = () => {
      if (dataLines.length === 0) return;
      const body = dataLines.join("\n").trim();
      dataLines = [];
      if (!body || body === "[DONE]") return;
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === "object") msgs.push(parsed);
      } catch {
        // Ignore non-JSON SSE event data
      }
    };
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) {
        flush();
        continue;
      }
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    flush();
    return msgs;
  }
}

const MAX_CONCURRENT_CODE_RUNNERS = 4;
const MAX_CONCURRENT_PROBES = 3;

async function readStreamableSseUntilId(resp, targetId, maxBytes = MAX_HTTP_UPSTREAM_BYTES) {
  if (!resp.body) return [];
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let buffer = "";
  let dataLines = [];
  const msgs = [];

  const flushEvent = () => {
    if (dataLines.length === 0) return null;
    const raw = dataLines.join("\n").trim();
    dataLines = [];
    if (!raw || raw === "[DONE]") return null;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object") msgs.push(item);
        }
      } else if (parsed && typeof parsed === "object") {
        msgs.push(parsed);
      }
      return msgs.find((m) => m && m.id === targetId) || null;
    } catch {
      return null;
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        const limitErr = new Error(`Upstream HTTP SSE response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
        limitErr.isLimitError = true;
        throw limitErr;
      }
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line) {
          if (flushEvent()) {
            await reader.cancel().catch(() => {});
            return msgs;
          }
          continue;
        }
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().startsWith("data:")) {
      dataLines.push(buffer.trim().slice(5).trimStart());
    }
    flushEvent();
    return msgs;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

async function readBoundedResponseText(resp, maxBytes = MAX_HTTP_UPSTREAM_BYTES) {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        const limitErr = new Error(`Upstream HTTP response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
        limitErr.isLimitError = true;
        throw limitErr;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

const TRANSIENT_SOCKET_ERROR_CODES = new Set([
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "ECONNRESET",
  "EPIPE",
  "ECONNREFUSED",
  "ECONNABORTED",
]);

function formatFetchError(err) {
  if (!(err instanceof Error)) {
    const wrapped = new Error(String(err));
    wrapped.isTransportError = true;
    return wrapped;
  }
  if (
    err.name === "AbortError" ||
    err.code === "ABORT_ERR" ||
    err.code === "REQUEST_CANCELLED" ||
    err.code === "GATEWAY_SCOPE_CHANGED" ||
    err.httpStatus ||
    err.rpcError ||
    err.isLimitError
  ) {
    return err;
  }
  const cause = err.cause;
  if (!cause || typeof cause !== "object") {
    err.isTransportError = true;
    return err;
  }
  const parts = [];
  if (typeof cause.code === "string" && cause.code) parts.push(cause.code);
  if (typeof cause.message === "string" && cause.message && cause.message !== err.message) {
    parts.push(cause.message);
  }
  if (parts.length === 0) {
    err.isTransportError = true;
    return err;
  }
  const detail = parts.join(": ");
  if (err.message.includes(detail)) {
    if (typeof cause.code === "string" && cause.code && !err.causeCode) err.causeCode = cause.code;
    err.isTransportError = true;
    return err;
  }
  const wrapped = new Error(`${err.message} (${detail})`, { cause });
  if (typeof cause.code === "string" && cause.code) wrapped.causeCode = cause.code;
  wrapped.isTransportError = true;
  return wrapped;
}

function isTransientSocketDisconnect(err) {
  if (!err || typeof err !== "object") return false;
  if (
    err.rpcError ||
    err.httpStatus ||
    err.name === "AbortError" ||
    err.code === "ABORT_ERR" ||
    err.code === "REQUEST_CANCELLED" ||
    err.code === "GATEWAY_SCOPE_CHANGED" ||
    err.isLimitError
  ) {
    return false;
  }
  const code = err.causeCode || err.cause?.code || err.code;
  if (typeof code === "string" && TRANSIENT_SOCKET_ERROR_CODES.has(code)) return true;
  if (!err.isTransportError) return false;
  const msg = String(err.cause?.message || err.message || "");
  return /other side closed|socket hang up|ECONNRESET|EPIPE/i.test(msg);
}

const APP_LEVEL_400_EXCLUSION_RE =
  /\b(?:parameter|param|argument|arg|field|property|config(?:uration)?|already\s+exists|duplicate|limit|quota|permission|forbidden)\b/i;
const TRANSPORT_400_EXACT_RE = new RegExp(
  "^(?:" +
    "(?:missing|required|invalid|unknown|expired|unrecognized|terminated|closed|bad|no\\s+valid)" +
    "(?:\\s+or\\s+(?:missing|required|invalid|unknown|expired|unrecognized|terminated|closed|bad))?" +
    "\\s+(?:the\\s+)?[`\"']?mcp-session-id[`\"']?(?:\\s+header)?(?:\\s+provided)?" +
  "|" +
    "(?:the\\s+)?[`\"']?mcp-session-id[`\"']?(?:\\s+header)?\\s+(?:is\\s+|was\\s+|has\\s+)?" +
    "(?:missing|required|invalid|unknown|expired|not\\s+found|unrecognized|terminated|closed|rejected)" +
  "|" +
    "no\\s+valid\\s+session\\s+id\\s+provided" +
  ")$",
  "i",
);
const AMBIGUOUS_400_EXACT_RE = new RegExp(
  "^(?:" +
    "(?:invalid|expired|unknown|unrecognized|missing|no\\s+valid|terminated|closed)" +
    "(?:\\s+or\\s+(?:invalid|expired|unknown|missing|terminated|closed))?" +
    "\\s+(?:mcp\\s+)?session(?:\\s+id)?(?:\\s+provided)?" +
  "|" +
    "(?:mcp\\s+)?session(?:\\s+id)?\\s+(?:is\\s+|was\\s+|has\\s+)?" +
    "(?:not\\s+found|expired|invalid|unknown|missing|required|terminated|closed)" +
  ")$",
  "i",
);

function normalizeHttp400SessionMessage(rawBody) {
  let msg = String(rawBody || "").trim();
  if (!msg) return "";
  if (msg.startsWith("{") && msg.endsWith("}")) {
    try {
      const parsed = JSON.parse(msg);
      const extracted =
        (typeof parsed?.error?.message === "string" && parsed.error.message) ||
        (typeof parsed?.error === "string" && parsed.error) ||
        (typeof parsed?.message === "string" && parsed.message) ||
        "";
      if (extracted) msg = extracted.trim();
    } catch {
      // Keep raw body when not valid JSON
    }
  }
  msg = msg.replace(/\s+/g, " ").trim();
  // Strip standard HTTP/transport error wrapper prefixes only.
  for (let i = 0; i < 3; i++) {
    const stripped = msg.replace(/^(?:(?:upstream\s+)?http\s+400|bad\s+request|error)\s*[:\-]\s*/i, "");
    if (stripped === msg) break;
    msg = stripped.trim();
  }
  return msg.replace(/[.!]+$/, "").trim();
}

function classifyExpiredSessionHttpError(err) {
  if (!err?.httpStatus) return null;
  if (err.httpStatus === 404) return "expired-404";
  if (err.httpStatus !== 400) return null;
  const body = typeof err.httpBody === "string"
    ? err.httpBody
    : String(err.message || "").replace(/^Upstream HTTP \d+(?::\s*)?/i, "");
  if (!body) return null;
  // Always fail closed on application/parameter/config errors before matching transport session patterns.
  if (APP_LEVEL_400_EXCLUSION_RE.test(body)) return null;
  const normalized = normalizeHttp400SessionMessage(body);
  if (!normalized || APP_LEVEL_400_EXCLUSION_RE.test(normalized)) return null;
  if (TRANSPORT_400_EXACT_RE.test(normalized)) {
    return "transport-400";
  }
  if (AMBIGUOUS_400_EXACT_RE.test(normalized)) {
    return "ambiguous-400";
  }
  return null;
}

/**
 * Remote/local Streamable HTTP & legacy SSE upstream proxy worker.
 * Spawns zero child processes and consumes 0 MB of local worker memory.
 */
class HttpUpstreamWorker {
  constructor({ server, home, resolveAuthHeaders, onStateChange, onCallCounted }) {
    this.server = server;
    this.home = home;
    this.resolveAuthHeaders = resolveAuthHeaders || null;
    this.onStateChange = onStateChange;
    this.onCallCounted = onCallCounted || null;
    this.isRemoteProxy = true;
    this.child = null;
    this.status = "ready";
    this.sessionId = null;
    this.initialized = false;
    this.sessionGeneration = 0;
    this.initPromise = null;
    this.nextRpcId = 1;
    this.lastError = null;
    this.callCount = 0;
    this.inFlight = 0;
    this.serverInstructions = null;
    this.transportSig = transportSignature(server.transport);
    // Legacy SSE stream state
    this.sseAbort = null;
    this.sseEndpointUrl = null;
    this.ssePending = new Map();
  }

  updateServer(server) {
    const nextSig = transportSignature(server.transport);
    this.server = server;
    if (nextSig !== this.transportSig) {
      this.transportSig = nextSig;
      this.lastError = null;
      return this.sleep();
    }
    return Promise.resolve();
  }

  resetIdleTimer() {}
  getIdleRemainingSec() {
    return null;
  }

  async #buildHeaders() {
    const tr = this.server?.transport || {};
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (tr.headers && typeof tr.headers === "object") {
      for (const [k, v] of Object.entries(tr.headers)) {
        if (v !== undefined && v !== null) {
          headers[k] = expandVscodeUserHome(String(v), this.home);
        }
      }
    }
    let extra = null;
    if (this.resolveAuthHeaders) {
      try {
        extra = await this.resolveAuthHeaders(this.server);
      } catch (err) {
        if (this.server?.oauthHeaderManaged) {
          for (const existingKey of Object.keys(headers)) {
            if (existingKey.toLowerCase() === "authorization") delete headers[existingKey];
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.lastError = `OAuth token refresh failed: ${msg}`;
          this.status = "error";
          this.onStateChange?.();
          throw new Error(this.lastError);
        }
      }
    }
    if (extra && typeof extra === "object") {
      for (const [k, v] of Object.entries(extra)) {
        if (v === undefined || v === null || !String(v).trim()) continue;
        if (k.toLowerCase() === "authorization") {
          for (const existingKey of Object.keys(headers)) {
            if (existingKey.toLowerCase() === "authorization") delete headers[existingKey];
          }
        }
        headers[k] = String(v);
      }
    }
    const hasAuth = Object.keys(headers).some(
      (k) => k.toLowerCase() === "authorization" && String(headers[k] ?? "").trim(),
    );
    const envVar = typeof tr.bearerTokenEnvVar === "string" ? tr.bearerTokenEnvVar.trim() : "";
    if (!hasAuth && envVar && process.env[envVar]) {
      headers.Authorization = `Bearer ${String(process.env[envVar]).trim()}`;
    }
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    return headers;
  }

  #invalidateSession(expectedGeneration = undefined) {
    if (expectedGeneration !== undefined && expectedGeneration !== this.sessionGeneration) {
      return false;
    }
    this.sessionId = null;
    this.initialized = false;
    this.sessionGeneration += 1;
    return true;
  }

  async #postStreamable(
    url,
    payload,
    timeoutMs,
    externalSignal = null,
    beforeDispatch = null,
    attemptRef = null,
    { requireInitialized = false } = {},
  ) {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const deadline = Date.now() + timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      let headers;
      let activeSessionId;
      let activeGeneration;
      let activeInitialized;
      if (requireInitialized) {
        const MAX_SESSION_ALIGN_ATTEMPTS = 4;
        let aligned = false;
        for (let tries = 0; tries < MAX_SESSION_ALIGN_ATTEMPTS; tries++) {
          if (controller.signal.aborted) throw requestCancelledError();
          const remainingMs = Math.max(1, deadline - Date.now());
          await waitWithSignal(
            this.#ensureStreamableInitialized(url, Math.min(remainingMs, DEFAULT_INIT_TIMEOUT_MS)),
            controller.signal,
          );
          const initGeneration = this.sessionGeneration;
          headers = await waitWithSignal(this.#buildHeaders(), controller.signal);
          if (this.initialized && this.sessionGeneration === initGeneration) {
            activeSessionId = this.sessionId;
            activeGeneration = this.sessionGeneration;
            activeInitialized = this.initialized;
            aligned = true;
            break;
          }
        }
        if (!aligned) {
          throw new Error(`Upstream "${this.server.name}" session changed repeatedly before dispatch`);
        }
      } else {
        headers = await waitWithSignal(this.#buildHeaders(), controller.signal);
        activeSessionId = this.sessionId;
        activeGeneration = this.sessionGeneration;
        activeInitialized = this.initialized;
      }

      // Synchronously align the dispatched mcp-session-id header with the captured session generation.
      if (payload.method !== "initialize") {
        if (activeSessionId) headers["mcp-session-id"] = activeSessionId;
        else delete headers["mcp-session-id"];
      }
      beforeDispatch?.();
      if (attemptRef) {
        attemptRef.generation = activeGeneration;
        attemptRef.sessionId = activeSessionId;
        attemptRef.initialized = activeInitialized;
        attemptRef.dispatched = true;
      }
      let resp;
      try {
        resp = await fetch(url, {
          redirect: "error",
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (err) {
        throw formatFetchError(err);
      }
      const nextSession = resp.headers.get("mcp-session-id") || null;
      if (!resp.ok) {
        const text = await readBoundedResponseText(resp).catch(() => "");
        const err = new Error(`Upstream HTTP ${resp.status}${text ? `: ${text.slice(0, 240)}` : ""}`);
        err.httpStatus = resp.status;
        err.httpBody = text.slice(0, 512);
        throw err;
      }
      const ct = String(resp.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/event-stream") && payload.id !== undefined) {
        let msgs;
        try {
          msgs = await readStreamableSseUntilId(resp, payload.id);
        } catch (err) {
          throw formatFetchError(err);
        }
        return { resp, msgs, nextSession };
      }
      let text;
      try {
        text = await readBoundedResponseText(resp);
      } catch (err) {
        throw formatFetchError(err);
      }
      const msgs = parseJsonRpcResponseText(text);
      return { resp, msgs, nextSession };
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  async #ensureStreamableInitialized(url, timeoutMs) {
    if (this.initPromise) return this.initPromise;
    if (this.initialized) return;
    const startGen = this.sessionGeneration;
    this.initPromise = (async () => {
      const id = this.nextRpcId++;
      const { msgs, nextSession } = await this.#postStreamable(
        url,
        {
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "mcp-sync-hub-gateway", version: GATEWAY_VERSION },
          },
        },
        timeoutMs,
      );
      const reply = msgs.find((m) => m?.id === id);
      if (!reply?.result && !reply?.error) throw new Error("Missing upstream initialize response");
      if (reply?.error) {
        throw Object.assign(new Error(reply.error.message || "Upstream initialize error"), { rpcError: reply.error });
      }
      if (this.sessionGeneration !== startGen) {
        throw new Error(`Upstream "${this.server.name}" session reset during initialization`);
      }
      this.serverInstructions = typeof reply?.result?.instructions === "string" && reply.result.instructions.trim()
        ? truncateToolDescription(reply.result.instructions.trim(), 2000)
        : null;
      if (nextSession) this.sessionId = nextSession;
      this.initialized = true;
      this.sessionGeneration += 1;
      // Fire notifications/initialized best-effort
      await this.#postStreamable(
        url,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        Math.min(5000, timeoutMs),
      ).catch(() => {});
    })().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  async #connectLegacySse(url, timeoutMs) {
    if (this.sseEndpointUrl && this.sseAbort && !this.sseAbort.signal.aborted) {
      return this.sseEndpointUrl;
    }
    this.#closeSse();
    const ac = new AbortController();
    this.sseAbort = ac;
    const headers = await this.#buildHeaders();
    delete headers["Content-Type"];
    headers.Accept = "text/event-stream";

    let resp;
    const connectTimer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      resp = await fetch(url, { method: "GET", redirect: "error", headers, signal: ac.signal });
    } finally {
      clearTimeout(connectTimer);
    }
    if (!resp.ok || !resp.body) {
      ac.abort();
      throw new Error(`Upstream SSE ${resp.status}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";
    let dataLines = [];

    return new Promise((resolve, reject) => {
      let resolved = false;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.#closeSse();
          reject(new Error(`Upstream SSE endpoint discovery timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();

      const flushEvent = () => {
        if (dataLines.length === 0) {
          eventName = "message";
          return;
        }
        const data = dataLines.join("\n").trim();
        const ev = eventName || "message";
        dataLines = [];
        eventName = "message";
        if (ev === "endpoint" && data) {
          try {
            if (resolved || this.sseAbort !== ac) return;
            const endpoint = new URL(data, url);
            if (endpoint.origin !== new URL(url).origin) {
              ac.abort();
              throw new Error("Cross-origin SSE endpoint rejected");
            }
            this.sseEndpointUrl = endpoint.href;
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              resolve(this.sseEndpointUrl);
            }
          } catch (err) {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              reject(err);
            }
          }
          return;
        }
        if (data && data !== "[DONE]") {
          try {
            const msg = JSON.parse(data);
            const list = Array.isArray(msg) ? msg : [msg];
            for (const item of list) {
              if (item && item.id !== undefined && this.ssePending.has(item.id)) {
                const entry = this.ssePending.get(item.id);
                this.ssePending.delete(item.id);
                clearTimeout(entry.timer);
                if (item.error) {
                  entry.reject(Object.assign(new Error(item.error.message || "Upstream SSE error"), { rpcError: item.error }));
                } else {
                  entry.resolve(item.result);
                }
              }
            }
          } catch {
            // Ignore non-JSON SSE keepalives
          }
        }
      };

      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            while (true) {
              const nl = buffer.indexOf("\n");
              if (nl === -1) break;
              const line = buffer.slice(0, nl).replace(/\r$/, "");
              buffer = buffer.slice(nl + 1);
              if (!line) {
                flushEvent();
                continue;
              }
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
          }
        } catch {
          // Stream aborted or closed
        } finally {
          reader.releaseLock();
          if (this.sseAbort === ac) {
            this.initialized = false;
            this.sseEndpointUrl = null;
            this.sseAbort = null;
            for (const entry of this.ssePending.values()) {
              clearTimeout(entry.timer);
              entry.reject(new Error(`Upstream SSE "${this.server.name}" disconnected`));
            }
            this.ssePending.clear();
          }
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            reject(new Error(`Upstream SSE "${this.server.name}" closed before sending endpoint`));
          }
        }
      })();
    });
  }

  async #requestViaLegacySse(baseUrl, method, params, timeoutMs, signal = null, beforeDispatch = null) {
    const endpoint = await waitWithSignal(this.sseConnecting ??= this.#connectLegacySse(baseUrl, Math.min(timeoutMs, DEFAULT_INIT_TIMEOUT_MS))
      .finally(() => { this.sseConnecting = null; }), signal);
    const sendSseRpc = async (rpcMethod, rpcParams, rpcTimeout, rpcSignal = null, authorize = null) => {
      if (rpcSignal?.aborted) throw requestCancelledError();
      const id = this.nextRpcId++;
      const requestSignal = rpcSignal ? AbortSignal.any([rpcSignal, AbortSignal.timeout(rpcTimeout)]) : AbortSignal.timeout(rpcTimeout);
      let rejectReply;
      const onAbort = () => {
        const entry = this.ssePending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.ssePending.delete(id);
        rejectReply(requestCancelledError());
      };
      const waitReply = new Promise((resolve, reject) => {
        rejectReply = reject;
        const timer = setTimeout(() => {
          this.ssePending.delete(id);
          reject(new Error(`Upstream SSE "${this.server.name}" timed out on ${rpcMethod}`));
        }, rpcTimeout);
        timer.unref?.();
        this.ssePending.set(id, { resolve, reject, timer });
      });
      requestSignal.addEventListener("abort", onAbort, { once: true });
      // A disconnect can reject the reply before POST headers arrive.
      waitReply.catch(() => {});
      try {
        const headers = await waitWithSignal(this.#buildHeaders(), requestSignal);
        authorize?.();
        let postResp;
        try {
          postResp = await fetch(endpoint, {
            method: "POST",
            redirect: "error",
            signal: requestSignal,
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id, method: rpcMethod, ...(rpcParams !== undefined ? { params: rpcParams } : {}) }),
          });
        } catch (err) {
          throw formatFetchError(err);
        }
        if (!postResp.ok) {
          await postResp.body?.cancel();
          throw new Error(`Upstream SSE POST HTTP ${postResp.status}`);
        }
        // Some servers reply inline on POST rather than over SSE stream
        const postText = await readBoundedResponseText(postResp).catch(() => "");
        if (postText.trim()) {
          const inline = parseJsonRpcResponseText(postText).find((m) => m && m.id === id);
          if (inline) {
            const entry = this.ssePending.get(id);
            if (entry) {
              clearTimeout(entry.timer);
              this.ssePending.delete(id);
            }
            if (inline.error) {
              throw Object.assign(new Error(inline.error.message || "Upstream SSE error"), { rpcError: inline.error });
            }
            return inline.result;
          }
        }
        return await waitReply;
      } finally {
        requestSignal.removeEventListener("abort", onAbort);
        clearTimeout(this.ssePending.get(id)?.timer);
        this.ssePending.delete(id);
      }
    };

    if (!this.initialized) {
      await waitWithSignal(this.initPromise ??= (async () => {
        const initRes = await sendSseRpc(
          "initialize",
          {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "mcp-sync-hub-gateway", version: GATEWAY_VERSION },
          },
          Math.min(timeoutMs, DEFAULT_INIT_TIMEOUT_MS),
        );
        this.serverInstructions = typeof initRes?.instructions === "string" && initRes.instructions.trim()
          ? truncateToolDescription(initRes.instructions.trim(), 2000)
          : null;
        const headers = await this.#buildHeaders();
        await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        }).then(resp => resp.body?.cancel()).catch(() => {});
        if (!this.sseEndpointUrl) throw new Error("SSE disconnected during initialization");
        this.initialized = true;
      })().finally(() => { this.initPromise = null; }), signal);
    }
    return sendSseRpc(method, params, timeoutMs, signal, beforeDispatch);
  }

  #closeSse() {
    const ac = this.sseAbort;
    this.sseAbort = null;
    this.sseEndpointUrl = null;
    if (ac) {
      try { ac.abort(); } catch { /* ignore */ }
    }
    for (const entry of this.ssePending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Upstream "${this.server.name}" session reset`));
    }
    this.ssePending.clear();
  }

  async request(
    method,
    params,
    { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, countCall = false, signal = null, beforeDispatch = null, retryOnTransientDisconnect = false } = {},
  ) {
    const url = expandVscodeUserHome(String(this.server?.transport?.url || "").trim(), this.home);
    if (!url) throw new Error(`Upstream "${this.server?.name || "unknown"}" is missing URL`);
    if (signal?.aborted) throw requestCancelledError();
    this.inFlight++;
    if (countCall) {
      this.callCount++;
      this.onCallCounted?.();
    }
    try {
      let result;
      if (this.server.transport.type === "sse") {
        result = await this.#requestViaLegacySse(url, method, params, timeoutMs, signal, beforeDispatch);
      } else {
        const executeStreamable = async (attemptRef = null) => {
          const id = this.nextRpcId++;
          const { msgs } = await this.#postStreamable(
            url,
            { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) },
            timeoutMs,
            signal,
            beforeDispatch,
            attemptRef,
            { requireInitialized: true },
          );
          const reply = msgs.find((m) => m?.id === id);
          if (!reply) throw new Error(`Upstream "${this.server.name}" returned empty JSON-RPC response`);
          if (reply.error) {
            throw Object.assign(new Error(reply.error.message || "Upstream MCP error"), { rpcError: reply.error });
          }
          return reply.result;
        };
        const canRetryDisconnect = Boolean(
          retryOnTransientDisconnect ||
          method === "tools/list" ||
          method === "ping" ||
          method === "prompts/list" ||
          method === "resources/list",
        );
        const attempt = { generation: null, sessionId: null, initialized: false, dispatched: false };
        try {
          result = await executeStreamable(attempt);
        } catch (err) {
          const sessionErrKind = attempt.dispatched && attempt.sessionId
            ? classifyExpiredSessionHttpError(err)
            : null;
          if (sessionErrKind === "expired-404" || sessionErrKind === "transport-400") {
            // Recover transparently once on MCP transport session expiration/rejection;
            // generation check avoids invalidating a newer session established concurrently.
            this.#invalidateSession(attempt.generation);
            if (!signal?.aborted) {
              result = await executeStreamable();
            } else {
              throw err;
            }
          } else if (sessionErrKind === "ambiguous-400") {
            // Never auto-replay mutating tools on ambiguous HTTP 400 responses.
            if (canRetryDisconnect && !signal?.aborted) {
              this.#invalidateSession(attempt.generation);
              result = await executeStreamable();
            } else {
              throw err;
            }
          } else if (attempt.dispatched && attempt.initialized && isTransientSocketDisconnect(err)) {
            // Reset stale session/keep-alive state only if this request's session generation is still active;
            // only auto-retry explicitly non-mutating requests so writes are never double-dispatched.
            this.#invalidateSession(attempt.generation);
            if (canRetryDisconnect && !signal?.aborted) {
              result = await executeStreamable();
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      }
      this.status = "ready";
      this.lastError = null;
      return result;
    } catch (err) {
      if (signal?.aborted || err?.code === "GATEWAY_SCOPE_CHANGED") throw err;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.status = "error";
      this.onStateChange?.();
      throw err;
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }

  sleep() {
    this.#invalidateSession();
    this.status = "ready";
    this.#closeSse();
    this.onStateChange?.();
    return Promise.resolve();
  }
}

export class LocalMcpGateway {
  constructor({
    home = os.homedir(),
    loadCatalog,
    saveCatalog,
    loadStats = null,
    saveStats = null,
    statsFlushDelayMs = 5000,
    statsNow = () => new Date(),
    resolveAuthHeaders,
    overflowDir = "",
    onReloadRequest,
    onChange,
    runtimeKind = "builtin",
    catalogTtlMs = DEFAULT_CATALOG_TTL_MS,
    catalogErrorRefreshCooldownMs = DEFAULT_CATALOG_ERROR_COOLDOWN_MS,
    perServerDescBudgetChars = DEFAULT_PER_SERVER_DESC_BUDGET_CHARS,
  } = {}) {
    this.home = home;
    this.loadCatalog = loadCatalog || (async () => ({}));
    this.saveCatalog = saveCatalog || (async () => {});
    this.loadStats = typeof loadStats === "function" ? loadStats : null;
    this.saveStats = typeof saveStats === "function" ? saveStats : null;
    this.statsFlushDelayMs =
      Number.isFinite(statsFlushDelayMs) && statsFlushDelayMs >= 0 ? Math.round(statsFlushDelayMs) : 5000;
    this.statsNow = typeof statsNow === "function" ? statsNow : () => new Date();
    this.resolveAuthHeaders = resolveAuthHeaders || null;
    this.overflowDir = typeof overflowDir === "string" ? overflowDir.trim() : "";
    this.onReloadRequest = onReloadRequest || null;
    this.onChange = onChange;
    this.runtimeKind = runtimeKind;
    this.catalogTtlMs = Number.isFinite(catalogTtlMs) && catalogTtlMs > 0 ? catalogTtlMs : DEFAULT_CATALOG_TTL_MS;
    this.perServerDescBudgetChars = normalizePerServerDescBudgetChars(perServerDescBudgetChars);
    this.catalogErrorRefreshCooldownMs =
      Number.isFinite(catalogErrorRefreshCooldownMs) && catalogErrorRefreshCooldownMs >= 0
        ? catalogErrorRefreshCooldownMs
        : DEFAULT_CATALOG_ERROR_COOLDOWN_MS;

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
      unifiedLazyLoad: false,
      perServerCodeMode: false,
      codeModeCoexist: false,
      codeModeEndpointName: "mcp-code",
      codeModeTimeoutSec: 30,
      codeModeReadOnly: false,
      outputMaxChars: 0,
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
    this.catalogErrorRefreshAt = new Map();
    this.sessions = new Map();
    this.revokedSessions = new Set();
    this.sseStreams = new Set();
    this.activeCodeRunners = new Set();
    this.codeRunControllers = new Set();
    this.codeRequests = new Map();
    this.lastCodeExecution = null;
    this.warmRunner = null;
    this.warmRunnerIdleTimer = null;
    this.warmRunnerIdleMs = null;
    this.codeSavedCharsTotal = 0;
    this.upstreamCharsTotal = 0;
    this.savedCharsTotal = 0;
    this.compressedCallCount = 0;
    this.codeExecutionsCount = 0;
    this.stats = createEmptyGatewayStats();
    this.statsLoaded = !this.loadStats;
    this.statsLoad = null;
    this.statsDirty = false;
    this.statsFlushTimer = null;
    this.statsWrites = Promise.resolve();
    this.pendingStatsDelta = createEmptyStatsBucket();
    this.reconcileChain = Promise.resolve();
    this.disposed = false;
  }

  #syncStatMirrorFields() {
    const totals = this.stats?.totals || createEmptyStatsBucket();
    this.codeSavedCharsTotal = totals.codeSavedChars;
    this.upstreamCharsTotal = totals.upstreamChars;
    this.savedCharsTotal = totals.savedChars;
    this.compressedCallCount = totals.compressedCallCount;
    this.codeExecutionsCount = totals.codeExecutionsCount;
  }

  async ensureStatsLoaded() {
    if (this.statsLoaded) return;
    if (!this.loadStats) {
      this.statsLoaded = true;
      return;
    }
    this.statsLoad ??= (async () => {
      const loaded = await Promise.resolve().then(() => this.loadStats()).catch(() => null);
      const now = this.statsNow();
      const nextStats = normalizeGatewayStats(loaded, now);
      const hasPending = !isStatsBucketEmpty(this.pendingStatsDelta);
      if (hasPending) {
        recordGatewayStats(nextStats, this.pendingStatsDelta, now);
        this.pendingStatsDelta = createEmptyStatsBucket();
      }
      this.stats = nextStats;
      this.#syncStatMirrorFields();
      this.statsLoaded = true;
      if (hasPending && this.saveStats) {
        this.statsDirty = true;
        this.#scheduleStatsFlush();
      }
    })();
    await this.statsLoad;
  }

  #scheduleStatsFlush() {
    if (!this.saveStats || this.disposed) return;
    if (this.statsFlushTimer) return;
    if (this.statsFlushDelayMs <= 0) {
      void this.flushStats();
      return;
    }
    this.statsFlushTimer = setTimeout(() => {
      this.statsFlushTimer = null;
      void this.flushStats();
    }, this.statsFlushDelayMs);
    this.statsFlushTimer.unref?.();
  }

  #recordStats(delta) {
    const now = this.statsNow();
    if (!recordGatewayStats(this.stats, delta, now)) return;
    if (!this.statsLoaded && this.loadStats) {
      addStatsBucket(this.pendingStatsDelta, delta);
    }
    this.#syncStatMirrorFields();
    if (this.saveStats) {
      this.statsDirty = true;
      this.#scheduleStatsFlush();
    }
  }

  async flushStats() {
    if (this.statsFlushTimer) {
      clearTimeout(this.statsFlushTimer);
      this.statsFlushTimer = null;
    }
    if (!this.saveStats) {
      await this.statsWrites;
      return;
    }
    if (!this.statsLoaded && this.loadStats) {
      await this.ensureStatsLoaded();
    }
    while (this.statsDirty) {
      const snapshot = structuredClone(this.stats);
      this.statsDirty = false;
      this.statsWrites = this.statsWrites.then(() => this.saveStats(snapshot)).catch(() => {});
      await this.statsWrites;
    }
    await this.statsWrites;
  }

  async resetStats({ persist = true } = {}) {
    if (this.statsFlushTimer) {
      clearTimeout(this.statsFlushTimer);
      this.statsFlushTimer = null;
    }
    if (this.statsLoad) {
      await this.statsLoad.catch(() => {});
    }
    await this.statsWrites;
    this.stats = createEmptyGatewayStats();
    this.pendingStatsDelta = createEmptyStatsBucket();
    this.statsDirty = false;
    this.statsLoaded = persist || !this.loadStats;
    this.statsLoad = null;
    this.#syncStatMirrorFields();
    for (const [id, worker] of this.workers.entries()) {
      if (!this.probeInFlight.has(id)) {
        worker.callCount = 0;
      }
    }
    if (persist && this.saveStats) {
      const snapshot = structuredClone(this.stats);
      this.statsWrites = this.statsWrites.then(() => this.saveStats(snapshot)).catch(() => {});
      await this.statsWrites;
    }
    this.onChange?.();
    return summarizeGatewayStats(this.stats, this.statsNow());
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

  async removeCatalogEntry(serverId) {
    await this.catalogWrites;
    delete this.catalog[serverId];
    this.catalogErrorRefreshAt.delete(serverId);
    const disk = await this.loadCatalog();
    if (disk && Object.hasOwn(disk, serverId)) {
      delete disk[serverId];
      await this.saveCatalog(disk);
    }
  }

  async #persistCatalog() {
    const snapshot = { ...this.catalog };
    this.catalogWrites = this.catalogWrites.then(() => this.saveCatalog(snapshot)).catch(() => {});
    await this.catalogWrites;
  }

  getGatewayUrl(slug = null, targetId = null) {
    const port = this.boundPort || this.config.port || 18766;
    if (slug) {
      const qs = slug === "code" && targetId ? `?target=${encodeURIComponent(targetId)}` : "";
      return `http://127.0.0.1:${port}/mcp/${encodeURIComponent(slug)}${qs}`;
    }
    const qs = targetId ? `?target=${encodeURIComponent(targetId)}` : "";
    return `http://127.0.0.1:${port}/mcp${qs}`;
  }

  isSharedCodeEndpointEnabled() {
    return (
      this.config.routingMode === "code" ||
      (Boolean(this.config.codeModeCoexist) && !Boolean(this.config.perServerCodeMode))
    );
  }

  isPerServerCodeModeActive(server = null) {
    if (this.config.routingMode !== "per-server") return false;
    const overrides = this.config.perServerCodeOverrides;
    if (server) {
      const serverId = typeof server === "string" ? server : server.id;
      const override = serverId && overrides && typeof overrides === "object" ? overrides[serverId] : null;
      if (override === "direct") return false;
      if (override === "code") return !Boolean(this.config.codeModeCoexist);
      return Boolean(this.config.perServerCodeMode);
    }
    if (Boolean(this.config.perServerCodeMode)) return true;
    if (Boolean(this.config.codeModeCoexist)) return false;
    if (overrides && typeof overrides === "object") {
      return this.hostedServers.some((s) => overrides[s.id] === "code");
    }
    return false;
  }

  isCodeModeEnabled() {
    return this.isSharedCodeEndpointEnabled() || this.isPerServerCodeModeActive();
  }

  isCodeModeActiveForEndpoint(slug) {
    if (slug === "code") return this.isSharedCodeEndpointEnabled();
    if (slug) {
      const srv = this.serverBySlug.get(slug);
      return Boolean(srv && this.isPerServerCodeModeActive(srv));
    }
    return false;
  }

  #rebuildRoutingTables(servers, hostedServerIds) {
    const hostedSet = new Set(hostedServerIds || []);
    const hosted = (servers || []).filter(
      (s) => s && s.enabled && hostedSet.has(s.id) && isGatewayHostableServer(s, this.config),
    );
    this.hostedServers = hosted;

    const nextSlugById = new Map();
    const nextServerBySlug = new Map();
    const allSlugs = gatewaySlugsById(servers, this.config);
    const cleanups = [];

    for (const s of hosted) {
      const slug = allSlugs.get(s.id);
      if (!slug) continue;
      nextSlugById.set(s.id, slug);
      nextServerBySlug.set(slug, s);

      const isStdio = s.transport?.type === "stdio";
      const existing = this.workers.get(s.id);
      if (existing && Boolean(existing.isRemoteProxy) === !isStdio) {
        cleanups.push(existing.updateServer(s));
      } else {
        if (existing) cleanups.push(existing.sleep({ retire: true }));
        this.workers.set(
          s.id,
          isStdio
            ? new StdioUpstreamWorker({
                server: s,
                home: this.home,
                getIdleSleepSeconds: () => this.config.idleSleepSeconds,
                onStateChange: () => this.onChange?.(),
                onCallCounted: () => this.#recordStats({ callCount: 1 }),
              })
            : new HttpUpstreamWorker({
                server: s,
                home: this.home,
                resolveAuthHeaders: this.resolveAuthHeaders,
                onStateChange: () => this.onChange?.(),
                onCallCounted: () => this.#recordStats({ callCount: 1 }),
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
    const prevSharedCodeEndpoint = this.isSharedCodeEndpointEnabled();
    const prevPerServerCodeMode = this.isPerServerCodeModeActive();
    const prevPerServerOverrides = this.config.perServerCodeOverrides || null;
    const prevCodeModeReadOnly = Boolean(this.config.codeModeReadOnly);
    const prevCodeModeTimeoutSec = this.config.codeModeTimeoutSec;
    const prevUnifiedLazy = Boolean(this.config.unifiedLazyLoad);
    const prevOverflowReader = this.#isOverflowReaderEnabled();
    const nextConfig = { ...this.config, ...(gatewayConfig || {}) };
    if (gatewayConfig && !Object.hasOwn(gatewayConfig, "perServerCodeOverrides")) {
      delete nextConfig.perServerCodeOverrides;
    }
    const shouldListen = Boolean(featureEnabled && nextConfig.enabled);
    // Bind the replacement before retiring a healthy listener. A busy new port
    // must not take the existing gateway (or its routes/token) offline.
    if (this.listening && shouldListen && nextConfig.token && prevPort !== nextConfig.port) {
      const previousError = this.listenError;
      if (!(await this.#startListening(nextConfig.port))) {
        const error = new Error(this.listenError || "Gateway port change failed");
        this.listenError = previousError;
        throw error;
      }
    }
    // An idle-only update should reschedule the existing unused runner.
    const idleOnly = shouldListen && nextConfig.token && prevIdle !== nextConfig.idleSleepSeconds &&
      isDeepStrictEqual({ ...nextConfig, idleSleepSeconds: prevIdle }, this.config);
    const retiringRunner = idleOnly ? null : this.#dropWarmRunner();
    this.config = nextConfig;

    const tokenChanged = prevToken !== this.config.token;
    const sharedCodeChanged = prevSharedCodeEndpoint !== this.isSharedCodeEndpointEnabled();
    const overridesChanged = !isDeepStrictEqual(prevPerServerOverrides || {}, this.config.perServerCodeOverrides || {});
    const toolSurfaceChanged =
      prevPerServerCodeMode !== this.isPerServerCodeModeActive() ||
      overridesChanged ||
      prevCodeModeReadOnly !== Boolean(this.config.codeModeReadOnly) ||
      prevCodeModeTimeoutSec !== this.config.codeModeTimeoutSec ||
      prevUnifiedLazy !== Boolean(this.config.unifiedLazyLoad) ||
      prevOverflowReader !== this.#isOverflowReaderEnabled();

    if (tokenChanged) {
      this.#clearSessions({ clearRevoked: true });
    } else if (sharedCodeChanged) {
      this.#clearSessions();
    } else if (toolSurfaceChanged) {
      if (
        prevPerServerCodeMode !== this.isPerServerCodeModeActive() ||
        overridesChanged ||
        (!prevCodeModeReadOnly && Boolean(this.config.codeModeReadOnly))
      ) {
        for (const controller of [...this.codeRunControllers]) controller.abort();
      }
      this.#notifyToolsListChanged();
    }
    // A separate daemon can keep its catalog loaded across Hub deletions.
    // Drop removed IDs before any later probe persists another snapshot.
    const liveIds = new Set((servers ?? []).map((s) => s.id));
    for (const id of Object.keys(this.catalog)) {
      if (!liveIds.has(id)) delete this.catalog[id];
    }
    await this.#rebuildRoutingTables(servers, this.config.hostedServerIds);

    await retiringRunner;
    if (!shouldListen || !this.config.token) {
      await this.stopListening();
      await this.sleepAll();
      await this.catalogWrites;
      await this.flushStats();
      this.catalogLoaded = false;
      this.catalogLoad = null;
      if (this.loadStats) {
        this.statsLoaded = false;
        this.statsLoad = null;
      }
      this.listenError = shouldListen ? "Gateway access token is missing" : null;
      return;
    }
    await this.ensureCatalogLoaded();
    await this.ensureStatsLoaded();
    if (this.disposed) return;

    if (!this.listening) {
      await this.#startListening(this.config.port);
      if (!this.listening) await this.sleepAll();
    }
    if (prevIdle !== this.config.idleSleepSeconds) {
      for (const worker of this.workers.values()) worker.resetIdleTimer();
      this.#resetWarmRunnerIdleTimer();
    }
  }

  async #startListening(port) {
    const previousServer = this.server;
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
      if (previousServer && previousServer !== srv) {
        this.#clearSessions();
        await new Promise((resolve) => {
          previousServer.close(resolve);
          previousServer.closeAllConnections?.();
        });
      }
      this.onChange?.();
      return true;
    } catch (err) {
      if (!previousServer) {
        this.listening = false;
        this.boundPort = null;
      }
      this.listenError = err instanceof Error ? err.message : String(err);
      try { srv.close(); } catch { /* ignore */ }
      this.onChange?.();
      return false;
    }
  }

  #clearSessions({ clearRevoked = false } = {}) {
    for (const controller of this.codeRunControllers) controller.abort();
    for (const res of [...this.sseStreams]) {
      try { res.end(); } catch { /* ignore */ }
    }
    this.sseStreams.clear();
    this.sessions.clear();
    if (clearRevoked) this.revokedSessions.clear();
  }

  #signSessionPayload(encodedPayload, token) {
    return createHmac("sha256", String(token))
      .update(`${SESSION_ID_PREFIX}${encodedPayload}`)
      .digest("base64url")
      .slice(0, 24);
  }

  #createSessionId(slug, targetId) {
    const token = this.config.token;
    if (!token) return randomUUID();
    const encodedPayload = Buffer.from(
      JSON.stringify({
        n: randomBytes(12).toString("base64url"),
        s: slug ?? null,
        t: targetId ?? null,
      }),
      "utf8",
    ).toString("base64url");
    const sig = this.#signSessionPayload(encodedPayload, token);
    return `${SESSION_ID_PREFIX}${encodedPayload}.${sig}`;
  }

  #rememberSession(sessionId, slug, targetId) {
    // Bound session metadata even when clients do not send DELETE.
    if (this.sessions.size >= MAX_ACTIVE_SESSIONS && !this.sessions.has(sessionId)) {
      this.sessions.delete(this.sessions.keys().next().value);
    }
    const record = { slug: slug ?? null, targetId: targetId ?? null, token: this.config.token };
    this.sessions.set(sessionId, record);
    return record;
  }

  #revokeSession(sessionId) {
    this.sessions.delete(sessionId);
    if (this.revokedSessions.size >= MAX_REVOKED_SESSIONS && !this.revokedSessions.has(sessionId)) {
      this.revokedSessions.delete(this.revokedSessions.keys().next().value);
    }
    this.revokedSessions.add(sessionId);
  }

  #verifySignedSessionId(sessionId, slug, targetId) {
    const token = this.config.token;
    if (!token || typeof sessionId !== "string" || !sessionId.startsWith(SESSION_ID_PREFIX)) return false;
    const body = sessionId.slice(SESSION_ID_PREFIX.length);
    const dot = body.indexOf(".");
    if (dot <= 0 || dot !== body.lastIndexOf(".") || dot > 2048) return false;
    const encodedPayload = body.slice(0, dot);
    const providedSig = body.slice(dot + 1);
    const expectedSig = this.#signSessionPayload(encodedPayload, token);
    const providedBuf = Buffer.from(providedSig, "utf8");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      return false;
    }
    try {
      const parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
      return Boolean(
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.n === "string" &&
        parsed.n.length > 0 &&
        parsed.s === (slug ?? null) &&
        parsed.t === (targetId ?? null),
      );
    } catch {
      return false;
    }
  }

  #resolveOrRestoreSession(sessionId, slug, targetId) {
    if (!sessionId || this.revokedSessions.has(sessionId)) return null;
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (
        existing.slug === (slug ?? null) &&
        existing.targetId === (targetId ?? null) &&
        existing.token === this.config.token
      ) {
        return existing;
      }
      return null;
    }
    if (!this.#verifySignedSessionId(sessionId, slug, targetId)) return null;
    return this.#rememberSession(sessionId, slug, targetId);
  }

  async stopListening() {
    this.#clearSessions();
    const srv = this.server;
    this.server = null;
    this.listening = false;
    this.boundPort = null;
    await this.#dropWarmRunner();
    await this.flushStats();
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
    await Promise.all([
      ...[...this.workers.values()].map((w) => w.sleep().catch(() => {})),
      this.#dropWarmRunner().catch(() => {}),
    ]);
  }

  async probeUpstreamTools(serverId, { force = false, sleepAfterProbe = false, timeoutMs = null, deferSleep = false } = {}) {
    const rawTimeout = Number(timeoutMs);
    const hasExplicitTimeout = timeoutMs !== null && timeoutMs !== undefined && Number.isFinite(rawTimeout) && rawTimeout > 0;
    const probeBudgetMs = hasExplicitTimeout
      ? Math.max(100, Math.min(25_000, Math.round(rawTimeout)))
      : 25_000;
    const deadline = Date.now() + probeBudgetMs;
    const timeoutController = hasExplicitTimeout ? new AbortController() : null;
    const timeoutSignal = timeoutController?.signal ?? null;
    const timeoutTimer = timeoutController
      ? setTimeout(() => {
        timeoutController.abort(new Error(`Upstream tool discovery timed out after ${probeBudgetMs}ms`));
      }, probeBudgetMs)
      : null;
    timeoutTimer?.unref?.();
    const toTimeoutError = (err) => {
      if (timeoutSignal?.aborted) {
        return new Error(`Upstream tool discovery timed out after ${probeBudgetMs}ms`);
      }
      return err;
    };

    try {
      if (timeoutSignal) {
        await waitWithSignal(this.ensureCatalogLoaded(), timeoutSignal);
      } else {
        await this.ensureCatalogLoaded();
      }
      const worker = this.workers.get(serverId);
      if (!worker) throw new Error("Server is not hosted by the local gateway");

      const sig = transportSignature(worker.server.transport);
      const cached = this.catalog[serverId];
      if (!force && cached && cached.transportSig === sig && Array.isArray(cached.tools)) {
        return cached;
      }

      const pending = this.probeInFlight.get(serverId);
      if (pending?.sig === sig && pending.worker === worker) {
        return timeoutSignal ? await waitWithSignal(pending.promise, timeoutSignal) : await pending.promise;
      }

      const promise = (async () => {
        const wasActive = worker.status === "running" || worker.status === "starting" || worker.inFlight > 0;
        const callsBeforeProbe = worker.callCount;
        const allTools = [];
        let cursor = undefined;
        try {
          for (let page = 0; page < 10; page++) {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0 || timeoutSignal?.aborted) {
              throw new Error(
                hasExplicitTimeout
                  ? `Upstream tool discovery timed out after ${probeBudgetMs}ms`
                  : "Upstream tool discovery timed out",
              );
            }
            const reqTimeoutMs = Math.min(DEFAULT_INIT_TIMEOUT_MS, remainingMs);
            const res = await worker.request(
              "tools/list",
              cursor ? { cursor } : {},
              {
                timeoutMs: reqTimeoutMs,
                initTimeoutMs: reqTimeoutMs,
                countCall: false,
                signal: timeoutSignal,
              },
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
        } catch (err) {
          throw toTimeoutError(err);
        } finally {
          // A failed discovery must also release a live worker started just for probing.
          // Never overwrite a startup error state or interrupt an active process/new transport.
          if (sleepAfterProbe && !wasActive && worker.child && worker.inFlight === 0 &&
              worker.callCount === callsBeforeProbe && worker.transportSig === sig) {
            const sleepPromise = worker.sleep().catch(() => {});
            if (!deferSleep) await sleepPromise;
          }
        }

        const prevTools = Array.isArray(this.catalog[serverId]?.tools) ? this.catalog[serverId].tools : null;
        const entry = {
          transportSig: sig,
          tools: allTools,
          ...(worker.serverInstructions ? { instructions: worker.serverInstructions } : {}),
          probedAt: new Date().toISOString(),
        };
        if (this.disposed || !this.listening || this.workers.get(serverId) !== worker || worker.transportSig !== sig) {
          throw new Error("Upstream configuration changed during probe");
        }
        if (!this.hostedServers.some((s) => s.id === serverId)) return entry;
        this.catalog = { ...this.catalog, [serverId]: entry };
        if (timeoutSignal) {
          await waitWithSignal(this.#persistCatalog(), timeoutSignal);
        } else {
          await this.#persistCatalog();
        }
        if (prevTools && !isDeepStrictEqual(prevTools, allTools)) {
          this.#notifyToolsListChanged();
        }
        this.onChange?.();
        return entry;
      })().finally(() => {
        if (this.probeInFlight.get(serverId)?.promise === promise) this.probeInFlight.delete(serverId);
      });

      this.probeInFlight.set(serverId, { sig, worker, promise });
      return await promise;
    } catch (err) {
      throw toTimeoutError(err);
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
  }

  async getRuntimeSnapshot({ includeMemory = false } = {}) {
    await this.ensureCatalogLoaded();
    await this.ensureStatsLoaded();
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
      const isRemote = Boolean(worker?.isRemoteProxy || s.transport?.type !== "stdio");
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
        transportType: s.transport?.type || "stdio",
        isRemote,
        status: worker?.status || (isRemote ? "ready" : "sleeping"),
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
        perServerCodeActive: this.isPerServerCodeModeActive(s),
        perServerCodeOverride: this.config.perServerCodeOverrides?.[s.id] || null,
      };
    });

    const activeProcesses = upstreams.filter(
      (u) => !u.isRemote && (u.status === "running" || u.status === "starting"),
    ).length;
    const hostedStdioCount = upstreams.filter((u) => !u.isRemote).length;
    const hostedRemoteCount = upstreams.filter((u) => u.isRemote).length;
    const statsSummary = summarizeGatewayStats(this.stats, this.statsNow());
    return {
      listening: this.listening,
      daemonOnline: this.listening,
      port: this.boundPort || this.config.port,
      url: this.getGatewayUrl(),
      codeUrl: this.getGatewayUrl("code"),
      unifiedLazyLoad: Boolean(this.config.unifiedLazyLoad),
      codeModeActive: this.isCodeModeEnabled(),
      listenError: this.listenError,
      activeProcesses,
      hostedCount: upstreams.length,
      hostedStdioCount,
      hostedRemoteCount,
      codeSavedCharsTotal: statsSummary.all.codeSavedChars,
      upstreamCharsTotal: statsSummary.all.upstreamChars,
      savedCharsTotal: statsSummary.all.savedChars,
      compressedCallCount: statsSummary.all.compressedCallCount,
      codeExecutionsCount: statsSummary.all.codeExecutionsCount,
      stats: statsSummary,
      activeCodeExecutions: this.activeCodeRunners.size,
      lastCodeExecution: this.lastCodeExecution,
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
    if (slug && slug !== "code") {
      const srv = this.serverBySlug.get(slug);
      return srv && (!targetId || this.#resolveScopeServers(null, targetId).includes(srv)) ? [srv] : null;
    }
    if (!targetId) return [...this.hostedServers];
    const members = this.config.appliedMembersByTarget?.[targetId];
    if (this.config.appliedMembersByTarget !== undefined) {
      // An existing applied snapshot is authoritative, including an empty or
      // missing target entry. Never promote unsynced draft membership.
      const ids = new Set(Array.isArray(members) ? members : []);
      return this.hostedServers.filter((s) => ids.has(s.id));
    }
    return this.hostedServers.filter(
      (s) => Array.isArray(s.targets) && s.targets.includes(targetId),
    );
  }

  #isOverflowReaderEnabled() {
    return Boolean(this.overflowDir && (Number(this.config.outputMaxChars) || 0) > 0);
  }

  #buildOverflowReaderToolDefinition(toolName = "hub_read_overflow") {
    return {
      name: toolName,
      description:
        "Read or search full uncompressed MCP tool output saved by the gateway when a large result was compressed. " +
        "Pass `id` from the compression notice, plus either `query` (keyword search) or `offset` & `limit` (pagination). " +
        "Works in any client or sandbox without filesystem permissions.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string", description: "Overflow ID from the gateway notice (e.g. \"msh-...json\")." },
          query: { type: "string", description: "Optional case-insensitive keyword to search within the full output." },
          offset: { type: "integer", minimum: 0, description: "Character offset for paginated reading (default 0)." },
          limit: { type: "integer", minimum: 500, maximum: 32000, description: "Max characters to return (default 8000)." },
        },
      },
    };
  }

  #resolveOverflowScope(slug, targetId, isPerServerCode) {
    if (isPerServerCode) {
      return targetId ? `${targetId}:server:${slug}` : `server:${slug}`;
    }
    return targetId || "";
  }

  async #handleReadOverflow(args = {}, targetId = "") {
    return readOverflowOutput(this.overflowDir, { ...args, requestTargetId: targetId || "", strictScope: true });
  }

  async #applyOutputCompression(result, { serverSlug = "mcp", toolName = "tool", targetId = "", readerToolName = "hub_read_overflow" } = {}) {
    const budget = Number(this.config.outputMaxChars) || 0;
    if (budget <= 0) return result;
    const out = await compressToolCallResultWithSpill(result, budget, {
      overflowDir: this.overflowDir,
      serverSlug,
      toolName,
      targetId,
      readerToolName,
    });
    if (out.compressed && out.savedChars > 0) {
      this.#recordStats({ savedChars: out.savedChars, compressedCallCount: 1 });
      this.onChange?.();
    }
    return out.result;
  }

  #notifyToolsListChanged() {
    if (this.disposed || this.sseStreams.size === 0) return;
    const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`;
    for (const res of [...this.sseStreams]) {
      try {
        if (!res.destroyed && !res.writableEnded) res.write(payload);
      } catch { /* ignore closed streams */ }
    }
  }

  #isCatalogEntryExpired(cached) {
    const probedMs = Date.parse(cached?.probedAt || "");
    if (!Number.isFinite(probedMs)) return true;
    return Date.now() - probedMs >= this.catalogTtlMs;
  }

  async #detectStdioFileMtimeNewer(transport, probedAt) {
    if (transport?.type !== "stdio") return false;
    const probedMs = Date.parse(probedAt || "");
    if (!Number.isFinite(probedMs) || probedMs <= 0) return false;
    const candidates = [];
    const cmd = typeof transport.command === "string" ? expandVscodeUserHome(transport.command.trim(), this.home) : "";
    if (cmd && path.isAbsolute(cmd)) candidates.push(cmd);
    if (Array.isArray(transport.args)) {
      for (const rawArg of transport.args.slice(0, 6)) {
        if (typeof rawArg !== "string") continue;
        const arg = expandVscodeUserHome(rawArg.trim(), this.home);
        if (!arg || arg.startsWith("-") || !path.isAbsolute(arg)) continue;
        if (!candidates.includes(arg)) candidates.push(arg);
        if (candidates.length >= 2) break;
      }
    }
    for (const filePath of candidates) {
      try {
        const info = await stat(filePath);
        if (info.isFile() && info.mtimeMs > probedMs + 500) return true;
      } catch { /* ignore missing/inaccessible paths */ }
    }
    return false;
  }

  #scheduleBackgroundCatalogRefresh(serverId, { sleepAfterProbe = true } = {}) {
    if (this.disposed || !this.listening || !this.workers.has(serverId)) return;
    if (this.probeInFlight.has(serverId)) return;
    void this.probeUpstreamTools(serverId, { force: true, sleepAfterProbe }).catch(() => {});
  }

  #maybeAutoHealCatalogFromCallError(serverId, errOrResult) {
    if (!serverId || this.disposed || !this.listening || !this.workers.has(serverId)) return false;
    let shouldHeal = false;
    if (errOrResult && typeof errOrResult === "object") {
      const rpcCode = errOrResult.rpcError?.code ?? errOrResult.code;
      if (rpcCode === -32601 || rpcCode === -32602) {
        shouldHeal = true;
      } else if (errOrResult.isError === true) {
        const text = Array.isArray(errOrResult.content)
          ? errOrResult.content.map((b) => (b?.type === "text" ? String(b.text || "") : "")).join("\n")
          : "";
        if (CATALOG_HEAL_ERR_RE.test(text)) shouldHeal = true;
      } else {
        const msg = String(errOrResult.rpcError?.message || errOrResult.message || "");
        if (CATALOG_HEAL_ERR_RE.test(msg)) shouldHeal = true;
      }
    }
    if (!shouldHeal) return false;
    const now = Date.now();
    const lastAt = this.catalogErrorRefreshAt.get(serverId) || 0;
    if (this.catalogErrorRefreshCooldownMs > 0 && now - lastAt < this.catalogErrorRefreshCooldownMs) {
      return false;
    }
    this.catalogErrorRefreshAt.set(serverId, now);
    this.#scheduleBackgroundCatalogRefresh(serverId, { sleepAfterProbe: false });
    return true;
  }

  #getValidCachedTools(server) {
    if (!server) return null;
    const cached = this.catalog[server.id];
    if (cached && cached.transportSig === transportSignature(server.transport) && Array.isArray(cached.tools)) {
      return cached.tools;
    }
    return null;
  }

  #isCachedToolExplicitlyReadOnly(server, toolName) {
    if (!server) return false;
    const cached = this.catalog[server.id];
    if (
      !cached ||
      cached.transportSig !== transportSignature(server.transport) ||
      !Array.isArray(cached.tools) ||
      this.#isCatalogEntryExpired(cached)
    ) {
      return false;
    }
    const meta = cached.tools.find((t) => String(t?.name || "").trim() === toolName);
    const annotations = meta?.annotations && typeof meta.annotations === "object" ? meta.annotations : null;
    if (!annotations) return false;
    return annotations.readOnlyHint === true && annotations.destructiveHint !== true;
  }

  #getCodeModeMaxTimeoutMs() {
    return Math.max(5000, Math.min(300_000, (Number(this.config.codeModeTimeoutSec) || 30) * 1000));
  }

  #getUpstreamInstructions(server) {
    if (!server) return "";
    const worker = this.workers.get(server.id);
    if (typeof worker?.serverInstructions === "string" && worker.serverInstructions.trim()) {
      return worker.serverInstructions.trim();
    }
    const cached = this.catalog[server.id];
    if (cached && cached.transportSig === transportSignature(server.transport) && typeof cached.instructions === "string" && cached.instructions.trim()) {
      return cached.instructions.trim();
    }
    return "";
  }

  async #maybeProbeColdServerForInitialize(slug, targetId, signal = null) {
    if (!slug || slug === "code" || signal?.aborted) return;
    await this.ensureCatalogLoaded();
    if (signal?.aborted) return;
    const scopeServers = this.#resolveScopeServers(slug, targetId);
    if (!scopeServers || scopeServers.length !== 1) return;
    const srv = scopeServers[0];
    if (this.#getValidCachedTools(srv) !== null) return;
    const worker = this.workers.get(srv.id);
    if (!worker) return;
    if (typeof worker.serverInstructions === "string" && worker.serverInstructions.trim()) return;
    try {
      await waitWithSignal(
        this.probeUpstreamTools(srv.id, {
          force: false,
          sleepAfterProbe: true,
          timeoutMs: COLD_INIT_PROBE_TIMEOUT_MS,
        }),
        signal,
      );
    } catch {
      // Cold-start probe is best-effort; timeout or failure must not prevent initialize from succeeding
    }
  }

  #buildInitializeInstructions(slug, targetId) {
    const scopeServers = this.#resolveScopeServers(slug, targetId);
    if (!scopeServers) return "";
    const formatServerList = (servers) =>
      servers.slice(0, 30).map((s) => {
        const sSlug = this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id);
        const tools = this.#getValidCachedTools(s);
        return tools ? `${sSlug}(${tools.length})` : sSlug;
      }).join(", ");

    if (slug === "code") {
      const serverList = scopeServers.length > 0 ? formatServerList(scopeServers) : "(none)";
      const extra = scopeServers.length > 30 ? ` (+${scopeServers.length - 30} more)` : "";
      const roNote = this.config.codeModeReadOnly ? " Read-only guard is active." : "";
      return truncateToolDescription(
        `MCP Sync Hub Code Mode gateway. Hosted MCP servers in scope: ${serverList}${extra}. ` +
        `Call code_search_tools to discover tools (supports query, server, tools[] exact lookup, and detail: "brief"|"detailed"|"full"), ` +
        `then call code_execute with async JS/TS using mcp.<server>.<tool>(args) to chain calls and filter results locally. ` +
        `Use returnContent(r.content) to return native image/audio/resource blocks.${roNote}`,
        2400,
      );
    }

    if (slug && scopeServers.length === 1) {
      const srv = scopeServers[0];
      const upstreamInst = this.#getUpstreamInstructions(srv);
      if (!this.isPerServerCodeModeActive(srv)) {
        return upstreamInst ? truncateToolDescription(upstreamInst, 2400) : "";
      }
      const cachedTools = this.#getValidCachedTools(srv);
      const readOnly = Boolean(this.config.codeModeReadOnly);
      const avail = cachedTools
        ? (readOnly ? cachedTools.filter((tool) => classifyCodeModeReadOnly(String(tool?.name || ""), tool).allowed) : cachedTools)
        : null;
      const catalogHint = avail && avail.length > 0
        ? ` Cached tools: ${avail.length} (${this.#buildToolPrefixGroups(avail.map((t) => String(t?.name || "").trim()).filter(Boolean), slug)}).`
        : "";
      const codeHint =
        `MCP Sync Hub Per-Server Code Mode for "${slug}". Use code_execute with async JS/TS via tools.<tool>(args) ` +
        `(and code_search_tools with query or tools[] for full descriptions/schemas). ` +
        `Use returnContent(r.content) for native image/audio/resource blocks.${catalogHint}` +
        (readOnly ? " Read-only guard is active." : "");
      return truncateToolDescription(upstreamInst ? `${codeHint}\n\nUpstream instructions:\n${upstreamInst}` : codeHint, 2400);
    }

    if (!slug && this.config.unifiedLazyLoad) {
      const serverList = scopeServers.length > 0 ? formatServerList(scopeServers) : "(none)";
      return truncateToolDescription(
        `MCP Sync Hub unified lazy-load gateway. Hosted servers in scope: ${serverList}. ` +
        `Call hub_search_tools (supports query, server, tools[] exact lookup, detail tiers), hub_describe_tool, and hub_call_tool.`,
        2000,
      );
    }
    return "";
  }

  #buildCodeCallErrorHint(server, toolName, errorText, singleServer = false) {
    const cachedTools = this.#getValidCachedTools(server);
    if (!cachedTools || cachedTools.length === 0) return "";
    const slug = this.slugByServerId.get(server.id) || gatewaySlugForServer(server.name, server.id);
    const exact = cachedTools.find((t) => String(t?.name || "").trim() === toolName);
    if (exact) {
      const text = String(errorText || "").slice(0, 4096);
      if (!PARAM_HINT_ERR_RE.test(text)) return "";
      const propKeys = exact.inputSchema?.properties && typeof exact.inputSchema.properties === "object"
        ? Object.keys(exact.inputSchema.properties)
        : [];
      const explicitTokens = new Set();
      for (const m of text.matchAll(/`([^`\r\n]{1,128})`|'([^'\r\n]{1,128})'|"([^"\r\n]{1,128})"/g)) {
        const tok = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        if (tok) explicitTokens.add(tok);
      }
      for (const m of text.matchAll(
        /\b(?:param(?:eter)?|field|arg(?:ument)?|prop(?:erty)?)\s*(?::|=|\s)\s*[`"']?([A-Za-z0-9_$.-]{1,128})[`"']?(?=$|[\s.,;:!?)}\]])/gi,
      )) {
        if (m[1]) explicitTokens.add(m[1]);
      }
      const generalTokens = new Set();
      for (const m of text.matchAll(/[A-Za-z0-9_$][A-Za-z0-9_$.-]*/g)) {
        const tok = m[0];
        if (tok.length >= 2) generalTokens.add(tok);
        if (tok.includes(".") || tok.includes("-")) {
          for (const sub of tok.split(/[.-]+/)) {
            if (sub.length >= 2) generalTokens.add(sub);
          }
        }
      }
      const mentionedKeys = propKeys.filter((k) => {
        if (!k) return false;
        if (explicitTokens.has(k)) return true;
        return k.length >= 2 && generalTokens.has(k);
      });
      const sig = formatCompactParamsSignature(exact.inputSchema, 12, { priorityKeys: mentionedKeys });
      const expr = singleServer
        ? this.#formatSingleServerToolExpr(exact.name, sig)
        : `${/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(slug) && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exact.name) ? `mcp.${slug}.${exact.name}` : `mcp[${JSON.stringify(slug)}][${JSON.stringify(exact.name)}]`}(${sig ? `{ ${sig} }` : "{}"})`;
      return `Hint — expected signature: ${expr}`;
    }
    const candidates = cachedTools
      .map((tool) => ({
        server,
        slug,
        serverName: server.name,
        tool,
        toolName: String(tool?.name || "").trim(),
        description: String(tool?.description || ""),
        paramNames: tool?.inputSchema?.properties && typeof tool.inputSchema.properties === "object"
          ? Object.keys(tool.inputSchema.properties)
          : [],
      }))
      .filter((c) => Boolean(c.toolName));
    const { selected } = searchScopedTools(candidates, toolName, 3);
    const suggestions = selected.map((c) => c.toolName);
    if (suggestions.length > 0) {
      return `Hint — tool "${toolName}" was not found in cached catalog for "${slug}". Did you mean: ${suggestions.join(", ")}?`;
    }
    return `Hint — tool "${toolName}" was not found in cached catalog for "${slug}". Call code_search_tools to inspect available tools.`;
  }

  #formatSingleServerToolExpr(toolName, paramsSig = "") {
    const safeProp = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
    const target = safeProp.test(toolName) ? `tools.${toolName}` : `tools[${JSON.stringify(toolName)}]`;
    return `${target}(${paramsSig ? `{ ${paramsSig} }` : "{}"})`;
  }

  #getPerServerDescBudgetChars() {
    const configured = this.config?.perServerDescBudgetChars;
    if (configured !== undefined && configured !== null && configured !== "") {
      return normalizePerServerDescBudgetChars(configured, this.perServerDescBudgetChars);
    }
    return this.perServerDescBudgetChars;
  }

  #buildToolPrefixGroups(names, serverSlug) {
    const splitTokens = (name) => name.split(/[_\-./:]+/).filter(Boolean);
    const slugLower = String(serverSlug || "").toLowerCase();
    const firstTokens = names.map((n) => splitTokens(n)[0]?.toLowerCase() || "");
    const firstFreq = new Map();
    for (const tok of firstTokens) {
      if (tok) firstFreq.set(tok, (firstFreq.get(tok) || 0) + 1);
    }
    let stripPrefix = null;
    for (const [tok, count] of firstFreq.entries()) {
      if (tok === slugLower || (names.length >= 4 && count / names.length > 0.8)) {
        stripPrefix = tok;
        break;
      }
    }
    const groups = new Map();
    for (const name of names) {
      const tokens = splitTokens(name);
      const group = (stripPrefix && tokens[0]?.toLowerCase() === stripPrefix && tokens.length > 1)
        ? tokens[1]
        : (tokens[0] || "other");
      const key = group.toLowerCase();
      groups.set(key, (groups.get(key) || 0) + 1);
    }
    return [...groups.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([group, count]) => `${group}(${count})`)
      .join(", ");
  }

  #buildSingleServerCatalogBlock(singleServerSlug, server, readOnly, remainingBudget) {
    const cachedTools = this.#getValidCachedTools(server);
    if (!cachedTools || remainingBudget <= 0) return null;
    const available = readOnly
      ? cachedTools.filter((tool) => classifyCodeModeReadOnly(String(tool?.name || ""), tool).allowed)
      : cachedTools;
    const entries = [];
    for (const tool of available) {
      const name = String(tool?.name || "").trim();
      if (!name) continue;
      entries.push({ name, tool });
    }
    if (entries.length === 0) return null;

    // Tier 1: full compact signatures (+ compact return type when outputSchema exists) + short descriptions
    const sigDescHeader = `\nAvailable tools on "${singleServerSlug}" (call directly without needing code_search_tools first):\n`;
    const buildSigDescBlock = (withReturns) => {
      const lines = entries.map(({ name, tool }) => {
        const expr = this.#formatSingleServerToolExpr(name, formatCompactParamsSignature(tool?.inputSchema, 10));
        const ret = withReturns ? formatCompactOutputType(tool?.outputSchema, { maxProps: 6, maxChars: 140 }) : "";
        const sig = ret ? `${expr} => ${ret}` : expr;
        const desc = truncateToolDescription(tool?.description, 60, { collapseWhitespace: true });
        return desc ? `- \`${sig}\` — ${desc}` : `- \`${sig}\``;
      });
      return `${sigDescHeader}${lines.join("\n")}\n`;
    };
    const sigDescWithRet = buildSigDescBlock(true);
    if (sigDescWithRet.length <= remainingBudget) {
      return { tier: "sig+desc", block: sigDescWithRet };
    }
    const sigDescBlock = buildSigDescBlock(false);
    if (sigDescBlock.length <= remainingBudget) {
      return { tier: "sig+desc", block: sigDescBlock };
    }

    // Tier 2: compact signatures without descriptions (omit repeated `tools.` prefix)
    const sigOnlyHeader = `\nAvailable tools on "${singleServerSlug}" (compact signatures; call as tools.<name>(args) without code_search_tools):\n`;
    const buildSigOnlyBlock = (withReturns) => {
      const lines = entries.map(({ name, tool }) => {
        const paramsSig = formatCompactParamsSignature(tool?.inputSchema, 10);
        const baseSig = paramsSig ? `${name}({${paramsSig}})` : `${name}()`;
        const ret = withReturns ? formatCompactOutputType(tool?.outputSchema, { maxProps: 4, maxChars: 96 }) : "";
        return ret ? `${baseSig}=>${ret}` : baseSig;
      });
      return `${sigOnlyHeader}${lines.join("; ")}\n`;
    };
    const sigOnlyWithRet = buildSigOnlyBlock(true);
    if (sigOnlyWithRet.length <= remainingBudget) {
      return { tier: "sigOnly", block: sigOnlyWithRet };
    }
    const sigOnlyBlock = buildSigOnlyBlock(false);
    if (sigOnlyBlock.length <= remainingBudget) {
      return { tier: "sigOnly", block: sigOnlyBlock };
    }

    // Tier 3: full untruncated tool name list (zero truncation; prompt model to search schemas)
    const names = entries.map((e) => e.name);
    const namesHeader = `\nAvailable tools on "${singleServerSlug}" (${names.length} total; call code_search_tools for signatures before code_execute):\n`;
    const namesBlock = `${namesHeader}${names.join(", ")}\n`;
    if (namesBlock.length <= remainingBudget) {
      return { tier: "namesOnly", block: namesBlock };
    }

    // Tier 4: prefix/domain group counts (never slice tool names mid-list)
    const groupsText = this.#buildToolPrefixGroups(names, singleServerSlug);
    const groupsBlock = `\nTool catalog on "${singleServerSlug}" (${names.length} tools; use code_search_tools with keywords):\nGroups: ${groupsText}\n`;
    if (groupsBlock.length <= remainingBudget) {
      return { tier: "prefixGroups", block: groupsBlock };
    }

    const minimalBlock = `\nTool catalog on "${singleServerSlug}": ${names.length} tools (use code_search_tools to search).\n`;
    if (minimalBlock.length <= remainingBudget) {
      return { tier: "prefixGroups", block: minimalBlock };
    }
    return null;
  }

  async #ensureCatalogForServers(scopeServers, signal = null, { sleepAfterProbe = false } = {}) {
    if (signal?.aborted) throw requestCancelledError();
    const syncRefresh = [];
    const backgroundRefresh = [];
    for (const s of scopeServers) {
      const sig = transportSignature(s.transport);
      const cached = this.catalog[s.id];
      const hasValidCache = Boolean(cached && cached.transportSig === sig && Array.isArray(cached.tools));
      if (!hasValidCache) {
        syncRefresh.push({ server: s, force: false, sleepAfterProbe });
        continue;
      }
      if (await this.#detectStdioFileMtimeNewer(s.transport, cached.probedAt)) {
        syncRefresh.push({ server: s, force: true, sleepAfterProbe: true });
        continue;
      }
      if (this.#isCatalogEntryExpired(cached)) {
        backgroundRefresh.push(s.id);
      }
    }
    for (const serverId of backgroundRefresh) {
      this.#scheduleBackgroundCatalogRefresh(serverId, { sleepAfterProbe: true });
    }
    if (syncRefresh.length === 0) return;
    let cursor = 0;
    const concurrency = Math.min(MAX_CONCURRENT_PROBES, syncRefresh.length);
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (!signal?.aborted && cursor < syncRefresh.length) {
          const { server: s, force, sleepAfterProbe } = syncRefresh[cursor++];
          try {
            await waitWithSignal(this.probeUpstreamTools(s.id, { force, sleepAfterProbe }), signal);
          } catch {
            // Keep listing healthy upstreams
          }
        }
      }),
    );
    if (signal?.aborted) throw requestCancelledError();
  }

  #buildCodeModeToolDefinitions(scopeServers, { singleServerSlug = null } = {}) {
    const slugs = scopeServers.map((s) => this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id));
    const serverHint = singleServerSlug || (slugs.length > 0 ? slugs.join(", ") : "(none)");
    const readOnly = Boolean(this.config.codeModeReadOnly);
    const singleServer = singleServerSlug ? (scopeServers[0] || null) : null;
    let sampleCallExpr = "mcp.dbx.dbx_list_tables({})";
    if (singleServerSlug) {
      const cachedTools = this.#getValidCachedTools(singleServer) || [];
      const availableTools = readOnly
        ? cachedTools.filter((tool) => classifyCodeModeReadOnly(String(tool?.name || ""), tool).allowed)
        : cachedTools;
      const sampleToolName = String(availableTools.find((tool) => String(tool?.name || "").trim())?.name || "list_items").trim();
      sampleCallExpr = this.#formatSingleServerToolExpr(sampleToolName, "");
    }
    const execScopeDesc = singleServerSlug
      ? `Execute an async JavaScript body in a restricted local Node runner (not an OS security sandbox) with access ONLY to scoped MCP server "${singleServerSlug}" via ` +
        `\`await tools.<tool>(args)\` / \`await tools["<tool>"](args)\` / \`await callTool("<tool>", args)\` ` +
        `(also compatible with \`await mcp[${JSON.stringify(singleServerSlug)}]["<tool>"](args)\`) and \`await listTools(query?)\` (returns \`{ tools: [...], servers, totalMatched, returned }\`). `
      : "Execute an async JavaScript body in a restricted local Node runner (not an OS security sandbox) with access to scoped MCP tools via " +
        "`await mcp[\"<server>\"][\"<tool>\"](args)` or `await callTool(server, tool, args)` and `await listTools(server?, query?)` (returns `{ tools: [...], servers, totalMatched, returned }`). ";
    const execGuardPrefix = readOnly
      ? "Read-only guard is active: destructive and write-like MCP tools are blocked before dispatch. "
      : "";
    const execTailDesc =
      "Each call returns `{ isError, text, json, content, structuredContent }`; json prefers structuredContent, else parsed text (return r.json ?? r.text, never both). " +
      "Filter and aggregate first; use await mapLimit(items, n, fn), await sleep(ms), and returnContent(r.content) for image/media blocks. " +
      (this.#isOverflowReaderEnabled()
        ? "Reuse saved output via await readOverflow(id, {query, offset, limit}) using .json.content or .json.matches. "
        : "") +
      "Check isError, await every call, and return a concise summary. Approval covers the entire code block. " +
      "Diagnostics are in structuredContent.execution; never replay writes with unknown outcomes.";
    const totalExecBudget = this.#getPerServerDescBudgetChars();
    const execBaseLen = execScopeDesc.length + execGuardPrefix.length + execTailDesc.length;
    const catalogBlock = singleServer
      ? this.#buildSingleServerCatalogBlock(singleServerSlug, singleServer, readOnly, Math.max(0, totalExecBudget - execBaseLen))
      : null;
    const searchHint = catalogBlock
      ? (catalogBlock.tier === "sig+desc" || catalogBlock.tier === "sigOnly"
          ? "Compact signatures are already listed in code_execute, so you can call tools directly or pass includeSchema: true here for full descriptions and JSON schemas. "
          : catalogBlock.tier === "namesOnly"
            ? "Tool names are listed in code_execute; pass query or leave empty here to fetch parameter signatures before calling code_execute. "
            : "Tool group counts are listed in code_execute; pass keywords here to discover exact tool names and signatures. ")
      : "";
    const searchScopeDesc = singleServerSlug
      ? `Discover tools on hosted MCP server "${singleServerSlug}" before calling code_execute. ${searchHint}`
      : `Discover hosted MCP servers and their tools before calling code_execute. Hosted servers in scope: ${serverHint}. `;
    const searchReturnDesc = singleServerSlug
      ? "Returns each tool's JS invocation path `tools.<tool>(args)` and compact parameter signatures."
      : "Returns each tool's JS invocation path `mcp[\"<server>\"][\"<tool>\"](args)` and compact parameter signatures.";
    const searchProperties = {
      ...(singleServerSlug
        ? {}
        : { server: { type: "string", description: "Optional server slug filter (e.g. \"dbx\" or \"figma-console\")." } }),
      query: { type: "string", description: "Optional keyword filter across tool names and descriptions." },
      tools: {
        type: "array",
        items: { type: "string" },
        description: "Optional exact tool names (or `<server>__<tool>`) for batch lookup, bypassing fuzzy ranking.",
      },
      detail: {
        type: "string",
        enum: ["brief", "detailed", "full"],
        description:
          "Result verbosity: \"brief\" (names + 160-char summaries), \"detailed\" (default; compact signatures, full descriptions up to 4,000 chars when <=3 tools match, 240-char summaries otherwise), or \"full\" (untruncated descriptions + full JSON inputSchema).",
      },
      includeSchema: { type: "boolean", description: "Shorthand for detail: \"full\" (includes full untruncated description and JSON inputSchema)." },
      limit: { type: "integer", minimum: 1, maximum: 200, description: `Max tools to return (default ${DEFAULT_CODE_SEARCH_LIMIT}).` },
    };
    const inlineBlock = catalogBlock ? catalogBlock.block : "";
    const maxTimeoutMs = this.#getCodeModeMaxTimeoutMs();
    return [
      {
        name: "code_search_tools",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        description:
          searchScopeDesc +
          (readOnly ? "Read-only guard is enabled: write/destructive tools are hidden and blocked. " : "") +
          searchReturnDesc,
        inputSchema: {
          type: "object",
          properties: searchProperties,
        },
      },
      {
        name: "code_execute",
        annotations: readOnly
          ? { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }
          : { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: execScopeDesc + execGuardPrefix + inlineBlock + execTailDesc,
        inputSchema: {
          type: "object",
          required: ["code"],
          properties: {
            code: {
              type: "string",
              description: `Async JavaScript function body (supports \`await\` and \`return\`). Example: \`const r = await ${sampleCallExpr}; return r.json;\``,
            },
            timeoutMs: {
              type: "integer",
              minimum: 1000,
              maximum: maxTimeoutMs,
              description: `Optional execution timeout in ms (default and gateway cap: ${maxTimeoutMs}ms).`,
            },
          },
        },
      },
      ...(this.#isOverflowReaderEnabled() ? [this.#buildOverflowReaderToolDefinition()] : []),
    ];
  }

  #formatToolSummaryForCodeMode(server, slug, tool, detail = "detailed", { singleServer = false, matchCount = 1 } = {}) {
    const rawDesc = String(tool.description || "");
    if (detail === "brief") {
      return {
        server: slug,
        tool: tool.name,
        description: truncateToolDescription(rawDesc, BRIEF_SEARCH_DESC_MAX_CHARS, { collapseWhitespace: true }),
      };
    }
    const isFull = detail === "full";
    const paramsSig = formatCompactParamsSignature(tool?.inputSchema, 12);
    const returnsSig = formatCompactOutputType(tool?.outputSchema, { maxProps: 10, maxChars: 240 });
    const safeProp = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
    const argsExpr = paramsSig ? `{ ${paramsSig} }` : "{}";
    const callExpr = singleServer
      ? this.#formatSingleServerToolExpr(tool.name, paramsSig)
      : safeProp.test(slug) && safeProp.test(tool.name)
        ? `mcp.${slug}.${tool.name}(${argsExpr})`
        : `mcp[${JSON.stringify(slug)}][${JSON.stringify(tool.name)}](${argsExpr})`;
    const description = isFull
      ? rawDesc
      : matchCount <= FOCUSED_SEARCH_FULL_DESC_MAX_MATCHES
        ? truncateToolDescription(rawDesc, FOCUSED_SEARCH_DESC_MAX_CHARS)
        : truncateToolDescription(rawDesc, DETAILED_LIST_DESC_MAX_CHARS);
    return {
      server: slug,
      tool: tool.name,
      call: callExpr,
      ...(returnsSig ? { returns: returnsSig } : {}),
      description,
      ...(isFull ? { inputSchema: tool.inputSchema || { type: "object" } } : {}),
      ...(isFull && tool?.outputSchema && typeof tool.outputSchema === "object" ? { outputSchema: tool.outputSchema } : {}),
    };
  }

  async #handleCodeSearchTools(scopeServers, args = {}, signal = null, { singleServerSlug = null } = {}) {
    await this.#ensureCatalogForServers(scopeServers, signal);
    const serverFilter = singleServerSlug ? "" : String(args?.server || "").trim().toLowerCase();
    const rawQuery = String(args?.query || "").trim();
    const exactTools = Array.isArray(args?.tools) ? args.tools : null;
    const detail = resolveSearchDetail(args);
    const limit = Math.max(1, Math.min(200, Number(args?.limit) || DEFAULT_CODE_SEARCH_LIMIT));

    const readOnly = Boolean(this.config.codeModeReadOnly);
    const serversSummary = [];
    const candidates = [];
    let blockedCount = 0;

    for (const s of scopeServers) {
      const slug = this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id);
      const cached = this.catalog[s.id];
      const tools = cached?.transportSig === transportSignature(s.transport) && Array.isArray(cached.tools)
        ? cached.tools
        : [];
      const availableTools = readOnly
        ? tools.filter((tool) => {
            const ok = classifyCodeModeReadOnly(String(tool?.name || ""), tool).allowed;
            if (!ok) blockedCount++;
            return ok;
          })
        : tools;
      serversSummary.push({
        slug,
        name: s.name,
        transport: s.transport?.type || "stdio",
        toolCount: availableTools.length,
      });
      if (serverFilter && slug.toLowerCase() !== serverFilter && s.name.toLowerCase() !== serverFilter) {
        continue;
      }
      for (const tool of availableTools) {
        const name = String(tool?.name || "").trim();
        if (!name) continue;
        const paramNames = tool?.inputSchema?.properties && typeof tool.inputSchema.properties === "object"
          ? Object.keys(tool.inputSchema.properties)
          : [];
        candidates.push({
          server: s,
          slug,
          serverName: s.name,
          tool,
          toolName: name,
          description: String(tool?.description || ""),
          paramNames,
        });
      }
    }

    const { totalMatched, selected, notFoundTools } = searchScopedTools(candidates, rawQuery, limit, exactTools);
    let descriptionsTruncated = false;
    const matches = selected.map((c) => {
      if (isSearchDescriptionTruncated(c.description, detail, selected.length)) {
        descriptionsTruncated = true;
      }
      return this.#formatToolSummaryForCodeMode(c.server, c.slug, c.tool, detail, {
        singleServer: Boolean(singleServerSlug),
        matchCount: selected.length,
      });
    });
    const truncationMeta = buildSearchTruncationMeta({
      totalMatched,
      returned: matches.length,
      descriptionsTruncated,
      isUnified: false,
    });

    const matchedServersSummary = serverFilter
      ? serversSummary.filter((s) => s.slug.toLowerCase() === serverFilter || s.name.toLowerCase() === serverFilter)
      : serversSummary;
    const responseServers = matchedServersSummary.length > 0 ? matchedServersSummary : serversSummary;

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ...(readOnly ? { readOnlyGuard: true, blockedCount } : {}),
              servers: responseServers,
              totalMatched,
              returned: matches.length,
              ...(notFoundTools ? { notFoundTools } : {}),
              ...truncationMeta,
              tools: matches,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  #normalizeMcpResultForCode(raw) {
    const content = Array.isArray(raw?.content) ? raw.content : [];
    const textParts = [];
    for (const block of content) {
      if (block && block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      }
    }
    const text = textParts.join("\n");
    let json = null;
    const trimmed = text.trim();
    if (trimmed && ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
      try {
        json = JSON.parse(trimmed);
      } catch {
        json = null;
      }
    }
    return {
      isError: Boolean(raw?.isError),
      text,
      json: raw?.structuredContent ?? json,
      content,
      ...(raw?.structuredContent !== undefined ? { structuredContent: raw.structuredContent } : {}),
      ...(raw?._meta !== undefined ? { _meta: raw._meta } : {}),
    };
  }

  #spawnRunner() {
    const minimalEnv = {};
    for (const key of ["SystemRoot", "PATH", "Path", "TEMP", "TMP", "LANG", "LC_ALL"]) {
      if (process.env[key] !== undefined) minimalEnv[key] = process.env[key];
    }

    const child = spawn(
      process.execPath,
      buildCodeRunnerNodeArgs(CODE_MODE_RUNNER_PATH),
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
        env: minimalEnv,
      },
    );
    child.stdin.on("error", () => {}); // EPIPE on cancellation
    return child;
  }

  #clearWarmRunnerIdleTimer() {
    if (this.warmRunnerIdleTimer) {
      clearTimeout(this.warmRunnerIdleTimer);
      this.warmRunnerIdleTimer = null;
    }
  }

  #getWarmRunnerIdleMs() {
    if (Number.isFinite(this.warmRunnerIdleMs) && this.warmRunnerIdleMs > 0) {
      return Math.max(50, Math.round(this.warmRunnerIdleMs));
    }
    const idleSec = Number(this.config.idleSleepSeconds);
    if (Number.isFinite(idleSec) && idleSec > 0) {
      return Math.min(Math.max(10_000, idleSec * 1000), 120_000);
    }
    return 120_000;
  }

  #resetWarmRunnerIdleTimer() {
    this.#clearWarmRunnerIdleTimer();
    if (!this.warmRunner) return;
    const child = this.warmRunner;
    this.warmRunnerIdleTimer = setTimeout(() => {
      if (this.warmRunner === child) {
        void this.#dropWarmRunner();
      }
    }, this.#getWarmRunnerIdleMs());
    this.warmRunnerIdleTimer.unref?.();
  }

  #prewarm() {
    if (this.warmRunner || this.disposed || !this.listening || !this.isCodeModeEnabled()) return;
    try {
      const child = this.#spawnRunner();
      this.warmRunner = child;
      const forget = () => {
        if (this.warmRunner === child) {
          this.warmRunner = null;
          this.#clearWarmRunnerIdleTimer();
        }
      };
      child.once("error", forget);
      child.once("exit", forget);
      child.unref();
      for (const pipe of child.stdio) pipe?.unref?.();
      this.#resetWarmRunnerIdleTimer();
    } catch { /* Opportunistic only; cold start remains available. */ }
  }

  async #dropWarmRunner() {
    this.#clearWarmRunnerIdleTimer();
    const child = this.warmRunner;
    this.warmRunner = null;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.ref();
      child.stdin?.end();
    } catch { /* ignore */ }
    await new Promise((resolve) => {
      let done = false;
      const settle = () => {
        if (done) return;
        done = true;
        clearTimeout(fallbackTimer);
        resolve();
      };
      const fallbackTimer = setTimeout(settle, 1500);
      fallbackTimer.unref?.();
      child.once("close", settle);
      try {
        child.kill("SIGKILL");
      } catch {
        settle();
      }
    });
  }

  #terminateCodeRunner(child, { graceful = false } = {}) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      let graceTimer = null;
      const settle = () => {
        if (done) return;
        done = true;
        clearTimeout(graceTimer);
        clearTimeout(hardTimer);
        child.off("exit", settle);
        child.off("close", settle);
        resolve();
      };
      const forceKill = () => {
        if (done || child.exitCode !== null || child.signalCode !== null) return settle();
        try {
          if (process.platform !== "win32") {
            try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          settle();
        }
      };
      const hardTimer = setTimeout(settle, 1500);
      hardTimer.unref?.();
      child.once("exit", settle);
      child.once("close", settle);
      if (graceful) {
        try { child.stdin?.end(); } catch { /* ignore */ }
        graceTimer = setTimeout(forceKill, 120);
        graceTimer.unref?.();
      } else {
        forceKill();
      }
    });
  }

  async #runCodeModeScript(scopeServers, args = {}, targetId = "", signal = null, endpointSlug = "code") {
    const code = typeof args?.code === "string" ? args.code : "";
    if (!code.trim()) {
      return {
        isError: true,
        content: [{ type: "text", text: "Missing non-empty `code` string." }],
      };
    }
    if (this.activeCodeRunners.size >= MAX_CONCURRENT_CODE_RUNNERS) {
      return {
        isError: true,
        content: [{ type: "text", text: `Too many concurrent Code Mode executions (max ${MAX_CONCURRENT_CODE_RUNNERS}). Please retry shortly.` }],
      };
    }
    if (signal?.aborted) {
      return { isError: true, content: [{ type: "text", text: requestCancelledError().message }] };
    }

    const defaultSlug = endpointSlug && endpointSlug !== "code" ? endpointSlug : "";
    const overflowScope = this.#resolveOverflowScope(defaultSlug, targetId, Boolean(defaultSlug));
    const executionId = randomUUID();
    const startedAt = Date.now();
    const requestToken = this.config.token;
    const scopeSignatures = new Map(scopeServers.map((s) => [s.id, transportSignature(s.transport)]));
    const maxTimeoutMs = this.#getCodeModeMaxTimeoutMs();
    const requestedTimeoutMs = Number(args?.timeoutMs);
    const wasTimeoutClamped = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > maxTimeoutMs;
    const timeoutMs = Math.max(
      1000,
      Math.min(maxTimeoutMs, Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0 ? requestedTimeoutMs : maxTimeoutMs),
    );
    const scopeBySlug = new Map();
    const slugs = [];
    const exactLower = new Set();
    const aliasCounts = new Map();
    const aliasCandidates = [];

    for (const s of scopeServers) {
      const slug = this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id);
      const lower = slug.toLowerCase();
      slugs.push(slug);
      exactLower.add(lower);
      scopeBySlug.set(lower, s);
    }
    for (const s of scopeServers) {
      const slug = this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id);
      const snake = slug.replace(/-/g, "_").toLowerCase();
      const camel = slug.replace(/-([a-z0-9])/gi, (_, ch) => ch.toUpperCase()).toLowerCase();
      for (const alias of [snake, camel]) {
        if (exactLower.has(alias)) continue;
        aliasCounts.set(alias, (aliasCounts.get(alias) || 0) + 1);
        aliasCandidates.push([alias, s]);
      }
    }
    for (const [alias, s] of aliasCandidates) {
      if (aliasCounts.get(alias) === 1 && !scopeBySlug.has(alias)) {
        scopeBySlug.set(alias, s);
      }
    }

    this.#recordStats({ codeExecutionsCount: 1 });
    this.#clearWarmRunnerIdleTimer();
    const child = this.warmRunner || this.#spawnRunner();
    this.warmRunner = null;
    child.ref();
    for (const pipe of child.stdio) pipe?.ref?.();
    this.activeCodeRunners.add(child);
    const runAbort = new AbortController();
    this.codeRunControllers.add(runAbort);

    let upstreamChars = 0;
    let toolCallsUsed = 0;
    const calls = [];
    const stdoutDecoder = new StringDecoder("utf8");
    let stdoutBuf = "";
    let stderrTail = "";
    let finished = false;

    const sendToRunner = (obj) => {
      if (!child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      } catch {
        // Runner already closed
      }
    };

    return new Promise((resolve) => {
      const finish = (mcpResult, status = "failed", diagnostics = {}) => {
        if (finished) return;
        const unfinished = calls.filter((call) => call.status === "pending");
        if (status === "completed" && unfinished.length) {
          status = "incomplete";
          mcpResult = {
            ...mcpResult,
            isError: true,
            content: [...(mcpResult.content || []), { type: "text", text: "Code returned with unawaited MCP calls. Their outcomes may be unknown; do not replay writes automatically." }],
          };
        }
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onExternalAbort);
        runAbort.signal.removeEventListener("abort", onRunAbort);
        this.codeRunControllers.delete(runAbort);
        for (const call of unfinished) {
          call.status = call.dispatched ? "outcome_unknown" : "cancelled";
          call.durationMs = Date.now() - call.startedAt;
        }
        if (status !== "completed" && calls.some((call) => call.dispatched)) {
          mcpResult = {
            ...mcpResult,
            content: [...(mcpResult.content || []), { type: "text", text: "Earlier upstream operations may already have taken effect. Check execution diagnostics and the original operation before retrying any write." }],
          };
        }
        // Measure MCP payloads before Layer 2 compression, excluding diagnostics.
        const returnedChars = JSON.stringify(mcpResult).length;
        const codeSavedChars = status === "completed" && !diagnostics.outputTruncated && !diagnostics.logsTruncated
          ? Math.max(0, upstreamChars - returnedChars) : 0;
        this.#recordStats({ upstreamChars, codeSavedChars });
        const execution = {
          upstreamChars, returnedChars, codeSavedChars,
          id: executionId,
          status,
          durationMs: Date.now() - startedAt,
          toolCallsUsed,
          outputTruncated: Boolean(diagnostics.outputTruncated),
          logsTruncated: Boolean(diagnostics.logsTruncated),
          calls: calls.map(({ dispatched, ...call }) => ({ ...call })),
        };
        this.lastCodeExecution = execution;
        mcpResult = { ...mcpResult, structuredContent: { execution } };
        runAbort.abort();
        // Keep the global slot occupied until the runner has actually exited,
        // then prewarm the next pristine runner so idle timeout starts post-run.
        // Code Mode runners run under --permission without child-process spawning,
        // so direct exit/SIGKILL avoids slow Windows taskkill.exe startup overhead.
        const runnerDone = this.#terminateCodeRunner(child, { graceful: diagnostics?.type === "done" })
          .finally(() => {
            this.activeCodeRunners.delete(child);
            this.#prewarm();
          });
        const compressedResult = this.#applyOutputCompression(mcpResult, {
          serverSlug: endpointSlug === "code" ? "mcp-code" : endpointSlug,
          toolName: "code_execute",
          targetId: overflowScope,
        }).catch(() => mcpResult);
        void Promise.all([runnerDone, compressedResult])
          .then(([, result]) => {
            // Track the actual outgoing payload separately from Layer 1.
            const { structuredContent, ...payload } = result;
            execution.finalReturnedChars = JSON.stringify(payload).length;
            if (structuredContent?.execution) {
              structuredContent.execution.finalReturnedChars = execution.finalReturnedChars;
            }
            resolve(result);
          });
      };

      const onRunAbort = () => finish({ isError: true, content: [{ type: "text", text: requestCancelledError().message }] }, "cancelled");
      const onExternalAbort = () => runAbort.abort();

      const timer = setTimeout(() => {
        const clampNote = wasTimeoutClamped
          ? ` (requested ${Math.round(requestedTimeoutMs)}ms was capped to gateway codeModeTimeoutSec=${Math.round(maxTimeoutMs / 1000)}s)`
          : "";
        finish({
          isError: true,
          content: [{ type: "text", text: `Code Mode execution timed out after ${timeoutMs}ms${clampNote}` }],
        }, "timed_out");
      }, timeoutMs);
      timer.unref?.();
      runAbort.signal.addEventListener("abort", onRunAbort, { once: true });
      signal?.addEventListener("abort", onExternalAbort, { once: true });

      const assertScope = (server = null) => {
        if (finished || runAbort.signal.aborted) throw requestCancelledError();
        if (this.disposed || !this.listening || requestToken !== this.config.token || !this.isCodeModeActiveForEndpoint(endpointSlug)) {
          throw Object.assign(new Error("Code Mode authorization changed during execution"), { code: "GATEWAY_SCOPE_CHANGED" });
        }
        if (server && !(this.#resolveScopeServers(endpointSlug, targetId) || []).some((s) =>
          s.id === server.id && transportSignature(s.transport) === scopeSignatures.get(s.id))) {
          throw Object.assign(new Error(`MCP server "${server.name}" is no longer authorized in this target scope`), { code: "GATEWAY_SCOPE_CHANGED" });
        }
      };

      const handleRpc = async (msg) => {
        if (finished) return;
        let call;
        try {
          assertScope();
          if (msg.op !== "readOverflow" && msg.op !== "listTools" && msg.op !== "callTool") throw new Error(`Unsupported op: ${msg.op}`);
          if (++toolCallsUsed > MAX_CODE_MODE_CALLS) {
            throw new Error(`Exceeded maximum ${MAX_CODE_MODE_CALLS} MCP calls per code_execute run`);
          }
          call = { id: msg.id, operation: msg.op, server: String(msg.server || ""), tool: String(msg.tool || ""), status: "pending", startedAt: Date.now(), dispatched: false };
          calls.push(call);
          if (msg.op === "readOverflow") {
            if (!this.#isOverflowReaderEnabled()) throw new Error("Overflow reader disabled");
            const raw = await readOverflowOutput(this.overflowDir, {
              id: msg.fileId, query: msg.query, offset: msg.offset, limit: msg.limit,
              requestTargetId: overflowScope, strictScope: true,
            });
            assertScope();
            if (!this.#isOverflowReaderEnabled()) throw new Error("Overflow reader disabled");
            call.status = raw.isError ? "tool_error" : "completed";
            call.durationMs = Date.now() - call.startedAt;
            sendToRunner({ type: "rpc-result", id: msg.id, ok: true, result: this.#normalizeMcpResultForCode(raw) });
            return;
          }
          if (msg.op === "listTools") {
            const currentScope = (this.#resolveScopeServers(endpointSlug, targetId) || []).filter((s) => scopeSignatures.get(s.id) === transportSignature(s.transport));
            const searchArgs = {
              server: msg.server,
              query: msg.query,
              ...(Array.isArray(msg.tools) ? { tools: msg.tools } : {}),
              ...(typeof msg.detail === "string" ? { detail: msg.detail } : {}),
              includeSchema: Boolean(msg.includeSchema),
              limit: Number.isFinite(Number(msg.limit)) ? Number(msg.limit) : 100,
            };
            let res = await this.#handleCodeSearchTools(currentScope, searchArgs, runAbort.signal, { singleServerSlug: defaultSlug || null });
            assertScope();
            const latestScope = (this.#resolveScopeServers(endpointSlug, targetId) || []).filter((s) => scopeSignatures.get(s.id) === transportSignature(s.transport));
            if (currentScope.length !== latestScope.length || currentScope.some((s, i) => s.id !== latestScope[i]?.id)) {
              res = await this.#handleCodeSearchTools(latestScope, searchArgs, runAbort.signal, { singleServerSlug: defaultSlug || null });
              assertScope();
            }
            const parsed = JSON.parse(res.content[0].text);
            call.status = "completed";
            call.durationMs = Date.now() - call.startedAt;
            sendToRunner({ type: "rpc-result", id: msg.id, ok: true, result: parsed });
            return;
          }
          if (msg.op === "callTool") {
            const srvKey = String(msg.server || "").trim().toLowerCase();
            const targetSrv = scopeBySlug.get(srvKey);
            if (!targetSrv) {
              throw new Error(`MCP server "${msg.server}" is not hosted in this target scope`);
            }
            assertScope(targetSrv);
            const worker = this.workers.get(targetSrv.id);
            if (!worker) throw new Error(`Worker unavailable for "${targetSrv.name}"`);
            const toolName = String(msg.tool || "").trim();
            if (!toolName || !msg.arguments || typeof msg.arguments !== "object" || Array.isArray(msg.arguments)) {
              throw new Error("A tool name and object arguments are required");
            }
            if (this.config.codeModeReadOnly) {
              await this.#ensureCatalogForServers([targetSrv], runAbort.signal);
              assertScope(targetSrv);
              const cached = this.catalog[targetSrv.id];
              const cachedTools = cached?.transportSig === transportSignature(targetSrv.transport) && Array.isArray(cached.tools)
                ? cached.tools
                : [];
              const toolMeta = cachedTools.find((t) => String(t?.name || "").trim() === toolName) || null;
              const verdict = classifyCodeModeReadOnly(toolName, toolMeta);
              if (!verdict.allowed) {
                call.status = "blocked";
                call.durationMs = Date.now() - call.startedAt;
                sendToRunner({
                  type: "rpc-result",
                  id: msg.id,
                  ok: false,
                  error: `Tool "${targetSrv.name}.${toolName}" is blocked because Code Mode read-only guard is enabled (${verdict.reason}). Use a direct MCP connection or disable read-only guard in Local Gateway settings for write operations.`,
                });
                return;
              }
            }
            let rawRes;
            try {
              rawRes = await worker.request(
                "tools/call",
                {
                  name: toolName,
                  arguments: msg.arguments,
                },
                {
                  countCall: true,
                  timeoutMs: Math.min(Math.max(1, timeoutMs - (Date.now() - startedAt)) + 250, Math.max(DEFAULT_CALL_TIMEOUT_MS, maxTimeoutMs)),
                  signal: runAbort.signal,
                  beforeDispatch: () => { assertScope(targetSrv); call.dispatched = true; },
                  retryOnTransientDisconnect: this.#isCachedToolExplicitlyReadOnly(targetSrv, toolName),
                },
              );
            } catch (err) {
              this.#maybeAutoHealCatalogFromCallError(targetSrv.id, err);
              const errMsg = err instanceof Error ? err.message : String(err);
              const hint = this.#buildCodeCallErrorHint(targetSrv, toolName, errMsg, Boolean(defaultSlug));
              if (hint) {
                const enriched = new Error(`${errMsg}\n${hint}`);
                if (err?.rpcError) enriched.rpcError = err.rpcError;
                throw enriched;
              }
              throw err;
            }
            if (finished) return;
            if (rawRes?.isError) {
              this.#maybeAutoHealCatalogFromCallError(targetSrv.id, rawRes);
              const errText = Array.isArray(rawRes.content)
                ? rawRes.content.map((b) => (b?.type === "text" ? String(b.text || "") : "")).join("\n")
                : "";
              const hint = this.#buildCodeCallErrorHint(targetSrv, toolName, errText, Boolean(defaultSlug));
              if (hint) {
                rawRes = {
                  ...rawRes,
                  content: [...(Array.isArray(rawRes.content) ? rawRes.content : []), { type: "text", text: hint }],
                };
              }
            }
            upstreamChars += JSON.stringify(rawRes ?? null).length;
            call.status = rawRes?.isError ? "tool_error" : "completed";
            call.durationMs = Date.now() - call.startedAt;
            sendToRunner({
              type: "rpc-result",
              id: msg.id,
              ok: true,
              result: this.#normalizeMcpResultForCode(rawRes),
            });
            return;
          }
          sendToRunner({ type: "rpc-result", id: msg.id, ok: false, error: `Unsupported op: ${msg.op}` });
        } catch (err) {
          if (finished) return;
          if (call) {
            call.status = call.dispatched && !err?.rpcError ? "outcome_unknown" : "error";
            call.durationMs = Date.now() - call.startedAt;
            call.error = String(err instanceof Error ? err.message : err).slice(0, 1000);
          }
          sendToRunner({
            type: "rpc-result",
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };

      child.stdout.on("data", (chunk) => {
        if (finished) return;
        stdoutBuf += stdoutDecoder.write(chunk);
        if (Buffer.byteLength(stdoutBuf, "utf8") > MAX_BODY_BYTES) {
          finish({ isError: true, content: [{ type: "text", text: "Code Mode runner message exceeded the transport limit" }] });
          return;
        }
        while (true) {
          if (finished) break;
          const nl = stdoutBuf.indexOf("\n");
          if (nl === -1) break;
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.type === "rpc") {
            void handleRpc(msg);
          } else if (msg.type === "done") {
            if (msg.ok && Array.isArray(msg.contentBlocks)) {
              const content = [];
              if (Array.isArray(msg.logs) && msg.logs.length > 0) {
                content.push({ type: "text", text: `[console]\n${msg.logs.join("\n")}` });
              }
              try {
                for (let i = 0; i < msg.contentBlocks.length; i++) {
                  const block = msg.contentBlocks[i];
                  validateMcpContentBlock(block, i);
                  content.push(block);
                }
              } catch (err) {
                const errParts = [];
                if (Array.isArray(msg.logs) && msg.logs.length > 0) {
                  errParts.push(`[console]\n${msg.logs.join("\n")}`);
                }
                errParts.push(`Error: ${err instanceof Error ? err.message : String(err)}`);
                if (msg.logsTruncated) errParts.push("[Console logs exceeded their hard limit and were truncated.]");
                if (msg.outputTruncated) errParts.push("[Runner error exceeded its hard limit and was truncated before gateway compression.]");
                finish({ isError: true, content: [{ type: "text", text: errParts.join("\n\n") }] }, "failed", msg);
                return;
              }
              if (content.length === 0) {
                content.push({ type: "text", text: "undefined" });
              }
              if (msg.outputTruncated) {
                content.push({ type: "text", text: "[Runner output exceeded its hard limit and was truncated before gateway compression; omitted data is not recoverable from overflow. Return a smaller summary.]" });
              }
              if (msg.logsTruncated) {
                content.push({ type: "text", text: "[Console logs exceeded their hard limit and were truncated.]" });
              }
              finish({ content }, "completed", msg);
              return;
            }
            const parts = [];
            if (Array.isArray(msg.logs) && msg.logs.length > 0) {
              parts.push(`[console]\n${msg.logs.join("\n")}`);
            }
            if (msg.ok) {
              if (msg.output !== null && msg.output !== undefined) {
                parts.push(String(msg.output));
              } else if (parts.length === 0) {
                parts.push("undefined");
              }
              if (msg.outputTruncated) parts.push("[Runner output exceeded its hard limit and was truncated before gateway compression; omitted data is not recoverable from overflow. Return a smaller summary.]");
              if (msg.logsTruncated) parts.push("[Console logs exceeded their hard limit and were truncated.]");
              finish({ content: [{ type: "text", text: parts.join("\n\n") }] }, "completed", msg);
            } else {
              parts.push(`Error: ${msg.error || "Execution failed"}`);
              if (msg.logsTruncated) parts.push("[Console logs exceeded their hard limit and were truncated.]");
              if (msg.outputTruncated) parts.push("[Runner error exceeded its hard limit and was truncated before gateway compression.]");
              finish({ isError: true, content: [{ type: "text", text: parts.join("\n\n") }] }, "failed", msg);
            }
          }
        }
      });

      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
      });

      child.once("error", (err) => {
        finish({
          isError: true,
          content: [{ type: "text", text: `Failed to start Code Mode runner: ${err.message}` }],
        });
      });

      child.once("exit", (code, signal) => {
        if (!finished) {
          finish({
            isError: true,
            content: [
              {
                type: "text",
                text: `Code Mode runner exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ""}`,
              },
            ],
          });
        }
      });

      sendToRunner({
        type: "run",
        code,
        slugs,
        defaultSlug,
        timeoutMs,
        ...(wasTimeoutClamped ? { cappedFromTimeoutMs: Math.round(requestedTimeoutMs) } : {}),
      });
      if (signal?.aborted) runAbort.abort();
    });
  }

  #buildUnifiedLazyToolDefinitions(scopeServers) {
    const serverNames = scopeServers
      .map((s) => this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id))
      .slice(0, 40);
    const serversHint = serverNames.length
      ? ` Available servers: ${serverNames.join(", ")}.`
      : " No hosted MCP servers are currently assigned to this AI target.";
    return [
      {
        name: "hub_search_tools",
        description:
          "Lazy-load discovery for hosted MCP tools. Lists available servers and searches tool names/descriptions " +
          "without loading every schema upfront." + serversHint,
        inputSchema: {
          type: "object",
          properties: {
            server: { type: "string", description: "Optional server slug filter (e.g. \"dbx\" or \"figma-console\")." },
            query: { type: "string", description: "Optional keyword filter across tool names and descriptions." },
            tools: {
              type: "array",
              items: { type: "string" },
              description: "Optional exact tool names (or `<server>__<tool>`) for batch lookup, bypassing fuzzy ranking.",
            },
            detail: {
              type: "string",
              enum: ["brief", "detailed", "full"],
              description:
                "Result verbosity: \"brief\" (names + 160-char summaries), \"detailed\" (default; compact params, full descriptions up to 4,000 chars when <=3 tools match, 240-char summaries otherwise), or \"full\" (untruncated descriptions + full JSON inputSchema).",
            },
            includeSchema: { type: "boolean", description: "Shorthand for detail: \"full\" (includes full untruncated description and JSON inputSchema)." },
            limit: { type: "integer", minimum: 1, maximum: 100, description: `Max tools to return (default ${DEFAULT_UNIFIED_SEARCH_LIMIT}).` },
          },
        },
      },
      {
        name: "hub_describe_tool",
        description:
          "Inspect the full description and JSON inputSchema of a specific hosted MCP tool before calling it. " +
          "Pass either `name` (e.g. \"dbx__dbx_query\") or `{ server, tool }`.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Prefixed tool name `<server>__<tool>`." },
            server: { type: "string", description: "Server slug (when not using `name`)." },
            tool: { type: "string", description: "Original tool name (when not using `name`)." },
          },
        },
      },
      {
        name: "hub_call_tool",
        description:
          "Invoke a hosted MCP tool on demand (waking sleeping local stdio processes automatically). " +
          "Pass either `{ name: \"<server>__<tool>\", arguments }` or `{ server, tool, arguments }`.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Prefixed tool name `<server>__<tool>`." },
            server: { type: "string", description: "Server slug (when not using `name`)." },
            tool: { type: "string", description: "Original tool name (when not using `name`)." },
            arguments: { type: "object", description: "JSON arguments object for the target tool." },
          },
        },
      },
      ...(this.#isOverflowReaderEnabled() ? [this.#buildOverflowReaderToolDefinition()] : []),
    ];
  }

  #resolveLazyToolTarget(scopeServers, args = {}) {
    let serverInput = String(args?.server || "").trim();
    let toolInput = String(args?.tool || "").trim();
    const prefixed = String(args?.name || "").trim();
    if ((!serverInput || !toolInput) && prefixed) {
      const sep = prefixed.indexOf("__");
      if (sep > 0) {
        serverInput = serverInput || prefixed.slice(0, sep);
        toolInput = toolInput || prefixed.slice(sep + 2);
      }
    }
    if (!serverInput || !toolInput) return null;
    const needle = serverInput.toLowerCase();
    const srv = scopeServers.find((s) => {
      const slug = this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id);
      return slug.toLowerCase() === needle || s.name.toLowerCase() === needle;
    });
    if (!srv) return null;
    const slug = this.slugByServerId.get(srv.id) || gatewaySlugForServer(srv.name, srv.id);
    return { server: srv, slug, toolName: toolInput };
  }

  async #handleUnifiedLazySearch(scopeServers, args = {}) {
    await this.#ensureCatalogForServers(scopeServers);
    const serverFilter = String(args?.server || "").trim().toLowerCase();
    const rawQuery = String(args?.query || "").trim();
    const exactTools = Array.isArray(args?.tools) ? args.tools : null;
    const detail = resolveSearchDetail(args);
    const limit = Math.max(1, Math.min(100, Number(args?.limit) || DEFAULT_UNIFIED_SEARCH_LIMIT));

    const serversSummary = [];
    const candidates = [];

    for (const s of scopeServers) {
      const slug = this.slugByServerId.get(s.id) || gatewaySlugForServer(s.name, s.id);
      const cached = this.catalog[s.id];
      const tools = cached?.transportSig === transportSignature(s.transport) && Array.isArray(cached.tools)
        ? cached.tools
        : [];
      serversSummary.push({
        slug,
        name: s.name,
        transport: s.transport?.type || "stdio",
        toolCount: tools.length,
      });
      if (serverFilter && slug.toLowerCase() !== serverFilter && s.name.toLowerCase() !== serverFilter) {
        continue;
      }
      for (const tool of tools) {
        const name = String(tool?.name || "").trim();
        if (!name) continue;
        const paramNames = tool?.inputSchema?.properties && typeof tool.inputSchema.properties === "object"
          ? Object.keys(tool.inputSchema.properties)
          : [];
        candidates.push({
          server: s,
          slug,
          serverName: s.name,
          tool,
          toolName: name,
          description: String(tool?.description || ""),
          paramNames,
        });
      }
    }

    const { totalMatched, selected, notFoundTools } = searchScopedTools(candidates, rawQuery, limit, exactTools);
    const isFull = detail === "full";
    let descriptionsTruncated = false;
    const matches = selected.map((c) => {
      if (isSearchDescriptionTruncated(c.description, detail, selected.length)) {
        descriptionsTruncated = true;
      }
      if (detail === "brief") {
        return {
          server: c.slug,
          name: `${c.slug}__${c.toolName}`,
          tool: c.toolName,
          description: truncateToolDescription(c.description, BRIEF_SEARCH_DESC_MAX_CHARS, { collapseWhitespace: true }),
        };
      }
      const paramsSig = formatCompactParamsSignature(c.tool?.inputSchema, 12);
      const returnsSig = formatCompactOutputType(c.tool?.outputSchema, { maxProps: 10, maxChars: 240 });
      const description = isFull
        ? c.description
        : selected.length <= FOCUSED_SEARCH_FULL_DESC_MAX_MATCHES
          ? truncateToolDescription(c.description, FOCUSED_SEARCH_DESC_MAX_CHARS)
          : truncateToolDescription(c.description, DETAILED_LIST_DESC_MAX_CHARS);
      return {
        server: c.slug,
        name: `${c.slug}__${c.toolName}`,
        tool: c.toolName,
        ...(paramsSig ? { params: `{ ${paramsSig} }` } : {}),
        ...(returnsSig ? { returns: returnsSig } : {}),
        description,
        ...(isFull ? { inputSchema: c.tool.inputSchema || { type: "object" } } : {}),
        ...(isFull && c.tool?.outputSchema && typeof c.tool.outputSchema === "object" ? { outputSchema: c.tool.outputSchema } : {}),
      };
    });
    const truncationMeta = buildSearchTruncationMeta({
      totalMatched,
      returned: matches.length,
      descriptionsTruncated,
      isUnified: true,
    });

    const matchedServersSummary = serverFilter
      ? serversSummary.filter((s) => s.slug.toLowerCase() === serverFilter || s.name.toLowerCase() === serverFilter)
      : serversSummary;
    const responseServers = matchedServersSummary.length > 0 ? matchedServersSummary : serversSummary;

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              servers: responseServers,
              totalMatched,
              returned: matches.length,
              ...(notFoundTools ? { notFoundTools } : {}),
              ...truncationMeta,
              tools: matches,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  async #handleUnifiedLazyDescribe(scopeServers, args = {}) {
    const resolved = this.#resolveLazyToolTarget(scopeServers, args);
    if (!resolved) {
      return {
        isError: true,
        content: [{ type: "text", text: "Provide either `name` (`<server>__<tool>`) or `{ server, tool }` for a scoped server." }],
      };
    }
    await this.#ensureCatalogForServers([resolved.server]);
    const cached = this.catalog[resolved.server.id];
    const tools = cached?.transportSig === transportSignature(resolved.server.transport) && Array.isArray(cached.tools)
      ? cached.tools
      : [];
    const found = tools.find((t) => String(t?.name || "").trim() === resolved.toolName);
    if (!found) {
      return {
        isError: true,
        content: [{ type: "text", text: `Tool "${resolved.toolName}" not found on server "${resolved.slug}".` }],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              server: resolved.slug,
              name: `${resolved.slug}__${found.name}`,
              tool: found.name,
              description: String(found.description || ""),
              inputSchema: found.inputSchema || { type: "object" },
              ...(found.outputSchema && typeof found.outputSchema === "object" ? { outputSchema: found.outputSchema } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  async #handleUnifiedLazyCall(scopeServers, args = {}, targetId = "") {
    const resolved = this.#resolveLazyToolTarget(scopeServers, args);
    if (!resolved) {
      return {
        isError: true,
        content: [{ type: "text", text: "Unknown or out-of-scope server/tool. Call `hub_search_tools` first." }],
      };
    }
    const worker = this.workers.get(resolved.server.id);
    if (!worker) {
      return {
        isError: true,
        content: [{ type: "text", text: `Upstream worker unavailable for "${resolved.slug}".` }],
      };
    }
    const toolArgs = args?.arguments && typeof args.arguments === "object" ? args.arguments : {};
    let rawResult;
    try {
      rawResult = await worker.request(
        "tools/call",
        { name: resolved.toolName, arguments: toolArgs },
        {
          countCall: true,
          retryOnTransientDisconnect: this.#isCachedToolExplicitlyReadOnly(resolved.server, resolved.toolName),
        },
      );
    } catch (err) {
      this.#maybeAutoHealCatalogFromCallError(resolved.server.id, err);
      throw err;
    }
    if (rawResult?.isError) this.#maybeAutoHealCatalogFromCallError(resolved.server.id, rawResult);
    return this.#applyOutputCompression(rawResult, {
      serverSlug: resolved.slug,
      toolName: resolved.toolName,
      targetId,
    });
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

  async #handleJsonRpcMessage(msg, { slug, targetId, sessionId, signal = null }) {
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

    if (method === "notifications/cancelled") {
      if (sessionId) this.codeRequests.get(JSON.stringify([sessionId, params?.requestId]))?.abort();
      return { response: null };
    }
    if (method === "notifications/initialized") {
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
      const newSessionId = sessionId || this.#createSessionId(slug, targetId);
      this.#rememberSession(newSessionId, slug, targetId);
      await this.#maybeProbeColdServerForInitialize(slug, targetId, signal);
      if (signal?.aborted) return { response: null };
      const instructions = this.#buildInitializeInstructions(slug, targetId);
      return {
        sessionId: newSessionId,
        response: isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion,
                capabilities: { tools: { listChanged: true }, prompts: {}, resources: {} },
                serverInfo: {
                  name: slug ? `mcp-sync-hub:${slug}` : "mcp-sync-hub-gateway",
                  version: GATEWAY_VERSION,
                },
                ...(instructions ? { instructions } : {}),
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

    const isCodeEndpoint = slug === "code";
    const isPerServerCode = Boolean(slug && slug !== "code" && scopeServers.length === 1 && this.isPerServerCodeModeActive(scopeServers[0]));
    const useCodeMode = isCodeEndpoint || isPerServerCode;
    const isUnified = !slug;

    if (useCodeMode) {
      if (method === "tools/list") {
        if (isPerServerCode) {
          await this.#ensureCatalogForServers(scopeServers, signal, { sleepAfterProbe: true });
        }
        return {
          response: isNotification
            ? null
            : {
                jsonrpc: "2.0",
                id,
                result: {
                  tools: this.#buildCodeModeToolDefinitions(scopeServers, {
                    singleServerSlug: isPerServerCode ? slug : null,
                  }),
                },
              },
        };
      }
      if (method === "tools/call") {
        const requestedTool = typeof params?.name === "string" ? params.name.trim() : "";
        if (requestedTool === "code_search_tools") {
          const res = await this.#handleCodeSearchTools(scopeServers, params?.arguments, signal, {
            singleServerSlug: isPerServerCode ? slug : null,
          });
          return { response: isNotification ? null : { jsonrpc: "2.0", id, result: res } };
        }
        if (requestedTool === "code_execute") {
          const key = sessionId ? JSON.stringify([sessionId, id]) : null;
          if (key && this.codeRequests.has(key)) {
            return { response: { jsonrpc: "2.0", id, error: { code: -32600, message: "Duplicate active Code Mode request ID" } } };
          }
          const controller = new AbortController();
          const onAbort = () => controller.abort();
          signal?.addEventListener("abort", onAbort, { once: true });
          if (signal?.aborted) controller.abort();
          if (key) this.codeRequests.set(key, controller);
          try {
            const res = await this.#runCodeModeScript(scopeServers, params?.arguments, targetId, controller.signal, slug);
            return { response: isNotification ? null : { jsonrpc: "2.0", id, result: res } };
          } finally {
            signal?.removeEventListener("abort", onAbort);
            if (key) this.codeRequests.delete(key);
          }
        }
        if (requestedTool === "hub_read_overflow" && this.#isOverflowReaderEnabled()) {
          const overflowScope = this.#resolveOverflowScope(slug, targetId, isPerServerCode);
          const res = await this.#handleReadOverflow(params?.arguments, overflowScope);
          return { response: isNotification ? null : { jsonrpc: "2.0", id, result: res } };
        }
        return {
          response: isNotification
            ? null
            : { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown Code Mode tool: ${requestedTool}` } },
        };
      }
      if (isCodeEndpoint) {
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
    }

    if (method === "tools/list") {
      if (isUnified && this.config.unifiedLazyLoad) {
        return {
          response: isNotification
            ? null
            : { jsonrpc: "2.0", id, result: { tools: this.#buildUnifiedLazyToolDefinitions(scopeServers) } },
        };
      }
      await this.#ensureCatalogForServers(scopeServers);
      const { tools } = this.#buildExposedToolsForScope(scopeServers, isUnified);
      if (this.#isOverflowReaderEnabled()) {
        const readerName = tools.some((t) => t.name === "hub_read_overflow")
          ? "mcp_hub_read_overflow"
          : "hub_read_overflow";
        if (!tools.some((t) => t.name === readerName)) {
          tools.push(this.#buildOverflowReaderToolDefinition(readerName));
        }
      }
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

      if (this.#isOverflowReaderEnabled()) {
        const { tools: exposedTools } = isUnified && this.config.unifiedLazyLoad
          ? { tools: [] }
          : this.#buildExposedToolsForScope(scopeServers, isUnified);
        const readerName = exposedTools.some((t) => t.name === "hub_read_overflow")
          ? "mcp_hub_read_overflow"
          : "hub_read_overflow";
        if (requestedTool === readerName) {
          const res = await this.#handleReadOverflow(params?.arguments, targetId);
          return { response: isNotification ? null : { jsonrpc: "2.0", id, result: res } };
        }
      }

      if (isUnified && this.config.unifiedLazyLoad) {
        if (requestedTool === "hub_search_tools") {
          const res = await this.#handleUnifiedLazySearch(scopeServers, params?.arguments);
          return { response: isNotification ? null : { jsonrpc: "2.0", id, result: res } };
        }
        if (requestedTool === "hub_describe_tool") {
          const res = await this.#handleUnifiedLazyDescribe(scopeServers, params?.arguments);
          return { response: isNotification ? null : { jsonrpc: "2.0", id, result: res } };
        }
        if (requestedTool === "hub_call_tool") {
          try {
            const res = await this.#handleUnifiedLazyCall(scopeServers, params?.arguments, targetId);
            return { response: isNotification ? null : { jsonrpc: "2.0", id, result: res } };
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

      const targetServer = scopeServers.find((s) => s.id === targetServerId) || null;
      try {
        const rawResult = await worker.request(
          "tools/call",
          {
            name: upstreamToolName,
            arguments: params?.arguments && typeof params.arguments === "object" ? params.arguments : {},
          },
          {
            countCall: true,
            retryOnTransientDisconnect: this.#isCachedToolExplicitlyReadOnly(targetServer, upstreamToolName),
          },
        );
        if (rawResult?.isError) this.#maybeAutoHealCatalogFromCallError(targetServerId, rawResult);
        const serverSlug = this.slugByServerId.get(targetServerId) || "mcp";
        const { tools: exposedForReader } = this.#buildExposedToolsForScope(scopeServers, isUnified);
        const readerToolName = exposedForReader.some((t) => t.name === "hub_read_overflow")
          ? "mcp_hub_read_overflow"
          : "hub_read_overflow";
        const result = await this.#applyOutputCompression(rawResult, {
          serverSlug,
          toolName: upstreamToolName,
          targetId,
          readerToolName,
        });
        return { response: isNotification ? null : { jsonrpc: "2.0", id, result } };
      } catch (err) {
        this.#maybeAutoHealCatalogFromCallError(targetServerId, err);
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
      if (req.method === "POST" && pathname === "/admin/reset-stats") {
        await this.resetStats();
        return sendJson(200, { ok: true, runtime: await this.getRuntimeSnapshot({ includeMemory: false }) });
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
          timeoutMs: body.timeoutMs,
          deferSleep: Boolean(body.deferSleep),
        });
        return sendJson(200, {
          ok: true,
          toolCount: entry.tools.length,
          tools: entry.tools.map((tool) => ({
            name: String(tool?.name || ""),
            description: String(tool?.description || ""),
          })),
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
        (w) => !w.isRemoteProxy && (w.status === "running" || w.status === "starting"),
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
          codeModeActive: this.isCodeModeEnabled(),
          codeSavedCharsTotal: this.codeSavedCharsTotal,
          upstreamCharsTotal: this.upstreamCharsTotal,
          savedCharsTotal: this.savedCharsTotal,
          compressedCallCount: this.compressedCallCount,
          codeExecutionsCount: this.codeExecutionsCount,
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
    const slugValid =
      slug === null ||
      (slug === "code" ? this.isSharedCodeEndpointEnabled() : this.serverBySlug.has(slug));
    const session = slugValid && sessionId
      ? this.#resolveOrRestoreSession(sessionId, slug, targetId)
      : null;
    if (!slugValid || (sessionId && !session)) {
      res.writeHead(404).end();
      return;
    }

    if (req.method === "DELETE") {
      if (sessionId) {
        this.#revokeSession(sessionId);
        for (const [key, controller] of this.codeRequests) {
          if (JSON.parse(key)[0] === sessionId) controller.abort();
        }
      }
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
    const httpAbort = new AbortController();
    const onClose = () => { if (!res.writableEnded) httpAbort.abort(); };
    res.once("close", onClose);
    res.once("finish", () => res.removeListener("close", onClose));
    if (res.destroyed || req.aborted) httpAbort.abort();

    for (const msg of messages) {
      if (httpAbort.signal.aborted) return;
      if (requestToken !== this.config.token) {
        res.writeHead(401).end();
        return;
      }
      const out = await this.#handleJsonRpcMessage(msg, { slug, targetId, sessionId: responseSessionId, signal: httpAbort.signal });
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
    await Promise.all([
      ...[...this.workers.values()].map((worker) => worker.sleep({ retire: true })),
      ...[...this.activeCodeRunners].map((runner) => killProcessTree(runner)),
    ]);
    this.activeCodeRunners.clear();
    await this.catalogWrites;
    await this.flushStats();
  }
}
