import { DurableObject } from "cloudflare:workers";

const DATA_KEY = "maha_six_times_2d_state_v1";

const TIMES = [
  "10:00 AM",
  "12:00 PM",
  "02:00 PM",
  "04:00 PM",
  "06:00 PM",
  "08:00 PM"
];

const RATE_LIMIT = 10;
const LIVE_REFRESH_MS = 5000;
const BLINK_INTERVAL_MS = 3500;
const PUBLISH_BURST_INTERVAL_MS = 400;
const PUBLISH_BURST_ATTEMPTS = 20;
const YANGON_UTC_OFFSET_MINUTES = 6 * 60 + 30;
const OVERRIDE_MS = 2 * 60 * 1000;

const BACKUP_VERSION = 1;
const BACKUP_APP_ID = "maha-2d";
const MAX_JSON_BYTES = 2 * 1024 * 1024;

const HISTORY_PREFIX = "history:";
const DAILY_BACKUP_PREFIX = "backup:daily:";
const SAFETY_BACKUP_PREFIX = "backup:pre-restore:";
const ADMIN_LOG_PREFIX = "log:admin:";
const ERROR_LOG_PREFIX = "log:error:";
const REQUEST_PREFIX = "admin-request:";
const ROUND_LOCK_PREFIX = "round-lock:";

const ROUND_LOCK_TTL_SECONDS = 60;
const ROUND_LOCK_SETTLE_MS = 40;
const ADMIN_READ_RATE_LIMIT = 60;

const DAILY_BACKUP_KEEP_DAYS = 30;
const SAFETY_BACKUP_KEEP_COUNT = 10;
const LOG_KEEP_SECONDS = 30 * 24 * 60 * 60;
const REQUEST_KEEP_SECONDS = 5 * 60;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy":
    "camera=(), microphone=(), geolocation=(), payment=()",
  "Strict-Transport-Security":
    "max-age=31536000; includeSubDomains"
};

const HTML_HEADERS = {
  ...SECURITY_HEADERS,
  "Content-Security-Policy":
    "default-src 'self'; " +
    "base-uri 'self'; " +
    "form-action 'self'; " +
    "frame-ancestors 'none'; " +
    "object-src 'none'; " +
    "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; " +
    "style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; " +
    "connect-src 'self' https://challenges.cloudflare.com; " +
    "frame-src https://challenges.cloudflare.com;"
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "application/json;charset=UTF-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      ...extraHeaders
    }
  });
}

function htmlResponse(html, extraHeaders = {}) {
  return new Response(html, {
    headers: {
      ...HTML_HEADERS,
      "Content-Type": "text/html;charset=UTF-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      ...extraHeaders
    }
  });
}

function yangonParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Yangon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).formatToParts(date);

  const result = {};
  for (const part of parts) {
    result[part.type] = part.value;
  }
  return result;
}

function yangonDate(date = new Date()) {
  const parts = yangonParts(date);
  return parts.year + "-" + parts.month + "-" + parts.day;
}

function yangonNowText(date = new Date()) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Yangon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true
  })
    .format(date)
    .replace(/\b(am|pm)\b/gi, function(period) {
      return period.toUpperCase();
    });
}

function timeToMinutes(time) {
  const match = String(time || "")
    .trim()
    .match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);

  if (!match) {
    return null;
  }

  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const period = match[3].toUpperCase();

  if (hour < 1 || hour > 12 || minute < 0 || minute > 59) {
    return null;
  }

  if (hour === 12) {
    hour = 0;
  }
  if (period === "PM") {
    hour += 12;
  }

  return hour * 60 + minute;
}

function scheduleToEpochMs(scheduleDate, time) {
  if (!isRealDate(scheduleDate)) {
    return null;
  }

  const minutes = timeToMinutes(time);
  if (minutes === null) {
    return null;
  }

  const [year, month, day] = String(scheduleDate).split("-").map(Number);
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;

  return (
    Date.UTC(year, month - 1, day, hour, minute, 0, 0) -
    YANGON_UTC_OFFSET_MINUTES * 60 * 1000
  );
}

function isRealDate(value) {
  const text = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return false;
  }

  const [year, month, day] = text.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function shiftDateText(value, offsetDays) {
  if (!isRealDate(value)) {
    return "";
  }

  const [year, month, day] = String(value).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + Number(offsetDays || 0));

  return [
    String(date.getUTCFullYear()).padStart(4, "0"),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0")
  ].join("-");
}

function compareScheduleToNow(scheduleDate, time, now = new Date()) {
  if (!isRealDate(scheduleDate)) {
    return null;
  }

  const targetMinute = timeToMinutes(time);
  if (targetMinute === null) {
    return null;
  }

  const today = yangonDate(now);
  if (scheduleDate < today) {
    return -1;
  }
  if (scheduleDate > today) {
    return 1;
  }

  const parts = yangonParts(now);
  const currentMinute = Number(parts.hour) * 60 + Number(parts.minute);

  if (targetMinute < currentMinute) {
    return -1;
  }
  if (targetMinute > currentMinute) {
    return 1;
  }
  return 0;
}

function formatNumber(value) {
  const number = Number(
    String(value ?? "")
      .replace(/,/g, "")
      .trim()
  );

  return Number.isFinite(number)
    ? number.toFixed(2)
    : "0.00";
}

function strictMarketNumber(value, label, allowZero = false) {
  const text = String(value ?? "")
    .replace(/,/g, "")
    .trim();

  if (!/^\d+\.\d{2}$/.test(text)) {
    throw new HttpError(
      400,
      label + " ကို ဒဿမ ၂ လုံးဖြင့်ထည့်ပါ။ ဥပမာ 1423.67"
    );
  }

  const number = Number(text);
  if (!Number.isFinite(number) || (!allowZero && number <= 0) || number < 0) {
    throw new HttpError(400, label + " မှန်ကန်သောဂဏန်း ထည့်ပါ");
  }

  return number.toFixed(2);
}

function cleanResult(value) {
  const result = String(value ?? "")
    .replace(/\D/g, "")
    .slice(0, 2);

  return /^\d{2}$/.test(result) ? result : "";
}

function requireResult(value, label = "2D Result") {
  const result = cleanResult(value);
  if (!result) {
    throw new HttpError(400, label + " ကို ဂဏန်း ၂ လုံးထည့်ပါ");
  }
  return result;
}

function calculate2D(setValue, valueValue) {
  const setDigits = String(setValue ?? "")
    .replace(/,/g, "")
    .replace(/\D/g, "");

  const valueDigits = String(valueValue ?? "")
    .replace(/,/g, "")
    .split(".")[0]
    .replace(/\D/g, "");

  if (!setDigits || !valueDigits) {
    return "--";
  }

  return setDigits.slice(-1) + valueDigits.slice(-1);
}

function createState() {
  const today = yangonDate();

  return {
    version: 6,
    date: today,
    live: {
      status: "active",
      baseSet: "1423.67",
      baseValue: "58324.91",
      frozen: null,
      override: null
    },
    rounds: TIMES.map((time, index) => ({
      round: index + 1,
      time,
      scheduleDate: today,
      set: "0.00",
      value: "0.00",
      result: "--",
      status: "waiting",
      autoPublish: false,
      publishedAt: "",
      publishedAtMs: 0
    }))
  };
}

function normaliseSnapshot(snapshot, requireUntil = false) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return null;
  }

  const result = cleanResult(snapshot.result);
  const output = {
    set: formatNumber(snapshot.set),
    value: formatNumber(snapshot.value),
    result: result || "--",
    updatedAt: String(snapshot.updatedAt || "")
  };

  if (requireUntil) {
    output.until = Number(snapshot.until || 0);
  }

  return output;
}

function normaliseState(rawState) {
  const fresh = createState();
  const state =
    rawState && typeof rawState === "object" && !Array.isArray(rawState)
      ? rawState
      : fresh;

  const live =
    state.live && typeof state.live === "object" && !Array.isArray(state.live)
      ? state.live
      : fresh.live;

  const rounds =
    Array.isArray(state.rounds) && state.rounds.length === 6
      ? state.rounds
      : fresh.rounds;

  return {
    version: 6,
    date: isRealDate(state.date) ? state.date : fresh.date,
    live: {
      status: live.status === "paused" ? "paused" : "active",
      baseSet: formatNumber(live.baseSet || fresh.live.baseSet),
      baseValue: formatNumber(live.baseValue || fresh.live.baseValue),
      frozen: normaliseSnapshot(live.frozen, false),
      override: normaliseSnapshot(live.override, true)
    },
    rounds: rounds.slice(0, 6).map((round, index) => ({
      round: index + 1,
      time: TIMES[index],
      scheduleDate: isRealDate(round?.scheduleDate)
        ? String(round.scheduleDate)
        : fresh.date,
      set: formatNumber(round?.set),
      value: formatNumber(round?.value),
      result: cleanResult(round?.result) || "--",
      status: round?.status === "published" ? "published" : "waiting",
      autoPublish: Boolean(round?.autoPublish),
      publishedAt: String(round?.publishedAt || ""),
      publishedAtMs: Number(round?.publishedAtMs || 0)
    }))
  };
}

async function saveState(env, state) {
  await env.DATA.put(DATA_KEY, JSON.stringify(state));
}

async function getState(env) {
  if (!env.DATA) {
    throw new HttpError(500, "DATA KV Binding မရှိသေးပါ");
  }

  const stored = await env.DATA.get(DATA_KEY, { type: "json" });
  let state = normaliseState(stored || createState());
  const today = yangonDate();

  if (state.date !== today) {
    const baseSet = state.live.baseSet;
    const baseValue = state.live.baseValue;

    state = createState();
    state.live.baseSet = formatNumber(baseSet);
    state.live.baseValue = formatNumber(baseValue);

    await saveState(env, state);
    await writeSystemLog(env, "midnight_reset", {
      date: today
    });
  } else if (!stored) {
    await saveState(env, state);
  }

  return state;
}

async function getHistory(env, selectedDate) {
  const items = await env.DATA.get(HISTORY_PREFIX + selectedDate, {
    type: "json"
  });
  return Array.isArray(items) ? items : [];
}

async function putHistory(env, selectedDate, items) {
  const sorted = items
    .slice(0, 6)
    .sort((a, b) => Number(a.round) - Number(b.round));

  if (sorted.length === 0) {
    await env.DATA.delete(HISTORY_PREFIX + selectedDate);
    return;
  }

  await env.DATA.put(
    HISTORY_PREFIX + selectedDate,
    JSON.stringify(sorted)
  );
}

async function addHistory(env, item) {
  const items = await getHistory(env, item.date);
  const index = items.findIndex(
    oldItem => Number(oldItem.round) === Number(item.round)
  );

  if (index >= 0) {
    items[index] = item;
  } else {
    items.push(item);
  }

  await putHistory(env, item.date, items);
}

async function deleteHistoryRound(env, selectedDate, roundNumber) {
  const items = await getHistory(env, selectedDate);
  const next = items.filter(
    item => Number(item.round) !== Number(roundNumber)
  );
  await putHistory(env, selectedDate, next);
  return next;
}

