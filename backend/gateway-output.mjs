/**
 * Budget-aware smart tool output compressor + spill-to-file engine for MCP Sync Hub
 * Local Gateway (zero dependencies).
 *
 * - Keeps valid, parseable JSON when the original text block is JSON (progressively trims
 *   long arrays & strings with explicit omission markers).
 * - Preserves head + tail for plain text / markdown / HTML / logs.
 * - Optionally spills the full uncompressed output to `<overflowDir>/msh-*.{json,txt}`
 *   (pretty-printed when JSON <= 2MB for easy line-based read_file/grep, owner-only 0o600,
 *   auto-pruned to latest 20 files / 24h TTL) and appends a concise file-path notice block
 *   so coding agents never lose omitted middle sections.
 * - Reports exact `savedChars` so gateway telemetry can surface token savings.
 */

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, lstat, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteText } from "./file-io.mjs";

const MAX_OVERFLOW_FILES = 20;
const OVERFLOW_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SPILL_CHARS = 10 * 1024 * 1024;
const PRETTY_JSON_LIMIT_CHARS = 2 * 1024 * 1024;
const VALID_OVERFLOW_ID_RE = /^msh-[A-Za-z0-9_-]{4,120}\.(?:json|txt)$/;
const OVERFLOW_INDEX_FILE = "msh-index.json";
const overflowWrites = new Map();

// Serialize each directory's read/modify/write and pruning operations. Different
// directories remain independent, and rejected operations never poison the queue.
function serializeOverflowWrite(overflowDir, operation) {
  const resolved = path.resolve(overflowDir);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const previous = overflowWrites.get(key) || Promise.resolve();
  const result = previous.then(operation);
  const settled = result.catch(() => {}).finally(() => {
    if (overflowWrites.get(key) === settled) overflowWrites.delete(key);
  });
  overflowWrites.set(key, settled);
  return result;
}

async function loadOverflowIndex(overflowDir) {
  try {
    const raw = await readFile(path.join(overflowDir, OVERFLOW_INDEX_FILE), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function saveOverflowIndex(overflowDir, index) {
  await atomicWriteText(path.join(overflowDir, OVERFLOW_INDEX_FILE), JSON.stringify(index, null, 2), { mode: 0o600 });
}

function safeFileSegment(value, fallback = "mcp") {
  const clean = String(value ?? "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return clean || fallback;
}

function formatStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export async function pruneOverflowDir(overflowDir, options = {}) {
  if (!overflowDir) return;
  return serializeOverflowWrite(overflowDir, () => pruneOverflowDirUnlocked(overflowDir, options));
}

async function pruneOverflowDirUnlocked(overflowDir, { maxFiles = MAX_OVERFLOW_FILES, ttlMs = OVERFLOW_TTL_MS } = {}) {
  let entries;
  try {
    entries = await readdir(overflowDir);
  } catch {
    return;
  }
  const now = Date.now();
  const managed = [];
  for (const name of entries) {
    if (name === OVERFLOW_INDEX_FILE || !VALID_OVERFLOW_ID_RE.test(name)) continue;
    const fullPath = path.join(overflowDir, name);
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) continue;
      if (ttlMs > 0 && now - info.mtimeMs > ttlMs) {
        await unlink(fullPath).catch(() => {});
      } else {
        managed.push({ fullPath, mtimeMs: info.mtimeMs });
      }
    } catch {
      // Ignore concurrently deleted files
    }
  }
  const keptNames = new Set(managed.map((m) => path.basename(m.fullPath)));
  if (managed.length > maxFiles) {
    managed.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of managed.slice(maxFiles)) {
      keptNames.delete(path.basename(stale.fullPath));
      await unlink(stale.fullPath).catch(() => {});
    }
  }
  const index = await loadOverflowIndex(overflowDir);
  let indexDirty = false;
  for (const key of Object.keys(index)) {
    if (!keptNames.has(key)) {
      delete index[key];
      indexDirty = true;
    }
  }
  if (indexDirty) {
    await saveOverflowIndex(overflowDir, index);
  }
}

export async function spillFullOutputToFile(overflowDir, rawText, options = {}) {
  if (!overflowDir) return null;
  return serializeOverflowWrite(overflowDir, () => spillFullOutputToFileUnlocked(overflowDir, rawText, options));
}

async function spillFullOutputToFileUnlocked(
  overflowDir,
  rawText,
  { serverSlug = "mcp", toolName = "tool", targetId = "", maxFiles = MAX_OVERFLOW_FILES, ttlMs = OVERFLOW_TTL_MS } = {},
) {
  if (!overflowDir) return null;
  const str = String(rawText ?? "");
  if (!str) return null;
  const bounded =
    str.length > MAX_SPILL_CHARS
      ? `${str.slice(0, MAX_SPILL_CHARS)}\n\n[Truncated at 10MB safety cap by MCP Sync Hub Gateway]`
      : str;

  let ext = "txt";
  let diskContent = bounded;
  const trimmed = bounded.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      ext = "json";
      if (trimmed.length <= PRETTY_JSON_LIMIT_CHARS) {
        diskContent = JSON.stringify(parsed, null, 2);
      }
    } catch {
      ext = "txt";
    }
  }

  await mkdir(overflowDir, { recursive: true });
  const fileName = `msh-${formatStamp()}-${safeFileSegment(serverSlug, "mcp")}-${safeFileSegment(toolName, "tool")}-${randomBytes(3).toString("hex")}.${ext}`;
  const filePath = path.join(overflowDir, fileName);
  await writeFile(filePath, diskContent, { encoding: "utf8", flag: "wx", mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(filePath, 0o600).catch(() => {});
  }
  const index = await loadOverflowIndex(overflowDir);
  index[fileName] = {
    targetId: String(targetId || ""),
    serverSlug: String(serverSlug || ""),
    toolName: String(toolName || ""),
    createdAt: Date.now(),
  };
  try {
    await saveOverflowIndex(overflowDir, index);
  } catch (err) {
    // Do not advertise a file that the scoped reader will be unable to resolve.
    await unlink(filePath).catch(() => {});
    throw err;
  }
  await pruneOverflowDirUnlocked(overflowDir, { maxFiles, ttlMs }).catch(() => {});
  return filePath;
}

