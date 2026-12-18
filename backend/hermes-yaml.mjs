/**
 * Surgical YAML parser & updater for Hermes Agent (`~/.hermes/config.yaml`) `mcp_servers` mapping.
 *
 * Preserves every unrelated top-level setting, comment, anchor, and formatting byte-for-byte
 * while updating only the `mcp_servers:` section. Zero external dependencies.
 */

import { cleanStringMap, normalizeTransport, setOwnValue } from "../shared/models.mjs";
import {
  containsYamlAnchorOrAlias,
  isDashItemStart,
  isYamlDocumentEnd,
  measureIndent,
  parseYamlBlock,
  serializeYamlNode,
  splitKeyValue,
  stripYamlInlineComment,
} from "./dsh-yaml.mjs";

const STDIO_KEYS = new Set(["command", "args", "env", "cwd"]);
const HTTP_KEYS = new Set(["url", "headers"]);

/**
 * Split a top-level YAML mapping document (`~/.hermes/config.yaml`) into lossless sections,
 * locating the `mcp_servers` block (if any) without parsing unrelated top-level keys.
 * Throws if the non-empty file is not a YAML mapping (e.g. a sequence or tab-indented syntax).
 */
function locateHermesMcpSection(yamlText) {
  let text = String(yamlText ?? "");
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (!text.trim()) {
    return { eol, lines: [], sectionStart: -1, sectionEnd: -1, isEmptyFlow: false };
  }

  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let firstContentIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed === "---") continue;
    firstContentIdx = i;
    break;
  }

  if (firstContentIdx === -1) {
    return { eol, lines, sectionStart: -1, sectionEnd: -1, isEmptyFlow: false };
  }

  const firstStripped = stripYamlInlineComment(lines[firstContentIdx]).trim();
  if (firstStripped === "{}") {
    for (let k = firstContentIdx + 1; k < lines.length; k++) {
      const tr = lines[k].trim();
      if (tr !== "" && !tr.startsWith("#") && !isYamlDocumentEnd(lines[k])) {
        throw new Error(`YAML parse error at line ${k + 1}: unexpected content after empty mapping {}`);
      }
    }
    return {
      eol,
      lines: [...lines.slice(0, firstContentIdx), ...lines.slice(firstContentIdx + 1)],
      sectionStart: -1,
      sectionEnd: -1,
      isEmptyFlow: true,
    };
  }

  const firstIndent = measureIndent(lines[firstContentIdx], firstContentIdx + 1);
  if (firstIndent !== 0 || isDashItemStart(firstStripped) || !splitKeyValue(firstStripped)) {
    throw new Error(
      `YAML parse error at line ${firstContentIdx + 1}: Hermes config.yaml root must be a YAML mapping`,
    );
  }

  let sectionStart = -1;
  let sectionEnd = -1;
  let lastContentInSection = -1;
  let activeTopKey = "";
  let documentEnded = false;

  for (let i = firstContentIdx; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (isYamlDocumentEnd(line)) {
      documentEnded = true;
      continue;
    }
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    if (documentEnded) {
      throw new Error(`YAML parse error at line ${i + 1}: unexpected content after document end`);
    }

    const indent = measureIndent(line, i + 1);
    const stripped = stripYamlInlineComment(line).trim();

    if (indent === 0) {
      if (isDashItemStart(stripped)) {
        // PyYAML's default safe_dump emits mapping sequences at indent 0 (e.g. `skills:\n- git`).
        // Allow column-0 sequence items when nested under an unrelated top-level mapping key.
        if (activeTopKey && activeTopKey !== "mcp_servers") {
          continue;
        }
        throw new Error(`YAML parse error at line ${i + 1}: unexpected top-level sequence item in YAML mapping`);
      }
      if (sectionStart !== -1 && sectionEnd === -1) {
        sectionEnd = lastContentInSection + 1;
      }
      const kv = splitKeyValue(stripped);
      if (!kv) {
        throw new Error(`YAML parse error at line ${i + 1}: expected top-level "key: value" mapping`);
      }
      activeTopKey = kv.key;
      if (kv.key === "mcp_servers") {
        sectionStart = i;
        sectionEnd = -1;
        lastContentInSection = i;
      }
    } else if (sectionStart !== -1 && sectionEnd === -1) {
      lastContentInSection = i;
    }
  }

  if (sectionStart !== -1 && sectionEnd === -1) {
    sectionEnd = lastContentInSection + 1;
  }

  return { eol, lines, sectionStart, sectionEnd, isEmptyFlow: false };
}

/**
 * Parse all `mcp_servers.<name>` entries from a Hermes `~/.hermes/config.yaml` file.
 * Returns `{ [name]: { name, enabled, transport } }`.
 */