async function listKvKeyNames(env, prefix) {
  const names = [];
  let cursor;

  do {
    const options = { prefix };
    if (cursor) {
      options.cursor = cursor;
    }

    const page = await env.DATA.list(options);
    for (const key of page.keys || []) {
      names.push(key.name);
    }

    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return names;
}

async function deleteKeysWithPrefix(env, prefix) {
  const names = await listKvKeyNames(env, prefix);
  for (const name of names) {
    await env.DATA.delete(name);
  }
  return names.length;
}

async function sha256(text) {
  const bytes = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function randomId() {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function reverseTimestamp() {
  return String(9999999999999 - Date.now()).padStart(13, "0");
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquireRoundLock(env, roundNumber) {
  const key = ROUND_LOCK_PREFIX + String(roundNumber);
  const token = randomId();

  if (await env.DATA.get(key)) {
    return null;
  }

  await env.DATA.put(key, token, {
    expirationTtl: ROUND_LOCK_TTL_SECONDS
  });

  return { key, token };
}

async function releaseRoundLock(env, lock) {
  if (!lock) {
    return;
  }

  // KV reads can briefly return stale data immediately after a write. Reading
  // the lock again before deleting could therefore leave it alive until TTL and
  // delay a scheduled result. Every round operation is short and owns this key,
  // so release it directly in finally. The short TTL remains a safety fallback.
  await env.DATA.delete(lock.key);
}

async function writeLog(env, prefix, entry, ttl = LOG_KEEP_SECONDS) {
  if (!env.DATA) {
    return;
  }

  const key = prefix + reverseTimestamp() + ":" + randomId();
  const value = {
    at: new Date().toISOString(),
    atYangon: yangonNowText(),
    ...entry
  };

  await env.DATA.put(key, JSON.stringify(value), {
    expirationTtl: ttl
  });
}

async function writeSystemLog(env, action, details = {}) {
  await writeLog(env, ADMIN_LOG_PREFIX, {
    source: "system",
    action,
    details
  });
}

async function adminActor(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await sha256(ip);
  return {
    ipHash: digest.slice(0, 12),
    userAgent: String(request.headers.get("User-Agent") || "").slice(0, 160)
  };
}

async function logAdminAction(env, request, action, details = {}) {
  await writeLog(env, ADMIN_LOG_PREFIX, {
    source: "admin",
    action,
    actor: await adminActor(request),
    details
  });
}

async function logServerError(env, error, request, context = {}) {
  try {
    await writeLog(env, ERROR_LOG_PREFIX, {
      message: String(error?.message || error || "Unknown error").slice(0, 500),
      stack: String(error?.stack || "").slice(0, 1500),
      method: request?.method || "",
      path: request ? new URL(request.url).pathname : "",
      context
    });
  } catch (logError) {
    console.error("Error logging failed", logError);
  }
}

async function listRecentLogs(env, prefix, limit = 50) {
  const page = await env.DATA.list({
    prefix,
    limit: Math.min(Math.max(Number(limit) || 50, 1), 100)
  });

  const logs = [];
  for (const key of page.keys || []) {
    const item = await env.DATA.get(key.name, { type: "json" });
    if (item) {
      logs.push(item);
    }
  }
  return logs;
}

function safeBackupTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function jsonByteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function backupToJsonText(backup) {
  const text = JSON.stringify(backup, null, 2);
  const size = new TextEncoder().encode(text).byteLength;

  if (size > MAX_JSON_BYTES) {
    throw new HttpError(413, "Backup File Size 2 MB ထက်ကျော်နေပါတယ်");
  }
  return text;
}

async function collectHistoryForBackup(env) {
  const names = await listKvKeyNames(env, HISTORY_PREFIX);
  const history = {};

  for (const name of names) {
    const date = name.slice(HISTORY_PREFIX.length);
    if (!isRealDate(date)) {
      continue;
    }

    const items = await env.DATA.get(name, { type: "json" });
    if (Array.isArray(items)) {
      history[date] = items;
    }
  }

  return history;
}

async function buildFullBackup(env) {
  return {
    backupVersion: BACKUP_VERSION,
    appId: BACKUP_APP_ID,
    appName: "NEW ZEALAND 2D",
    dataKey: DATA_KEY,
    createdAt: new Date().toISOString(),
    createdAtYangon: yangonNowText(),
    state: await getState(env),
    history: await collectHistoryForBackup(env)
  };
}

function restoreValidationError(message) {
  throw new HttpError(400, "Restore File မမှန်ပါ: " + message);
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function isBackupNumber(value) {
  const text = String(value ?? "").replace(/,/g, "").trim();
  return (
    text !== "" &&
    Number.isFinite(Number(text)) &&
    Number(text) >= 0
  );
}

function validateLiveSnapshotForRestore(snapshot, label, requireUntil = false) {
  if (snapshot === null || snapshot === undefined) {
    return;
  }

  if (!isPlainObject(snapshot)) {
    restoreValidationError(label + " Data ပုံစံမှားနေပါတယ်");
  }

  if (!isBackupNumber(snapshot.set) || !isBackupNumber(snapshot.value)) {
    restoreValidationError(label + " SET / VALUE မှားနေပါတယ်");
  }

  if (!/^\d{2}$/.test(String(snapshot.result || ""))) {
    restoreValidationError(label + " 2D Result မှားနေပါတယ်");
  }

  if (typeof snapshot.updatedAt !== "string") {
    restoreValidationError(label + " Updated Time မှားနေပါတယ်");
  }

  if (
    requireUntil &&
    (!Number.isFinite(Number(snapshot.until)) || Number(snapshot.until) < 0)
  ) {
    restoreValidationError(label + " Expire Time မှားနေပါတယ်");
  }
}

function validateBackupStateForRestore(state) {
  if (!isPlainObject(state)) {
    restoreValidationError("State Data ပုံစံမှားနေပါတယ်");
  }
  if (!isRealDate(state.date)) {
    restoreValidationError("State Date မှားနေပါတယ်");
  }
  if (!isPlainObject(state.live)) {
    restoreValidationError("Live Data မရှိပါ");
  }
  if (state.live.status !== "active" && state.live.status !== "paused") {
    restoreValidationError("Live Status မှားနေပါတယ်");
  }
  if (
    !isBackupNumber(state.live.baseSet) ||
    !isBackupNumber(state.live.baseValue)
  ) {
    restoreValidationError("Base SET / VALUE မှားနေပါတယ်");
  }

  validateLiveSnapshotForRestore(state.live.frozen, "Frozen Live");
  validateLiveSnapshotForRestore(state.live.override, "Override Live", true);

  if (
    state.live.status === "paused" &&
    !isPlainObject(state.live.frozen)
  ) {
    restoreValidationError("Paused Live အတွက် Frozen Data မရှိပါ");
  }

  if (!Array.isArray(state.rounds) || state.rounds.length !== 6) {
    restoreValidationError("Round ၆ ခု မပြည့်ပါ");
  }

  state.rounds.forEach((round, index) => {
    const label = "Round " + (index + 1);

    if (!isPlainObject(round)) {
      restoreValidationError(label + " Data ပုံစံမှားနေပါတယ်");
    }
    if (Number(round.round) !== index + 1) {
      restoreValidationError(label + " Number မှားနေပါတယ်");
    }
    if (timeToMinutes(round.time) === null) {
      restoreValidationError(label + " Time မှားနေပါတယ်");
    }
    if (!isRealDate(round.scheduleDate)) {
      restoreValidationError(label + " Date မှားနေပါတယ်");
    }
    if (!isBackupNumber(round.set) || !isBackupNumber(round.value)) {
      restoreValidationError(label + " SET / VALUE မှားနေပါတယ်");
    }

    const result = String(round.result || "");
    if (result !== "--" && !/^\d{2}$/.test(result)) {
      restoreValidationError(label + " 2D Result မှားနေပါတယ်");
    }
    if (round.status !== "waiting" && round.status !== "published") {
      restoreValidationError(label + " Status မှားနေပါတယ်");
    }
    if (typeof round.autoPublish !== "boolean") {
      restoreValidationError(label + " Auto Publish မှားနေပါတယ်");
    }
    if (typeof round.publishedAt !== "string") {
      restoreValidationError(label + " Published Time မှားနေပါတယ်");
    }
    if (
      !Number.isFinite(Number(round.publishedAtMs)) ||
      Number(round.publishedAtMs) < 0
    ) {
      restoreValidationError(label + " Published Timestamp မှားနေပါတယ်");
    }

    if (round.status === "published") {
      if (!/^\d{2}$/.test(result)) {
        restoreValidationError(label + " Published Result မရှိပါ");
      }
      if (Number(round.set) <= 0 || Number(round.value) <= 0) {
        restoreValidationError(label + " Published SET / VALUE မရှိပါ");
      }
      if (!String(round.publishedAt).trim()) {
        restoreValidationError(label + " Published Time မရှိပါ");
      }
      if (Number(round.publishedAtMs) <= 0) {
        restoreValidationError(label + " Published Timestamp မရှိပါ");
      }
    }
  });

  return state;
}

function validateBackupHistoryForRestore(history) {
  if (!isPlainObject(history)) {
    restoreValidationError("History Data ပုံစံမှားနေပါတယ်");
  }

  for (const [historyDate, items] of Object.entries(history)) {
    if (!isRealDate(historyDate)) {
      restoreValidationError("History Date မှားနေပါတယ်: " + historyDate);
    }
    if (!Array.isArray(items)) {
      restoreValidationError(
        historyDate + " History Records ပုံစံမှားနေပါတယ်"
      );
    }
    if (items.length > 6) {
      restoreValidationError(
        historyDate + " History Round ၆ ခုထက်ကျော်နေပါတယ်"
      );
    }

    const usedRounds = new Set();

    items.forEach((item, index) => {
      const label =
        historyDate + " History Record " + (index + 1);

      if (!isPlainObject(item)) {
        restoreValidationError(label + " Data ပုံစံမှားနေပါတယ်");
      }
      if (String(item.date || "") !== historyDate) {
        restoreValidationError(label + " Date မကိုက်ပါ");
      }

      const roundNumber = Number(item.round);
      if (
        !Number.isInteger(roundNumber) ||
        roundNumber < 1 ||
        roundNumber > 6
      ) {
        restoreValidationError(label + " Round Number မှားနေပါတယ်");
      }
      if (usedRounds.has(roundNumber)) {
        restoreValidationError(
          historyDate + " Round " + roundNumber + " ထပ်နေပါတယ်"
        );
      }
      usedRounds.add(roundNumber);

      if (timeToMinutes(item.time) === null) {
        restoreValidationError(label + " Time မှားနေပါတယ်");
      }
      if (!/^\d{2}$/.test(String(item.result || ""))) {
        restoreValidationError(label + " 2D Result မှားနေပါတယ်");
      }

      const setText = String(item.set ?? "").trim();
      const valueText = String(item.value ?? "").trim();
      const bothEmpty = setText === "" && valueText === "";
      const bothLegacyZero =
        isBackupNumber(setText) &&
        isBackupNumber(valueText) &&
        Number(setText.replace(/,/g, "")) === 0 &&
        Number(valueText.replace(/,/g, "")) === 0;
      const bothValid =
        isBackupNumber(setText) &&
        isBackupNumber(valueText) &&
        Number(setText.replace(/,/g, "")) > 0 &&
        Number(valueText.replace(/,/g, "")) > 0;

      if (!bothEmpty && !bothLegacyZero && !bothValid) {
        restoreValidationError(label + " SET / VALUE မှားနေပါတယ်");
      }

      if (
        typeof item.publishedAt !== "string" ||
        !item.publishedAt.trim()
      ) {
        restoreValidationError(label + " Published Time မရှိပါ");
      }

      if (
        !Number.isFinite(Number(item.publishedAtMs)) ||
        Number(item.publishedAtMs) < 0
      ) {
        restoreValidationError(label + " Published Timestamp မှားနေပါတယ်");
      }
    });
  }

  return history;
}

function validateBackupEnvelopeForRestore(backup) {
  if (!isPlainObject(backup)) {
    restoreValidationError("JSON Object ပုံစံ မဟုတ်ပါ");
  }
  if (jsonByteLength(backup) > MAX_JSON_BYTES) {
    throw new HttpError(413, "Restore File Size 2 MB ထက်ကျော်နေပါတယ်");
  }
  if (backup.backupVersion !== BACKUP_VERSION) {
    restoreValidationError("Backup Version မကိုက်ပါ");
  }
  if (String(backup.appId || "") !== BACKUP_APP_ID) {
    restoreValidationError("ဒီ App အတွက် Backup File မဟုတ်ပါ");
  }
  if (String(backup.dataKey || "") !== DATA_KEY) {
    restoreValidationError("Backup Data Key မကိုက်ပါ");
  }
  if (
    !backup.createdAt ||
    Number.isNaN(Date.parse(String(backup.createdAt)))
  ) {
    restoreValidationError("Backup Created Time မှားနေပါတယ်");
  }

  validateBackupStateForRestore(backup.state);
  validateBackupHistoryForRestore(backup.history);
  return backup;
}

async function cleanupSafetyBackups(env) {
  const names = await listKvKeyNames(env, SAFETY_BACKUP_PREFIX);
  const sorted = names.sort();

  for (const name of sorted.slice(SAFETY_BACKUP_KEEP_COUNT)) {
    await env.DATA.delete(name);
  }
}

async function createSafetyBackup(env) {
  const backup = await buildFullBackup(env);
  const key =
    SAFETY_BACKUP_PREFIX + reverseTimestamp() + ":" + randomId();

  await env.DATA.put(key, backupToJsonText(backup), {
    expirationTtl: 90 * 24 * 60 * 60
  });

  await cleanupSafetyBackups(env);
  return key;
}

async function cleanupDailyBackups(env) {
  const names = await listKvKeyNames(env, DAILY_BACKUP_PREFIX);
  const cutoff = Date.now() - DAILY_BACKUP_KEEP_DAYS * 24 * 60 * 60 * 1000;

  for (const name of names) {
    const dateText = name.slice(DAILY_BACKUP_PREFIX.length, DAILY_BACKUP_PREFIX.length + 10);
    if (!isRealDate(dateText)) {
      await env.DATA.delete(name);
      continue;
    }

    const created = Date.parse(dateText + "T00:00:00Z");
    if (created < cutoff) {
      await env.DATA.delete(name);
    }
  }
}

async function createDailyBackup(env) {
  const date = yangonDate();
  const key = DAILY_BACKUP_PREFIX + date;
  const exists = await env.DATA.get(key);

  // Cron may run many times per day. When today's backup already exists,
  // return immediately so KV.list() is not called on every scheduled run.
  if (exists) {
    return false;
  }

  const backup = await buildFullBackup(env);
  await env.DATA.put(key, backupToJsonText(backup), {
    expirationTtl: (DAILY_BACKUP_KEEP_DAYS + 5) * 24 * 60 * 60
  });

  // Listing old backup keys is needed only when a new daily backup is made.
  await cleanupDailyBackups(env);
  await writeSystemLog(env, "daily_backup_created", { date });
  return true;
}

async function writeBackupHistory(env, history, mode) {
  if (mode === "history_replace" || mode === "full_replace") {
    await deleteKeysWithPrefix(env, HISTORY_PREFIX);
  }

  for (const [date, backupItems] of Object.entries(history)) {
    if (mode === "history_merge") {
      const current = await getHistory(env, date);
      const merged = [...current];

      for (const item of backupItems) {
        const index = merged.findIndex(
          oldItem => Number(oldItem.round) === Number(item.round)
        );
        if (index >= 0) {
          merged[index] = item;
        } else {
          merged.push(item);
        }
      }

      await putHistory(env, date, merged);
    } else {
      await putHistory(env, date, backupItems);
    }
  }
}

async function restoreBackup(env, backup, mode) {
  validateBackupEnvelopeForRestore(backup);

  if (!["full_replace", "history_replace", "history_merge"].includes(mode)) {
    throw new HttpError(400, "Restore Mode မှားနေပါတယ်");
  }

  await createSafetyBackup(env);

  if (mode === "full_replace") {
    await saveState(env, normaliseState(backup.state));
  }

  await writeBackupHistory(env, backup.history, mode);

  return {
    mode,
    restoredHistoryDates: Object.keys(backup.history).length,
    stateRestored: mode === "full_replace"
  };
}

// Cache Kraken requests for 10 seconds, as in the Tiger 2D reference.
// A single in-flight promise prevents duplicate requests in one Worker isolate.
let tigerMarketCache = null;
let tigerMarketPending = null;
async function getTigerMarketData() {
  const now = Date.now();
  if (tigerMarketCache && now - tigerMarketCache.at < 10000) {
    return tigerMarketCache.data;
  }
  if (tigerMarketPending) return tigerMarketPending;
  tigerMarketPending = (async () => {
    try {
      const response = await fetch("https://api.kraken.com/0/public/Ticker?pair=ETHUSD", {
        signal: AbortSignal.timeout(5000),
        headers: { "Accept": "application/json" }
      });
      if (!response.ok) throw new Error("Kraken HTTP " + response.status);
      const payload = await response.json();
      if (!Array.isArray(payload.error) || payload.error.length) {
        throw new Error("Kraken API response error");
      }
      const ticker = payload.result?.XETHZUSD ?? payload.result?.ETHUSD;
      const price = Number(ticker?.c?.[0]);
      const volume = Number(ticker?.v?.[1]);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(volume) || volume <= 0) {
        throw new Error("Invalid Kraken market data");
      }
      const set = price.toFixed(2);
      const value = volume.toFixed(2);
      const data = {
        set, value, result: calculate2D(set, value),
        status: "active", source: "tiger-kraken",
        updatedAt: new Date().toISOString(), resumeAtMs: 0
      };
      tigerMarketCache = {at: Date.now(), data};
      return data;
    } catch (error) {
      console.error("TIGER_KRAKEN_MARKET_ERROR", error instanceof Error ? error.message : String(error));
      // Do not wipe the public app when a market API request fails.
      return tigerMarketCache?.data ?? null;
    } finally {
      tigerMarketPending = null;
    }
  })();
  return tigerMarketPending;
}

async function getLiveData(live) {
  const now = Date.now();

  if (
    live.override &&
    now < Number(live.override.until || 0)
  ) {
    return {
      set: live.override.set,
      value: live.override.value,
      result: live.override.result,
      updatedAt: live.override.updatedAt,
      status: "published",
      resumeAtMs: Number(live.override.until || 0)
    };
  }

  if (live.status === "paused" && live.frozen) {
    return {
      set: live.frozen.set,
      value: live.frozen.value,
      result: live.frozen.result,
      updatedAt: live.frozen.updatedAt,
      status: "paused",
      resumeAtMs: 0
    };
  }

  // Tiger reference: Kraken ETH/USD ticker; last trade price -> SET,
  // 24h ETH volume -> VALUE. These are indicative crypto-derived figures,
  // NOT official Myanmar SET/VALUE results.
  const market = await getTigerMarketData();
  if (market) return market;
  // Preserve the existing MAHA fallback when Kraken is unavailable.
  const tick = Math.floor(now / LIVE_REFRESH_MS);
  const set = formatNumber(
    Number(live.baseSet || 0) + ((tick % 21) - 10) * 0.03
  );
  const value = formatNumber(
    Number(live.baseValue || 0) + (((tick * 7) % 101) - 50) * 3.17
  );

  return {
    set,
    value,
    result: calculate2D(set, value),
    status: "active",
    source: "simulation",
    updatedAt: new Date(tick * LIVE_REFRESH_MS).toISOString(),
    resumeAtMs: 0
  };
}

function getPublicStatus(state, live) {
  if (live.status === "published") {
    return {
      code: "published",
      label: "PUBLISHED",
      detail: ""
    };
  }

  if (live.status === "paused") {
    return {
      code: "paused",
      label: "PAUSED",
      detail: ""
    };
  }

  return {
    code: "active",
    label: "LIVE",
    detail: ""
  };
}

function publicRound(round) {
  const published =
    round?.status === "published" && /^\d{2}$/.test(String(round?.result || ""));

  return {
    round: Number(round?.round || 0),
    time: String(round?.time || ""),
    status: published ? "published" : "waiting",
    result: published ? String(round.result) : "--",
    publishedAt: published ? String(round.publishedAt || "") : "",
    publishedAtMs: published ? Number(round.publishedAtMs || 0) : 0
  };
}

function isPublicRevealDue(date, time, now = new Date()) {
  const cmp = compareScheduleToNow(date, time, now);
  return cmp === -1 || cmp === 0;
}

function filterHistoryForPublic(date, items, now = new Date()) {
  if (!Array.isArray(items)) return [];
  return items.filter(item =>
    /^\d{2}$/.test(String(item?.result || "")) &&
    isPublicRevealDue(date, String(item?.time || TIMES[Number(item?.round || 1)-1] || ""), now)
  );
}

async function getPublicRounds(env, state, now = new Date()) {
  const publicRounds = state.rounds.map((round, index) => ({
    ...publicRound({ ...round, time: TIMES[index] }),
    time: TIMES[index]
  }));
  const items = await getHistory(env, state.date);
  for (const item of items) {
    const index = Number(item?.round || 0) - 1;
    if (index < 0 || index >= TIMES.length) continue;
    if (!/^\d{2}$/.test(String(item?.result || ""))) continue;
    if (!isPublicRevealDue(state.date, TIMES[index], now)) continue;
    publicRounds[index] = {
      round: index + 1,
      time: TIMES[index],
      status: "published",
      result: String(item.result),
      publishedAt: String(item.publishedAt || "Scheduled Result"),
      publishedAtMs: Number(item.publishedAtMs || 0)
    };
  }
  return publicRounds;
}

function isAutoPublishDue(round, today = yangonDate()) {
  return Boolean(
    round &&
      round.autoPublish &&
      round.status !== "published" &&
      round.scheduleDate === today &&
      compareScheduleToNow(round.scheduleDate, round.time) !== 1 &&
      Number(round.set) > 0 &&
      Number(round.value) > 0
  );
}

async function publishRoundByNumber(
  env,
  roundNumber,
  expectedDate = "",
  expectedTime = "",
  source = "auto_publish"
) {
  const index = Number(roundNumber) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= TIMES.length) {
    return { published: false, reason: "invalid_round" };
  }

  const lock = await acquireRoundLock(env, roundNumber);
  if (!lock) {
    return { published: false, reason: "locked" };
  }

  try {
    const today = yangonDate();
    const state = await getState(env);
    const round = state.rounds[index];

    if (
      (expectedDate && round.scheduleDate !== expectedDate) ||
      (expectedTime && round.time !== expectedTime)
    ) {
      return { published: false, reason: "stale_alarm" };
    }

    if (round.status === "published") {
      return { published: false, reason: "already_published" };
    }

    if (!isAutoPublishDue(round, today)) {
      return { published: false, reason: "not_due" };
    }

    const publishedAtMs = Date.now();
    const publishedAt = yangonNowText();
    const publishedRound = {
      ...round,
      set: formatNumber(round.set),
      value: formatNumber(round.value),
      result: calculate2D(round.set, round.value),
      status: "published",
      publishedAt,
      publishedAtMs
    };

    state.rounds[index] = publishedRound;
    state.live.override = {
      set: publishedRound.set,
      value: publishedRound.value,
      result: publishedRound.result,
      updatedAt: publishedAt,
      until: publishedAtMs + OVERRIDE_MS
    };

    await addHistory(env, {
      date: publishedRound.scheduleDate,
      round: publishedRound.round,
      time: publishedRound.time,
      set: publishedRound.set,
      value: publishedRound.value,
      result: publishedRound.result,
      publishedAt,
      publishedAtMs
    });

    await saveState(env, state);
    await writeSystemLog(env, source, {
      date: publishedRound.scheduleDate,
      round: publishedRound.round,
      time: publishedRound.time,
      result: publishedRound.result,
      scheduledAtMs: scheduleToEpochMs(
        publishedRound.scheduleDate,
        publishedRound.time
      ),
      publishedAtMs
    });

    return {
      published: true,
      round: publishedRound.round,
      result: publishedRound.result,
      publishedAtMs
    };
  } finally {
    await releaseRoundLock(env, lock);
  }
}

async function autoPublish(env, source = "cron_fallback_publish") {
  const today = yangonDate();
  const snapshot = await getState(env);

  for (let index = 0; index < TIMES.length; index++) {
    if (!isAutoPublishDue(snapshot.rounds[index], today)) {
      continue;
    }

    await publishRoundByNumber(
      env,
      index + 1,
      snapshot.rounds[index].scheduleDate,
      snapshot.rounds[index].time,
      source
    );
  }

  return getState(env);
}

function getRoundAlarmStub(env, roundNumber) {
  if (!env.ROUND_ALARMS) {
    throw new HttpError(500, "ROUND_ALARMS Durable Object Binding မရှိသေးပါ");
  }

  const id = env.ROUND_ALARMS.idFromName("maha-2d-round-" + roundNumber);
  return env.ROUND_ALARMS.get(id);
}

async function syncRoundAlarm(env, round) {
  const stub = getRoundAlarmStub(env, round.round);
  const response = await stub.fetch("https://round-alarm.internal/schedule", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      round: round.round,
      scheduleDate: round.scheduleDate,
      time: round.time,
      autoPublish: Boolean(round.autoPublish),
      status: round.status
    })
  });

  if (!response.ok) {
    const message = await response.text();
    throw new HttpError(
      500,
      "Exact-time Alarm သိမ်းမရပါ: " + (message || response.status)
    );
  }
}

async function cancelRoundAlarm(env, roundNumber) {
  const stub = getRoundAlarmStub(env, roundNumber);
  const response = await stub.fetch("https://round-alarm.internal/cancel", {
    method: "POST"
  });

  if (!response.ok) {
    throw new HttpError(500, "Exact-time Alarm ပယ်ဖျက်မရပါ");
  }
}

async function syncAllRoundAlarms(env, state = null) {
  const currentState = state || (await getState(env));

  for (const round of currentState.rounds) {
    try {
      await syncRoundAlarm(env, round);
    } catch (error) {
      await logServerError(env, error, null, {
        source: "alarm_sync",
        round: round.round
      });
    }
  }
}

function getNextAutoPublishAtMs(state) {
  const now = Date.now();
  const times = state.rounds
    .filter(
      round =>
        round.autoPublish &&
        round.status !== "published" &&
        Number(round.set) > 0 &&
        Number(round.value) > 0
    )
    .map(round => scheduleToEpochMs(round.scheduleDate, round.time))
    .filter(value => Number.isFinite(value) && value >= now - 2 * 60 * 1000)
    .sort((a, b) => a - b);

  return times.length ? times[0] : 0;
}

function seededShuffle(values, seedText) {
  const output = values.slice();
  let seed = 2166136261;

  for (const character of String(seedText || "")) {
    seed ^= character.charCodeAt(0);
    seed = Math.imul(seed, 16777619) >>> 0;
  }

  for (let index = output.length - 1; index > 0; index--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const swapIndex = seed % (index + 1);
    [output[index], output[swapIndex]] = [output[swapIndex], output[index]];
  }

  return output;
}

function buildNearbyPreSpinPool(finalResult, seedText = "") {
  const target = cleanResult(finalResult);
  if (!target) {
    return [];
  }

  const firstDigit = target.charAt(0);
  const secondDigit = target.charAt(1);
  const preferred = [];
  const secondary = [];

  for (let number = 0; number <= 99; number++) {
    const candidate = String(number).padStart(2, "0");
    if (candidate === target) {
      continue;
    }

    const matchesFirst = candidate.includes(firstDigit);
    const matchesSecond = candidate.includes(secondDigit);

    if (!matchesFirst && !matchesSecond) {
      continue;
    }

    // Before the final publish time, only show numbers that feel related to the
    // final result by sharing one or both digits. Example: final 89 can spin
    // values like 82, 97, 88, 68 or 08; final 69 can spin 60, 56, 36 or 62.
    if (matchesFirst) {
      preferred.push(candidate);
    } else {
      secondary.push(candidate);
    }
  }

  return seededShuffle(preferred, seedText + ":nearby:preferred").concat(
    seededShuffle(secondary, seedText + ":nearby:secondary")
  );
}