function truncateHeadTail(text, budget) {
  const str = String(text ?? "");
  if (str.length <= budget) return str;
  const approxTokens = Math.max(1, Math.round((str.length - budget) / 4));
  const marker = `\n\n...[truncated ${str.length - budget} chars (~${approxTokens} tokens) by MCP Sync Hub Gateway]...\n\n`;
  if (budget <= marker.length + 32) {
    return budget <= 3 ? ".".repeat(Math.max(0, budget)) : `${str.slice(0, budget - 3)}...`;
  }
  const usable = budget - marker.length;
  const headLen = Math.floor(usable * 0.65);
  const tailLen = usable - headLen;
  return `${str.slice(0, headLen)}${marker}${str.slice(str.length - tailLen)}`;
}

function trimJsonValue(value, { maxArrayItems, maxStringChars, maxDepth, depth = 0 }) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && value.length > maxStringChars) {
      const keepHead = Math.max(16, Math.floor(maxStringChars * 0.65));
      const keepTail = Math.max(8, maxStringChars - keepHead - 24);
      const omitted = value.length - keepHead - keepTail;
      return `${value.slice(0, keepHead)}...[${omitted} chars omitted]...${value.slice(value.length - keepTail)}`;
    }
    return value;
  }

  if (depth >= maxDepth) {
    if (Array.isArray(value)) return `[Array(${value.length}) omitted]`;
    return `[Object(${Object.keys(value).length} keys) omitted]`;
  }

  if (Array.isArray(value)) {
    if (value.length <= maxArrayItems) {
      return value.map((item) => trimJsonValue(item, { maxArrayItems, maxStringChars, maxDepth, depth: depth + 1 }));
    }
    const headCount = Math.max(1, Math.ceil(maxArrayItems * 0.7));
    const tailCount = Math.max(1, maxArrayItems - headCount);
    const omitted = value.length - headCount - tailCount;
    const nextOpts = { maxArrayItems, maxStringChars, maxDepth, depth: depth + 1 };
    return [
      ...value.slice(0, headCount).map((item) => trimJsonValue(item, nextOpts)),
      `...[${omitted} items omitted from ${value.length}]...`,
      ...value.slice(value.length - tailCount).map((item) => trimJsonValue(item, nextOpts)),
    ];
  }

  const keys = Object.keys(value);
  const maxKeys = Math.max(12, maxArrayItems * 3);
  const out = Object.create(null);
  const nextOpts = { maxArrayItems, maxStringChars, maxDepth, depth: depth + 1 };
  const limit = Math.min(keys.length, maxKeys);
  for (let i = 0; i < limit; i++) {
    const k = keys[i];
    out[k] = trimJsonValue(value[k], nextOpts);
  }
  if (keys.length > limit) {
    out.__truncated_keys__ = `${keys.length - limit} keys omitted (total ${keys.length})`;
  }
  return out;
}

