/**
 * Persistent gateway token-savings & call-activity statistics helper.
 *
 * Stores lifetime totals alongside local-calendar daily buckets (pruned to a
 * rolling retention window) so metrics survive restarts, extension updates,
 * gateway toggles, and built-in <-> daemon runtime switches.
 */

export const GATEWAY_STATS_VERSION = 1;
export const GATEWAY_STATS_RETENTION_DAYS = 90;

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BUCKET_KEYS = [
  "codeSavedChars",
  "upstreamChars",
  "savedChars",
  "compressedCallCount",
  "codeExecutionsCount",
  "callCount",
];

function toNonNegInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

export function formatLocalDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return formatLocalDateKey(new Date());
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseDateKeyUtcDayNumber(key) {
  const m = typeof key === "string" ? key.match(DATE_KEY_RE) : null;
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(utc / 86_400_000);
}

export function createEmptyStatsBucket() {
  return {
    codeSavedChars: 0,
    upstreamChars: 0,
    savedChars: 0,
    compressedCallCount: 0,
    codeExecutionsCount: 0,
    callCount: 0,
  };
}

export function normalizeStatsBucket(raw) {
  const bucket = createEmptyStatsBucket();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bucket;
  for (const key of BUCKET_KEYS) {
    bucket[key] = toNonNegInt(raw[key]);
  }
  return bucket;
}

export function isStatsBucketEmpty(bucket) {
  if (!bucket || typeof bucket !== "object") return true;
  for (const key of BUCKET_KEYS) {
    if (toNonNegInt(bucket[key]) > 0) return false;
  }
  return true;
}

export function addStatsBucket(target, delta) {
  if (!target || typeof target !== "object" || !delta || typeof delta !== "object") return false;
  let changed = false;
  for (const key of BUCKET_KEYS) {
    const inc = toNonNegInt(delta[key]);
    if (inc > 0) {
      target[key] = toNonNegInt(target[key]) + inc;
      changed = true;
    }
  }
  return changed;
}

function addIntoBucket(target, delta) {
  return addStatsBucket(target, delta);
}

export function createEmptyGatewayStats() {
  return {
    version: GATEWAY_STATS_VERSION,
    since: null,
    updatedAt: null,
    totals: createEmptyStatsBucket(),
    daily: {},
  };
}

export function pruneGatewayStatsDaily(daily, now = new Date(), retentionDays = GATEWAY_STATS_RETENTION_DAYS) {
  const result = {};
  if (!daily || typeof daily !== "object" || Array.isArray(daily)) return result;
  const todayDay = parseDateKeyUtcDayNumber(formatLocalDateKey(now));
  const keepDays = Math.max(1, toNonNegInt(retentionDays) || GATEWAY_STATS_RETENTION_DAYS);
  const minDay = todayDay - (keepDays - 1);
  // Allow up to +1 day for minor local timezone/clock shifts while dropping bogus future dates.
  const maxDay = todayDay + 1;

  for (const [key, rawBucket] of Object.entries(daily)) {
    const dayNum = parseDateKeyUtcDayNumber(key);
    if (dayNum === null || dayNum < minDay || dayNum > maxDay) continue;
    const bucket = normalizeStatsBucket(rawBucket);
    if (!isStatsBucketEmpty(bucket)) {
      result[key] = bucket;
    }
  }
  return result;
}

export function normalizeGatewayStats(raw, now = new Date()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyGatewayStats();
  }
  const daily = pruneGatewayStatsDaily(raw.daily, now);
  const totals = normalizeStatsBucket(raw.totals);

  // Ensure lifetime totals are never lower than the sum of retained daily buckets.
  const dailySum = createEmptyStatsBucket();
  let earliestDailyKey = null;
  for (const [key, bucket] of Object.entries(daily)) {
    addIntoBucket(dailySum, bucket);
    if (!earliestDailyKey || key < earliestDailyKey) earliestDailyKey = key;
  }
  for (const key of BUCKET_KEYS) {
    if (totals[key] < dailySum[key]) totals[key] = dailySum[key];
  }

  let since = typeof raw.since === "string" && parseDateKeyUtcDayNumber(raw.since) !== null
    ? raw.since
    : null;
  if (earliestDailyKey && (!since || earliestDailyKey < since)) {
    since = earliestDailyKey;
  }
  if (isStatsBucketEmpty(totals) && Object.keys(daily).length === 0) {
    since = null;
  }

  const updatedAt =
    typeof raw.updatedAt === "string" && !Number.isNaN(Date.parse(raw.updatedAt))
      ? raw.updatedAt
      : null;

  return {
    version: GATEWAY_STATS_VERSION,
    since,
    updatedAt,
    totals,
    daily,
  };
}

export function recordGatewayStats(stats, delta, now = new Date()) {
  const target = stats && typeof stats === "object" ? stats : createEmptyGatewayStats();
  if (!target.totals || typeof target.totals !== "object") target.totals = createEmptyStatsBucket();
  if (!target.daily || typeof target.daily !== "object") target.daily = {};

  const normalizedDelta = normalizeStatsBucket(delta);
  if (isStatsBucketEmpty(normalizedDelta)) return false;

  const currentNow = now instanceof Date ? now : new Date(now);
  const todayKey = formatLocalDateKey(currentNow);
  addIntoBucket(target.totals, normalizedDelta);
  if (!target.daily[todayKey]) target.daily[todayKey] = createEmptyStatsBucket();
  addIntoBucket(target.daily[todayKey], normalizedDelta);

  if (!target.since || todayKey < target.since) {
    target.since = todayKey;
  }
  target.updatedAt = currentNow.toISOString();
  target.daily = pruneGatewayStatsDaily(target.daily, currentNow);
  return true;
}

export function summarizeGatewayStats(rawStats, now = new Date()) {
  const stats = normalizeGatewayStats(rawStats, now);
  const currentNow = now instanceof Date ? now : new Date(now);
  const todayKey = formatLocalDateKey(currentNow);
  const todayDay = parseDateKeyUtcDayNumber(todayKey);

  const today = createEmptyStatsBucket();
  const last7d = createEmptyStatsBucket();
  const last30d = createEmptyStatsBucket();

  for (const [key, bucket] of Object.entries(stats.daily)) {
    const dayNum = parseDateKeyUtcDayNumber(key);
    if (dayNum === null) continue;
    const ageDays = todayDay - dayNum;
    if (ageDays === 0) addIntoBucket(today, bucket);
    if (ageDays >= 0 && ageDays < 7) addIntoBucket(last7d, bucket);
    if (ageDays >= 0 && ageDays < 30) addIntoBucket(last30d, bucket);
  }

  return {
    since: stats.since,
    updatedAt: stats.updatedAt,
    today,
    last7d,
    last30d,
    all: { ...stats.totals },
  };
}