export function parseHermesMcpServers(yamlText, options = {}) {
  const { strict = false, onInvalidEntry = null } = options ?? {};
  const { lines, sectionStart, sectionEnd } = locateHermesMcpSection(yamlText);
  if (sectionStart === -1) return {};

  const blockLines = lines.slice(sectionStart, sectionEnd);
  const parsed = parseYamlBlock(blockLines, 0, sectionStart + 1);
  const section = parsed.value?.mcp_servers;
  if (strict && section !== undefined && section !== null && (typeof section !== "object" || Array.isArray(section))) {
    throw new Error("YAML parse error: mcp_servers must be a mapping");
  }
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    return {};
  }

  const servers = {};
  for (const [name, entry] of Object.entries(section)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      if (strict) throw new Error(`Invalid MCP "${name}": entry must be a mapping`);
      if (typeof onInvalidEntry === "function") onInvalidEntry(name);
      continue;
    }
    try {
      const transport = normalizeTransport({
        type: typeof entry.type === "string" ? entry.type : entry.transport,
        command: entry.command,
        args: entry.args,
        env: entry.env,
        cwd: entry.cwd,
        url: entry.url,
        headers: entry.headers,
      });
      setOwnValue(servers, name, {
        name,
        enabled: entry.enabled !== false && entry.disabled !== true,
        transport,
      });
    } catch (err) {
      if (strict) throw new Error(`Invalid MCP "${name}": ${err instanceof Error ? err.message : String(err)}`);
      if (typeof onInvalidEntry === "function") onInvalidEntry(name);
      // Skip malformed single server entry without breaking the rest
    }
  }
  return servers;
}

/**
 * Build a Hermes `mcp_servers.<name>` entry while preserving extra Hermes-specific fields
 * (e.g. `timeout`, `tools`, `auth`, `connect_timeout`) and stripping cross-transport fields.
 */
function buildHermesServerEntry(server, existing = null) {
  const t = server.transport;
  const extras = {};
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    for (const [k, v] of Object.entries(existing)) {
      if (k === "enabled" || k === "disabled" || k === "type" || k === "transport") continue;
      if (STDIO_KEYS.has(k) || HTTP_KEYS.has(k)) continue;
      setOwnValue(extras, k, v);
    }
  }

  if (t.type === "stdio") {
    const env = cleanStringMap(t.env);
    return {
      command: t.command,
      ...(t.args?.length ? { args: [...t.args] } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(t.cwd ? { cwd: t.cwd } : {}),
      enabled: server.enabled !== false,
      ...extras,
    };
  }

  const headers = cleanStringMap(t.headers);
  return {
    url: t.url,
    ...(Object.keys(headers).length ? { headers } : {}),
    enabled: server.enabled !== false,
    ...extras,
  };
}

/**
 * Surgically update Hermes `~/.hermes/config.yaml` `mcp_servers` section:
 *  - `upserts`: `{ [name]: canonicalServer }`
 *  - `removals`: iterable of server names to remove
 * Leaves all unrelated top-level keys, comments, and formatting untouched byte-for-byte.
 */
export function updateHermesYaml(originalText, upserts, removals) {
  const { eol, lines, sectionStart, sectionEnd } = locateHermesMcpSection(originalText);
  const removeSet = new Set(removals ?? []);
  const upsertEntries = Object.entries(upserts ?? {});
  const upsertMap = new Map(upsertEntries);

  let existingMap = {};
  if (sectionStart !== -1) {
    const blockLines = lines.slice(sectionStart, sectionEnd);
    const parsed = parseYamlBlock(blockLines, 0, sectionStart + 1);
    const section = parsed.value?.mcp_servers;
    if (section != null) {
      if (typeof section !== "object" || Array.isArray(section)) {
        throw new Error("YAML parse error: mcp_servers must be a mapping");
      }
      existingMap = { ...section };
    }
  }

  let changed = false;
  for (const name of removeSet) {
    if (upsertMap.has(name)) continue;
    if (Object.prototype.hasOwnProperty.call(existingMap, name)) {
      delete existingMap[name];
      changed = true;
    }
  }
  for (const [name, server] of upsertEntries) {
    setOwnValue(existingMap, name, buildHermesServerEntry(server, Object.hasOwn(existingMap, name) ? existingMap[name] : undefined));
    changed = true;
  }

  if (!changed) return String(originalText ?? "");

  if (sectionStart !== -1 && containsYamlAnchorOrAlias(lines.slice(sectionStart, sectionEnd))) {
    throw new Error(
      "YAML update refused: Hermes mcp_servers section contains YAML anchors or aliases (&/*) that cannot be rewritten losslessly",
    );
  }

  const nextSectionLines = serializeYamlNode({ mcp_servers: existingMap }, 0);

  let outLines;
  if (sectionStart !== -1) {
    outLines = [...lines.slice(0, sectionStart), ...nextSectionLines, ...lines.slice(sectionEnd)];
  } else {
    const documentEnd = lines.findIndex(isYamlDocumentEnd);
    const insertAt = documentEnd === -1 ? lines.length : documentEnd;
    outLines = lines.slice(0, insertAt);
    while (outLines.length > 0 && outLines[outLines.length - 1].trim() === "") {
      outLines.pop();
    }
    if (outLines.length > 0) outLines.push("");
    outLines.push(...nextSectionLines, ...lines.slice(insertAt));
  }

  return outLines.join(eol) + eol;
}