export function compressTextPayload(text, maxChars) {
  const str = String(text ?? "");
  const budget = Math.floor(Number(maxChars) || 0);
  if (budget <= 0 || str.length <= budget) {
    return { text: str, savedChars: 0, compressed: false };
  }

  const trimmed = str.trim();
  const looksJson =
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"));

  if (looksJson) {
    try {
      const parsed = JSON.parse(trimmed);
      const basePasses = [
        { maxArrayItems: 40, maxStringChars: 1200, maxDepth: 8 },
        { maxArrayItems: 16, maxStringChars: 500, maxDepth: 6 },
        { maxArrayItems: 6, maxStringChars: 220, maxDepth: 5 },
        { maxArrayItems: 3, maxStringChars: 120, maxDepth: 4 },
        { maxArrayItems: 2, maxStringChars: 64, maxDepth: 3 },
      ];
      const dynamicPasses = [];
      const seenStringCaps = new Set(basePasses.map((p) => p.maxStringChars));
      for (const ratio of [0.85, 0.55, 0.35, 0.2, 0.11]) {
        const cap = Math.floor(budget * ratio);
        if (cap <= 1200 || seenStringCaps.has(cap)) continue;
        seenStringCaps.add(cap);
        dynamicPasses.push({
          maxArrayItems: ratio >= 0.5 ? 100 : 60,
          maxStringChars: cap,
          maxDepth: 10,
        });
      }
      const passes = [...dynamicPasses, ...basePasses];
      for (const opts of passes) {
        const candidate = JSON.stringify(trimJsonValue(parsed, opts));
        if (candidate.length <= budget) {
          return {
            text: candidate,
            savedChars: Math.max(0, str.length - candidate.length),
            compressed: true,
          };
        }
      }
      // Guarantee valid JSON fallback strictly within budget even for extreme flat objects
      const baseWithPreviewLen = JSON.stringify({
        __truncated__: true,
        originalChars: str.length,
        preview: "",
      }).length;
      const maxPreviewRawLen = Math.max(0, budget - baseWithPreviewLen);
      if (maxPreviewRawLen > 0) {
        const direct = JSON.stringify({
          __truncated__: true,
          originalChars: str.length,
          preview: truncateHeadTail(trimmed, maxPreviewRawLen),
        });
        if (direct.length <= budget) {
          return {
            text: direct,
            savedChars: Math.max(0, str.length - direct.length),
            compressed: true,
          };
        }
        let lo = 1;
        let hi = maxPreviewRawLen - 1;
        let best = null;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const cand = JSON.stringify({
            __truncated__: true,
            originalChars: str.length,
            preview: truncateHeadTail(trimmed, mid),
          });
          if (cand.length <= budget) {
            best = cand;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (best) {
          return {
            text: best,
            savedChars: Math.max(0, str.length - best.length),
            compressed: true,
          };
        }
      }
      const minimalWithCount = JSON.stringify({
        __truncated__: true,
        originalChars: str.length,
      });
      if (minimalWithCount.length <= budget) {
        return {
          text: minimalWithCount,
          savedChars: Math.max(0, str.length - minimalWithCount.length),
          compressed: true,
        };
      }
      const minimal = '{"__truncated__":true}';
      if (minimal.length <= budget) {
        return {
          text: minimal,
          savedChars: Math.max(0, str.length - minimal.length),
          compressed: true,
        };
      }
      const containerFallback = budget >= 2 ? (Array.isArray(parsed) ? "[]" : "{}") : "0";
      return {
        text: containerFallback,
        savedChars: Math.max(0, str.length - containerFallback.length),
        compressed: containerFallback.length < str.length,
      };
    } catch {
      // Fall back to plain-text head/tail truncation when not valid JSON
    }
  }

  const out = truncateHeadTail(str, budget);
  return {
    text: out,
    savedChars: Math.max(0, str.length - out.length),
    compressed: out.length < str.length,
  };
}

/**
 * Compress an MCP `tools/call` result (`{ content: [...], isError?: boolean }`)
 * while preserving non-text blocks (images/audio/resources) intact.
 */
export function compressToolCallResult(result, maxChars) {
  const budget = Math.floor(Number(maxChars) || 0);
  if (budget <= 0 || !result || typeof result !== "object") {
    return { result, savedChars: 0, compressed: false };
  }

  let savedChars = 0;
  let compressed = false;
  let nextResult = result;

  // 1. Compress `content` text blocks with strict total budget enforcement
  if (Array.isArray(result.content)) {
    let totalTextChars = 0;
    let textCount = 0;
    for (const block of result.content) {
      if (block && block.type === "text" && typeof block.text === "string") {
        totalTextChars += block.text.length;
        textCount++;
      }
    }
    if (textCount > 0 && totalTextChars > budget) {
      let remainingBudget = budget;
      let remainingTextChars = totalTextChars;
      let remainingTextBlocks = textCount;
      const nextContent = [];
      let collapsedBlocks = 0;
      let collapsedChars = 0;

      for (const block of result.content) {
        if (!block || block.type !== "text" || typeof block.text !== "string") {
          nextContent.push(block);
          continue;
        }
        const origLen = block.text.length;
        remainingTextBlocks--;
        remainingTextChars -= origLen;

        if (remainingBudget <= 96 && nextContent.some((b) => b && b.type === "text")) {
          collapsedBlocks++;
          collapsedChars += origLen;
          savedChars += origLen;
          compressed = true;
          continue;
        }

        const proportional = Math.floor((origLen / Math.max(1, origLen + remainingTextChars)) * remainingBudget);
        const reserveForRest = Math.min(remainingTextBlocks * 64, Math.floor(remainingBudget * 0.4));
        const share = Math.max(
          Math.min(64, remainingBudget),
          Math.min(origLen, remainingBudget - reserveForRest, Math.max(64, proportional)),
        );
        const out = compressTextPayload(block.text, share);
        const finalText = out.text.length > remainingBudget
          ? (remainingBudget > 0 ? compressTextPayload(out.text, remainingBudget).text : "")
          : out.text;
        const delta = Math.max(0, origLen - finalText.length);
        if (delta > 0) {
          compressed = true;
          savedChars += delta;
        }
        remainingBudget = Math.max(0, remainingBudget - finalText.length);
        nextContent.push({ ...block, text: finalText });
      }

      if (collapsedBlocks > 0) {
        const note = `...[${collapsedBlocks} additional text block(s), ${collapsedChars} chars omitted]...`;
        // The omission notice is part of the same budget, not extra output.
        const noticeBudget = Math.min(note.length, budget);
        let toReclaim = Math.max(0, noticeBudget - remainingBudget);
        for (let i = nextContent.length - 1; i >= 0 && toReclaim > 0; i--) {
          const block = nextContent[i];
          if (block?.type !== "text" || typeof block.text !== "string") continue;
          const targetLen = Math.max(0, block.text.length - toReclaim);
          const nextText = targetLen > 0 ? compressTextPayload(block.text, targetLen).text : "";
          const actualReclaimed = Math.max(0, block.text.length - nextText.length);
          nextContent[i] = { ...block, text: nextText };
          toReclaim = Math.max(0, toReclaim - actualReclaimed);
          savedChars += actualReclaimed;
        }
        const notice = truncateHeadTail(note, noticeBudget);
        nextContent.push({ type: "text", text: notice });
        savedChars = Math.max(0, savedChars - notice.length);
      }

      if (compressed) {
        nextResult = { ...nextResult, content: nextContent };
      }
    }
  }

  // 2. Also compress MCP 2025 `structuredContent` when present and oversized
  if (nextResult.structuredContent !== undefined && nextResult.structuredContent !== null && typeof nextResult.structuredContent === "object") {
    try {
      const rawStructured = JSON.stringify(nextResult.structuredContent);
      if (rawStructured.length > budget) {
        const out = compressTextPayload(rawStructured, budget);
        if (out.compressed) {
          try {
            const trimmedObj = JSON.parse(out.text);
            nextResult = { ...nextResult, structuredContent: trimmedObj };
            savedChars += out.savedChars;
            compressed = true;
          } catch {
            // Keep original structuredContent if fallback is not parseable
          }
        }
      }
    } catch {
      // Ignore non-serializable structuredContent
    }
  }

  if (!compressed) return { result, savedChars: 0, compressed: false };
  return {
    result: nextResult,
    savedChars,
    compressed: true,
  };
}

/**
 * Async wrapper around `compressToolCallResult` that also saves the full uncompressed
 * text payload to `<overflowDir>` (when provided) and appends a trailing notice block
 * with the saved path so coding agents can inspect omitted sections via read_file/grep
 * without breaking JSON validity in the primary content block.
 */
export async function compressToolCallResultWithSpill(
  result,
  maxChars,
  {
    overflowDir = "",
    serverSlug = "mcp",
    toolName = "tool",
    targetId = "",
    readerToolName = "hub_read_overflow",
    maxFiles = MAX_OVERFLOW_FILES,
    ttlMs = OVERFLOW_TTL_MS,
  } = {},
) {
  const compressed = compressToolCallResult(result, maxChars);
  if (!compressed.compressed || !overflowDir) {
    return { ...compressed, overflowPath: null, overflowId: null };
  }

  const rawTextBlocks = Array.isArray(result?.content)
    ? result.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text)
    : [];
  let fullRaw = rawTextBlocks.length === 1 ? rawTextBlocks[0] : rawTextBlocks.join("\n\n---\n\n");
  if (!fullRaw && result?.structuredContent !== undefined) {
    try { fullRaw = JSON.stringify(result.structuredContent, null, 2); } catch { fullRaw = ""; }
  } else if (result?.structuredContent !== undefined && rawTextBlocks.length > 0) {
    try {
      const sc = JSON.stringify(result.structuredContent);
      if (sc.length > maxChars) {
        fullRaw = `${fullRaw}\n\n--- structuredContent ---\n\n${JSON.stringify(result.structuredContent, null, 2)}`;
      }
    } catch { /* ignore */ }
  }
  const compressedChars = (Array.isArray(compressed.result.content) ? compressed.result.content : [])
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .reduce((sum, b) => sum + b.text.length, 0);

  let overflowPath = null;
  try {
    overflowPath = await spillFullOutputToFile(overflowDir, fullRaw, {
      serverSlug,
      toolName,
      targetId,
      maxFiles,
      ttlMs,
    });
  } catch {
    overflowPath = null;
  }

  if (!overflowPath) {
    return { ...compressed, overflowPath: null, overflowId: null };
  }

  const overflowId = path.basename(overflowPath);
  const approxSavedTokens = Math.max(1, Math.round(compressed.savedChars / 4));
  const noticeBlock = {
    type: "text",
    text:
      `[MCP Sync Hub Gateway] Output compressed from ${fullRaw.length} to ${compressedChars} chars ` +
      `(~${approxSavedTokens} tokens saved).\n` +
      `To inspect omitted sections:\n` +
      `- Preferred (works in any client/sandbox): call ${readerToolName}({ id: ${JSON.stringify(overflowId)}, query: "keyword" }) ` +
      `or ${readerToolName}({ id: ${JSON.stringify(overflowId)}, offset: 0, limit: 8000 })\n` +
      `- Or read the local file directly: ${overflowPath}`,
  };
  const existingContent = Array.isArray(compressed.result.content) ? compressed.result.content : [];
  return {
    ...compressed,
    overflowPath,
    overflowId,
    result: {
      ...compressed.result,
      content: [...existingContent, noticeBlock],
    },
  };
}