function forceSetResultDigit(value, digit) {
  const formatted = formatNumber(value);
  const parts = formatted.split(".");
  const integerPart = parts[0] || "0";
  const decimalPart = String(parts[1] || "00").padEnd(2, "0");
  return integerPart + "." + decimalPart.charAt(0) + String(digit || "0").charAt(0);
}

function forceValueResultDigit(value, digit) {
  const formatted = formatNumber(value);
  const parts = formatted.split(".");
  const integerPart = String(parts[0] || "0");
  const decimalPart = String(parts[1] || "00").padEnd(2, "0").slice(0, 2);
  const nextInteger =
    integerPart.length > 1
      ? integerPart.slice(0, -1) + String(digit || "0").charAt(0)
      : String(digit || "0").charAt(0);
  return nextInteger + "." + decimalPart;
}

function buildPreSpinFrames(round, finalResult, seedText = "") {
  const pool = buildNearbyPreSpinPool(finalResult, seedText);
  if (!pool.length) {
    return [];
  }

  return pool.slice(0, 40).map((candidate, index) => {
    const setOffset = ((index % 9) - 4) * 0.07;
    const valueOffset = (((index * 7) % 17) - 8) * 3.0;
    const set = forceSetResultDigit(Number(round.set) + setOffset, candidate.charAt(0));
    const value = forceValueResultDigit(Number(round.value) + valueOffset, candidate.charAt(1));

    return {
      result: candidate,
      set,
      value
    };
  });
}

function getPreSpinFrames(state, targetMs) {
  const target = Number(targetMs) || 0;
  if (!target || target <= Date.now()) {
    return [];
  }

  const round = state.rounds.find(item => {
    if (
      !item.autoPublish ||
      item.status === "published" ||
      Number(item.set) <= 0 ||
      Number(item.value) <= 0
    ) {
      return false;
    }

    return scheduleToEpochMs(item.scheduleDate, item.time) === target;
  });

  if (!round) {
    return [];
  }

  const finalResult = calculate2D(round.set, round.value);
  return buildPreSpinFrames(
    round,
    finalResult,
    [round.scheduleDate, round.round, round.time, finalResult].join("|")
  );
}

function getPreSpinPool(state, targetMs) {
  const target = Number(targetMs) || 0;
  if (!target || target <= Date.now()) {
    return [];
  }

  const round = state.rounds.find(item => {
    if (
      !item.autoPublish ||
      item.status === "published" ||
      Number(item.set) <= 0 ||
      Number(item.value) <= 0
    ) {
      return false;
    }

    return scheduleToEpochMs(item.scheduleDate, item.time) === target;
  });

  if (!round) {
    return [];
  }

  const finalResult = calculate2D(round.set, round.value);
  return buildNearbyPreSpinPool(
    finalResult,
    [round.scheduleDate, round.round, round.time, finalResult].join("|")
  );
}

export class RoundAlarm extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/cancel") {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.delete("job");
      return new Response("cancelled");
    }

    if (request.method === "POST" && url.pathname === "/schedule") {
      const job = await request.json();
      const roundNumber = Number(job.round);
      const targetMs = scheduleToEpochMs(job.scheduleDate, job.time);
      const shouldSchedule =
        Number.isInteger(roundNumber) &&
        roundNumber >= 1 &&
        roundNumber <= 6 &&
        Boolean(job.autoPublish) &&
        job.status !== "published" &&
        Number.isFinite(targetMs);

      if (!shouldSchedule) {
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.delete("job");
        return new Response("cancelled");
      }

      const storedJob = {
        round: roundNumber,
        scheduleDate: String(job.scheduleDate),
        time: String(job.time),
        targetMs
      };

      await this.ctx.storage.put("job", storedJob);
      await this.ctx.storage.setAlarm(Math.max(targetMs, Date.now() + 50));

      return new Response(
        JSON.stringify({ success: true, targetMs }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response("Not found", { status: 404 });
  }

  async alarm() {
    const job = await this.ctx.storage.get("job");
    if (!job) {
      return;
    }

    if (Date.now() + 25 < Number(job.targetMs)) {
      await this.ctx.storage.setAlarm(Number(job.targetMs));
      return;
    }

    const result = await publishRoundByNumber(
      this.env,
      Number(job.round),
      String(job.scheduleDate),
      String(job.time),
      "durable_alarm_publish"
    );

    if (result.reason === "locked") {
      throw new Error("Round is temporarily locked");
    }

    await this.ctx.storage.delete("job");
  }
}

async function checkRateLimit(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const hash = await sha256(ip);
  const bucket = Math.floor(Date.now() / 60000);
  const key = "admin-rate:" + hash + ":" + bucket;
  const count = Number((await env.DATA.get(key)) || 0);

  if (count >= RATE_LIMIT) {
    return false;
  }

  await env.DATA.put(key, String(count + 1), {
    expirationTtl: 120
  });
  return true;
}

async function checkAdminReadRateLimit(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const hash = await sha256(ip);
  const bucket = Math.floor(Date.now() / 60000);
  const key = "admin-read-rate:" + hash + ":" + bucket;
  const count = Number((await env.DATA.get(key)) || 0);

  if (count >= ADMIN_READ_RATE_LIMIT) {
    return false;
  }

  await env.DATA.put(key, String(count + 1), {
    expirationTtl: 120
  });
  return true;
}

async function timingSafeTextEqual(first, second) {
  const firstHash = await sha256(first);
  const secondHash = await sha256(second);

  let difference = firstHash.length ^ secondHash.length;
  const length = Math.max(firstHash.length, secondHash.length);

  for (let index = 0; index < length; index++) {
    difference |=
      (firstHash.charCodeAt(index) || 0) ^
      (secondHash.charCodeAt(index) || 0);
  }

  return difference === 0;
}

async function checkAdminPassword(request, env) {
  if (!env.ADMIN_PASSWORD) {
    return {
      success: false,
      message: "ADMIN_PASSWORD Secret မရှိသေးပါ"
    };
  }

  const password = request.headers.get("X-Admin-Password") || "";
  const valid = password
    ? await timingSafeTextEqual(password, String(env.ADMIN_PASSWORD).trim())
    : false;

  return valid
    ? { success: true }
    : { success: false, message: "Admin password မှားနေပါတယ်" };
}

async function protectAdminRead(request, env) {
  if (!(await checkAdminReadRateLimit(request, env))) {
    return jsonResponse(
      {
        success: false,
        message: "Admin Data ဖွင့်သည့်အကြိမ်များလွန်းပါတယ်။ ခဏစောင့်ပါ။"
      },
      429,
      { "Retry-After": "60" }
    );
  }

  const passwordCheck = await checkAdminPassword(request, env);
  return passwordCheck.success ? null : jsonResponse(passwordCheck, 401);
}

async function verifyTurnstile(request, env, token) {
  if (!env.TURNSTILE_SECRET) {
    return {
      success: false,
      message: "TURNSTILE_SECRET မရှိသေးပါ"
    };
  }
  if (!token) {
    return {
      success: false,
      message: "Human verification failed"
    };
  }

  const formData = new FormData();
  formData.append("secret", env.TURNSTILE_SECRET);
  formData.append("response", String(token));

  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) {
    formData.append("remoteip", ip);
  }

  const response = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    { method: "POST", body: formData }
  );

  if (!response.ok) {
    return {
      success: false,
      message: "Human verification failed"
    };
  }

  const result = await response.json();

  if (
    result.success !== true ||
    (result.action && result.action !== "admin_action")
  ) {
    return {
      success: false,
      message: "Human verification failed"
    };
  }

  return { success: true };
}

async function consumeRequestId(request, env) {
  const requestId = String(
    request.headers.get("X-Request-ID") || ""
  ).trim();

  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(requestId)) {
    return {
      success: false,
      status: 400,
      message: "Request ID မမှန်ပါ"
    };
  }

  const key = REQUEST_PREFIX + (await sha256(requestId));
  const exists = await env.DATA.get(key);

  if (exists) {
    return {
      success: false,
      status: 409,
      message: "ဒီ Request ကို လုပ်ပြီးသားပါ"
    };
  }

  await env.DATA.put(key, "1", {
    expirationTtl: REQUEST_KEEP_SECONDS
  });

  return { success: true };
}

async function protectAdmin(request, env, body, options = {}) {
  if (!(await checkRateLimit(request, env))) {
    return jsonResponse(
      {
        success: false,
        message: "တစ်မိနစ်အတွင်း အကြိမ်များလွန်းပါတယ်။ ခဏစောင့်ပါ။"
      },
      429,
      { "Retry-After": "60" }
    );
  }

  const passwordCheck = await checkAdminPassword(request, env);
  if (!passwordCheck.success) {
    return jsonResponse(passwordCheck, 401);
  }

  if (options.dedupe !== false) {
    const requestCheck = await consumeRequestId(request, env);
    if (!requestCheck.success) {
      return jsonResponse(
        {
          success: false,
          message: requestCheck.message
        },
        requestCheck.status
      );
    }
  }

  return null;
}

async function readJsonBody(request, maxBytes = MAX_JSON_BYTES + 100000) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > maxBytes) {
    throw new HttpError(413, "Request File Size ကြီးလွန်းပါတယ်");
  }

  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new HttpError(413, "Request File Size ကြီးလွန်းပါတယ်");
  }

  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, "JSON Data မှားနေပါတယ်");
  }
}

function appPage() {
  const page = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#02030b">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="apple-touch-icon" href="/icon-192.png">
<link rel="icon" href="/favicon.ico">
<title>NEW ZEALAND 2D</title>
<style>
*{box-sizing:border-box} html,body{margin:0;background:#001c13;color:#fff;font-family:Arial,sans-serif} button,a{-webkit-tap-highlight-color:transparent} [hidden]{display:none!important}
#appViewport{width:100%;min-height:100dvh} #appShell{position:relative;width:100%;max-width:650px;margin:auto;aspect-ratio:865/1488;container-type:inline-size;background:url(data:image/jpeg;base64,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) center/100% 100% no-repeat;overflow:hidden}
.top,.wrap,.hero-card,.result-stage,.result-orbit,.market,.market-box,.bottom-actions{display:contents}.brand,.update-label,.status-detail,.latest-label,.market-head,.trend,.published-check,.clock-icon{display:none}
.menu-button,.status,.history-button{position:absolute;display:block;opacity:0;z-index:5;border:0;cursor:pointer}.menu-button{left:3%;top:2%;width:10%;height:6%}.status{left:87%;top:2%;width:10%;height:6%}.history-button{left:9%;top:81%;width:82%;height:9%}
#bigResult,#liveSet,#liveValue,#updatedAt{position:absolute;display:flex;align-items:center;justify-content:center;white-space:nowrap;line-height:1;margin:0;padding:0}
#bigResult{left:33%;top:20%;width:34%;height:11%;font:italic bold 22cqw Georgia,serif;color:#ffdc75;background:linear-gradient(#fffbd2 15%,#ffe18a 42%,#bc791a 70%,#ffec9a 95%);background-clip:text;-webkit-background-clip:text;-webkit-text-fill-color:transparent;filter:drop-shadow(0 2px 0 #a56a20) drop-shadow(0 3px 2px #000)}
#liveSet,#liveValue{top:32.1%;height:4.3%;width:14%;font:bold 3.3cqw Arial;color:#130d05}#liveSet{left:30%}#liveValue{left:71%}
#updatedAt{left:31%;top:40.5%;width:47%;height:4.1%;font:500 2.8cqw Arial;color:white}#updatedAt:before{content:'UPDATED : ';margin-right:.5cqw}
#roundGrid{position:absolute;left:4.2%;top:46.9%;width:91.6%;height:31.7%;display:grid;grid-template-columns:repeat(3,1fr);grid-template-rows:repeat(2,1fr);gap:4.5% 2.2%}.round-card{position:relative;min-width:0}.round-time,.round-number{position:absolute;display:flex;align-items:center;justify-content:center;left:10%;width:80%;line-height:1;white-space:nowrap}.round-time{top:10%;height:23%;font:bold 3.35cqw Arial;color:#100e06}.round-number{top:40%;height:43%;font:italic bold 8.8cqw Georgia,serif;color:#ffdc75;text-shadow:0 2px 2px #000}.round-number.waiting{color:#fff}.round-card.just-published{filter:drop-shadow(0 0 5px #ffd36a);outline:2px solid #ffe18a;outline-offset:-3px;border-radius:12px}.round-card.just-published:after{content:'♛';position:absolute;top:-9%;left:42%;font-size:5cqw;color:#ffe18a}
.menu-overlay,.telegram-modal{position:fixed;inset:0;background:#0009;z-index:20}.side-menu{width:min(82%,420px);height:100%;padding:24px;background:#00291e;color:#ffe19a}.menu-close{float:right;background:none;color:#ffe19a;border:1px solid #d6ad54;border-radius:50%;font-size:28px;width:44px;height:44px}.menu-title{clear:both;padding:30px 0;font-size:24px;font-weight:bold}.menu-links a{display:block;padding:18px;margin:12px 0;border:1px solid #b68b37;border-radius:12px;color:#ffe19a;text-decoration:none}.telegram-modal{display:flex;align-items:center;justify-content:center;padding:18px}.telegram-dialog{max-width:440px;background:#003326;border:1px solid #b68b37;border-radius:16px;padding:20px;max-height:90vh;overflow:auto}.telegram-title{color:#ffe19a}.telegram-actions a,.telegram-actions button{display:block;width:100%;padding:12px;margin-top:10px;background:#e4bb64;color:#10271b;border:0;border-radius:8px;text-align:center;text-decoration:none}
</style>
</head>
<body oncopy="return false" oncut="return false" oncontextmenu="return false" onselectstart="return false" ondragstart="return false">
<div id="appViewport" class="app-viewport">
<div id="appShell" class="app-shell">
<header class="top">
  <button id="menuButton" class="menu-button" type="button" aria-label="Open menu" aria-expanded="false">
    <span></span><span></span><span></span>
  </button>
  <div class="brand"><img class="maha-crown" src="/fern.png" alt="">NEW ZEALAND <strong>2D</strong></div>
  <div id="statusBadge" class="status active">
    <span id="statusText">LOADING</span><span class="status-wave">⌁</span><span class="status-dot"></span>
  </div>
</header>
<main class="wrap">
  <section class="hero-card">
    <div class="update-label"><span class="clock-icon" aria-hidden="true"></span>LIVE 2D</div>
    <div id="statusDetail" class="status-detail"></div>
    <div class="result-stage">
      <div class="result-orbit"><div id="bigResult" class="big">--</div></div>
    </div>
    
    <div class="latest-label">LATEST 2D RESULT</div>
    <div class="market">
      <article class="market-box set-box">
        <div class="market-head">
          <div class="market-label">SET</div>
          <svg class="market-icon" viewBox="0 0 40 30" aria-hidden="true"><polyline points="2,26 12,16 18,21 29,7 38,11" fill="none" stroke="currentColor" stroke-width="3"/><path d="M30 7h8v8" fill="none" stroke="currentColor" stroke-width="3"/></svg>
        </div>
        <div id="liveSet" class="market-value">--</div>
        <svg class="trend" viewBox="0 0 240 42" preserveAspectRatio="none" aria-hidden="true"><polyline points="0,31 10,27 18,30 29,22 42,28 55,25 68,32 81,27 94,28 107,17 119,21 131,11 143,15 154,14 166,20 179,14 191,16 204,8 217,12 229,7 240,2"/></svg>
      </article>
      <article class="market-box value-box">
        <div class="market-head">
          <div class="market-label">VALUE</div>
          <svg class="market-icon" viewBox="0 0 40 30" aria-hidden="true"><rect x="2" y="19" width="6" height="9" fill="currentColor"/><rect x="13" y="13" width="6" height="15" fill="currentColor"/><rect x="24" y="7" width="6" height="21" fill="currentColor"/><rect x="35" y="2" width="4" height="26" fill="currentColor"/></svg>
        </div>
        <div id="liveValue" class="market-value">--</div>
        <svg class="trend" viewBox="0 0 240 42" preserveAspectRatio="none" aria-hidden="true"><polyline points="0,31 13,28 25,32 39,25 52,30 65,24 78,29 91,21 104,26 118,14 130,18 143,9 157,16 170,13 184,20 196,14 209,8 222,13 233,8 240,2"/></svg>
      </article>
    </div>
  </section>
  <div id="updatedAt" class="updated">Loading...</div>
  <section id="roundGrid" class="round-grid"></section>
  <div class="bottom-actions">
    <a class="history-button" href="/history"><span>◷</span><span>2D HISTORY</span></a>

  </div>
</main>
</div>
</div>
<div id="menuOverlay" class="menu-overlay" hidden>
  <nav class="side-menu" aria-label="Main menu">
    <button id="menuClose" class="menu-close" type="button" aria-label="Close menu">×</button>
    <div class="menu-title">NEW ZEALAND 2D</div>
    <div class="menu-links">
      <a href="/app">⌂ &nbsp; Home</a>
      <a href="/history">◷ &nbsp; Result History</a>
      <a href="https://t.me/New_2d" target="_blank" rel="noopener noreferrer">➤ &nbsp; Telegram Channel</a>
    </div>
  </nav>
</div>
<div id="telegramModal" class="telegram-modal" hidden role="dialog" aria-modal="true" aria-labelledby="telegramTitle">
  <section class="telegram-dialog">
    <h2 id="telegramTitle" class="telegram-title">📢 အသိပေးကြေညာချက်</h2>
    <div class="telegram-copy">
      <p><strong>NEW ZEALAND 2D App မှ ကြိုဆိုပါတယ်။</strong></p>
      <p>🔔 အကောင့်အသုံးပြုမှု၊ ငွေသွင်း/ငွေထုတ်ခြင်းနှင့် အခြားအခက်အခဲများရှိပါက Telegram Channel မှတစ်ဆင့် ဆက်သွယ်မေးမြန်းနိုင်ပါသည်။</p>
      <p>ဝန်ဆောင်မှုအသုံးပြုသူများပြားနေချိန်တွင် အကြောင်းပြန်ရန် အချိန်အနည်းငယ်ကြာနိုင်သဖြင့် စိတ်ရှည်စွာ စောင့်ဆိုင်းပေးပါရန် မေတ္တာရပ်ခံအပ်ပါသည်။</p>
      <p>🎯 NEW ZEALAND 2D သတင်းများ၊ နေ့စဉ်အချက်အလက်များနှင့် အစီအစဉ်များကို သိရှိရန် Telegram Channel သို့ ဝင်ရောက်ကြည့်ရှုနိုင်ပါသည်။</p>
      <p>🔗 Telegram Channel<br><span class="telegram-link-text">https://t.me/New_2d</span></p>
    </div>
    <div class="telegram-actions">
      <a class="telegram-join" href="https://t.me/New_2d" target="_blank" rel="noopener noreferrer">Telegram Channel သို့ ဝင်ရန်</a>
      <button id="telegramClose" class="telegram-close" type="button">ပိတ်မည်</button>
    </div>
  </section>
</div>
<script>
var TIMES=["10:00 AM","12:00 PM","02:00 PM","04:00 PM","06:00 PM","08:00 PM"];
(function protectPublicAppContent(){
  function clearSelection(){
    var selection=window.getSelection?window.getSelection():null;
    if(selection&&selection.rangeCount){selection.removeAllRanges()}
  }
  ["copy","cut","contextmenu","selectstart","dragstart"].forEach(function(eventName){
    document.addEventListener(eventName,function(event){
      event.preventDefault();event.stopPropagation();clearSelection();return false;
    },true);
  });
  ["touchend","pointerup","mouseup","dblclick"].forEach(function(eventName){
    document.addEventListener(eventName,function(){setTimeout(clearSelection,0);setTimeout(clearSelection,80)},true);
  });
  document.addEventListener("keydown",function(event){
    var key=String(event.key||"").toLowerCase();
    var shortcut=event.ctrlKey||event.metaKey;
    if(shortcut&&["a","c","x","s","u","p"].includes(key)){
      event.preventDefault();event.stopPropagation();clearSelection();return false;
    }
  },true);
  document.addEventListener("selectionchange",clearSelection);
  document.querySelectorAll("img,a,button").forEach(function(node){node.setAttribute("draggable","false")});
})();
function esc(value){
  return String(value??"").replace(/[&<>"']/g,function(char){
    return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char];
  });
}
function fitPublicAppToViewport(force){
  // Full-width responsive layout: never scale the entire app to fit height.
  var viewport=document.getElementById("appViewport");
  var shell=document.getElementById("appShell");
  if(!viewport||!shell){return}
  shell.style.transform="none";
  shell.style.width="100%";
  shell.style.maxWidth="650px";
  viewport.style.height="auto";
  document.body.classList.remove("screen-fitted");
  window.publicFitDone=true;
  window.publicFitWidth=window.innerWidth;
}
function scheduleFitPublicApp(force){
  if(window.publicFitDone&&!force){return}
  if(window.fitPublicAppTimer){clearTimeout(window.fitPublicAppTimer)}
  window.fitPublicAppTimer=setTimeout(function(){fitPublicAppToViewport(!!force)},60);
}
function refitPublicApp(){
  // Ignore mobile browser chrome height changes. Re-fit only when the actual
  // layout width changes materially (for example rotation / split-screen).
  var last=Number(window.publicFitWidth||0);
  var now=window.innerWidth;
  if(!window.publicFitDone||!last||Math.abs(now-last)>60){
    window.publicFitDone=false;
    fitPublicAppToViewport(true);
  }
}
function updateBlink(id,value){
  var node=document.getElementById(id);
  if(!node){return}
  var next=String(value??"--");
  if(node.textContent!==next){node.textContent=next}
}
function setJordanLiveBlink(enabled){
  ["bigResult","liveSet","liveValue"].forEach(function(id){
    var node=document.getElementById(id);
    if(!node){return}
    node.classList.toggle("jordan-live-running",Boolean(enabled));
    if(!enabled){node.style.opacity="1"}
  });
}
function stopNumberAnimations(){
  ["bigResult","liveSet","liveValue"].forEach(function(id){
    var node=document.getElementById(id);
    if(!node){return}
    node.classList.remove("blink-change");node.style.opacity="1";
  });
}
// A single incoming quote is shown only AFTER the existing three numbers
// have blinked together exactly three times. No placeholder/random digits.
var tripleBlinkTimer=null;
var tripleBlinkGeneration=0;
var lastShownLiveKey=null;
var pendingLiveKey=null;
function cancelTripleBlink(){
  tripleBlinkGeneration++;
  pendingLiveKey=null;
  pendingLiveQuote=null;
  document.body.classList.remove("maha-triple-dim");
  if(tripleBlinkTimer){clearTimeout(tripleBlinkTimer);tripleBlinkTimer=null}
  ["bigResult","liveSet","liveValue"].forEach(function(id){
    var node=document.getElementById(id);
    if(node){node.style.opacity="1";node.classList.remove("blink-change");node.classList.remove("maha-jordan-slow-blink")}
  });
}
// JORDAN reference: 3 x 3500ms blink cycles, then show the latest quote.
// New 5-second polls update the pending quote WITHOUT restarting the animation.
var pendingLiveQuote=null;
function showLiveQuoteAfterThreeBlinks(live){
  var key=[live.result,live.set,live.value].join("|");
  if(lastShownLiveKey===null){
    updateBlink("bigResult",live.result||"--");
    updateBlink("liveSet",live.set||"--");
    updateBlink("liveValue",live.value||"--");
    lastShownLiveKey=key;
    startClock(null,false,live.updatedAt);
    return;
  }
  // JORDAN blinks continuously while live, even when the quote is unchanged.
  pendingLiveQuote=live;
  pendingLiveKey=key;
  if(tripleBlinkTimer!==null){return}
  var generation=tripleBlinkGeneration;
  document.body.classList.remove("maha-triple-dim");
  ["bigResult","liveSet","liveValue"].forEach(function(id){
    var node=document.getElementById(id);
    if(node){
      node.classList.remove("maha-jordan-slow-blink");
      void node.offsetWidth;
      node.classList.add("maha-jordan-slow-blink");
    }
  });
  tripleBlinkTimer=setTimeout(function(){
    if(generation!==tripleBlinkGeneration){return}
    var quote=pendingLiveQuote;
    tripleBlinkTimer=null;
    pendingLiveQuote=null;
    pendingLiveKey=null;
    ["bigResult","liveSet","liveValue"].forEach(function(id){
      var node=document.getElementById(id);
      if(node){node.classList.remove("maha-jordan-slow-blink")}
    });
    if(!quote||window.numberAnimationHeld||window.preSpinActive||window.finalRoundRevealActive){return}
    updateBlink("bigResult",quote.result||"--");
    updateBlink("liveSet",quote.set||"--");
    updateBlink("liveValue",quote.value||"--");
    lastShownLiveKey=[quote.result,quote.set,quote.value].join("|");
    startClock(null,false,quote.updatedAt);
    // Jordan restarts the next blink cycle after 50ms, not the next API poll.
    tripleBlinkTimer=setTimeout(function(){
      tripleBlinkTimer=null;
      if(generation!==tripleBlinkGeneration||window.numberAnimationHeld||window.preSpinActive||window.finalRoundRevealActive){return}
      showLiveQuoteAfterThreeBlinks(pendingLiveQuote||quote);
    },50);
  },10000);
}
function setNumberAnimationHold(isHeld,resumeAtMs,serverNow){
  window.numberAnimationHeld=Boolean(isHeld);
  if(window.numberAnimationResumeTimer){clearTimeout(window.numberAnimationResumeTimer);window.numberAnimationResumeTimer=null}
  if(window.numberAnimationHeld){cancelTripleBlink();stopNumberAnimations()}
  var resumeAt=Number(resumeAtMs)||0;
  var now=Number(serverNow)||Date.now();
  if(window.numberAnimationHeld&&resumeAt>now){
    window.numberAnimationResumeTimer=setTimeout(function(){window.numberAnimationResumeTimer=null;loadApp(true)},Math.max(50,resumeAt-now+50));
  }
}
["bigResult","liveSet","liveValue"].forEach(function(id){
  document.getElementById(id).addEventListener("animationend",function(){this.classList.remove("blink-change");this.style.opacity="1"});
});
function setStatus(status){
  var badge=document.getElementById("statusBadge");
  var text=document.getElementById("statusText");
  text.textContent=(status.code==="active"?"2D LIVE NOW":(status.label||"LIVE"));
  badge.className="status "+(status.code||"active");
  var detail=document.getElementById("statusDetail");
  detail.textContent=status.detail||"";
  detail.style.display=status.detail?"block":"none";
}
function startClock(serverNow,showUpdated,updatedAt){
  window.showUpdatedStatus=Boolean(showUpdated);
  window.appConnectionLost=false;
  var node=document.getElementById("updatedAt");
  if(!node){return}
  node.style.visibility="visible";
  node.classList.toggle("show-publish-check",Boolean(showUpdated));
  var timestamp=Date.parse(String(updatedAt||""));
  if(!Number.isFinite(timestamp)){
    // Historical MAHA timestamps are already formatted for display.
    node.textContent=String(updatedAt||"Waiting for data...");
    return;
  }
  var parts=new Intl.DateTimeFormat("en-GB",{
    timeZone:"Asia/Yangon",day:"2-digit",month:"2-digit",year:"numeric",
    hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:true
  }).formatToParts(new Date(timestamp));
  var get=function(type){var part=parts.find(function(p){return p.type===type});return part?part.value:""};
  node.textContent=get("day")+"/"+get("month")+"/"+get("year")+" | "+get("hour")+":"+get("minute")+":"+get("second")+" "+get("dayPeriod").toUpperCase();
}
function waitMs(ms){return new Promise(function(resolve){setTimeout(resolve,ms)})}
// Two nearby results, each following three JORDAN-style blinks; then final result.
var PRE_SPIN_LEAD_MS=30*1000;
var PRE_SPIN_STEP_MS=10*1000;
function estimatedServerNow(){
  if(Number.isFinite(Number(window.serverClockBase))&&Number.isFinite(Number(window.serverClockStartedAt))){
    return Number(window.serverClockBase)+(performance.now()-Number(window.serverClockStartedAt));
  }
  return Date.now();
}
function nextPreSpinFrame(){
  var frames=Array.isArray(window.preSpinFrames)?window.preSpinFrames:[];
  if(!frames.length){return null}
  var previous=String(window.lastPreSpinFrameResult||"");
  var candidates=frames.filter(function(frame){
    return frame&&/^\d{2}$/.test(String(frame.result||""))&&String(frame.result)!==previous;
  });
  if(!candidates.length){candidates=frames.slice()}
  var frame=candidates[Math.floor(Math.random()*candidates.length)]||null;
  if(frame){window.lastPreSpinFrameResult=String(frame.result||"")}
  return frame;
}
// Use the SAME three-blink animation as ordinary Live for every nearby result.
function clearPreSpinBlinkTimers(){
  (window.preSpinBlinkTimers||[]).forEach(function(timer){clearTimeout(timer)});
  window.preSpinBlinkTimers=[];
}
function setPreSpinFade(enabled){
  ["bigResult","liveSet","liveValue"].forEach(function(id){
    var node=document.getElementById(id);
    if(!node){return}
    node.classList.toggle("maha-jordan-slow-blink",Boolean(enabled));
  });
}
function showNextPreSpinFrame(){
  if(!window.preSpinActive){return}
  var frame=nextPreSpinFrame();
  if(!frame){return}
  updateBlink("bigResult",frame.result||"--");
  updateBlink("liveSet",frame.set||"--");
  updateBlink("liveValue",frame.value||"--");
}
function startPreSpinBlinkCycle(){
  clearPreSpinBlinkTimers();
  setPreSpinFade(false);
  // Force the keyframes to restart without changing the displayed number.
  void document.getElementById("bigResult").offsetWidth;
  setPreSpinFade(true);
  window.preSpinBlinkTimers=[setTimeout(function(){
    setPreSpinFade(false);
    if(window.preSpinActive){showNextPreSpinFrame()}
  },PRE_SPIN_STEP_MS)];
}
function stopPreSpin(clearTarget){
  window.preSpinActive=false;
  if(window.preSpinStartTimer){clearTimeout(window.preSpinStartTimer);window.preSpinStartTimer=null}
  if(window.preSpinInterval){clearInterval(window.preSpinInterval);window.preSpinInterval=null}
  if(window.preSpinStopTimer){clearTimeout(window.preSpinStopTimer);window.preSpinStopTimer=null}
  clearPreSpinBlinkTimers();
  setPreSpinFade(false);
  ["bigResult","liveSet","liveValue"].forEach(function(id){
    var node=document.getElementById(id);
    if(node){node.classList.remove("blink-change","pre-spin-change");node.style.opacity="1";node.style.transform="";node.style.filter=""}
  });
  if(clearTarget!==false){window.preSpinTargetMs=0}
}
function beginPreSpin(targetMs){
  var target=Number(targetMs)||0;
  if(!target||estimatedServerNow()>=target){return}
  if(window.preSpinActive&&Number(window.preSpinTargetMs||0)===target){return}
  if(!Array.isArray(window.preSpinFrames)||!window.preSpinFrames.length){return}
  stopPreSpin(false);
  window.preSpinTargetMs=target;
  window.preSpinActive=true;
  startPreSpinBlinkCycle();
  window.preSpinInterval=setInterval(startPreSpinBlinkCycle,PRE_SPIN_STEP_MS);
  window.preSpinStopTimer=setTimeout(function(){
    stopPreSpin(false);
    window.preSpinAwaitingPublish=true;
    publishBoundaryBurst(target);
  },Math.max(20,target-estimatedServerNow()+20));
}
function schedulePreSpin(targetMs,serverNow){
  var target=Number(targetMs)||0;
  var now=Number(serverNow)||estimatedServerNow();
  if(window.preSpinStartTimer){clearTimeout(window.preSpinStartTimer);window.preSpinStartTimer=null}
  if(!target){
    if(window.preSpinActive){stopPreSpin()}
    window.preSpinAwaitingPublish=false;
    return;
  }
  if(window.preSpinAwaitingPublish&&Number(window.preSpinTargetMs||0)!==target){window.preSpinAwaitingPublish=false}
  if(window.preSpinActive&&Number(window.preSpinTargetMs||0)!==target){stopPreSpin()}
  window.preSpinTargetMs=target;
  var untilTarget=target-now;
  if(untilTarget<=0){return}
  if(untilTarget<=PRE_SPIN_LEAD_MS){
    beginPreSpin(target);
    return;
  }
  window.preSpinStartTimer=setTimeout(function(){
    window.preSpinStartTimer=null;
    beginPreSpin(target);
  },Math.max(20,untilTarget-PRE_SPIN_LEAD_MS));
}
var FINAL_FIRST_JUMP_DELAY_MS=20;
var FINAL_ALL_JUMP_GAP_MS=3500;
var FINAL_ROUND_REVEAL_DELAY_MS=8000;
function latestPublishedRound(rounds){
  var published=(Array.isArray(rounds)?rounds:[]).filter(function(round){
    return round&&round.status==="published"&&/^\d{2}$/.test(String(round.result||""));
  });
  published.sort(function(first,second){
    return Number(second.publishedAtMs||0)-Number(first.publishedAtMs||0);
  });
  return published[0]||null;
}
function renderRoundGrid(rounds,revealPublishedAtMs){
  var revealMs=Number(revealPublishedAtMs)||0;
  // Always keep all 6 round cards visible. If the API is temporarily missing
  // round data, fill the missing cards with their scheduled time and "--".
  var source=Array.isArray(rounds)?rounds:[];
  var displayRounds=TIMES.map(function(time,index){
    var round=source[index]||{};
    return {
      time:String(round.time||time),
      status:round.status==="published"?"published":"waiting",
      result:String(round.result||"--"),
      publishedAtMs:Number(round.publishedAtMs||0)
    };
  });
  document.getElementById("roundGrid").innerHTML=displayRounds.map(function(round,index){
    var published=round.status==="published"&&/^\d{2}$/.test(String(round.result||""));
    var justPublished=published&&revealMs>0&&Number(round.publishedAtMs||0)===revealMs;
    return '<article class="round-card tone-'+((index%6)+1)+(justPublished?' just-published':'')+'">'+
      (published?'<span class="published-check" aria-label="Published">✓</span>':'')+
      '<div class="round-time"><span class="clock-icon" aria-hidden="true"></span><span>'+esc(round.time)+'</span></div>'+      '<div class="round-number '+(published?"":"waiting")+'">'+(published?esc(round.result):"?")+'</div></article>';
  }).join("");
}
function clearFinalRoundRevealTimers(){
  (window.finalRoundRevealTimers||[]).forEach(function(timer){clearTimeout(timer)});
  window.finalRoundRevealTimers=[];
}
function triggerFinalAllJump(){
  var nodes=[
    document.getElementById("bigResult"),
    document.getElementById("liveSet"),
    document.getElementById("liveValue")
  ];

  if(nodes.some(function(node){
    return !node||node.textContent.trim()==="--";
  })){return}

  nodes.forEach(function(node){
    node.classList.remove(
      "blink-change",
      "pre-spin-change",
      "final-result-jump"
    );
  });

  void nodes[0].offsetWidth;

  nodes.forEach(function(node){
    node.classList.add("final-result-jump");
  });
}
function finishFinalRoundReveal(){
  var data=window.finalRoundRevealData;
  var latest=data?latestPublishedRound(data.rounds):null;
  var publishedAtMs=latest
    ?Number(latest.publishedAtMs||0)
    :Number(window.finalRoundRevealPublishedAtMs||0);

  ["bigResult","liveSet","liveValue"].forEach(function(id){
    var node=document.getElementById(id);
    if(!node){return}

    node.classList.remove(
      "final-result-jump",
      "blink-change",
      "pre-spin-change"
    );

    node.style.opacity="1";
  });

  if(data){
    renderRoundGrid(data.rounds,publishedAtMs);
  }

  window.lastFinalRoundRevealAtMs=publishedAtMs;
  window.finalRoundRevealActive=false;
  window.finalRoundRevealData=null;
  window.finalRoundRevealPublishedAtMs=0;
  clearFinalRoundRevealTimers();
  scheduleFitPublicApp();
}
function beginFinalRoundReveal(data){
  var latest=latestPublishedRound(data&&data.rounds);
  if(!latest){return false}

  var publishedAtMs=Number(latest.publishedAtMs||0);

  if(window.finalRoundRevealActive){
    window.finalRoundRevealData=data;
    return true;
  }

  if(
    publishedAtMs>0&&
    publishedAtMs===Number(window.lastFinalRoundRevealAtMs||0)
  ){
    return false;
  }

  if(window.preSpinActive){
    stopPreSpin(false);
  }

  window.preSpinAwaitingPublish=false;
  clearFinalRoundRevealTimers();
  window.finalRoundRevealActive=true;
  window.finalRoundRevealData=data;
  window.finalRoundRevealPublishedAtMs=publishedAtMs;

  var big=document.getElementById("bigResult");
  var setNode=document.getElementById("liveSet");
  var valueNode=document.getElementById("liveValue");

  if(big){
    big.textContent=String(data.live.result||"--");
  }

  if(setNode){
    setNode.textContent=String(data.live.set||"--");
  }

  if(valueNode){
    valueNode.textContent=String(data.live.value||"--");
  }

  [big,setNode,valueNode].forEach(function(node){
    if(!node){return}

    node.classList.remove(
      "blink-change",
      "pre-spin-change",
      "final-result-jump"
    );
  });

  window.finalRoundRevealTimers=[
    setTimeout(
      triggerFinalAllJump,
      FINAL_FIRST_JUMP_DELAY_MS
    ),

    setTimeout(
      triggerFinalAllJump,
      FINAL_FIRST_JUMP_DELAY_MS+FINAL_ALL_JUMP_GAP_MS
    ),

    setTimeout(
      triggerFinalAllJump,
      FINAL_FIRST_JUMP_DELAY_MS+(FINAL_ALL_JUMP_GAP_MS*2)
    ),

    setTimeout(
      finishFinalRoundReveal,
      FINAL_ROUND_REVEAL_DELAY_MS
    )
  ];

  return true;
}
async function publishBoundaryBurst(targetMs){
  if(window.publishBurstRunning){return}
  window.publishBurstRunning=true;
  window.lastBurstTarget=Number(targetMs)||0;
  try{
    for(var attempt=0;attempt<__PUBLISH_BURST_ATTEMPTS__;attempt++){
      await loadApp(true);
      if(Number(window.currentNextAutoPublishAtMs||0)!==Number(targetMs||0)){break}
      await waitMs(__PUBLISH_BURST_INTERVAL_MS__);
    }
  }finally{window.publishBurstRunning=false}
}
function scheduleExactPublishRefresh(targetMs,serverNow){
  var target=Number(targetMs)||0;
  window.currentNextAutoPublishAtMs=target;
  if(window.publishBoundaryTimer){clearTimeout(window.publishBoundaryTimer);window.publishBoundaryTimer=null}
  if(!target){return}
  var delay=target-(Number(serverNow)||Date.now());
  if(delay<=0){
    if(Number(window.lastBurstTarget||0)!==target){window.publishBoundaryTimer=setTimeout(function(){publishBoundaryBurst(target)},50)}
    return;
  }
  window.lastBurstTarget=0;
  window.publishBoundaryTimer=setTimeout(function(){publishBoundaryBurst(target)},Math.max(50,delay+50));
}
async function loadApp(fromBoundaryBurst){
  try{
    var response=await fetch("/api/state?t="+Date.now(),{cache:"no-store"});
    var data=await response.json();
    if(!response.ok||!data.success){throw new Error(data.message||"Data load failed")}
    window.appConnectionLost=false;
    window.serverClockBase=Number(data.serverNow)||Date.now();
    window.serverClockStartedAt=performance.now();
    var livePublished=data.live.status==="published";
    var latestPublished=latestPublishedRound(data.rounds);
    var shouldStageFinal=Boolean(
      livePublished&&
      latestPublished&&
      Number(latestPublished.publishedAtMs||0)!==Number(window.lastFinalRoundRevealAtMs||0)
    );

    if(shouldStageFinal){
      // The final three blinks already ran during the last pre-spin cycle.
      // Publish the exact server result immediately at the scheduled boundary.
      if(window.preSpinActive){stopPreSpin(false)}
      window.preSpinAwaitingPublish=false;
      window.lastFinalRoundRevealAtMs=Number(latestPublished.publishedAtMs||0);
      window.finalRoundRevealActive=false;
    }else if(livePublished&&!window.finalRoundRevealActive){
      if(window.preSpinActive){stopPreSpin(false)}
      window.preSpinAwaitingPublish=false;
    }

    if(!window.finalRoundRevealActive&&((!window.preSpinActive&&!window.preSpinAwaitingPublish)||livePublished)){
      if(livePublished||data.live.status==="paused"){
        cancelTripleBlink();
        updateBlink("bigResult",data.live.result||"--");
        updateBlink("liveSet",data.live.set||"--");
        updateBlink("liveValue",data.live.value||"--");
        lastShownLiveKey=[data.live.result,data.live.set,data.live.value].join("|");
      }else{
        showLiveQuoteAfterThreeBlinks(data.live);
      }
    }else if(window.finalRoundRevealActive){
      window.finalRoundRevealData=data;
    }

    setStatus(data.appStatus||{code:"active",label:"LIVE"});
    var animationHeld=livePublished||data.live.status==="paused";
    setNumberAnimationHold(animationHeld,data.live.resumeAtMs,data.serverNow);
    // Tiger reference: blink the three live figures every 3.5s, while active.
    // Published/paused windows suppress the animation.
    setJordanLiveBlink(false);
    window.tigerBlinkActive=false;
    if(animationHeld){startClock(data.serverNow,livePublished,data.live.updatedAt);}
    window.preSpinFrames=(Array.isArray(data.preSpinFrames)?data.preSpinFrames:[]).filter(function(frame){
      return frame&&/^\d{2}$/.test(String(frame.result||""))&&String(frame.set||"")&&String(frame.value||"");
    });
    scheduleExactPublishRefresh(data.nextAutoPublishAtMs,data.serverNow);
    schedulePreSpin(data.nextAutoPublishAtMs,data.serverNow);

    // Save the last valid rounds and always render the six-card grid.
    window.lastGoodRounds=Array.isArray(data.rounds)?data.rounds:[];
    renderRoundGrid(window.lastGoodRounds,0);
    scheduleFitPublicApp();
  }catch(error){
    window.appConnectionLost=true;
    setJordanLiveBlink(false);
    window.tigerBlinkActive=false;
    setStatus({code:"offline",label:"OFFLINE",detail:"Connection ပြန်ချိတ်နေပါတယ်"});
    // IMPORTANT: an API/network failure must never remove the six round cards.
    // Keep the last successful round results; on first-load failure show six
    // placeholder cards instead of leaving #roundGrid empty.
    renderRoundGrid(window.lastGoodRounds||[],0);
    scheduleFitPublicApp();
    if(window.updateClock){window.updateClock()}
  }
}
function closeTelegramModal(){
  var modal=document.getElementById("telegramModal");
  if(modal){modal.hidden=true;document.body.style.overflow="";refitPublicApp()}
}
function initialiseTelegramModal(){
  var modal=document.getElementById("telegramModal");
  var closeButton=document.getElementById("telegramClose");
  if(!modal||!closeButton){return}
  modal.hidden = true;
  return;

/* startup announcement disabled
modal.hidden = false;
*/
  closeButton.addEventListener("click",closeTelegramModal);
  modal.addEventListener("click",function(event){if(event.target===modal){closeTelegramModal()}});
  document.addEventListener("keydown",function(event){if(event.key==="Escape"&&!modal.hidden){closeTelegramModal()}});
  closeButton.focus();
}
function initialiseMenu(){
  var button=document.getElementById("menuButton");
  var overlay=document.getElementById("menuOverlay");
  var close=document.getElementById("menuClose");
  if(!button||!overlay||!close){return}
  function openMenu(){overlay.hidden=false;button.setAttribute("aria-expanded","true");document.body.style.overflow="hidden"}
  function closeMenu(){overlay.hidden=true;button.setAttribute("aria-expanded","false");document.body.style.overflow=""}
  button.addEventListener("click",openMenu);
  close.addEventListener("click",closeMenu);
  overlay.addEventListener("click",function(event){if(event.target===overlay){closeMenu()}});
  document.addEventListener("keydown",function(event){if(event.key==="Escape"&&!overlay.hidden){closeMenu()}});
}
if("serviceWorker" in navigator){window.addEventListener("load",function(){navigator.serviceWorker.getRegistrations().then(function(regs){regs.forEach(function(reg){reg.unregister()})}).catch(function(){})})}
initialiseMenu();
initialiseTelegramModal();
// Render the 6 scheduled rounds BEFORE the first network request. This makes
// the grid structurally permanent even when /api/state is offline at startup.
window.lastGoodRounds=[];
renderRoundGrid([],0);
loadApp();
window.addEventListener("resize",refitPublicApp);
window.addEventListener("orientationchange",function(){window.publicFitDone=false;setTimeout(function(){fitPublicAppToViewport(true)},180)});

// First fit is performed after the first successful data render in loadApp().
setInterval(loadApp,__REFRESH_MS__);
// Triple blink is triggered only by a new incoming live quote.
// Do not blink unchanged values: only fresh data should visually update.
</script>
</body>
</html>`;

  return page
    .replace("__REFRESH_MS__", String(LIVE_REFRESH_MS))
    .replace("__BLINK_INTERVAL_MS__", String(BLINK_INTERVAL_MS))
    .replace("__PUBLISH_BURST_INTERVAL_MS__", String(PUBLISH_BURST_INTERVAL_MS))
    .replace("__PUBLISH_BURST_ATTEMPTS__", String(PUBLISH_BURST_ATTEMPTS));
}
function historyPage() {
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0648b6">
<link rel="icon" href="/favicon.ico">
<title>NEW ZEALAND 2D History</title>
<style>

/* NEW ZEALAND 2D Blue & White History — matches the six home round cards */
:root{--page:#edf7ff;--panel:#fff;--blue:#087de8;--deep:#0033ae;--ink:#071c63}
*{box-sizing:border-box}
html,body,.wrap,.wrap *{-webkit-user-select:none!important;user-select:none!important;-webkit-touch-callout:none!important;-webkit-tap-highlight-color:transparent}
html{background:var(--page)}
body{margin:0;min-height:100dvh;color:var(--ink);background:linear-gradient(155deg,#f9fcff 0%,#e8f5ff 70%,#f7fbff 100%);font-family:Arial,Helvetica,sans-serif}
.wrap{width:min(100%,760px);margin:auto;padding:0 12px calc(28px + env(safe-area-inset-bottom))}
.topbar{position:relative;z-index:3;display:grid;grid-template-columns:46px 1fr 46px;align-items:center;min-height:76px;padding:5px 9px 11px;background:linear-gradient(120deg,#0862ce,#00318f);border-radius:0 0 44% 5% / 0 0 13% 5%;box-shadow:0 4px 0 #ffd928,0 7px 0 #0875e9}
.topbar h1{margin:0;color:#fff;text-align:center;font-size:clamp(22px,5.3vw,30px);line-height:1;font-weight:900}
.icon-button{display:grid;place-items:center;width:42px;height:42px;padding:0;border:0;border-radius:50%;color:#fff;background:transparent;text-decoration:none;cursor:pointer}
.icon-button svg{width:27px;height:27px;stroke:currentColor}
.icon-button:active{transform:scale(.96)}
#historyDate{position:fixed;left:-1000px;top:-1000px;width:1px;height:1px;opacity:0;pointer-events:none}
.history-list{display:grid;gap:15px;padding-top:25px}
.history-card{position:relative;overflow:hidden;padding:15px 9px 17px;background:rgba(255,255,255,.78);border:1px solid #d6eaff;border-radius:25px;box-shadow:0 7px 22px #1763a819}
.card-date-row{display:flex;align-items:center;gap:8px;padding:1px 5px 15px}
.card-date-row svg{display:none}
.card-date{font-size:clamp(22px,6vw,32px);line-height:1.1;font-weight:900;color:#0348bb}
.card-divider{display:none}
.result-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.slot{position:relative;overflow:hidden;min-width:0;height:clamp(87px,21vw,116px);padding:10px 5px 5px;border:2px solid #087ee5;border-radius:23px;background:linear-gradient(155deg,#fff,#f4faff);box-shadow:0 3px 8px #1278d31c;text-align:center}
.slot:before{content:'';position:absolute;top:0;left:0;width:34%;height:65%;border-radius:0 0 95% 0;background:linear-gradient(145deg,#42b6ff,#0879ed)}
.slot-clock{position:absolute;top:12px;left:12px;width:27px;height:27px;color:white;z-index:1}
.slot-clock svg{display:block;width:100%;height:100%;fill:none;stroke:currentColor;stroke-width:2.3;stroke-linecap:round;stroke-linejoin:round}
.slot-time{position:relative;z-index:1;min-height:22px;margin-left:23%;color:#071d67;font-size:clamp(12px,3.4vw,19px);line-height:1.15;font-weight:900;white-space:nowrap}
.slot-result{position:relative;z-index:1;display:grid;place-items:center;min-height:47px;margin-top:0;color:#0033ad;font-size:clamp(28px,8vw,43px);line-height:1;font-weight:900;font-variant-numeric:tabular-nums}
.slot-result.waiting{color:#3f4143}
.message{display:none;margin-top:18px;padding:16px;color:#12357b;background:#fff;border:1px solid #c4e2fc;border-radius:15px;text-align:center}
.loading .history-card{opacity:.58}
.empty-note{display:none;padding:26px 12px;color:#6c83a2;text-align:center}
.history-note{margin:17px 0 0;color:#8193a9;font-size:12px;text-align:center}
@media(max-width:390px){.wrap{padding-left:9px;padding-right:9px}.result-grid{gap:8px}.history-card{padding:13px 8px 15px}.slot{border-radius:19px}.slot-clock{top:10px;left:10px;width:23px;height:23px}.slot-time{font-size:clamp(11px,3.5vw,15px)}}
@media(min-width:560px){.slot{height:120px}.slot-time{font-size:20px}.slot-result{font-size:43px}.slot-clock{width:32px;height:32px}}
</style>
<style>body{background:#00251a!important;color:#ffe19a!important} .topbar{background:#003b29!important;color:#ffe19a!important} :root{--page:#00251a;--panel:#063b29;--blue:#e9c46d;--deep:#b68b37;--ink:#ffe19a} </style></head>
<body oncopy="return false" oncut="return false" oncontextmenu="return false" onselectstart="return false" ondragstart="return false">
<main class="wrap">
  <header class="topbar">
    <a class="icon-button" href="/app" aria-label="Back to app">
      <svg viewBox="0 0 24 24" fill="none" stroke-width="2.3">
        <path d="M15 18l-6-6 6-6"/>
      </svg>
    </a>

    <h1>2D History</h1>

    <button class="icon-button" type="button" onclick="openCalendar()" aria-label="Select date">
      <svg viewBox="0 0 24 24" fill="none" stroke-width="2">
        <rect x="3" y="5" width="18" height="16" rx="2"/>
        <path d="M16 3v4M8 3v4M3 10h18"/>
        <path d="M7 14h2M11 14h2M15 14h2M7 18h2M11 18h2"/>
      </svg>
    </button>

    <input id="historyDate" type="date" aria-label="History date">
  </header>

  <div id="historyMessage" class="message">Loading...</div>
  <section id="historyList" class="history-list loading" aria-live="polite"></section>
  <div id="emptyNote" class="empty-note">History မရှိသေးပါ</div>
  <p class="history-note">Results are final and will be held for 2 minutes.</p>
</main>

<script>
(function protectHistoryContent(){
  function clearSelection(){
    var selection=window.getSelection?window.getSelection():null;
    if(selection&&selection.rangeCount){
      selection.removeAllRanges();
    }
  }

  ["copy","cut","contextmenu","selectstart","dragstart"].forEach(function(eventName){
    document.addEventListener(eventName,function(event){
      event.preventDefault();
      event.stopPropagation();
      clearSelection();
      return false;
    },true);
  });

  ["touchend","pointerup","mouseup","dblclick"].forEach(function(eventName){
    document.addEventListener(eventName,function(){
      setTimeout(clearSelection,0);
      setTimeout(clearSelection,80);
    },true);
  });

  document.addEventListener("keydown",function(event){
    var key=String(event.key||"").toLowerCase();
    var shortcut=event.ctrlKey||event.metaKey;

    if(shortcut&&["a","c","x","s","u","p"].includes(key)){
      event.preventDefault();
      event.stopPropagation();
      clearSelection();
      return false;
    }
  },true);

  document.addEventListener("selectionchange",clearSelection);

  document.querySelectorAll("svg,a,button").forEach(function(node){
    node.setAttribute("draggable","false");
  });
})();

var HISTORY_TIMES=["10:00 AM","12:00 PM","02:00 PM","04:00 PM","06:00 PM","08:00 PM"];
var HISTORY_START_DATE="2026-06-01";
var HISTORY_TONES=["cyan","pink","blue","yellow","green"];

function esc(value){
  return String(value??"").replace(/[&<>"']/g,function(char){
    return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char];
  });
}

function todayYangon(){
  var parts=new Intl.DateTimeFormat("en-CA",{
    timeZone:"Asia/Yangon",
    year:"numeric",
    month:"2-digit",
    day:"2-digit"
  }).formatToParts(new Date());

  var values={};
  parts.forEach(function(part){values[part.type]=part.value});
  return values.year+"-"+values.month+"-"+values.day;
}

function neonDate(dateText){
  return String(dateText||"").replace(/-/g,"/");
}

function resultForRound(items,roundNumber){
  var safe=Array.isArray(items)?items:[];
  var item=safe.find(function(record){
    return Number(record.round)===roundNumber;
  });

  var legacyEmpty=
    item&&
    String(item.result||"")==="00"&&
    Number(item.set||0)===0&&
    Number(item.value||0)===0;

  return item&&!legacyEmpty&&/^\d{2}$/.test(String(item.result||""))
    ?String(item.result)
    :"--";
}

function calendarIcon(){
  return '<svg viewBox="0 0 24 24" fill="none" stroke-width="2">'+
    '<rect x="3" y="5" width="18" height="16" rx="2"/>'+
    '<path d="M16 3v4M8 3v4M3 10h18"/>'+
    '<path d="M7 14h2M11 14h2M15 14h2M7 18h2M11 18h2"/>'+
  '</svg>';
}

function renderHistory(records){
  var safe=Array.isArray(records)?records:[];

  var visible=safe.filter(function(record,index){
    return index===0||(Array.isArray(record.items)&&record.items.length>0);
  });

  document.getElementById("emptyNote").style.display=
    visible.length ? "none" : "block";

  document.getElementById("historyList").innerHTML=visible.map(function(record,index){
    var tone=HISTORY_TONES[index%HISTORY_TONES.length];

    var slots=HISTORY_TIMES.map(function(time,slotIndex){
      var result=resultForRound(record.items,slotIndex+1);

      return '<div class="slot">'+
        '<span class="slot-clock" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 3"/></svg></span>'+
        '<div class="slot-time">'+esc(time)+'</div>'+
        '<div class="slot-result '+(result==="--"?"waiting":"")+'">'+esc(result)+'</div>'+
      '</div>';
    }).join("");

    return '<article class="history-card" data-tone="'+tone+'">'+
      '<div class="card-date-row">'+
        calendarIcon()+
        '<div class="card-date">'+esc(neonDate(record.date))+'</div>'+
      '</div>'+
      '<div class="card-divider"></div>'+
      '<div class="result-grid">'+slots+'</div>'+
    '</article>';
  }).join("");

  document.getElementById("historyList").classList.remove("loading");
}

function historyDaysFromStart(endDate){
  var start=new Date(HISTORY_START_DATE+"T00:00:00Z");
  var end=new Date(String(endDate||todayYangon())+"T00:00:00Z");

  if(!Number.isFinite(start.getTime())||!Number.isFinite(end.getTime())||end<start){
    return 1;
  }

  return Math.min(
    120,
    Math.max(1,Math.floor((end-start)/86400000)+1)
  );
}

async function loadHistory(){
  var input=document.getElementById("historyDate");
  var date=input.value||todayYangon();
  var days=historyDaysFromStart(date);
  var message=document.getElementById("historyMessage");
  var list=document.getElementById("historyList");

  list.classList.add("loading");
  message.style.display="none";

  try{
    var response=await fetch(
      "/api/history?date="+encodeURIComponent(date)+"&days="+days,
      {cache:"no-store"}
    );

    var data=await response.json();

    if(!response.ok||!data.success){
      throw new Error(data.message||"History could not be loaded");
    }

    var records=Array.isArray(data.records)
      ?data.records
      :[{date:data.date||date,items:Array.isArray(data.items)?data.items:[]}];

    renderHistory(records);
  }catch(error){
    renderHistory([{date:date,items:[]}]);
    message.style.display="block";
    message.textContent=error.message||"History could not be loaded.";
  }
}

function openCalendar(){
  var input=document.getElementById("historyDate");

  if(typeof input.showPicker==="function"){
    input.showPicker();
  }else{
    input.click();
  }
}

var historyDate=document.getElementById("historyDate");
historyDate.min=HISTORY_START_DATE;
historyDate.max=todayYangon();
historyDate.value=todayYangon();
historyDate.addEventListener("change",loadHistory);
loadHistory();
</script>
</body>
</html>`;
}

function adminPage(siteKey) {
  const page = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0755bc">
<link rel="icon" href="/favicon.ico">
<title>NEW ZEALAND 2D Admin</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" defer></script>
<style>
*{box-sizing:border-box}
body{margin:0;padding:16px;background:#f4f7fb;font-family:Arial,sans-serif}
.wrap{max-width:820px;margin:auto}.card{margin-bottom:14px;padding:16px;background:#fff;border-radius:17px;box-shadow:0 4px 14px #0001}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:9px}.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:9px}
input,select,button,textarea{width:100%;padding:13px;margin-top:7px;border:1px solid #ddd;border-radius:10px;font-size:16px}
button{border:0;background:#075ca8;color:#fff;font-weight:800;cursor:pointer}button:disabled{opacity:.55;cursor:not-allowed}
.red{background:#c62828}.green{background:#2e8b57}.orange{background:#ef7d00}.purple{background:#6d28d9}.gray{background:#667085}
.big{color:#0b5faa;text-align:center;font-size:62px;font-weight:900}.head{display:flex;justify-content:space-between;align-items:center;gap:12px;cursor:pointer}
.editor{display:none;margin-top:12px}.editor.open{display:block}.links{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px}
.links a{padding:13px;background:#075ca8;color:#fff;border-radius:10px;text-align:center;text-decoration:none;font-weight:700}
#message{position:sticky;top:8px;z-index:99;min-height:20px;padding:12px;background:#fff3cd;color:#7a5b00;border-radius:10px;text-align:center;font-weight:700}
.section-title{margin:0 0 12px;color:#075ca8}.old-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}
.old-item{padding:12px;background:#f4f7fb;border-radius:12px}.old-time{text-align:center;font-weight:900}.old-input{text-align:center;font-size:25px;font-weight:900}
.note{padding:10px;background:#eef6ff;border-radius:10px;color:#344054;font-size:14px}.danger-note{background:#fff0f0;color:#9b1c1c}
.log-box{max-height:340px;overflow:auto;margin-top:10px;padding:10px;background:#101828;color:#e5e7eb;border-radius:10px;font-family:monospace;font-size:12px;white-space:pre-wrap}
#turnstileContainer{position:fixed;right:12px;bottom:12px;z-index:9999}
/* Monaco Admin — reference-video style */
body{padding:14px 12px 28px;background:#fff;color:#151515;font-family:Arial,"Helvetica Neue",sans-serif}
.wrap{max-width:760px;margin:0 auto}
h1{margin:10px 4px 18px;color:#cf001f;font-size:30px;font-weight:900;font-style:italic}
.card{margin-bottom:16px;padding:18px;background:#fff;border:1px solid #e1e1e1;border-radius:28px;box-shadow:none}
input,select,button,textarea{min-height:54px;padding:13px 14px;margin-top:8px;border:1.5px solid #cfcfcf;border-radius:15px;background:#fff;color:#111;font-size:17px}
button{border:0;background:#1f74b7;color:#fff;font-weight:800;box-shadow:none}
button.red,.red{background:#cf2929}.green{background:#159447}.orange{background:#ff8a00}.purple{background:#7c3aed}.gray{background:#687386}
.big{color:#cf001f;text-align:center;font-size:72px;font-weight:900}
.section-title{margin:0 0 18px;color:#1675b8;font-size:30px;font-weight:900}
#message{top:6px;border:1px solid #f1d99a;background:#fff8dd;color:#7a5b00;border-radius:16px}
.links{gap:12px}.links a{padding:16px;border-radius:16px;background:#1675b8;font-size:18px}
.old-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:14px}
.old-item{padding:14px;background:#f5f8fb;border-radius:20px}
.old-time{text-align:center;color:#111;font-size:18px;font-weight:900}
.old-input{min-height:72px;text-align:center;font-size:30px;font-weight:900;border-radius:16px}
.admin-bottom-links{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:18px 0 8px}
.admin-bottom-links a,.admin-bottom-links button{display:flex;align-items:center;justify-content:center;min-height:62px;margin:0;border-radius:18px;text-decoration:none;font-size:19px;font-weight:800}
.admin-bottom-links a{background:#eaf5fd;color:#126ca9}.admin-bottom-links button{background:#fff0f0;color:#bf2020}

/* Monaco compact admin matching the supplied reference video */
.admin-title{margin:0 -12px 16px;padding:17px 12px;background:#d60025;color:#fff;text-align:center;font-style:normal;font-size:25px;letter-spacing:.2px}
#rounds .card{border-radius:18px;padding:16px}
#rounds .head{display:none}
#rounds .editor{display:block;margin:0}
#rounds .grid{grid-template-columns:1fr}
#rounds label{display:block;margin-top:8px;font-size:14px;font-weight:700;color:#333}
#rounds input,#rounds select{min-height:48px;border-radius:9px}
#rounds input[id^="result"]{background:#effff3;border-color:#ccebd3;color:#11963e;text-align:center;font-size:28px;font-weight:900}
#rounds button{min-height:48px;border-radius:8px;margin-top:9px}
#rounds button:not(.green):not(.red){background:#1676b8}
#rounds .green{background:#159b45}
#rounds .red{background:#d42b2b}
.reference-round-title{font-size:14px;margin:0 0 4px;font-weight:700}
.reference-round-select{margin-bottom:8px}
.advanced-admin{display:none!important}
@media(max-width:620px){body{padding:10px}.wrap{max-width:none}.grid,.grid3{grid-template-columns:1fr}.links{grid-template-columns:1fr 1fr}.card{padding:16px;border-radius:25px}.old-grid{grid-template-columns:1fr 1fr}.section-title{font-size:28px}}
/* MAHA V12: mobile-first blue/white admin dashboard */
body{background:linear-gradient(180deg,#edf7ff,#f9fcff 65%);padding:0 12px 30px;color:#0b285a}
.wrap{max-width:760px}
.admin-title{margin:0 -12px 18px;padding:24px 12px 28px;background:linear-gradient(125deg,#086fe2,#063a9e);color:white;border-radius:0 0 26px 26px;box-shadow:0 7px 20px #0352b42c;font-style:normal;font-size:26px;letter-spacing:.5px}
.admin-title small{display:block;font-size:12px;letter-spacing:2px;opacity:.82;margin-top:5px}
.card,#rounds .card{border:1px solid #d6e8fa;border-radius:22px;box-shadow:0 5px 16px #0b5db00e;padding:18px;background:#fff}
.section-title{font-size:22px;color:#074da7;margin-bottom:15px}
input,select,textarea{border:1.5px solid #c9dff5;background:#fafdff;color:#09285a;border-radius:13px;min-height:50px}
input:focus,select:focus{outline:2px solid #1885e9;outline-offset:1px}
button{border-radius:13px;background:linear-gradient(135deg,#148df1,#0751b9);min-height:50px}
button.red{background:#e8f1ff;color:#0753ad;border:1px solid #b5d3f5}
button.green{background:linear-gradient(135deg,#1283e8,#0648ac)}
.links a{background:#fff;color:#0756b7;border:1.5px solid #a9cdf7;border-radius:14px;font-size:15px;padding:14px 8px}
#message{position:static;background:#eaf4ff;color:#084b9d;border:1px solid #c7e0fa;border-radius:14px;font-size:14px}
#rounds .card{padding:18px}
#rounds .grid{grid-template-columns:1fr 1fr}
#rounds input[id^="result"]{background:#eaf4ff;color:#0756bf;border-color:#bad7ff}
.old-item{background:#f2f8ff;border:1px solid #d6e9ff;border-radius:17px}
.old-time{color:#084eaa;font-size:15px}
.old-input{background:#fff;color:#063f92;border-color:#c1dcfa}
.admin-bottom-links a,.admin-bottom-links button{font-size:14px;min-height:50px}
.admin-bottom-links a{background:#eaf4ff;color:#0850a6}
.advanced-admin{display:block!important}
.admin-protected{display:none}
body.admin-unlocked .admin-protected{display:block}
body.admin-unlocked #rounds.admin-protected{display:block}
.admin-login-note{color:#52709a;font-size:13px;line-height:1.5;margin:12px 0 0}
.admin-section-tag{display:inline-block;background:#eaf4ff;color:#0756b9;border-radius:20px;padding:6px 12px;font-size:12px;font-weight:800;margin-bottom:12px}
@media(max-width:620px){body{padding:0 12px 28px}.wrap{max-width:none}.admin-title{margin:0 -12px 16px}.card{padding:16px;border-radius:20px}.grid,.grid3{grid-template-columns:1fr}.old-grid{grid-template-columns:1fr 1fr;gap:9px}.old-item{padding:10px}.old-input{min-height:60px}.section-title{font-size:21px}}
/* Simple, standalone MAHA Admin login — preserve existing dashboard and authentication */
body:not(.admin-unlocked){background:#fff;color:#161616;padding:0 0 32px}
body:not(.admin-unlocked) .wrap{max-width:none}
body:not(.admin-unlocked) .admin-title{background:#0752ad;border-radius:0;box-shadow:none;margin:0;padding:24px 12px;color:#fff;text-align:left;font-size:26px;font-style:italic}
body:not(.admin-unlocked) .admin-title small{display:none}
body:not(.admin-unlocked) #loginPanel{max-width:560px;margin:48px auto 16px;padding:0 24px;border:0;border-radius:0;box-shadow:none;background:transparent}
#loginPanel .login-heading{color:#0752ad;text-align:center;font-size:26px;font-weight:800;margin:0 0 38px}
#loginPanel .login-label{display:block;color:#222;font-size:16px;font-weight:700;margin-bottom:12px}
#loginPanel .password-wrap{position:relative}
#loginPanel #adminPassword{margin:0;padding:14px 54px 14px 16px;min-height:60px;border:1.5px solid #0871c9;border-radius:13px;background:#fff;color:#111;font-size:18px}
#loginPanel .toggle-password{position:absolute;right:8px;top:7px;width:44px;min-height:44px;height:44px;padding:0;border:0;border-radius:9px;background:transparent;color:#0752ad;font-size:22px;box-shadow:none}
#loginPanel .login-submit{margin-top:20px;min-height:62px;background:#0752ad;border-radius:13px;font-size:20px;font-weight:800;color:#fff}
#loginPanel .admin-login-note{font-size:12px;text-align:center;color:#667085;margin-top:18px}
body:not(.admin-unlocked) .links,body:not(.admin-unlocked) .admin-bottom-links{display:none}
body:not(.admin-unlocked) #message{max-width:512px;margin:12px auto;padding:10px 12px;text-align:center;background:#edf5ff;border:0;border-radius:10px;color:#0752ad;font-size:13px}
body.admin-unlocked #loginPanel{display:none}
body.admin-unlocked .admin-title small{display:block}
body.admin-unlocked .admin-logout-bar{display:block}
.admin-logout-bar{display:none;margin:0 0 14px}
.admin-logout-bar button{background:#e8f1ff;color:#0753ad;border:1px solid #b5d3f5}
@media(max-width:620px){body:not(.admin-unlocked) #loginPanel{margin-top:52px;padding:0 24px}body:not(.admin-unlocked) .admin-title{margin:0;padding:23px 20px}}

/* V14: Jordan Admin reference-inspired dashboard, MAHA branding and original APIs preserved */
body.admin-unlocked{background:#071824;color:#f7fbff;padding:0 12px 36px}
body.admin-unlocked .wrap{max-width:690px}
body.admin-unlocked .admin-title{background:#071824;color:#fff;border-radius:0;box-shadow:none;text-align:left;border-bottom:1px solid #244359;padding:20px 16px;margin:0 -12px 16px;font-size:25px}
body.admin-unlocked .admin-title small{color:#a9c8e3;font-style:normal;letter-spacing:1.5px}
body.admin-unlocked #message{background:#112b40;color:#e1f1ff;border:1px solid #2c526f;border-radius:10px;margin:10px 0 18px}
body.admin-unlocked .links{display:none}
body.admin-unlocked .admin-logout-bar{text-align:right;margin:0 0 12px}
body.admin-unlocked .admin-logout-bar button{width:auto;min-height:40px;background:#b52c3a;color:#fff;border:0;font-size:13px;padding:8px 18px}
body.admin-unlocked .jordan-dashboard{display:block}
.jordan-intro{margin:0 0 18px}
.jordan-intro h2{font-size:24px;color:#fff;margin:0 0 3px}
.jordan-intro p{font-size:13px;color:#9db7cb;margin:0 0 14px}
.jordan-links{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.jordan-links a{background:#112f48;color:#fff;text-decoration:none;text-align:center;padding:13px 8px;border:1px solid #315675;border-radius:11px;font-weight:800;font-size:13px}
.jordan-section{margin:0 0 18px}
.jordan-section>h2{color:#fff;font-size:20px;margin:0 0 10px;font-weight:900}
.jordan-hint{color:#a6c4d8;font-size:13px;line-height:1.5;margin:0 0 10px}
body.admin-unlocked .jordan-section .card,body.admin-unlocked #rounds .card,body.admin-unlocked .jordan-extra .card{background:#0d2539;color:#fff;border:1px solid #25465e;border-radius:15px;box-shadow:none;padding:17px;margin:0}
body.admin-unlocked .jordan-section label,body.admin-unlocked .jordan-extra label,body.admin-unlocked #rounds label{color:#dcecf7;font-size:14px;font-weight:650}
body.admin-unlocked .jordan-section input:not([type=checkbox]),body.admin-unlocked .jordan-section select,body.admin-unlocked .jordan-extra input:not([type=checkbox]),body.admin-unlocked .jordan-extra select{background:#f8fafc;color:#102538;border:1px solid #aebdcb;border-radius:10px;min-height:48px;font-size:16px}
body.admin-unlocked .jordan-section input:focus,body.admin-unlocked .jordan-extra input:focus{outline:2px solid #5db5ff;outline-offset:2px}
body.admin-unlocked #rounds .grid{grid-template-columns:1fr 1fr}
body.admin-unlocked #rounds input[id^="result"]{background:#e9f6ff;color:#07539b;font-size:38px;font-weight:900;text-align:center}
body.admin-unlocked .jordan-section button,body.admin-unlocked .jordan-extra button{border-radius:10px;min-height:47px;font-size:14px}
body.admin-unlocked .jordan-section .green{background:#168348;color:#fff}
body.admin-unlocked .jordan-section .red,body.admin-unlocked .jordan-extra .red{background:#bd303c;color:#fff;border:0}
body.admin-unlocked .jordan-section .orange{background:#e98d16;color:#fff}
body.admin-unlocked .jordan-section .big{color:#fff;font-size:60px}
body.admin-unlocked .jordan-section .head{display:flex;justify-content:space-between;align-items:center}
body.admin-unlocked #rounds .card{padding:17px}
body.admin-unlocked .old-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
body.admin-unlocked .old-item{background:#12334c;border:1px solid #2b526d;border-radius:12px;padding:10px}
body.admin-unlocked .old-time{color:#fff;font-size:13px}
body.admin-unlocked .old-input{font-size:25px;min-height:56px;text-align:center}
body.admin-unlocked .jordan-extra{margin:0 0 12px;border:1px solid #31516a;border-radius:13px;overflow:hidden}
body.admin-unlocked .jordan-extra summary{cursor:pointer;list-style:revert;padding:17px;background:#123149;color:#fff;font-size:15px;font-weight:800}
body.admin-unlocked .jordan-extra[open] summary{border-bottom:1px solid #31516a}
body.admin-unlocked .jordan-extra .card{border:0;border-radius:0}
body.admin-unlocked .jordan-extra .section-title{font-size:18px;color:#fff}
body.admin-unlocked .admin-bottom-links a{background:#173650;color:#fff;border:1px solid #315675}
body.admin-unlocked .admin-bottom-links button{background:#b52c3a;color:#fff;border:0}
@media(max-width:520px){body.admin-unlocked .jordan-section .grid,body.admin-unlocked .jordan-section .grid3{grid-template-columns:1fr}body.admin-unlocked #rounds .grid{grid-template-columns:1fr 1fr}body.admin-unlocked .jordan-section .big{font-size:52px}body.admin-unlocked .admin-bottom-links{grid-template-columns:repeat(3,minmax(0,1fr));gap:5px}body.admin-unlocked .admin-bottom-links a,body.admin-unlocked .admin-bottom-links button{font-size:11px;padding:8px 3px}}

/* Triple-blink visibility fix: override existing opacity:1!important rules without changing layout. */
body.maha-triple-dim #bigResult,
body.maha-triple-dim #liveSet,
body.maha-triple-dim #liveValue {opacity:.10!important;transition:opacity 90ms linear!important}
body:not(.maha-triple-dim) #bigResult,
body:not(.maha-triple-dim) #liveSet,
body:not(.maha-triple-dim) #liveValue {transition:opacity 90ms linear!important}
</style>
</head>
<body>
<main class="wrap">
<h1 class="admin-title">♛ NEW ZEALAND 2D <small>ADMIN CONTROL CENTER</small></h1>
<section class="card" id="loginPanel">
  <h2 class="login-heading">ADMIN LOGIN</h2>
  <label class="login-label" for="adminPassword">Admin Password</label>
  <div class="password-wrap"><input id="adminPassword" type="password" autocomplete="current-password" placeholder="Enter password" onkeydown="if(event.key==='Enter'){loadAdmin()}"><button class="toggle-password" type="button" aria-label="Show password" aria-pressed="false" onclick="toggleAdminPassword(this)">◉</button></div>
  <button class="login-submit" type="button" data-admin-action onclick="loadAdmin()">LOGIN</button>
  <p class="admin-login-note">Password ကို browser storage ထဲမှာ မသိမ်းပါ။</p>
  <div id="turnstileContainer"></div>
</section>
<div class="admin-logout-bar"><button type="button" onclick="forgetAdminPassword()">Logout Admin</button></div>
<nav class="links"><a href="/app" target="_blank" rel="noopener noreferrer">Open App</a><a href="/history" target="_blank" rel="noopener noreferrer">Result History</a></nav>
<p id="message">Admin password ထည့်ပြီး LOGIN နှိပ်ပါ</p>

<div class="jordan-dashboard admin-protected">
  <section class="jordan-intro"><h2>ADMIN PANEL</h2><p>NEW ZEALAND 2D · Result Control</p><div class="jordan-links"><a href="/app" target="_blank" rel="noopener noreferrer">USER APP</a><a href="/history" target="_blank" rel="noopener noreferrer">RESULT HISTORY</a></div></section>
  <section class="jordan-section"><h2>LIVE CONTROL</h2><section class="card advanced-admin admin-protected">
  <div class="head"><b>Live SET / VALUE</b><span id="liveBadge">Active</span></div>
  <div id="liveResult" class="big">--</div>
  <div class="grid">
    <div><label>Base SET</label><input id="baseSet" inputmode="decimal"></div>
    <div><label>Base VALUE</label><input id="baseValue" inputmode="decimal"></div>
  </div>
  <button type="button" data-admin-action onclick="saveBaseValues()">Save Base Values</button>
  <button type="button" id="toggleButton" data-admin-action class="red" onclick="toggleLive()">Pause Live Data</button>
</section></section>
  <section class="jordan-section"><h2>RESULT SCHEDULE</h2><p class="jordan-hint">Result Date, Round Time, SET နှင့် VALUE ကိုရွေးပြီး သိမ်းဆည်းနိုင်ပါတယ်။</p><div id="rounds" class="admin-protected"></div></section>
  <section class="jordan-section"><h2>HISTORY / DATE RESULTS</h2><section class="card admin-protected">
  <h2 class="section-title">Add Old History</h2>
  <label>History Date</label><input id="oldHistoryDate" type="date">
  <div id="oldHistoryInputs" class="old-grid"></div>
  <button type="button" data-admin-action class="orange" onclick="saveOldHistoryFromAdmin()">Save Old History</button>
</section></section>
  <details class="jordan-extra"><summary>EDIT / DELETE HISTORY</summary><section class="card advanced-admin admin-protected">
  <h2 class="section-title">History Edit / Delete</h2>
  <div class="grid3">
    <div><label>Date</label><input id="historyEditDate" type="date"></div>
    <div><label>Round</label><select id="historyEditRound"></select></div>
    <div><label>2D Result</label><input id="historyEditResult" inputmode="numeric" maxlength="2" placeholder="00"></div>
  </div>
  <div class="grid">
    <div><label>SET (Old History ဆိုလျှင် အလွတ်ထားနိုင်)</label><input id="historyEditSet" inputmode="decimal"></div>
    <div><label>VALUE (Old History ဆိုလျှင် အလွတ်ထားနိုင်)</label><input id="historyEditValue" inputmode="decimal"></div>
  </div>
  <button type="button" data-admin-action class="green" onclick="saveHistoryRecord()">Save / Edit History Round</button>
  <button type="button" data-admin-action class="red" onclick="deleteHistoryRecord()">Delete History Round</button>
</section></details>
  <details class="jordan-extra"><summary>DATA BACKUP / RESTORE</summary><section class="card advanced-admin admin-protected">
  <h2 class="section-title">Data Backup / Restore</h2>
  <p class="note">State နှင့် History အားလုံးကို JSON File အဖြစ် သိမ်းနိုင်ပါတယ်။ Restore မလုပ်ခင် Safety Backup အလိုအလျောက်ဖန်တီးပါမယ်။</p>
  <button type="button" data-admin-action class="green" onclick="downloadFullBackup()">Download Full Backup</button>
  <label>Restore JSON File</label><input id="restoreFile" type="file" accept=".json,application/json">
  <label>Restore Mode</label>
  <select id="restoreMode">
    <option value="full_replace">Full Replace — State + History အကုန်ပြန်ထား</option>
    <option value="history_merge">History Merge — ရှိတာနဲ့ပေါင်း</option>
    <option value="history_replace">History Replace — History အကုန်အစားထိုး</option>
  </select>
  <p class="note danger-note">Full Replace/History Replace သည် လက်ရှိ Data ကိုပြောင်းမည်။ Confirmation နှစ်ကြိမ်စစ်ပြီးမှလုပ်ပါမယ်။</p>
  <button type="button" data-admin-action class="purple" onclick="restoreFromFile()">Restore Selected Backup</button>
</section></details>
  <details class="jordan-extra"><summary>ADMIN / SERVER LOGS</summary><section class="card advanced-admin admin-protected">
  <h2 class="section-title">Admin / Server Logs</h2>
  <div class="grid3">
    <button type="button" data-admin-action class="gray" onclick="loadLogs('admin')">Load Admin Activity</button>
    <button type="button" data-admin-action class="red" onclick="loadLogs('errors')">Load Server Errors</button>
    <button type="button" data-admin-action class="orange" onclick="clearServerErrors()">Clear Error Messages</button>
  </div>
  <div id="logBox" class="log-box">Log မဖွင့်ရသေးပါ</div>
</section></details>
</div>
<div class="admin-bottom-links admin-protected">
  <a href="/app">Main Page</a>
  <button type="button" data-admin-action onclick="checkErrors()" style="background:#fff7e8;color:#b55b00">Check Error</button>
  <button type="button" onclick="forgetAdminPassword()">Logout</button>
</div>
</main>
<script>
var TURNSTILE_SITE_KEY=__SITE_KEY__;
var ADMIN_TIMES=["10:00 AM","12:00 PM","02:00 PM","04:00 PM","06:00 PM","08:00 PM"];
var adminState=null,widgetId=null,tokenPromise=null,tokenTimer=null,requestRunning=false;
var ADMIN_PASSWORD_SESSION_KEY="nz2d_admin_password_session";

function el(id){return document.getElementById(id)}
function message(text){el("message").textContent=text||""}
function esc(value){return String(value??"").replace(/[&<>"']/g,function(char){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]})}
function todayYangon(){
  var parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Yangon",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
  var values={};parts.forEach(function(part){values[part.type]=part.value});
  return values.year+"-"+values.month+"-"+values.day;
}
function currentYangonMinute(){
  var parts=new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Yangon",hour:"2-digit",minute:"2-digit",hour12:false}).formatToParts(new Date());
  var values={};parts.forEach(function(part){values[part.type]=part.value});
  return Number(values.hour)*60+Number(values.minute);
}
function timeToMinutesClient(time){
  var match=String(time||"").trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if(!match){return null}
  var hour=Number(match[1]),minute=Number(match[2]),period=match[3].toUpperCase();
  if(hour<1||hour>12||minute<0||minute>59){return null}
  if(hour===12){hour=0}if(period==="PM"){hour+=12}
  return hour*60+minute;
}
function makeRequestId(){
  return crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+Math.random().toString(36).slice(2);
}
function setButtonsDisabled(disabled){
  document.querySelectorAll("[data-admin-action]").forEach(function(button){button.disabled=disabled});
}
function loadSavedAdminPassword(){
  // Deliberately do not persist credentials in browser storage.
}
function rememberAdminPassword(){
  // Password stays only in the current input field, never in sessionStorage.
}
function toggleAdminPassword(button){
  var input=el("adminPassword");
  var showing=input.type==="password";
  input.type=showing?"text":"password";
  button.setAttribute("aria-label",showing?"Hide password":"Show password");
  button.setAttribute("aria-pressed",showing?"true":"false");
  button.textContent=showing?"◉":"◎";
}
function forgetAdminPassword(){
  el("adminPassword").value="";
  adminState=null;
  document.body.classList.remove("admin-unlocked");
  message("Admin Logout လုပ်ပြီးပါပြီ");
  el("adminPassword").focus();window.scrollTo({top:0,behavior:"smooth"});
}
function requirePassword(){
  if(!el("adminPassword").value.trim()){message("Admin password ထည့်ပါ");window.scrollTo({top:0,behavior:"smooth"});return false}
  return true;
}
function headers(requestId){
  return {"Content-Type":"application/json","X-Admin-Password":el("adminPassword").value.trim(),"X-Request-ID":requestId};
}
function waitForTurnstile(){
  return new Promise(function(resolve,reject){
    var count=0,timer=setInterval(function(){
      if(window.turnstile){clearInterval(timer);resolve();return}
      count++;if(count>=40){clearInterval(timer);reject(new Error("Human verification failed"))}
    },250);
  });
}
function initialiseTurnstile(){
  if(widgetId!==null){return}
  if(!TURNSTILE_SITE_KEY){throw new Error("TURNSTILE_SITE_KEY မရှိသေးပါ")}
  widgetId=window.turnstile.render("#turnstileContainer",{
    sitekey:TURNSTILE_SITE_KEY,action:"admin_action",execution:"execute",appearance:"interaction-only",
    callback:function(token){clearTimeout(tokenTimer);if(tokenPromise){tokenPromise.resolve(String(token||""))}tokenPromise=null},
    "error-callback":function(){clearTimeout(tokenTimer);if(tokenPromise){tokenPromise.reject(new Error("Human verification failed"))}tokenPromise=null;return true},
    "timeout-callback":function(){clearTimeout(tokenTimer);if(tokenPromise){tokenPromise.reject(new Error("Human verification failed"))}tokenPromise=null},
    "expired-callback":function(){clearTimeout(tokenTimer);if(tokenPromise){tokenPromise.reject(new Error("Human verification failed"))}tokenPromise=null}
  });
}
async function getToken(){
  await waitForTurnstile();initialiseTurnstile();
  return new Promise(function(resolve,reject){
    tokenPromise={resolve:resolve,reject:reject};
    tokenTimer=setTimeout(function(){tokenPromise=null;reject(new Error("Human verification failed"))},30000);
    window.turnstile.execute(widgetId);
  });
}
function resetTurnstile(){
  clearTimeout(tokenTimer);tokenPromise=null;
  if(window.turnstile&&widgetId!==null){window.turnstile.reset(widgetId)}
}
async function secureRequest(path,body,options){
  options=options||{};
  if(requestRunning){message("အရင် Request ပြီးအောင် ခဏစောင့်ပါ");return null}
  if(!requirePassword()){return null}
  requestRunning=true;setButtonsDisabled(true);message(options.loading||"Security စစ်ဆေးနေပါတယ်...");
  try{
    body=body||{};
    var response=await fetch(path,{method:"POST",headers:headers(makeRequestId()),body:JSON.stringify(body)});
    var data=await response.json();
    if(response.status===401){
      el("adminPassword").value="";document.body.classList.remove("admin-unlocked");
      message(data.message||"Admin authentication မအောင်မြင်ပါ");return data;
    }
    if(!response.ok||!data.success){throw new Error(data.message||"မအောင်မြင်ပါ")}
    rememberAdminPassword();message(data.message||"အောင်မြင်ပါတယ်");
    if(options.reload!==false){await loadAdmin(false)}
    return data;
  }catch(error){message(error.message||"Request မအောင်မြင်ပါ");return null}
  finally{requestRunning=false;setButtonsDisabled(false);resetTurnstile()}
}
async function loadAdmin(renderForm){
  if(renderForm===undefined){renderForm=true}
  if(!requirePassword()){return}
  try{
    var response=await fetch("/api/admin/state?t="+Date.now(),{
      cache:"no-store",
      headers:{"X-Admin-Password":el("adminPassword").value.trim()}
    });
    adminState=await response.json();
    if(response.status===401){
      el("adminPassword").value="";document.body.classList.remove("admin-unlocked");
      throw new Error(adminState.message||"Admin authentication မအောင်မြင်ပါ");
    }
    if(!response.ok||!adminState.success){throw new Error(adminState.message||"Data ဖွင့်မရပါ")}
    rememberAdminPassword();
    document.body.classList.add("admin-unlocked");
    el("baseSet").value=adminState.baseSet;el("baseValue").value=adminState.baseValue;el("liveResult").textContent=adminState.live.result;
    var paused=adminState.live.status==="paused";
    el("liveBadge").textContent=paused?"Paused":"Active";
    el("toggleButton").textContent=paused?"Resume Live Data":"Pause Live Data";
    el("toggleButton").className=paused?"green":"red";
    el("toggleButton").setAttribute("data-admin-action","");
    if(renderForm){renderRounds()}
    message("Admin Data ဖွင့်ပြီးပါပြီ");
    await loadOldHistoryPresets();
  }catch(error){message(error.message||"DATA KV Binding ကို စစ်ပါ")}
}

function renderOldInputs(){
  el("oldHistoryInputs").innerHTML=ADMIN_TIMES.map(function(time,index){
    return '<div class="old-item"><div class="old-time">'+esc(time)+'</div>'+
      '<input id="oldResult'+index+'" class="old-input" inputmode="numeric" maxlength="2" placeholder="--"></div>';
  }).join("");
}
function renderHistoryRoundOptions(){
  el("historyEditRound").innerHTML=ADMIN_TIMES.map(function(time,index){
    return '<option value="'+(index+1)+'">Round '+(index+1)+' — '+esc(time)+'</option>';
  }).join("");
}
function clearOldInputs(){for(var index=0;index<6;index++){el("oldResult"+index).value=""}}
async function loadOldHistoryPresets(){
  var date=el("oldHistoryDate").value;if(!date||!requirePassword()){return}
  try{
    var response=await fetch("/api/admin/history-presets?date="+encodeURIComponent(date)+"&t="+Date.now(),{
      cache:"no-store",headers:{"X-Admin-Password":el("adminPassword").value.trim()}
    });
    var data=await response.json();
    if(!response.ok||!data.success){throw new Error(data.message||"Preset ဖွင့်မရပါ")}
    clearOldInputs();
    (data.items||[]).forEach(function(item){
      var index=Number(item.round)-1;
      if(index>=0&&index<6&&/^\d{2}$/.test(String(item.result||""))){el("oldResult"+index).value=String(item.result)}
    });
    message(date+" ကြိုသတ်မှတ်ဂဏန်းများ ဖွင့်ပြီးပါပြီ");
  }catch(error){message(error.message||"Preset ဖွင့်မရပါ")}
}
async function checkErrors(){
  var data=await secureRequest("/api/admin/errors",{limit:50},{reload:false,loading:"Error စစ်နေပါတယ်..."});
  if(!data||!data.success){return}
  var items=Array.isArray(data.items)?data.items:[];
  el("logBox").textContent=items.length?JSON.stringify(items,null,2):"Server Error မရှိပါ";
  message(items.length?("Error "+items.length+" ခု တွေ့ပါတယ် — Server Error Log ကိုကြည့်ပါ") : "✓ Error မတွေ့ပါ — System OK");
}
async function saveOldHistoryFromAdmin(){
  var date=el("oldHistoryDate").value;if(!date){message("History Date ရွေးပါ");return}
  var results=[];
  for(var index=0;index<6;index++){
    var value=el("oldResult"+index).value.replace(/\D/g,"").slice(0,2);
    if(!/^\d{2}$/.test(value)){message(ADMIN_TIMES[index]+" အတွက် 2D ဂဏန်း ၂ လုံးထည့်ပါ");return}
    results.push(value);
  }
  var data=await secureRequest("/api/admin/history/backfill",{date:date,results:results});
  if(data&&data.success){await loadOldHistoryPresets()}
}
async function saveHistoryRecord(){
  var date=el("historyEditDate").value,round=Number(el("historyEditRound").value);
  var result=el("historyEditResult").value.replace(/\D/g,"").slice(0,2);
  if(!date||!/^\d{2}$/.test(result)){message("Date နှင့် 2D Result ၂ လုံး ထည့်ပါ");return}
  await secureRequest("/api/admin/history/upsert",{
    date:date,round:round,result:result,set:el("historyEditSet").value.trim(),value:el("historyEditValue").value.trim()
  });
}
async function deleteHistoryRecord(){
  var date=el("historyEditDate").value,round=Number(el("historyEditRound").value);
  if(!date){message("History Date ရွေးပါ");return}
  if(!confirm(date+" Round "+round+" History ကို ဖျက်မှာ သေချာပါသလား?")){return}
  await secureRequest("/api/admin/history/delete",{date:date,round:round});
}
function renderRounds(){
  var selected=Number(window.adminSelectedRound||0);
  if(selected<0||selected>5)selected=0;
  window.adminSelectedRound=selected;
  var round=adminState.rounds[selected];
  var result=/^\d{2}$/.test(String(round.result||""))?esc(round.result):"";
  var published=round.status==="published";
  var options=adminState.rounds.map(function(r,i){return '<option value="'+i+'" '+(i===selected?'selected':'')+'>'+esc(ADMIN_TIMES[i])+'</option>'}).join('');
  el("rounds").innerHTML='<section class="card">'+
    '<label>Result Date</label><input id="date'+selected+'" type="date" value="'+esc(round.scheduleDate)+'">'+
    '<label>Round Time</label><select id="time'+selected+'" class="reference-round-select" onchange="window.adminSelectedRound=Number(this.value);renderRounds()">'+options+'</select>'+
    '<div class="note" style="background:transparent;padding:0;margin:2px 0 8px;font-size:12px">Round Time ရွေးပြီး SET / VALUE ထည့်ပါ။ 2D Result ကို Auto တွက်ပေးပါမယ်။</div>'+
    '<label>SET</label><input id="set'+selected+'" inputmode="decimal" oninput="calculateRound('+selected+')" value="'+esc(round.set)+'">'+
    '<label>VALUE</label><input id="value'+selected+'" inputmode="decimal" oninput="calculateRound('+selected+')" value="'+esc(round.value)+'">'+
    '<label>2D RESULT</label><input id="result'+selected+'" readonly value="'+result+'">'+
    '<label style="display:flex;align-items:center;gap:8px"><input id="auto'+selected+'" type="checkbox" style="width:auto;min-height:auto;margin:0" '+(round.autoPublish?'checked':'')+'> Auto Publish</label>'+
    '<button type="button" data-admin-action class="green" onclick="saveRound('+selected+',false)">အချိန်သတ်မှတ် သိမ်းမည်</button>'+
    '<button type="button" data-admin-action onclick="publishRound('+selected+')">ယခု ထုတ်မည်</button>'+
    '<button type="button" data-admin-action class="red" onclick="resetRound('+selected+')">ပြန်ဖျက်မည်</button>'+
    '</section>';
}
function calculateRound(index){
  var setDigits=el("set"+index).value.replace(/,/g,"").replace(/\D/g,"");
  var valueDigits=el("value"+index).value.replace(/,/g,"").split(".")[0].replace(/\D/g,"");
  el("result"+index).value=setDigits&&valueDigits?setDigits.slice(-1)+valueDigits.slice(-1):"";
}
function validateRoundInputs(index){
  var pattern=/^[0-9]+\.[0-9]{2}$/;
  var setInput=el("set"+index),valueInput=el("value"+index);
  if(!pattern.test(setInput.value.trim())||Number(setInput.value)<=0){alert("SET ကို ဒဿမ ၂ လုံးပါသော မှန်ကန်သည့်ဂဏန်း ထည့်ပါ။");setInput.focus();return false}
  if(!pattern.test(valueInput.value.trim())||Number(valueInput.value)<=0){alert("VALUE ကို ဒဿမ ၂ လုံးပါသော မှန်ကန်သည့်ဂဏန်း ထည့်ပါ။");valueInput.focus();return false}
  calculateRound(index);
  if(!/^\d{2}$/.test(el("result"+index).value)){alert("2D Result တွက်ချက်၍မရပါ");return false}
  return true;
}
function publishRound(index){
  if(!validateRoundInputs(index)){return}
  var date=el("date"+index).value,time=ADMIN_TIMES[index];
  var target=timeToMinutesClient(time);
  if(date>todayYangon()||(date===todayYangon()&&target!==null&&target>currentYangonMinute())){
    alert("သတ်မှတ်ချိန် မရောက်သေးသော Round ကို ထုတ်လို့မရပါ");return;
  }
  if(confirm("Publish this result now?")){saveRound(index,true)}
}
function saveRound(index,publishNow){
  if(!validateRoundInputs(index)){return}
  secureRequest("/api/admin/round/"+(index+1),{
    scheduleDate:el("date"+index).value,time:ADMIN_TIMES[index],set:el("set"+index).value,
    value:el("value"+index).value,result:el("result"+index).value,autoPublish:el("auto"+index).checked,publishNow:Boolean(publishNow)
  });
}
async function resetRound(index){
  if(!confirm("Round "+(index+1)+" သတ်မှတ်ထားသော Data ကို ပြန်ဖျက်မှာ သေချာပါသလား?")){return}
  await secureRequest("/api/admin/round/"+(index+1)+"/unpublish",{});
}
function saveBaseValues(){
  var pattern=/^[0-9]+\.[0-9]{2}$/;
  if(!pattern.test(el("baseSet").value.trim())||Number(el("baseSet").value)<=0){message("Base SET ကို ဒဿမ ၂ လုံးဖြင့်ထည့်ပါ");return}
  if(!pattern.test(el("baseValue").value.trim())||Number(el("baseValue").value)<=0){message("Base VALUE ကို ဒဿမ ၂ လုံးဖြင့်ထည့်ပါ");return}
  secureRequest("/api/admin/base",{baseSet:el("baseSet").value,baseValue:el("baseValue").value});
}
function toggleLive(){secureRequest("/api/admin/toggle",{})}
async function downloadFullBackup(){
  if(requestRunning){message("အရင် Request ပြီးအောင် ခဏစောင့်ပါ");return}
  if(!requirePassword()){return}
  requestRunning=true;setButtonsDisabled(true);message("Backup File ပြင်ဆင်နေပါတယ်...");
  try{
    var response=await fetch("/api/admin/backup/export",{
      method:"POST",headers:headers(makeRequestId()),body:JSON.stringify({})
    });
    if(!response.ok){
      var errorData={};try{errorData=await response.json()}catch(error){}
      if(response.status===401){el("adminPassword").value="";document.body.classList.remove("admin-unlocked")}
      throw new Error(errorData.message||"Backup Download မအောင်မြင်ပါ");
    }
    var blob=await response.blob(),disposition=response.headers.get("Content-Disposition")||"";
    var match=disposition.match(/filename="?([^"]+)"?/i);
    var fileName=match&&match[1]?match[1]:"nz2d-full-backup.json";
    var downloadUrl=URL.createObjectURL(blob),link=document.createElement("a");
    link.href=downloadUrl;link.download=fileName;document.body.appendChild(link);link.click();link.remove();
    setTimeout(function(){URL.revokeObjectURL(downloadUrl)},1000);
    rememberAdminPassword();message("Full Backup JSON File Download ပြီးပါပြီ");
  }catch(error){message(error.message||"Backup Download မအောင်မြင်ပါ")}
  finally{requestRunning=false;setButtonsDisabled(false);resetTurnstile()}
}
async function restoreFromFile(){
  var file=el("restoreFile").files[0],mode=el("restoreMode").value;
  if(!file){message("Restore JSON File ရွေးပါ");return}
  if(file.size>2*1024*1024){message("Restore File Size 2 MB ထက်ကျော်နေပါတယ်");return}
  if(!confirm("Restore လုပ်မည်။ လက်ရှိ Data ကို Safety Backup အရင်သိမ်းပါမယ်။ ဆက်လုပ်မလား?")){return}
  if((mode==="full_replace"||mode==="history_replace")&&!confirm("Replace Mode ဖြစ်ပါတယ်။ တကယ်ဆက်လုပ်မှာ သေချာပါသလား?")){return}
  try{
    var text=await file.text(),backup=JSON.parse(text);
    var data=await secureRequest("/api/admin/backup/restore",{mode:mode,backup:backup},{loading:"Backup Restore လုပ်နေပါတယ်..."});
    if(data&&data.success){el("restoreFile").value=""}
  }catch(error){message("JSON File ဖတ်မရပါ: "+error.message)}
}
async function loadLogs(type){
  var path=type==="errors"?"/api/admin/errors":"/api/admin/logs";
  var data=await secureRequest(path,{limit:50},{reload:false,loading:"Logs ဖွင့်နေပါတယ်..."});
  if(data&&data.success){el("logBox").textContent=JSON.stringify(data.items,null,2)}
}
async function clearServerErrors(){
  if(!confirm("Server Error စာများအားလုံးကို ဖျက်မလား?")){return}
  var data=await secureRequest(
    "/api/admin/errors/clear",
    {},
    {reload:false,loading:"Server Error စာများဖျက်နေပါတယ်..."}
  );
  if(data&&data.success){el("logBox").textContent="Server Error မရှိပါ"}
}
loadSavedAdminPassword();
el("oldHistoryDate").value=todayYangon();
el("oldHistoryDate").addEventListener("change",loadOldHistoryPresets);
el("historyEditDate").value=todayYangon();
renderOldInputs();renderHistoryRoundOptions();
if(el("adminPassword").value.trim()){loadAdmin()}
else{message("Admin password ထည့်ပြီး Open Admin / Load Data ကိုနှိပ်ပါ")}
</script>
</body>
</html>`;

  return page.replace("__SITE_KEY__", JSON.stringify(siteKey || ""));
}

async function handleAdminRoute(request, env, url) {
  const body = await readJsonBody(request);
  const denied = await protectAdmin(request, env, body);
  if (denied) {
    return denied;
  }

  if (url.pathname === "/api/admin/backup/export") {
    const backup = await buildFullBackup(env);
    await logAdminAction(env, request, "backup_export", {
      historyDates: Object.keys(backup.history).length
    });

    return new Response(backupToJsonText(backup), {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "application/json;charset=UTF-8",
        "Content-Disposition":
          'attachment; filename="nz2d-full-backup-' +
          safeBackupTimestamp() +
          '.json"',
        "Cache-Control": "no-store, no-cache, must-revalidate"
      }
    });
  }

  if (url.pathname === "/api/admin/backup/restore") {
    const result = await restoreBackup(
      env,
      body.backup,
      String(body.mode || "")
    );

    await logAdminAction(env, request, "backup_restore", result);

    return jsonResponse({
      success: true,
      message: "Backup Restore အောင်မြင်ပါတယ်",
      ...result
    });
  }

  if (url.pathname === "/api/admin/logs") {
    return jsonResponse({
      success: true,
      message: "Admin Logs ဖွင့်ပြီးပါပြီ",
      items: await listRecentLogs(env, ADMIN_LOG_PREFIX, body.limit)
    });
  }

  if (url.pathname === "/api/admin/errors") {
    return jsonResponse({
      success: true,
      message: "Server Error Logs ဖွင့်ပြီးပါပြီ",
      items: await listRecentLogs(env, ERROR_LOG_PREFIX, body.limit)
    });
  }

  if (url.pathname === "/api/admin/errors/clear") {
    const deleted = await deleteKeysWithPrefix(env, ERROR_LOG_PREFIX);
    await logAdminAction(env, request, "server_error_logs_cleared", { deleted });

    return jsonResponse({
      success: true,
      message: "Server Error စာများဖျက်ပြီးပါပြီ",
      deleted
    });
  }

  if (url.pathname === "/api/admin/base") {
    const state = await getState(env);
    state.live.baseSet = strictMarketNumber(body.baseSet, "Base SET");
    state.live.baseValue = strictMarketNumber(body.baseValue, "Base VALUE");
    state.live.override = null;
    await saveState(env, state);

    await logAdminAction(env, request, "base_values_saved", {
      baseSet: state.live.baseSet,
      baseValue: state.live.baseValue
    });

    return jsonResponse({
      success: true,
      message: "Base values သိမ်းပြီးပါပြီ"
    });
  }

  if (url.pathname === "/api/admin/toggle") {
    const state = await getState(env);

    if (state.live.status === "active") {
      const current = await getLiveData(state.live);
      state.live.status = "paused";
      state.live.frozen = {
        set: current.set,
        value: current.value,
        result: current.result,
        updatedAt: yangonNowText()
      };
    } else {
      state.live.status = "active";
      state.live.frozen = null;
    }

    await saveState(env, state);
    await logAdminAction(env, request, "live_toggled", {
      status: state.live.status
    });

    return jsonResponse({
      success: true,
      message:
        state.live.status === "active"
          ? "Live Data ပြန်ဖွင့်ပြီးပါပြီ"
          : "Live Data ခဏရပ်ထားပါတယ်"
    });
  }

  if (url.pathname === "/api/admin/history/backfill") {
    const date = String(body.date || "");
    if (!isRealDate(date)) {
      throw new HttpError(400, "History Date မှားနေပါတယ်");
    }
    if (!Array.isArray(body.results) || body.results.length !== 6) {
      throw new HttpError(400, "2D ဂဏန်း ၆ ခုလုံးထည့်ပါ");
    }

    const items = body.results.map((value, index) => ({
      date,
      round: index + 1,
      time: TIMES[index],
      result: requireResult(value, TIMES[index] + " Result"),
      set: "",
      value: "",
      preset: true,
      publishedAt: "Scheduled Result",
      publishedAtMs: 0
    }));

    await putHistory(env, date, items);

    // Keep the six preset numbers visible to Admin while public APIs reveal
    // each number only when its Monaco round time is reached.
    if (date === yangonDate()) {
      const state = await getState(env);
      state.rounds = state.rounds.map((round, index) => ({
        ...round,
        time: TIMES[index],
        scheduleDate: date,
        result: items[index].result
      }));
      await saveState(env, state);
    }

    await logAdminAction(env, request, "history_backfill", { date });

    return jsonResponse({
      success: true,
      message: date + " အတွက် 2D ဂဏန်း ၆ ခု ကြိုသိမ်းပြီးပါပြီ",
      items
    });
  }

  if (url.pathname === "/api/admin/history/upsert") {
    const date = String(body.date || "");
    const roundNumber = Number(body.round);

    if (!isRealDate(date)) {
      throw new HttpError(400, "History Date မှားနေပါတယ်");
    }
    if (!Number.isInteger(roundNumber) || roundNumber < 1 || roundNumber > 6) {
      throw new HttpError(400, "History Round မှားနေပါတယ်");
    }

    const result = requireResult(body.result);
    const setText = String(body.set ?? "").trim();
    const valueText = String(body.value ?? "").trim();
    const bothEmpty = setText === "" && valueText === "";

    let set = "";
    let value = "";
    let publishedAt = "Old History";
    let publishedAtMs = 0;

    if (!bothEmpty) {
      if (!setText || !valueText) {
        throw new HttpError(
          400,
          "SET နှင့် VALUE နှစ်ခုလုံးထည့်ပါ၊ မဟုတ်ရင် နှစ်ခုလုံးအလွတ်ထားပါ"
        );
      }
      set = strictMarketNumber(setText, "History SET");
      value = strictMarketNumber(valueText, "History VALUE");

      const expectedResult = calculate2D(set, value);
      if (result !== expectedResult) {
        throw new HttpError(
          400,
          "History 2D Result သည် SET / VALUE နှင့် မကိုက်ပါ။ Expected: " +
            expectedResult
        );
      }

      publishedAt = yangonNowText();
      publishedAtMs = Date.now();
    }

    const item = {
      date,
      round: roundNumber,
      time: TIMES[roundNumber - 1],
      result,
      set,
      value,
      publishedAt,
      publishedAtMs
    };

    await addHistory(env, item);
    await logAdminAction(env, request, "history_upsert", {
      date,
      round: roundNumber,
      result
    });

    return jsonResponse({
      success: true,
      message: date + " Round " + roundNumber + " History သိမ်းပြီးပါပြီ",
      item
    });
  }

  if (url.pathname === "/api/admin/history/delete") {
    const date = String(body.date || "");
    const roundNumber = Number(body.round);

    if (!isRealDate(date)) {
      throw new HttpError(400, "History Date မှားနေပါတယ်");
    }
    if (!Number.isInteger(roundNumber) || roundNumber < 1 || roundNumber > 6) {
      throw new HttpError(400, "History Round မှားနေပါတယ်");
    }

    const items = await deleteHistoryRound(env, date, roundNumber);
    await logAdminAction(env, request, "history_delete", {
      date,
      round: roundNumber
    });

    return jsonResponse({
      success: true,
      message: date + " Round " + roundNumber + " History ဖျက်ပြီးပါပြီ",
      items
    });
  }

  const unpublishMatch = url.pathname.match(
    /^\/api\/admin\/round\/([1-6])\/unpublish$/
  );

  if (unpublishMatch) {
    const roundNumber = Number(unpublishMatch[1]);
    const lock = await acquireRoundLock(env, roundNumber);

    if (!lock) {
      throw new HttpError(409, "ဒီ Round ကို အခြားလုပ်ဆောင်ချက်တစ်ခု ပြုလုပ်နေပါတယ်။ ခဏနောက် ပြန်စမ်းပါ");
    }

    try {
      const state = await getState(env);
      const round = state.rounds[roundNumber - 1];

      if (round.status === "published") {
        await deleteHistoryRound(env, round.scheduleDate, roundNumber);
      }

      const overrideMatches =
        state.live.override &&
        state.live.override.result === round.result &&
        state.live.override.updatedAt === round.publishedAt;

      state.rounds[roundNumber - 1] = {
        round: roundNumber,
        time: TIMES[roundNumber - 1],
        scheduleDate: yangonDate(),
        set: "0.00",
        value: "0.00",
        result: "--",
        status: "waiting",
        autoPublish: false,
        publishedAt: "",
        publishedAtMs: 0
      };

      if (overrideMatches) state.live.override = null;

      await saveState(env, state);
      await cancelRoundAlarm(env, roundNumber);
      await logAdminAction(env, request, "round_reset", {
        date: round.scheduleDate,
        round: roundNumber
      });

      return jsonResponse({
        success: true,
        message: "Round " + roundNumber + " သတ်မှတ်ထားသော Data ပြန်ဖျက်ပြီးပါပြီ"
      });
    } finally {
      await releaseRoundLock(env, lock);
    }
  }

  const roundMatch = url.pathname.match(/^\/api\/admin\/round\/([1-6])$/);

  if (roundMatch) {
    const roundNumber = Number(roundMatch[1]);
    const scheduleDate = String(body.scheduleDate || "");
    const time = String(body.time || "").trim();

    if (!isRealDate(scheduleDate)) {
      throw new HttpError(400, "Schedule Date မှားနေပါတယ်");
    }
    if (timeToMinutes(time) === null) {
      throw new HttpError(
        400,
        "Time format ကို 10:00 AM ပုံစံဖြင့်ထည့်ပါ"
      );
    }

    const set = strictMarketNumber(body.set, "SET");
    const value = strictMarketNumber(body.value, "VALUE");
    const result = calculate2D(set, value);
    const publishNow = Boolean(body.publishNow);

    if (publishNow && compareScheduleToNow(scheduleDate, time) === 1) {
      throw new HttpError(
        400,
        "သတ်မှတ်ချိန် မရောက်သေးသော Round ကို ထုတ်လို့မရပါ"
      );
    }

    const lock = await acquireRoundLock(env, roundNumber);
    if (!lock) {
      throw new HttpError(409, "ဒီ Round ကို အခြားလုပ်ဆောင်ချက်တစ်ခု ပြုလုပ်နေပါတယ်။ ခဏနောက် ပြန်စမ်းပါ");
    }

    try {
      const state = await getState(env);
      const currentRound = state.rounds[roundNumber - 1];

      if (currentRound.status === "published") {
        throw new HttpError(
          400,
          "Published Round ကို ပြင်ရန် Undo Publish အရင်လုပ်ပါ"
        );
      }

      const publishedAtMs = publishNow ? Date.now() : 0;
      const round = {
        round: roundNumber,
        time,
        scheduleDate,
        set,
        value,
        result,
        status: publishNow ? "published" : "waiting",
        autoPublish: Boolean(body.autoPublish),
        publishedAt: publishNow ? yangonNowText() : "",
        publishedAtMs
      };

      state.rounds[roundNumber - 1] = round;

      if (publishNow) {
        state.live.override = {
          set,
          value,
          result,
          updatedAt: round.publishedAt,
          until: publishedAtMs + OVERRIDE_MS
        };

        await addHistory(env, {
          date: scheduleDate,
          round: roundNumber,
          time,
          set,
          value,
          result,
          publishedAt: round.publishedAt,
          publishedAtMs
        });
      }

      await saveState(env, state);
      await syncRoundAlarm(env, round);
      await logAdminAction(
        env,
        request,
        publishNow ? "round_published" : "round_schedule_saved",
        {
          date: scheduleDate,
          round: roundNumber,
          time,
          result,
          autoPublish: round.autoPublish
        }
      );

      return jsonResponse({
        success: true,
        message: publishNow
          ? "Round " + roundNumber + " ထုတ်ပြီးပါပြီ"
          : "Round " + roundNumber + " Schedule သိမ်းပြီးပါပြီ"
      });
    } finally {
      await releaseRoundLock(env, lock);
    }
  }

  throw new HttpError(404, "Admin API မတွေ့ပါ");
}

async function handleRequest(request, env) {
  const url = new URL(request.url);

  try {
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/app")) {
      return htmlResponse(appPage());
    }

    // APK download redirect: does not change app, admin, or API behavior.
    if ((request.method === "GET" || request.method === "HEAD") &&
        (url.pathname === "/download" || url.pathname === "/download/")) {
      return new Response("APK not available yet", {status: 404});
    }

    if (request.method === "GET" && url.pathname === "/admin") {
      return htmlResponse(
        adminPage(String(env.TURNSTILE_SITE_KEY || "")),
        { "X-Robots-Tag": "noindex, nofollow" }
      );
    }

    if (request.method === "GET" && url.pathname === "/history") {
      return htmlResponse(historyPage());
    }

    if (request.method === "GET" && url.pathname === "/api/admin/state") {
      const denied = await protectAdminRead(request, env);
      if (denied) {
        return denied;
      }

      const state = await getState(env);
      const live = await getLiveData(state.live);

      return jsonResponse({
        success: true,
        serverNow: Date.now(),
        date: state.date,
        live,
        appStatus: getPublicStatus(state, live),
        rounds: state.rounds,
        baseSet: state.live.baseSet,
        baseValue: state.live.baseValue
      });
    }

    if (request.method === "GET" && url.pathname === "/api/admin/history-presets") {
      const denied = await protectAdminRead(request, env);
      if (denied) {
        return denied;
      }
      const date = url.searchParams.get("date") || yangonDate();
      if (!isRealDate(date)) {
        throw new HttpError(400, "History Date မှားနေပါတယ်");
      }
      const historyItems = await getHistory(env, date);
      const state = await getState(env);
      const merged = new Map();
      for (const item of historyItems) merged.set(Number(item.round), item);
      for (const round of state.rounds || []) {
        const roundNo = Number(round.round);
        const scheduledDate = String(round.scheduleDate || state.date || "");
        const result = String(round.result || "");
        if (scheduledDate === date && roundNo >= 1 && roundNo <= 6 && /^\d{2}$/.test(result)) {
          merged.set(roundNo, {
            date, round: roundNo, time: TIMES[roundNo - 1], result,
            set: round.set || "", value: round.value || "",
            status: round.status || "scheduled", autoPublish: !!round.autoPublish
          });
        }
      }
      return jsonResponse({
        success: true,
        date,
        items: Array.from(merged.values()).sort((a,b)=>Number(a.round)-Number(b.round))
      });
    }

    if (request.method === "GET" && url.pathname === "/api/state") {
      // Keep the public app usable even if an exact-time publish helper fails.
      // First try the boundary publisher; if that fails, fall back to the last
      // saved state so the UI never remains stuck on LOADING.
      let state;
      try {
        state = await autoPublish(env, "state_boundary_publish");
      } catch (publishError) {
        await logServerError(env, publishError, request, { source: "public_state_publish_fallback" });
        state = await getState(env);
      }
      const live = await getLiveData(state.live);
      const nextAutoPublishAtMs = getNextAutoPublishAtMs(state);
      const publicRounds = await getPublicRounds(env, state);
      return jsonResponse({
        success: true,
        serverNow: Date.now(),
        date: state.date,
        live,
        appStatus: getPublicStatus(state, live),
        rounds: publicRounds,
        nextAutoPublishAtMs,
        preSpinPool: getPreSpinPool(state, nextAutoPublishAtMs),
        preSpinFrames: getPreSpinFrames(state, nextAutoPublishAtMs)
      }, 200, { "Cache-Control": "no-store, no-cache, must-revalidate" });
    }

    if (request.method === "GET" && url.pathname === "/api/history") {
      const date = url.searchParams.get("date") || yangonDate();
      if (!isRealDate(date)) {
        throw new HttpError(400, "Date format မှားနေပါတယ်");
      }

      const requestedDays = Number(url.searchParams.get("days") || 1);
      const days = Math.min(
        120,
        Math.max(1, Number.isFinite(requestedDays) ? Math.trunc(requestedDays) : 1)
      );

      if (days === 1) {
        const historyItems = await getHistory(env, date);
        return jsonResponse({
          success: true,
          date,
          items: filterHistoryForPublic(date, historyItems)
        });
      }

      const dates = Array.from(
        { length: days },
        (_, index) => shiftDateText(date, -index)
      );
      const records = await Promise.all(
        dates.map(async selectedDate => {
          const historyItems = await getHistory(env, selectedDate);
          return {
            date: selectedDate,
            items: filterHistoryForPublic(selectedDate, historyItems)
          };
        })
      );

      return jsonResponse({
        success: true,
        date,
        days,
        records
      });
    }

    if (
      request.method === "POST" &&
      url.pathname.startsWith("/api/admin/")
    ) {
      return await handleAdminRoute(request, env, url);
    }

    return jsonResponse(
      { success: false, message: "Not found" },
      404
    );
  } catch (error) {
    const status =
      error instanceof HttpError && Number.isInteger(error.status)
        ? error.status
        : 500;

    if (status >= 500) {
      await logServerError(env, error, request);
    }

    return jsonResponse(
      {
        success: false,
        message:
          status >= 500
            ? "Server error ဖြစ်နေပါတယ်။ Error Log ကို စစ်ပါ။"
            : String(error.message || "Request မအောင်မြင်ပါ")
      },
      status
    );
  }
}

async function scheduledMaintenance(env) {
  await autoPublish(env);
  await createDailyBackup(env);
}

export default {
  fetch: handleRequest,

  scheduled(event, env, context) {
    context.waitUntil(
      scheduledMaintenance(env).catch(error =>
        logServerError(env, error, null, {
          source: "scheduled",
          cron: event.cron
        })
      )
    );
  }
};