/**
 * Safely read or search a previously spilled overflow file by strict basename ID.
 * Rejects any path separator or non-gateway filename so callers can never read arbitrary files,
 * and enforces targetId isolation when the overflow record belongs to a specific AI target.
 */
export async function readOverflowOutput(
  overflowDir,
  { id = "", query = "", offset = 0, limit = 8000, requestTargetId = "", strictScope = false } = {},
) {
  if (!overflowDir) {
    return {
      isError: true,
      content: [{ type: "text", text: "Overflow cache directory is not configured on this gateway." }],
    };
  }
  const cleanId = String(id ?? "").trim();
  if (cleanId === OVERFLOW_INDEX_FILE || !VALID_OVERFLOW_ID_RE.test(cleanId)) {
    return {
      isError: true,
      content: [{ type: "text", text: "Invalid overflow ID. Pass the exact `msh-*.json` or `msh-*.txt` ID from the gateway notice." }],
    };
  }
  const reqTarget = String(requestTargetId ?? "").trim();
  if (strictScope || reqTarget) {
    const index = await loadOverflowIndex(overflowDir);
    const meta = index[cleanId];
    if (strictScope && !meta) {
      return {
        isError: true,
        content: [{ type: "text", text: `Overflow file "${cleanId}" is not indexed or has expired.` }],
      };
    }
    if ((strictScope || meta?.targetId) && meta?.targetId !== reqTarget) {
      return {
        isError: true,
        content: [{ type: "text", text: `Access denied: overflow "${cleanId}" belongs to a different AI target scope.` }],
      };
    }
  }
  const filePath = path.join(overflowDir, cleanId);
  let fullText;
  try {
    if (!(await lstat(filePath)).isFile()) throw new Error("Expected a regular overflow file");
    fullText = await readFile(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        isError: true,
        content: [{ type: "text", text: `Overflow file "${cleanId}" not found or already expired.` }],
      };
    }
    return {
      isError: true,
      content: [{ type: "text", text: `Failed to read overflow file "${cleanId}": ${err?.message || err}` }],
    };
  }

  const parsedLimit = Number(limit);
  const safeLimit = Number.isFinite(parsedLimit)
    ? Math.max(500, Math.min(32_000, Math.round(parsedLimit)))
    : 8000;
  const searchStr = String(query ?? "").trim();

  if (searchStr) {
    const needle = searchStr.toLowerCase();
    const lines = fullText.split(/\r?\n/);
    const matches = [];
    let totalMatchedLines = 0;
    let budgetUsed = 0;
    let lastEndLine = -1;

    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].toLowerCase().includes(needle)) continue;
      totalMatchedLines++;
      if (matches.length >= 40 || budgetUsed >= safeLimit) continue;
      const start = Math.max(0, i - 2);
      const end = Math.min(lines.length - 1, i + 2);
      if (start <= lastEndLine && matches.length > 0) {
        // Merge overlapping context into previous snippet
        const prev = matches[matches.length - 1];
        const extra = lines.slice(lastEndLine + 1, end + 1).join("\n");
        if (extra && budgetUsed + extra.length <= safeLimit) {
          prev.endLine = end + 1;
          prev.text = `${prev.text}\n${extra}`;
          budgetUsed += extra.length + 1;
          lastEndLine = end;
        }
        continue;
      }
      let snippet = lines.slice(start, end + 1).join("\n");
      if (snippet.length > Math.max(400, safeLimit - budgetUsed)) {
        // Long single-line match: center window around match
        const idx = lines[i].toLowerCase().indexOf(needle);
        const win = Math.max(200, Math.min(1200, safeLimit - budgetUsed));
        const s0 = Math.max(0, idx - Math.floor(win * 0.35));
        snippet = lines[i].slice(s0, s0 + win);
      }
      matches.push({ startLine: start + 1, endLine: end + 1, text: snippet });
      budgetUsed += snippet.length + 40;
      lastEndLine = end;
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              id: cleanId,
              query: searchStr,
              totalChars: fullText.length,
              totalLines: lines.length,
              matchedLines: totalMatchedLines,
              returnedSnippets: matches.length,
              matches,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  const parsedOffset = Number(offset);
  const safeOffset = Number.isFinite(parsedOffset) ? Math.max(0, Math.min(fullText.length, Math.floor(parsedOffset))) : 0;
  const slice = fullText.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + slice.length;
  const hasMore = nextOffset < fullText.length;

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            id: cleanId,
            totalChars: fullText.length,
            offset: safeOffset,
            returnedChars: slice.length,
            hasMore,
            ...(hasMore ? { nextOffset } : {}),
            content: slice,
          },
          null,
          2,
        ),
      },
    ],
  };
}
