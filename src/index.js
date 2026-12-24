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
:root{
  --page:#02030b;
  --panel:#050817;
  --blue:#18b8ff;
  --violet:#8d67ff;
  --pink:#ff51df;
  --green:#38ff72;
  --white:#f7fbff;
  --muted:#aab5cf;
}
*{box-sizing:border-box}
html{background:var(--page)}
html,body,body *{
  -webkit-user-select:none !important;
  -moz-user-select:none !important;
  -ms-user-select:none !important;
  user-select:none !important;
  -webkit-touch-callout:none !important;
  -webkit-tap-highlight-color:transparent;
}
body{
  margin:0;
  min-height:100vh;
  overflow-x:hidden;
  color:var(--white);
  background:
    radial-gradient(circle at 17% 7%,rgba(0,157,255,.12),transparent 22%),
    radial-gradient(circle at 85% 18%,rgba(211,45,255,.10),transparent 25%),
    radial-gradient(circle at 50% 55%,rgba(67,26,168,.10),transparent 38%),
    linear-gradient(180deg,#01020a 0%,#030411 48%,#01020a 100%);
  font-family:Arial,"Helvetica Neue",sans-serif;
}
body.screen-fitted{overflow-y:hidden}
body::before{
  content:"";
  position:fixed;
  inset:0;
  z-index:-2;
  pointer-events:none;
  opacity:.72;
  background-image:
    radial-gradient(circle,#9fdcff 0 1px,transparent 1.5px),
    radial-gradient(circle,#f2a7ff 0 1px,transparent 1.5px),
    radial-gradient(circle,#fff 0 .8px,transparent 1.2px);
  background-size:137px 137px,193px 193px,83px 83px;
  background-position:11px 17px,59px 91px,29px 43px;
}
button,a{font:inherit}
.app-viewport{width:100%;overflow:hidden;display:flex;justify-content:center;align-items:flex-start}
.app-shell{width:min(100%,820px);min-height:100vh;flex:0 0 auto;margin:0;padding-bottom:calc(24px + env(safe-area-inset-bottom));transform-origin:top center;will-change:transform}
.top{
  position:relative;
  z-index:50;
  display:grid;
  grid-template-columns:54px 1fr auto;
  align-items:center;
  gap:10px;
  min-height:104px;
  padding:max(14px,env(safe-area-inset-top)) 20px 10px;
  background:linear-gradient(180deg,rgba(1,2,10,.98),rgba(1,2,10,.76),transparent);
}
.menu-button{
  width:50px;
  height:50px;
  display:grid;
  place-content:center;
  gap:6px;
  padding:0;
  border:0;
  border-radius:14px;
  color:#dff4ff;
  background:transparent;
  cursor:pointer;
}
.menu-button span{
  display:block;
  width:35px;
  height:4px;
  border-radius:999px;
  background:linear-gradient(90deg,#dff4ff,#9fc9ee);
  box-shadow:0 0 9px rgba(98,199,255,.35);
}
.brand{
  min-width:0;
  text-align:center;
  white-space:nowrap;
  font-size:clamp(25px,6vw,39px);
  line-height:1;
  font-weight:900;
  letter-spacing:-1.2px;
  color:transparent;
  background:linear-gradient(90deg,
    #12b8ff 0%,
    #d946ef 18%,
    #45e6e6 36%,
    #ffad2f 54%,
    #55ff35 72%,
    #ff4fd8 88%,
    #12b8ff 100%
  );
  background-size:260% 100%;
  background-position:0% 50%;
  -webkit-background-clip:text;
  background-clip:text;
  filter:drop-shadow(0 0 8px rgba(103,149,255,.48));
  animation:brandColourFlow 5s ease-in-out infinite alternate;
  will-change:background-position;
}
@keyframes brandColourFlow{
  from{background-position:0% 50%}
  to{background-position:100% 50%}
}
.brand strong{font-weight:900}
.status{
  display:flex;
  align-items:center;
  gap:7px;
  min-width:102px;
  justify-content:center;
  padding:11px 13px;
  border:1.5px solid #29ff67;
  border-radius:999px;
  color:#effff3;
  background:rgba(1,30,15,.52);
  box-shadow:inset 0 0 18px rgba(33,255,99,.08),0 0 12px rgba(33,255,99,.13);
  font-size:14px;
  font-weight:900;
  letter-spacing:.4px;
}
.status-wave{font-size:17px;line-height:1;color:#2cff71;text-shadow:0 0 8px #23ff67}
.status-dot{width:9px;height:9px;border-radius:50%;background:#21ff60;box-shadow:0 0 11px #21ff60;animation:livePulse 1.45s ease-in-out infinite}
.status.paused{border-color:#ffab3e;color:#fff4e7;background:rgba(52,25,0,.55)}
.status.paused .status-wave,.status.paused .status-dot{color:#ffab3e;background:#ffab3e;text-shadow:none;box-shadow:0 0 11px #ffab3e}
.status.published{border-color:#d26cff;color:#fff1ff;background:rgba(38,5,52,.55)}
.status.published .status-wave,.status.published .status-dot{color:#ef69ff;background:#ef69ff;text-shadow:none;box-shadow:0 0 11px #ef69ff}
.status.offline{border-color:#ff4d63;color:#fff1f3;background:rgba(55,4,12,.62)}
.status.offline .status-wave,.status.offline .status-dot{color:#ff4d63;background:#ff4d63;text-shadow:none;box-shadow:0 0 11px #ff4d63;animation:none}
@keyframes livePulse{0%,100%{transform:scale(.86);opacity:.68}50%{transform:scale(1.18);opacity:1}}
.wrap{padding:5px 16px 22px}
.hero-card{
  position:relative;
  isolation:isolate;
  overflow:hidden;
  padding:28px 18px 20px;
  border:1px solid rgba(199,217,255,.90);
  border-radius:37px;
  background:
    radial-gradient(circle at 50% 35%,rgba(28,27,105,.32),transparent 37%),
    linear-gradient(160deg,rgba(4,7,22,.98),rgba(1,3,13,.98));
  box-shadow:
    inset 0 0 0 5px rgba(15,35,91,.38),
    inset 0 0 42px rgba(42,54,179,.09),
    0 0 9px rgba(113,164,255,.65),
    0 0 26px rgba(125,73,255,.25);
}
.hero-card::before{
  content:"";
  position:absolute;
  inset:10px;
  z-index:-1;
  border:1px solid rgba(77,81,255,.27);
  border-radius:29px;
  pointer-events:none;
}
.hero-card::after{
  content:"";
  position:absolute;
  inset:0;
  z-index:-2;
  pointer-events:none;
  background:
    linear-gradient(132deg,transparent 0 48%,rgba(109,70,255,.05) 49% 64%,transparent 65%),
    radial-gradient(circle at 13% 17%,#d6f1ff 0 1px,transparent 1.6px),
    radial-gradient(circle at 82% 14%,#f3cbff 0 1px,transparent 1.5px),
    radial-gradient(circle at 72% 45%,#8fc8ff 0 .9px,transparent 1.4px);
}
.update-label{
  display:flex;
  align-items:center;
  justify-content:center;
  gap:10px;
  color:#cfd6eb;
  font-size:14px;
  font-weight:800;
  letter-spacing:3px;
}
.clock-icon{
  position:relative;
  display:inline-block;
  width:21px;
  height:21px;
  flex:0 0 21px;
  border:2px solid currentColor;
  border-radius:50%;
  color:#a18cff;
  box-shadow:0 0 9px currentColor;
}
.clock-icon::before,.clock-icon::after{content:"";position:absolute;left:50%;top:50%;width:2px;border-radius:3px;background:currentColor;transform-origin:50% 100%}
.clock-icon::before{height:6px;transform:translate(-50%,-100%)}
.clock-icon::after{height:5px;transform:translate(-50%,-100%) rotate(122deg)}
.updated{
  min-height:27px;
  margin-top:10px;
  text-align:center;
  color:#f4f6ff;
  font-size:clamp(15px,4vw,19px);
  font-weight:500;
  letter-spacing:.4px;
}
.status-detail{text-align:center;margin-top:6px;color:#adb8d1;font-size:13px}
.result-stage{
  position:relative;
  min-height:300px;
  display:grid;
  place-items:center;
  margin:-5px auto -9px;
}
.result-stage::before{
  content:"";
  position:absolute;
  left:50%;
  bottom:38px;
  width:88%;
  height:92px;
  transform:translateX(-50%);
  opacity:.33;
  background:
    linear-gradient(155deg,transparent 49%,#080d25 50%) left bottom/38% 100% no-repeat,
    linear-gradient(205deg,transparent 49%,#090d28 50%) right bottom/42% 100% no-repeat;
  clip-path:polygon(0 100%,0 65%,9% 52%,17% 70%,27% 39%,37% 65%,48% 29%,58% 64%,69% 41%,80% 68%,91% 47%,100% 70%,100% 100%);
}
.result-orbit{
  position:relative;
  width:min(73vw,390px);
  aspect-ratio:1;
  display:grid;
  place-items:center;
  border-radius:50%;
  background:
    radial-gradient(circle at center,#070716 0 56%,transparent 57%),
    conic-gradient(from 215deg,#149eff 0 19%,rgba(31,87,255,.08) 25% 49%,#c54aff 57% 76%,rgba(154,63,255,.08) 82% 100%);
  filter:drop-shadow(0 0 17px rgba(81,68,255,.42));
}
.result-orbit::before{
  content:"";
  position:absolute;
  inset:12px;
  border-radius:50%;
  border:1px solid rgba(117,87,255,.23);
  box-shadow:inset 0 0 28px rgba(61,65,255,.13),0 0 16px rgba(68,55,255,.16);
}
.result-orbit::after{
  content:"";
  position:absolute;
  inset:-4px;
  border-radius:50%;
  opacity:.36;
  background:repeating-conic-gradient(from 0deg,rgba(142,167,255,.68) 0deg .6deg,transparent .6deg 4deg);
  -webkit-mask:radial-gradient(circle,transparent 0 72%,#000 72.7% 74%,transparent 74.8%);
  mask:radial-gradient(circle,transparent 0 72%,#000 72.7% 74%,transparent 74.8%);
}
.big{
  position:relative;
  z-index:2;
  transform:translateY(-2px);
  color:transparent;
  background:linear-gradient(105deg,#c6efff 3%,#ffffff 47%,#ffd8ff 66%,#e96bff 100%);
  -webkit-background-clip:text;
  background-clip:text;
  font-size:clamp(108px,30vw,174px);
  line-height:.82;
  font-weight:900;
  letter-spacing:-11px;
  padding-right:8px;
  text-shadow:none;
  filter:drop-shadow(-5px 0 5px rgba(18,151,255,.54)) drop-shadow(7px 2px 7px rgba(221,66,255,.56));
}
.blink-change{animation:resultBlink .82s ease-in-out 1}
/* JORDAN reference: three 3.5s fades in a 10.5s cycle while LIVE. */
@keyframes jordanLiveResultBlink { 0%,23.428571%,100% { opacity:1; transform:scale(1) } 10.542857%,12.885714% { opacity:0; transform:scale(.96) } }
.jordan-live-running { animation:jordanLiveResultBlink 3500ms ease-in-out infinite !important; }
@media (prefers-reduced-motion:reduce) { .jordan-live-running { animation:none !important; } }

.big.pre-spin-change{animation:preSpinBigChange .58s cubic-bezier(.22,.72,.25,1) 1}
.market-value.pre-spin-change{animation:preSpinMarketChange .58s cubic-bezier(.22,.72,.25,1) 1}
@keyframes resultBlink{
  0%{
    opacity:1;
    transform:translateY(-2px) scale(1);
  }

  45%{
    opacity:0;
    transform:translateY(-2px) scale(.96);
  }

  55%{
    opacity:0;
    transform:translateY(-2px) scale(.96);
  }

  100%{
    opacity:1;
    transform:translateY(-2px) scale(1);
  }
}
@keyframes preSpinBigChange{
  0%{opacity:.28;transform:translateY(8px) scale(.94);filter:blur(1.2px) drop-shadow(-4px 0 4px rgba(18,151,255,.34)) drop-shadow(6px 2px 5px rgba(221,66,255,.34))}
  58%{opacity:1;transform:translateY(-4px) scale(1.025);filter:blur(0) drop-shadow(-5px 0 5px rgba(18,151,255,.54)) drop-shadow(7px 2px 7px rgba(221,66,255,.56))}
  100%{opacity:1;transform:translateY(-2px) scale(1);filter:drop-shadow(-5px 0 5px rgba(18,151,255,.54)) drop-shadow(7px 2px 7px rgba(221,66,255,.56))}
}
@keyframes preSpinMarketChange{
  0%{opacity:.32;transform:translateY(6px) scale(.97);filter:blur(.7px)}
  58%{opacity:1;transform:translateY(-2px) scale(1.015);filter:blur(0)}
  100%{opacity:1;transform:translateY(0) scale(1);filter:blur(0)}
}
.latest-label{
  position:relative;
  z-index:3;
  display:flex;
  align-items:center;
  justify-content:center;
  gap:13px;
  margin-top:-15px;
  color:#f3efff;
  text-align:center;
  font-size:clamp(13px,3.6vw,17px);
  font-weight:800;
  letter-spacing:4px;
}
.latest-label::before,.latest-label::after{content:"";width:52px;height:2px;background:linear-gradient(90deg,transparent,#5c80ff,#fff);box-shadow:0 0 7px #7f63ff}
.latest-label::after{transform:scaleX(-1)}
.market{
  display:grid;
  grid-template-columns:1fr 1fr;
  gap:14px;
  margin-top:28px;
}
.market-box{
  position:relative;
  overflow:hidden;
  min-width:0;
  min-height:181px;
  padding:22px 18px 12px;
  border:1px solid var(--market-color);
  border-radius:23px;
  background:linear-gradient(155deg,rgba(5,15,35,.95),rgba(1,5,16,.97));
  box-shadow:inset 0 0 27px var(--market-glow),0 0 10px var(--market-glow);
}
.market-box.set-box{--market-color:#1ebaff;--market-glow:rgba(0,153,255,.22)}
.market-box.value-box{--market-color:#ed52f4;--market-glow:rgba(225,52,255,.20)}
.market-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.market-label{color:var(--market-color);font-size:clamp(17px,5vw,25px);font-weight:900;letter-spacing:1.5px;text-shadow:0 0 9px var(--market-color)}
.market-icon{width:36px;height:28px;color:var(--market-color);filter:drop-shadow(0 0 5px var(--market-color))}
.market-value{
  overflow:hidden;
  margin-top:25px;
  color:var(--market-color);
  font-size:clamp(24px,7.5vw,43px);
  font-weight:900;
  line-height:1;
  letter-spacing:.5px;
  white-space:nowrap;
  text-shadow:0 0 13px var(--market-glow);
}
.trend{position:absolute;left:17px;right:17px;bottom:13px;width:calc(100% - 34px);height:37px;color:var(--market-color);opacity:.84;filter:drop-shadow(0 0 4px currentColor)}
.trend polyline{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.round-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px;margin-top:16px}
.round-card{
  --tone:#3ab7ff;
  position:relative;
  overflow:hidden;
  min-height:170px;
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:flex-start;
  padding:18px 9px 10px;
  border:1.5px solid var(--tone);
  border-radius:22px;
  background:
    radial-gradient(circle at 50% 105%,color-mix(in srgb,var(--tone) 18%,transparent),transparent 55%),
    linear-gradient(160deg,rgba(4,9,25,.98),rgba(2,3,13,.99));
  box-shadow:inset 0 0 26px color-mix(in srgb,var(--tone) 13%,transparent),0 0 9px color-mix(in srgb,var(--tone) 48%,transparent);
}
.round-card::after{content:"";position:absolute;inset:auto 12% 0;height:1px;background:var(--tone);box-shadow:0 0 12px var(--tone);opacity:.55}
.round-card.tone-1{--tone:#26a9ff}.round-card.tone-2{--tone:#df67ff}.round-card.tone-3{--tone:#4defff}.round-card.tone-4{--tone:#ffb13f}.round-card.tone-5{--tone:#7dff56}.round-card.tone-6{--tone:#ff66d9}
.published-check{
  position:absolute;
  z-index:2;
  top:9px;
  right:9px;
  width:26px;
  height:26px;
  display:grid;
  place-items:center;
  border:1px solid #baffd2;
  border-radius:50%;
  background:linear-gradient(145deg,#63ff9a,#16d96c);
  color:#021109;
  font-size:17px;
  font-weight:1000;
  line-height:1;
  text-shadow:none;
  box-shadow:0 0 7px #32ff88,0 0 15px rgba(50,255,136,.75),inset 0 1px 2px #ffffff99;
  animation:publishedCheckPop .35s cubic-bezier(.2,.9,.25,1.35) both;
}
@keyframes publishedCheckPop{from{opacity:0;transform:scale(.4) rotate(-18deg)}to{opacity:1;transform:scale(1) rotate(0)}}
.round-time{display:flex;align-items:center;justify-content:center;gap:14px;padding:0 30px;color:#edf4ff;font-size:clamp(15px,4.8vw,22px);font-weight:500;letter-spacing:1.2px;white-space:nowrap}
.round-time .clock-icon{width:25px;height:25px;flex-basis:25px;color:var(--tone)}
.round-number{
  margin-top:19px;
  color:var(--tone);
  font-size:clamp(62px,19vw,102px);
  line-height:.9;
  font-weight:900;
  letter-spacing:-4px;
  text-shadow:0 0 12px color-mix(in srgb,var(--tone) 65%,transparent),0 0 25px color-mix(in srgb,var(--tone) 30%,transparent);
  filter:drop-shadow(0 5px 4px rgba(0,0,0,.45));
}
.round-number.waiting{opacity:.50;letter-spacing:1px}
.final-result-jump{animation:resultBlink .82s ease-in-out 1}
@keyframes finalMarketJump{
  0%{
    opacity:1;
    transform:translateY(0) scale(1);
  }

  45%{
    opacity:0;
    transform:translateY(-10px) scale(.97);
  }

  55%{
    opacity:0;
    transform:translateY(-10px) scale(.97);
  }

  100%{
    opacity:1;
    transform:translateY(0) scale(1);
  }
}
.round-card.just-published .round-number{animation:roundNumberDrop .58s cubic-bezier(.18,.88,.25,1.25) both}
.round-card.just-published .published-check{animation-delay:.16s}
@keyframes roundNumberDrop{
  0%{opacity:0;transform:translateY(-24px) scale(.82);filter:blur(1px)}
  70%{opacity:1;transform:translateY(4px) scale(1.06);filter:blur(0)}
  100%{opacity:1;transform:translateY(0) scale(1);filter:blur(0)}
}
.history-button{
  position:relative;
  display:grid;
  grid-template-columns:57px 1fr 34px;
  align-items:center;
  min-height:78px;
  margin:18px 0 0;
  padding:8px 18px;
  border:1.5px solid transparent;
  border-radius:38px;
  color:#f7f6ff;
  background:
    linear-gradient(#050716,#050716) padding-box,
    linear-gradient(90deg,#009dff,#6267ff,#e258ff) border-box;
  box-shadow:inset 0 0 23px rgba(82,50,255,.13),0 0 13px rgba(72,79,255,.44);
  text-decoration:none;
  text-align:center;
  font-size:clamp(16px,4.7vw,23px);
  font-weight:600;
  letter-spacing:4px;
}
.history-symbol{position:relative;width:40px;height:40px;border:3px solid #2aa9ff;border-radius:50%;box-shadow:0 0 11px #277cff}
.history-symbol::before{content:"";position:absolute;left:-10px;top:5px;width:14px;height:14px;border-left:3px solid #4db8ff;border-bottom:3px solid #4db8ff;transform:rotate(40deg)}
.history-symbol::after{content:"";position:absolute;left:50%;top:50%;width:2px;height:11px;background:#50bdff;transform:translate(-50%,-100%);box-shadow:0 0 5px #50bdff}
.history-arrow{color:#f36aff;font-size:45px;line-height:1;text-shadow:0 0 12px #d74fff;transform:translateY(-1px)}
.menu-overlay{
  position:fixed;
  inset:0;
  z-index:1000;
  background:rgba(0,0,9,.72);
  backdrop-filter:blur(6px);
}
.menu-overlay[hidden]{display:none}
.side-menu{
  width:min(82vw,330px);
  height:100%;
  padding:calc(26px + env(safe-area-inset-top)) 18px 24px;
  border-right:1px solid rgba(91,181,255,.45);
  background:linear-gradient(180deg,#050819,#02030b);
  box-shadow:12px 0 38px rgba(0,0,0,.65),inset -8px 0 28px rgba(53,70,255,.08);
  animation:menuIn .23s ease-out;
}
@keyframes menuIn{from{transform:translateX(-102%)}to{transform:translateX(0)}}
.menu-close{display:block;margin-left:auto;width:44px;height:44px;border:1px solid #4da7ff;border-radius:50%;color:#fff;background:#081226;font-size:27px;cursor:pointer}
.menu-title{margin:23px 8px 28px;color:#f4f8ff;font-size:28px;font-weight:900}
.menu-links{display:grid;gap:12px}
.menu-links a{display:flex;align-items:center;min-height:54px;padding:14px 16px;border:1px solid rgba(92,144,255,.28);border-radius:15px;color:#eaf4ff;background:rgba(10,17,42,.78);text-decoration:none;font-weight:800}
.telegram-modal{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(0,0,7,.78);backdrop-filter:blur(7px)}
.telegram-modal[hidden]{display:none}
.telegram-dialog{width:min(100%,560px);max-height:calc(100vh - 36px);overflow:auto;padding:24px 19px;border:1px solid #5576ff;border-radius:25px;color:#eef4ff;background:linear-gradient(155deg,#091029,#030511);box-shadow:0 0 22px rgba(75,83,255,.55),0 22px 70px rgba(0,0,0,.72)}
.telegram-title{margin:0;color:#e9efff;text-align:center;font-size:24px;font-weight:900;text-shadow:0 0 9px #6c65ff}
.telegram-copy{margin-top:18px;color:#cfd8ec;font-size:15px;line-height:1.75}
.telegram-copy p{margin:0 0 13px}.telegram-link-text{overflow-wrap:anywhere;color:#53c8ff;font-weight:800}
.telegram-actions{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:19px}
.telegram-join,.telegram-close{display:flex;align-items:center;justify-content:center;min-height:49px;padding:12px 14px;border:0;border-radius:13px;font-size:15px;font-weight:900;text-decoration:none;cursor:pointer}
.telegram-join{color:#fff;background:linear-gradient(90deg,#139cdf,#6476ff)}.telegram-close{color:#f1f4ff;background:#222a3e}
.telegram-join:focus-visible,.telegram-close:focus-visible,.menu-button:focus-visible,.menu-close:focus-visible{outline:3px solid #f4c542;outline-offset:3px}
@media(max-width:600px){
  .app-shell{min-height:0;padding-bottom:2px}
  .top{grid-template-columns:38px 1fr auto;min-height:58px;padding:max(4px,env(safe-area-inset-top)) 9px 3px;gap:5px}
  .menu-button{width:35px;height:35px;border-radius:10px;gap:4px}.menu-button span{width:25px;height:2.5px}
  .brand{font-size:clamp(21px,6.5vw,27px);letter-spacing:-.8px}
  .status{min-width:70px;padding:7px 8px;gap:4px;font-size:10px;border-width:1px}.status-wave{font-size:12px}.status-dot{width:7px;height:7px}
  .wrap{padding:2px 14px 4px}
  .hero-card{padding:10px 8px 8px;border-radius:24px}.hero-card::before{inset:6px;border-radius:19px}
  .update-label{gap:7px;font-size:10px;letter-spacing:2px}.update-label .clock-icon{width:15px;height:15px;flex-basis:15px;border-width:1.5px}
  .clock-icon::before{height:4px}.clock-icon::after{height:3px}
  .updated{min-height:17px;margin-top:4px;font-size:12px;letter-spacing:.2px}.status-detail{margin-top:2px;font-size:10px}
  .result-stage{min-height:154px;margin:-2px auto -3px}.result-stage::before{bottom:20px;height:48px}
  .result-orbit{width:min(49vw,176px)}.result-orbit::before{inset:7px}.result-orbit::after{inset:-2px}
  .big{font-size:clamp(70px,22vw,92px);letter-spacing:-6px;padding-right:5px}
  .latest-label{gap:7px;margin-top:-2px;font-size:10px;letter-spacing:2.2px}.latest-label::before,.latest-label::after{width:30px;height:1px}
  .market{gap:7px;margin-top:8px}.market-box{min-height:91px;padding:9px 9px 5px;border-radius:15px}
  .market-label{font-size:14px;letter-spacing:.8px}.market-icon{width:25px;height:19px}.market-value{margin-top:11px;font-size:clamp(20px,6.5vw,27px)}
  .trend{left:9px;right:9px;bottom:5px;width:calc(100% - 18px);height:20px}
  .round-grid{gap:7px;margin-top:8px}.round-card{min-height:79px;padding:7px 5px 5px;border-radius:14px;border-width:1px}
  .published-check{top:5px;right:5px;width:19px;height:19px;font-size:12px;border-width:1px}
  .round-time{gap:6px;padding:0 20px;font-size:12px;letter-spacing:.5px}.round-time .clock-icon{width:16px;height:16px;flex-basis:16px;border-width:1.5px}
  .round-number{margin-top:8px;font-size:clamp(39px,12.5vw,51px);letter-spacing:-2px}.round-number.waiting{letter-spacing:0}
  .history-button{min-height:49px;grid-template-columns:37px 1fr 20px;margin-top:8px;padding:5px 10px;border-radius:25px;font-size:13px;letter-spacing:2px}
  .history-symbol{width:27px;height:27px;border-width:2px}.history-symbol::before{left:-7px;top:3px;width:10px;height:10px;border-width:0 0 2px 2px}.history-symbol::after{height:7px}.history-arrow{font-size:28px}
}
@media(max-width:365px){
  .wrap{padding-left:10px;padding-right:10px}
  .status-wave{display:none}.status{min-width:72px}.brand{font-size:23px;letter-spacing:-1px}
  .update-label{font-size:12px;letter-spacing:2.2px}.market-value{font-size:22px}.round-time{font-size:14px;gap:8px}.round-number{font-size:58px}.history-button{font-size:15px;letter-spacing:2px}
}

/* NEW ZEALAND 2D reference Blue White Gold, isolated to public page */
:root{--tone:#0864f0}
html,body,.app-viewport{background:#eef7ff!important;color:#07216b!important}
body::before{display:none!important}
.app-shell{width:100%!important;max-width:none!important;min-height:100vh!important;overflow:hidden!important;background:linear-gradient(150deg,#f9fcff 24%,#e7f3ff 65%,#fff 100%)!important;position:relative!important}
.top{display:grid!important;grid-template-columns:38px minmax(0,1fr) auto!important;align-items:center!important;gap:7px!important;min-height:105px!important;padding:15px 14px 18px!important;background:linear-gradient(145deg,#0750c7,#00328d 75%)!important;border:0!important;box-shadow:none!important;position:relative!important;z-index:4!important}
.top::after{content:'';position:absolute;left:-3%;right:-3%;bottom:-37px;height:55px;background:#f7fbff;border-radius:52% 48% 0 0 / 70% 50% 0 0;transform:rotate(-2deg);pointer-events:none;z-index:0}
.top .menu-button{display:flex!important;flex-direction:column!important;justify-content:center!important;align-items:center!important;gap:5px!important;width:35px!important;height:38px!important;padding:2px!important;border:0!important;background:none!important;z-index:2!important}
.top .menu-button span{display:block!important;position:static!important;width:28px!important;height:3px!important;flex:0 0 3px!important;border-radius:4px!important;background:#fff!important;transform:none!important;opacity:1!important}
.brand{display:flex!important;align-items:center!important;justify-self:center!important;white-space:nowrap!important;font-size:clamp(22px,6vw,37px)!important;font-style:italic!important;font-weight:1000!important;letter-spacing:-.8px!important;color:#fff!important;-webkit-text-fill-color:#fff!important;text-shadow:0 2px 2px #001a68!important;z-index:2!important}
.brand .maha-crown{display:block!important;width:clamp(29px,8vw,47px)!important;height:clamp(29px,8vw,47px)!important;margin-right:5px!important;flex-shrink:0!important}
.brand strong{background:linear-gradient(#fff8a6,#ffd42d 58%,#e5a900)!important;background-clip:text!important;-webkit-background-clip:text!important;-webkit-text-fill-color:transparent!important;margin-left:5px!important}
.status{justify-self:end!important;grid-column:3!important;min-width:0!important;padding:9px 10px!important;border:0!important;border-radius:999px!important;background:linear-gradient(#fff,#f2f7ff)!important;color:#b4000a!important;box-shadow:0 3px 7px #00175b55!important;font-weight:900!important;z-index:2!important}
.status-dot{background:#df0017!important;box-shadow:0 0 4px #f00!important}.status-wave{display:none!important}
.wrap{width:100%!important;max-width:100%!important;padding:0 14px 55px!important;position:relative!important;overflow:hidden!important;background:transparent!important;z-index:1!important}
.wrap::after{content:''!important;display:block!important;position:absolute!important;z-index:-1!important;bottom:-65px!important;left:-12%!important;width:125%!important;height:115px!important;background:linear-gradient(175deg,#0485ff,#0038c5 70%)!important;border-top:8px solid #ffd629!important;border-radius:50% 55% 0 0!important;transform:rotate(5deg)!important}
.hero-card{position:relative!important;padding:0!important;border:0!important;border-radius:0!important;background:none!important;box-shadow:none!important;overflow:visible!important}
.hero-card::before{content:''!important;display:block!important;position:absolute!important;z-index:0!important;left:-30px!important;top:18px!important;width:145px!important;height:160px!important;background:radial-gradient(circle,#b7d9ff 1.7px,transparent 2.5px) 0 0/13px 13px!important;opacity:.55!important;mask-image:linear-gradient(125deg,black,transparent 85%)!important;pointer-events:none!important}
.hero-card::after{content:'♛'!important;display:block!important;position:absolute!important;right:0!important;top:88px!important;color:#b7d9ff!important;font-size:clamp(72px,21vw,130px)!important;opacity:.52!important;pointer-events:none!important}
.update-label,.latest-label,.status-detail{display:none!important}
.result-stage{display:flex!important;align-items:center!important;justify-content:center!important;position:relative!important;min-height:clamp(205px,57vw,290px)!important;margin:0!important;padding:12px 0 0!important;background:none!important;filter:none!important;opacity:1!important;isolation:isolate!important}
.result-stage::before,.result-stage::after{display:none!important;content:none!important}
.result-orbit{display:flex!important;align-items:center!important;justify-content:center!important;position:relative!important;inset:auto!important;width:100%!important;height:auto!important;aspect-ratio:auto!important;background:none!important;border:0!important;box-shadow:none!important;filter:none!important;opacity:1!important}
.result-orbit::before,.result-orbit::after{display:none!important;content:none!important}
.big{display:block!important;position:relative!important;z-index:2!important;font-size:clamp(116px,35vw,215px)!important;line-height:.95!important;letter-spacing:-.065em!important;font-weight:1000!important;padding:0!important;text-align:center!important;background:linear-gradient(#008cff 0%,#0657e9 36%,#0034bf 65%,#001b88 100%)!important;-webkit-background-clip:text!important;background-clip:text!important;-webkit-text-fill-color:transparent!important;color:#034bd6!important;text-shadow:none!important;filter:drop-shadow(2px 5px 2px #0b57ae33)!important}
.updated{position:relative!important;z-index:3!important;margin:0 0 15px!important;padding:0!important;text-align:center!important;background:none!important;border:0!important;box-shadow:none!important;color:#071d68!important;-webkit-text-fill-color:#071d68!important;font-size:clamp(13px,3.5vw,20px)!important;font-weight:900!important;white-space:nowrap!important}
.updated::before{content:'Updated '!important}.updated.show-publish-check::before{content:'✓ Updated '!important}
.market{display:grid!important;grid-template-columns:1fr 1fr!important;gap:0!important;position:relative!important;z-index:2!important;margin:0!important;padding:9px 0!important;border:0!important;border-radius:24px!important;background:linear-gradient(160deg,#fff,#f6fbff)!important;box-shadow:0 5px 13px #3386d34d,0 0 0 1px #cce5ff!important}
.market-box,.market-box.set-box,.market-box.value-box{position:relative!important;min-height:85px!important;padding:8px 2px!important;border:0!important;border-radius:0!important;background:none!important;box-shadow:none!important;overflow:hidden!important}
.market-box:first-child{border-right:2px solid #0b5bd7!important}
.market-head{display:flex!important;justify-content:center!important;align-items:center!important}
.market-label{display:block!important;padding:0!important;background:none!important;border:0!important;color:#0435bd!important;-webkit-text-fill-color:#0435bd!important;font-size:clamp(19px,5vw,29px)!important;font-weight:1000!important;letter-spacing:0!important;text-shadow:none!important}
.market-icon,.trend{display:none!important}
.market-value,.market #liveSet,.market #liveValue{display:block!important;position:relative!important;z-index:2!important;margin-top:9px!important;color:#070707!important;-webkit-text-fill-color:#070707!important;font-size:clamp(23px,6.4vw,40px)!important;font-weight:1000!important;line-height:1.1!important;letter-spacing:-.7px!important;text-align:center!important;text-shadow:none!important}
.round-grid{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;gap:12px 12px!important;margin-top:21px!important}
.round-card,.round-card.tone-1,.round-card.tone-2,.round-card.tone-3,.round-card.tone-4,.round-card.tone-5,.round-card.tone-6{--tone:#0865e6!important;position:relative!important;overflow:hidden!important;min-height:clamp(108px,28vw,150px)!important;display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:flex-start!important;padding:10px 5px!important;border:2px solid #0871ee!important;border-radius:24px!important;background:#f8fbff!important;box-shadow:0 3px 8px #5aa1e83b!important}
.round-card::before{content:''!important;display:block!important;position:absolute!important;left:-9px!important;top:-8px!important;width:clamp(66px,19vw,105px)!important;height:clamp(69px,20vw,112px)!important;border-radius:0 0 85% 0!important;background:linear-gradient(135deg,#43baff,#0665eb)!important;z-index:0!important;pointer-events:none!important}
.round-card::after{display:none!important;content:none!important}
.round-time{display:flex!important;position:relative!important;z-index:2!important;align-self:stretch!important;align-items:center!important;justify-content:flex-end!important;gap:5px!important;padding:0 4px 0 30px!important;color:#081f70!important;-webkit-text-fill-color:#081f70!important;font-size:clamp(13px,3.6vw,21px)!important;font-weight:1000!important;letter-spacing:-.4px!important;white-space:nowrap!important;text-shadow:none!important}
.round-time .clock-icon{position:absolute!important;left:clamp(3px,3vw,17px)!important;top:2px!important;width:clamp(22px,6vw,35px)!important;height:clamp(22px,6vw,35px)!important;flex-basis:auto!important;color:#fff!important;border-color:#fff!important;box-shadow:none!important}
.round-time .clock-icon::before,.round-time .clock-icon::after{background:#fff!important}
.round-number{position:relative!important;z-index:2!important;align-self:center!important;margin:12px 0 0!important;color:#061b60!important;-webkit-text-fill-color:#061b60!important;font-size:clamp(42px,13vw,76px)!important;line-height:1!important;font-weight:900!important;letter-spacing:-2px!important;text-shadow:none!important;filter:none!important}
.round-number.waiting{color:#3d3d3d!important;-webkit-text-fill-color:#3d3d3d!important;opacity:1!important;letter-spacing:2px!important}
.published-check{display:none!important}
.bottom-actions{display:grid!important;grid-template-columns:1fr 1fr!important;gap:12px!important;margin:24px 0 0!important;padding-bottom:28px!important;position:relative!important;z-index:2!important}
.history-button,.live3d-button{display:flex!important;align-items:center!important;justify-content:center!important;min-height:61px!important;margin:0!important;padding:7px 3px!important;border-radius:999px!important;font-size:clamp(13px,3.7vw,22px)!important;font-weight:1000!important;white-space:nowrap!important}
.history-button{border:2px solid #064ad3!important;background:linear-gradient(#fff,#f1f8ff)!important;color:#0037b7!important;-webkit-text-fill-color:#0037b7!important;box-shadow:0 3px 8px #478bd33b!important}
.live3d-button{border:2px solid #0787ff!important;background:linear-gradient(#139eff,#0057f1 50%,#001ba0)!important;color:#fff!important;-webkit-text-fill-color:#fff!important;box-shadow:0 3px 8px #2366d344!important}
.live3d-button span{color:#fff!important;-webkit-text-fill-color:#fff!important}
@media(max-width:370px){.top{padding-left:8px!important;padding-right:8px!important;grid-template-columns:30px minmax(0,1fr) auto!important;gap:3px!important}.brand{font-size:clamp(19px,5.8vw,24px)!important}.status{font-size:10px!important;padding:7px!important}.wrap{padding-left:9px!important;padding-right:9px!important}.round-grid{gap:9px!important}.round-time{font-size:12px!important}.round-time .clock-icon{width:21px!important;height:21px!important}.round-card{min-height:105px!important}}

/* Phone-first compact viewport: all six rounds and both actions visible. */
@media (max-width: 700px) {
 html,body{margin:0!important;min-height:100%!important}
 .app-viewport{min-height:100dvh!important}
 .app-shell{height:100dvh!important;min-height:0!important;display:flex!important;flex-direction:column!important;overflow:hidden!important}
 .top{flex:0 0 auto!important;min-height:0!important;height:clamp(53px,8.5dvh,78px)!important;padding:5px 10px!important}
 .top::after{bottom:-14px!important;height:22px!important}
 .top .menu-button{width:31px!important;height:32px!important}
 .top .menu-button span{width:25px!important;height:2px!important;flex-basis:2px!important}
 .brand{font-size:clamp(19px,5.4vw,30px)!important}
 .brand .maha-crown{width:clamp(24px,6vw,34px)!important;height:clamp(24px,6vw,34px)!important}
 .status{font-size:clamp(9px,2.2vw,12px)!important;padding:7px!important}
 .wrap{flex:1 1 auto!important;min-height:0!important;display:flex!important;flex-direction:column!important;padding:4px 12px 6px!important;overflow:hidden!important}
 .wrap::after{height:40px!important;bottom:-29px!important;border-top-width:4px!important}
 .hero-card{flex:0 0 auto!important}
 .result-stage{min-height:0!important;height:clamp(95px,17.5dvh,174px)!important;padding:0!important}
 .big{font-size:clamp(82px,21dvh,158px)!important;line-height:.92!important;visibility:visible!important;filter:drop-shadow(2px 4px 2px #0b57ae33)!important}
 .updated{margin:0 0 5px!important;font-size:clamp(11px,2.9vw,16px)!important;line-height:1.25!important}
 .market{padding:3px 0!important;border-radius:18px!important}
 .market-box,.market-box.set-box,.market-box.value-box{min-height:0!important;height:clamp(55px,9dvh,85px)!important;padding:4px 2px!important}
 .market-label{font-size:clamp(14px,3.7vw,21px)!important}
 .market-value,.market #liveSet,.market #liveValue{margin-top:3px!important;font-size:clamp(19px,5vw,29px)!important;color:#050505!important;-webkit-text-fill-color:#050505!important;visibility:visible!important}
 .round-grid{flex:1 1 auto!important;min-height:0!important;display:grid!important;grid-template-rows:repeat(3,minmax(0,1fr))!important;gap:clamp(5px,1dvh,10px)!important;margin-top:clamp(5px,1dvh,10px)!important}
 .round-card,.round-card.tone-1,.round-card.tone-2,.round-card.tone-3,.round-card.tone-4,.round-card.tone-5,.round-card.tone-6{min-height:0!important;height:100%!important;border-radius:clamp(12px,3vw,20px)!important;padding:5px 3px!important}
 .round-card::before{width:clamp(44px,13vw,75px)!important;height:clamp(46px,13vw,80px)!important}
 .round-time{font-size:clamp(11px,3vw,17px)!important;padding-left:23px!important;padding-right:2px!important}
 .round-time .clock-icon{width:clamp(18px,4.5vw,25px)!important;height:clamp(18px,4.5vw,25px)!important;left:4px!important;top:0!important}
 .round-number{font-size:clamp(28px,8vw,49px)!important;margin:clamp(3px,1dvh,10px) 0 0!important;line-height:1!important}
 .bottom-actions{flex:0 0 auto!important;gap:9px!important;margin:clamp(5px,1dvh,10px) 0 0!important;padding-bottom:2px!important}
 .history-button,.live3d-button{min-height:0!important;height:clamp(38px,6dvh,58px)!important;font-size:clamp(11px,3vw,18px)!important}
}
@media (max-width:700px) and (max-height:690px){
 .top{height:48px!important}.result-stage{height:86px!important}.big{font-size:78px!important}
 .market-box,.market-box.set-box,.market-box.value-box{height:49px!important}
 .round-grid{gap:4px!important;margin-top:4px!important}
 .round-number{font-size:27px!important;margin-top:1px!important}
 .bottom-actions{margin-top:4px!important}.history-button,.live3d-button{height:35px!important}
}

/* Reference UI: keep six short, wide room cards on one phone screen. */
@media(max-width:700px){
.app-shell{height:100dvh!important;min-height:0!important}
.wrap{justify-content:space-between!important;gap:clamp(3px,.7dvh,8px)!important}
.hero-card{flex:0 0 auto!important}
.result-stage{height:clamp(106px,17dvh,155px)!important;min-height:0!important}
.big{font-size:clamp(90px,18dvh,151px)!important}
.updated{margin-bottom:3px!important}
.market{padding:2px 0!important}
.market-box,.market-box.set-box,.market-box.value-box{height:clamp(55px,8dvh,75px)!important}
.round-grid{flex:0 0 auto!important;grid-template-rows:repeat(3,clamp(67px,10.2dvh,93px))!important;gap:clamp(6px,1dvh,10px)!important;margin:0!important}
.round-card,.round-card.tone-1,.round-card.tone-2,.round-card.tone-3,.round-card.tone-4,.round-card.tone-5,.round-card.tone-6{height:100%!important;min-height:0!important;box-sizing:border-box!important;justify-content:center!important;border-radius:clamp(18px,5vw,25px)!important;padding:4px 6px!important}
.round-card::before{width:clamp(53px,15vw,80px)!important;height:clamp(53px,15vw,80px)!important}
.round-time{align-self:stretch!important;justify-content:center!important;padding:0 3px 0 25px!important;font-size:clamp(13px,3.7vw,18px)!important}
.round-number{margin:2px 0 0!important;font-size:clamp(27px,7vw,43px)!important}
.bottom-actions{flex:0 0 auto!important;margin:0!important;padding-bottom:2px!important}
.history-button,.live3d-button{height:clamp(40px,6dvh,54px)!important}
}
@media(max-width:700px) and (max-height:580px){.wrap{overflow-y:auto!important;justify-content:flex-start!important}.round-grid{grid-template-rows:repeat(3,62px)!important}.result-stage{height:85px!important}}


/* Tight vertical grouping requested: hero -> SET/VALUE -> rooms -> actions. */
@media (max-width:700px) {
  .wrap {justify-content:flex-start!important;gap:0!important;}
  .hero-card {margin:0!important;padding:0!important;}
  .result-stage {height:clamp(98px,16dvh,145px)!important;}
  .updated {margin:0 0 3px!important;}
  .market {margin-bottom:clamp(5px,.9dvh,9px)!important;}
  .round-grid {margin-top:0!important;gap:clamp(6px,.9dvh,10px)!important;grid-template-rows:repeat(3,clamp(65px,10dvh,88px))!important;}
  .bottom-actions {margin-top:clamp(6px,1dvh,11px)!important;padding-bottom:0!important;}
}


/* MAHA reference layout v2: proportional one-screen layout, no blank spacer.
   All rules are scoped to the public mobile homepage. */
@media (max-width:700px) {
 html,body,.app-viewport {height:100%!important;overflow:hidden!important}
 .app-shell {height:100dvh!important;min-height:0!important;display:flex!important;flex-direction:column!important;overflow:hidden!important}
 .top {height:clamp(62px,9dvh,92px)!important;min-height:0!important;flex-shrink:0!important;padding:6px 12px 12px!important}
 .top::after {height:28px!important;bottom:-16px!important}
 .brand {font-size:clamp(22px,5.8vw,35px)!important}
 .brand .maha-crown {width:clamp(29px,7vw,43px)!important;height:clamp(29px,7vw,43px)!important}
 .wrap {flex:1 1 0!important;min-height:0!important;display:flex!important;flex-direction:column!important;justify-content:flex-start!important;gap:0!important;padding:8px clamp(12px,3.6vw,22px) clamp(17px,3dvh,34px)!important;overflow:hidden!important}
 .wrap::after {height:clamp(34px,6dvh,65px)!important;bottom:-32px!important;left:-8%!important;width:116%!important}
 .hero-card {flex:0 0 auto!important;min-height:0!important}
 .result-stage {height:clamp(116px,21dvh,225px)!important;min-height:0!important;margin:0!important;padding:0!important}
 .big {font-size:clamp(105px,23dvh,218px)!important;line-height:.9!important;animation:none!important;transition:none!important}
 .updated {font-size:clamp(12px,3.2vw,18px)!important;margin:0 0 clamp(7px,1dvh,12px)!important;line-height:1.25!important}
 .market {margin:0!important;padding:clamp(5px,.9dvh,11px) 0!important;border-radius:clamp(17px,4vw,26px)!important}
 .market-box,.market-box.set-box,.market-box.value-box {height:clamp(58px,8.7dvh,90px)!important;min-height:0!important;padding:4px 2px!important}
 .market-label {font-size:clamp(17px,4.5vw,26px)!important}
 .market-value,.market #liveSet,.market #liveValue {font-size:clamp(22px,5.6vw,36px)!important;margin-top:4px!important;animation:none!important;transition:none!important}
 .round-grid {flex:1 1 0!important;min-height:0!important;display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;grid-template-rows:repeat(3,minmax(0,1fr))!important;gap:clamp(7px,1.1dvh,13px)!important;margin:clamp(9px,1.5dvh,17px) 0 0!important}
 .round-card,.round-card.tone-1,.round-card.tone-2,.round-card.tone-3,.round-card.tone-4,.round-card.tone-5,.round-card.tone-6 {box-sizing:border-box!important;height:100%!important;min-height:0!important;border-radius:clamp(15px,4.2vw,25px)!important;padding:clamp(4px,.7dvh,9px) 4px!important;justify-content:space-around!important}
 .round-card::before {width:clamp(53px,17vw,90px)!important;height:clamp(53px,17vw,90px)!important}
 .round-time {font-size:clamp(12px,3.5vw,20px)!important;justify-content:center!important;padding-left:clamp(23px,6vw,39px)!important}
 .round-time .clock-icon {width:clamp(20px,5vw,31px)!important;height:clamp(20px,5vw,31px)!important;left:clamp(4px,2vw,13px)!important}
 .round-number {font-size:clamp(29px,8vw,52px)!important;margin:0!important;line-height:1!important}
 .bottom-actions {flex:0 0 auto!important;gap:clamp(8px,2vw,14px)!important;margin:clamp(9px,1.4dvh,16px) 0 0!important;padding:0!important}
 .history-button,.live3d-button {height:clamp(43px,6.4dvh,66px)!important;min-height:0!important;font-size:clamp(12px,3.3vw,20px)!important}
}
@media (max-width:700px) and (max-height:650px) {
 .top {height:54px!important}
 .wrap {padding-top:3px!important;padding-bottom:10px!important}
 .result-stage {height:clamp(85px,17dvh,115px)!important}
 .big {font-size:clamp(80px,18dvh,115px)!important}
 .updated {margin-bottom:3px!important}
 .market-box,.market-box.set-box,.market-box.value-box {height:48px!important}
 .round-grid {margin-top:5px!important;gap:5px!important}
 .bottom-actions {margin-top:5px!important}
 .history-button,.live3d-button {height:38px!important}
}


/* FINAL MOBILE REFERENCE FIT: one compact screen, no stretched rooms.
   Overrides legacy competing mobile layouts without changing data logic. */
@media (max-width:700px) {
  html,body,.app-viewport{width:100%!important;height:100%!important;min-height:0!important;overflow:hidden!important}
  .app-viewport{height:100dvh!important}
  .app-shell{box-sizing:border-box!important;width:100%!important;height:100dvh!important;min-height:0!important;padding:0!important;display:flex!important;flex-direction:column!important;overflow:hidden!important}
  .top{box-sizing:border-box!important;height:clamp(60px,10dvh,84px)!important;min-height:0!important;flex:0 0 auto!important;padding:6px 12px 10px!important;grid-template-columns:34px minmax(0,1fr) auto!important}
  .top::after{bottom:-14px!important;height:25px!important}
  .brand{font-size:clamp(20px,5.8vw,31px)!important;letter-spacing:-.6px!important}
  .brand .maha-crown{width:clamp(26px,7vw,38px)!important;height:clamp(26px,7vw,38px)!important}
  .status{padding:7px 8px!important;font-size:clamp(9px,2.5vw,12px)!important}
  .wrap{box-sizing:border-box!important;flex:1 1 0!important;min-height:0!important;display:flex!important;flex-direction:column!important;justify-content:flex-start!important;gap:0!important;padding:clamp(4px,.7dvh,9px) clamp(12px,3.4vw,20px) clamp(15px,2.4dvh,24px)!important;overflow:hidden!important}
  .wrap::after{bottom:-28px!important;height:clamp(32px,5.2dvh,55px)!important}
  .hero-card{flex:0 0 auto!important;min-height:0!important;margin:0!important}
  .hero-card::before{top:18px!important;height:clamp(95px,17dvh,150px)!important}
  .hero-card::after{top:clamp(40px,8dvh,80px)!important;font-size:clamp(65px,17vw,100px)!important}
  .result-stage{box-sizing:border-box!important;height:clamp(105px,22dvh,205px)!important;min-height:0!important;padding:0!important;margin:0!important}
  .big{font-size:clamp(91px,22dvh,177px)!important;line-height:.91!important;letter-spacing:-.065em!important}
  .updated{margin:0 0 clamp(5px,.9dvh,10px)!important;font-size:clamp(11px,3vw,16px)!important;line-height:1.25!important}
  .market{box-sizing:border-box!important;flex:0 0 auto!important;margin:0!important;padding:clamp(3px,.5dvh,7px) 0!important;border-radius:clamp(17px,4.5vw,23px)!important}
  .market-box,.market-box.set-box,.market-box.value-box{box-sizing:border-box!important;height:clamp(55px,9dvh,78px)!important;min-height:0!important;padding:4px 2px!important}
  .market-label{font-size:clamp(16px,4.4vw,23px)!important}
  .market-value,.market #liveSet,.market #liveValue{font-size:clamp(21px,5.7vw,32px)!important;margin-top:3px!important}
  .round-grid{box-sizing:border-box!important;flex:0 0 auto!important;min-height:0!important;display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;grid-template-rows:repeat(3,clamp(65px,10.5dvh,95px))!important;gap:clamp(7px,1.15dvh,12px) clamp(8px,2.5vw,14px)!important;margin:clamp(8px,1.2dvh,13px) 0 0!important}
  .round-card,.round-card.tone-1,.round-card.tone-2,.round-card.tone-3,.round-card.tone-4,.round-card.tone-5,.round-card.tone-6{box-sizing:border-box!important;height:100%!important;min-height:0!important;display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:center!important;padding:4px 5px!important;border-radius:clamp(16px,4.4vw,23px)!important}
  .round-card::before{width:clamp(52px,15vw,75px)!important;height:clamp(52px,15vw,75px)!important}
  .round-time{align-self:stretch!important;justify-content:center!important;font-size:clamp(12px,3.5vw,18px)!important;padding:0 2px 0 24px!important}
  .round-time .clock-icon{left:clamp(3px,1.5vw,9px)!important;top:0!important;width:clamp(19px,5vw,27px)!important;height:clamp(19px,5vw,27px)!important}
  .round-number{font-size:clamp(27px,7.8vw,43px)!important;line-height:1!important;margin:clamp(2px,.5dvh,6px) 0 0!important}
  .bottom-actions{box-sizing:border-box!important;flex:0 0 auto!important;display:grid!important;grid-template-columns:1fr 1fr!important;gap:clamp(8px,2.4vw,13px)!important;margin:clamp(9px,1.5dvh,15px) 0 0!important;padding:0!important}
  .history-button,.live3d-button{box-sizing:border-box!important;height:clamp(40px,6.5dvh,58px)!important;min-height:0!important;font-size:clamp(12px,3.4vw,18px)!important;white-space:nowrap!important}
}
@media (max-width:700px) and (max-height:620px){
 .top{height:50px!important}
 .wrap{padding-top:2px!important;padding-bottom:9px!important}
 .result-stage{height:clamp(76px,17dvh,108px)!important}
 .big{font-size:clamp(69px,17dvh,100px)!important}
 .market-box,.market-box.set-box,.market-box.value-box{height:49px!important}
 .round-grid{grid-template-rows:repeat(3,clamp(48px,9dvh,65px))!important;gap:4px!important;margin-top:5px!important}
 .round-time{font-size:11px!important}
 .round-number{font-size:25px!important;margin-top:0!important}
 .bottom-actions{margin-top:5px!important}
 .history-button,.live3d-button{height:35px!important}
}


/* Reference-image proportions: preserve all live data and interactions. */
@media (max-width:700px) {
 .app-shell{background:linear-gradient(160deg,#f9fcff 0%,#f0f8ff 58%,#eaf5ff 100%)!important}
 .top{height:clamp(68px,9.2dvh,108px)!important;background:linear-gradient(120deg,#0746b9,#00338f)!important;}
 .top::after{height:27px!important;bottom:-13px!important;border-radius:0 0 55% 20%!important}
 .brand{font-size:clamp(21px,6vw,34px)!important;color:#fff!important;font-style:italic!important;text-shadow:0 2px 2px #123a82!important}
 .brand strong{color:#ffdf43!important}
 .wrap{padding:clamp(9px,1.6dvh,17px) clamp(12px,3.5vw,23px) clamp(24px,4.5dvh,49px)!important;justify-content:flex-start!important;}
 .hero-card{margin:0!important}
 .result-stage{height:clamp(122px,19dvh,200px)!important}
 .big{font-size:clamp(92px,18dvh,165px)!important;letter-spacing:-.055em!important;line-height:1!important}
 .hero-card::after{right:2%!important;left:auto!important;top:clamp(28px,6dvh,68px)!important}
 .updated{margin:clamp(2px,.4dvh,5px) 0 clamp(9px,1.5dvh,16px)!important}
 .market{border-radius:clamp(19px,5vw,28px)!important;padding:clamp(6px,1dvh,10px) 0!important}
 .market-box,.market-box.set-box,.market-box.value-box{height:clamp(62px,9.1dvh,90px)!important}
 .round-grid{grid-template-rows:repeat(3,clamp(72px,10.2dvh,108px))!important;gap:clamp(9px,1.3dvh,15px)!important;margin-top:clamp(12px,1.8dvh,19px)!important}
 .round-card,.round-card.tone-1,.round-card.tone-2,.round-card.tone-3,.round-card.tone-4,.round-card.tone-5,.round-card.tone-6{justify-content:space-evenly!important;border-radius:clamp(19px,5vw,27px)!important}
 .round-time{font-size:clamp(13px,3.8vw,19px)!important}
 .round-number{font-size:clamp(28px,7.2vw,40px)!important}
 .bottom-actions{margin-top:clamp(13px,2dvh,21px)!important}
 .history-button,.live3d-button{height:clamp(44px,6.5dvh,65px)!important}
 .wrap::after{height:clamp(24px,4dvh,45px)!important;bottom:-9px!important}
}
@media (max-width:700px) and (max-height:760px){
 .top{height:58px!important}
 .wrap{padding-top:5px!important;padding-bottom:20px!important}
 .result-stage{height:clamp(90px,17dvh,132px)!important}
 .big{font-size:clamp(78px,16dvh,120px)!important}
 .updated{margin-bottom:5px!important}
 .market-box,.market-box.set-box,.market-box.value-box{height:clamp(48px,8dvh,65px)!important}
 .round-grid{grid-template-rows:repeat(3,clamp(51px,9.4dvh,73px))!important;gap:6px!important;margin-top:7px!important}
 .bottom-actions{margin-top:7px!important}
 .history-button,.live3d-button{height:38px!important}
}

/* Final reference layout: 2-column compact cards, proportioned hero and waves. */
@media(max-width:700px){
 .app-shell{min-height:100dvh!important;overflow:hidden!important}
 .top{height:clamp(68px,10dvh,90px)!important;position:relative!important;overflow:visible!important}
 .top::before{content:""!important;display:block!important;position:absolute!important;left:-5%!important;bottom:-27px!important;width:62%!important;height:37px!important;background:#ffdc28!important;border-radius:0 0 90% 0!important;transform:rotate(-8deg)!important;z-index:0!important}
 .top::after{height:24px!important;bottom:-15px!important;border-radius:0 0 55% 24%!important}
 .wrap{padding:clamp(8px,1.4dvh,15px) 3.8vw 42px!important;min-height:calc(100dvh - 90px)!important;display:flex!important;flex-direction:column!important;justify-content:flex-start!important;gap:0!important}
 .hero-card{flex:none!important}
 .result-stage{height:clamp(118px,20dvh,165px)!important}
 .big{font-size:clamp(100px,18.5dvh,145px)!important;letter-spacing:-.045em!important}
 .result-orbit{height:100%!important}
 .updated{margin:2px 0 10px!important;font-size:clamp(12px,3.5vw,16px)!important}
 .market{margin-top:0!important;padding:5px 0!important;border-radius:23px!important}
 .market-box,.market-box.set-box,.market-box.value-box{height:clamp(62px,9dvh,80px)!important}
 .round-grid{margin-top:clamp(10px,1.5dvh,16px)!important;grid-template-rows:repeat(3,clamp(66px,10dvh,91px))!important;gap:clamp(7px,1.2dvh,12px)!important}
 .round-card{min-height:0!important;height:100%!important;border-radius:clamp(17px,4.5vw,24px)!important;justify-content:space-evenly!important}
 .round-time{font-size:clamp(12px,3.6vw,17px)!important}
 .round-number{font-size:clamp(24px,7vw,36px)!important}
 .bottom-actions{margin-top:clamp(10px,1.7dvh,17px)!important;margin-bottom:0!important}
 .history-button,.live3d-button{height:clamp(43px,6.3dvh,57px)!important;min-height:0!important}
 .wrap::after{bottom:-10px!important;height:clamp(35px,6dvh,55px)!important;border-top:5px solid #ffd727!important;transform:rotate(3deg)!important}
}
@media(max-width:700px) and (max-height:730px){
 .top{height:60px!important}.wrap{min-height:calc(100dvh - 60px)!important;padding-top:4px!important}
 .result-stage{height:clamp(87px,16dvh,116px)!important}.big{font-size:clamp(75px,15dvh,110px)!important}
 .round-grid{grid-template-rows:repeat(3,clamp(52px,9dvh,70px))!important;gap:6px!important}
 .market-box,.market-box.set-box,.market-box.value-box{height:53px!important}
 .history-button,.live3d-button{height:38px!important}
}

/* Reference artwork proportions, one authoritative mobile override. */
@media (max-width:700px) {
 html,body,.app-viewport{height:auto!important;min-height:100%!important;overflow-x:hidden!important;overflow-y:auto!important}
 .app-shell{height:auto!important;min-height:100dvh!important;overflow:hidden!important;background:linear-gradient(160deg,#f9fcff,#eaf5ff)!important}
 .top{height:clamp(67px,19vw,95px)!important;min-height:0!important;padding:0 3.5vw!important;background:linear-gradient(120deg,#0752c8,#00318f)!important;overflow:visible!important}
 .top::before{left:-8%!important;bottom:-24px!important;width:53%!important;height:33px!important;transform:rotate(-9deg)!important;background:#ffdc23!important;z-index:0!important}
 .top::after{bottom:-17px!important;height:30px!important;border-radius:0 0 60% 15%!important;background:#0755c9!important}
 .wrap{box-sizing:border-box!important;min-height:0!important;height:auto!important;padding:clamp(14px,3vw,24px) 4.2vw 56px!important;display:flex!important;flex-direction:column!important;justify-content:flex-start!important;gap:0!important}
 .hero-card{flex:none!important;min-height:0!important}
 .result-stage{box-sizing:border-box!important;height:clamp(132px,34vw,210px)!important;min-height:0!important;padding:0!important;margin:0!important}
 .result-orbit{height:100%!important}
 .big{font-size:clamp(95px,27vw,165px)!important;line-height:.95!important;letter-spacing:-.045em!important}
 .hero-card::before{top:20px!important;left:-25px!important;height:clamp(105px,27vw,160px)!important}
 .hero-card::after{top:clamp(32px,8vw,66px)!important;right:1%!important;font-size:clamp(65px,18vw,100px)!important}
 .updated{font-size:clamp(12px,3.25vw,17px)!important;margin:0 0 clamp(10px,2vw,16px)!important}
 .market{padding:3px 0!important;border-radius:clamp(17px,5vw,27px)!important}
 .market-box,.market-box.set-box,.market-box.value-box{box-sizing:border-box!important;height:clamp(67px,18vw,96px)!important;min-height:0!important;padding:6px 2px!important}
 .market-label{font-size:clamp(17px,4.6vw,26px)!important}
 .market-value,.market #liveSet,.market #liveValue{margin-top:4px!important;font-size:clamp(22px,6vw,35px)!important}
 .round-grid{flex:none!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;grid-template-rows:repeat(3,clamp(69px,19vw,103px))!important;gap:clamp(8px,1.7vw,13px)!important;margin-top:clamp(13px,3vw,21px)!important}
 .round-card,.round-card.tone-1,.round-card.tone-2,.round-card.tone-3,.round-card.tone-4,.round-card.tone-5,.round-card.tone-6{box-sizing:border-box!important;height:100%!important;min-height:0!important;padding:4px 3px!important;border-radius:clamp(15px,4.6vw,24px)!important;justify-content:space-around!important}
 .round-card::before{width:clamp(50px,15vw,82px)!important;height:clamp(50px,15vw,82px)!important}
 .round-time{font-size:clamp(12px,3.5vw,18px)!important;justify-content:center!important;padding:0 0 0 25px!important}
 .round-time .clock-icon{left:clamp(7px,2vw,13px)!important;top:0!important;width:clamp(20px,5.2vw,29px)!important;height:clamp(20px,5.2vw,29px)!important}
 .round-number{margin:0!important;font-size:clamp(25px,7vw,38px)!important}
 .bottom-actions{flex:none!important;margin-top:clamp(12px,3vw,22px)!important;padding-bottom:0!important;gap:clamp(8px,2vw,13px)!important}
 .history-button,.live3d-button{box-sizing:border-box!important;height:clamp(46px,12vw,67px)!important;min-height:0!important;font-size:clamp(12px,3.6vw,19px)!important}
 .wrap::after{bottom:0!important;left:-7%!important;width:115%!important;height:clamp(34px,9vw,65px)!important;border-top:5px solid #ffd52b!important;transform:rotate(3deg)!important}
}
</style>

<style>
/* V3: reference-faithful, browser-height-aware mobile layout. */
@media (max-width:700px){
 html,body,#appViewport{margin:0!important;width:100%!important;height:100%!important;overflow:hidden!important}
 #appViewport{height:100dvh!important;align-items:stretch!important}
 #appShell{box-sizing:border-box!important;width:100%!important;max-width:none!important;height:100dvh!important;min-height:0!important;padding:0!important;display:flex!important;flex-direction:column!important;overflow:hidden!important;background:linear-gradient(145deg,#fff 8%,#edf7ff 62%,#f8fcff 100%)!important}
 .top{box-sizing:border-box!important;flex:0 0 auto!important;height:clamp(64px,9.3dvh,91px)!important;min-height:0!important;padding:5px 3.2vw 12px!important;grid-template-columns:34px minmax(0,1fr) auto!important;gap:4px!important;background:linear-gradient(135deg,#0755c9,#00338d)!important}
 .top::after{height:clamp(15px,2.4dvh,27px)!important;bottom:-11px!important;border-radius:48% 52% 0 0 / 90% 65% 0 0!important;transform:rotate(-2deg)!important}
 .brand{font-size:clamp(20px,5.9vw,33px)!important;letter-spacing:-.7px!important}
 .brand .maha-crown{width:clamp(28px,7vw,42px)!important;height:clamp(28px,7vw,42px)!important}
 .status{font-size:clamp(9px,2.45vw,12px)!important;padding:7px 8px!important}
 .wrap{box-sizing:border-box!important;flex:1 1 0!important;min-height:0!important;width:100%!important;max-width:none!important;display:flex!important;flex-direction:column!important;justify-content:flex-start!important;overflow:hidden!important;padding:clamp(6px,1.2dvh,14px) 3.4vw clamp(22px,4.4dvh,42px)!important}
 .wrap::after{height:clamp(29px,5dvh,52px)!important;bottom:-12px!important;left:-9%!important;width:120%!important;border-top:5px solid #ffdc2b!important;transform:rotate(4deg)!important}
 .hero-card{flex:0 0 auto!important;margin:0!important;min-height:0!important}
 .hero-card::before{top:15px!important;left:-18px!important;height:clamp(85px,17dvh,160px)!important}
 .hero-card::after{top:clamp(35px,6dvh,76px)!important;right:1%!important;font-size:clamp(68px,18vw,112px)!important}
 .result-stage{box-sizing:border-box!important;height:clamp(112px,20.5dvh,205px)!important;min-height:0!important;margin:0!important;padding:0!important}
 .big{font-size:clamp(96px,20dvh,190px)!important;line-height:.96!important;letter-spacing:-.06em!important}
 .updated{margin:0 0 clamp(8px,1.25dvh,15px)!important;font-size:clamp(11px,3.15vw,17px)!important;line-height:1.2!important}
 .market{flex:0 0 auto!important;padding:clamp(4px,.75dvh,9px) 0!important;margin:0!important;border-radius:clamp(18px,5vw,27px)!important}
 .market-box,.market-box.set-box,.market-box.value-box{box-sizing:border-box!important;height:clamp(60px,9dvh,89px)!important;min-height:0!important;padding:5px 2px!important}
 .market-label{font-size:clamp(17px,4.7vw,26px)!important}
 .market-value,.market #liveSet,.market #liveValue{font-size:clamp(22px,5.8vw,35px)!important;margin-top:5px!important}
 .round-grid{box-sizing:border-box!important;flex:0 0 auto!important;min-height:0!important;display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;grid-template-rows:repeat(3,clamp(69px,10.6dvh,111px))!important;gap:clamp(7px,1.1dvh,13px) clamp(8px,2.3vw,15px)!important;margin:clamp(11px,1.65dvh,19px) 0 0!important}
 .round-card,.round-card.tone-1,.round-card.tone-2,.round-card.tone-3,.round-card.tone-4,.round-card.tone-5,.round-card.tone-6{box-sizing:border-box!important;height:100%!important;min-height:0!important;padding:5px 3px!important;justify-content:space-evenly!important;border-radius:clamp(18px,4.8vw,26px)!important}
 .round-card::before{width:clamp(55px,16vw,90px)!important;height:clamp(55px,16vw,90px)!important}
 .round-time{justify-content:center!important;align-self:stretch!important;padding:0 0 0 26px!important;font-size:clamp(12px,3.7vw,19px)!important;letter-spacing:-.2px!important}
 .round-time .clock-icon{left:clamp(5px,1.7vw,12px)!important;top:0!important;width:clamp(20px,5.3vw,30px)!important;height:clamp(20px,5.3vw,30px)!important}
 .round-number{font-size:clamp(27px,7.5vw,43px)!important;line-height:1!important;margin:2px 0 0!important}
 .bottom-actions{box-sizing:border-box!important;flex:0 0 auto!important;display:grid!important;grid-template-columns:1fr 1fr!important;gap:clamp(8px,2.3vw,14px)!important;margin:clamp(12px,1.9dvh,22px) 0 0!important;padding:0!important}
 .history-button,.live3d-button{box-sizing:border-box!important;height:clamp(43px,6.7dvh,65px)!important;min-height:0!important;font-size:clamp(12px,3.45vw,19px)!important;padding:3px!important}
}
@media(max-width:700px) and (max-height:730px){
 .top{height:clamp(49px,8.5dvh,62px)!important}
 .wrap{padding-top:4px!important;padding-bottom:18px!important}
 .result-stage{height:clamp(75px,16dvh,112px)!important}
 .big{font-size:clamp(66px,16dvh,108px)!important}
 .updated{margin-bottom:5px!important;font-size:clamp(10px,2.8vw,13px)!important}
 .market-box,.market-box.set-box,.market-box.value-box{height:clamp(45px,8dvh,58px)!important}
 .market-label{font-size:clamp(14px,3.8vw,19px)!important}
 .market-value,.market #liveSet,.market #liveValue{font-size:clamp(18px,5vw,26px)!important;margin-top:2px!important}
 .round-grid{grid-template-rows:repeat(3,clamp(51px,9.3dvh,69px))!important;gap:clamp(4px,.8dvh,7px)!important;margin-top:clamp(5px,1dvh,9px)!important}
 .round-card::before{width:clamp(40px,12vw,60px)!important;height:clamp(40px,12vw,60px)!important}
 .round-time{font-size:clamp(10px,3.1vw,14px)!important}
 .round-time .clock-icon{width:19px!important;height:19px!important}
 .round-number{font-size:clamp(23px,6.5vw,32px)!important}
 .bottom-actions{margin-top:clamp(5px,1dvh,10px)!important}
 .history-button,.live3d-button{height:clamp(34px,6dvh,43px)!important;font-size:clamp(10px,3vw,14px)!important}
}
</style>
<style>
/* V4 final reference alignment: one-screen composition and clean curved ribbons. */
@media (max-width:700px){
 #appShell{position:relative!important;isolation:isolate!important}
 .top{position:relative!important;z-index:3!important;overflow:visible!important;background:linear-gradient(120deg,#0755c8 0%,#00358e 100%)!important}
 .top::before{content:""!important;position:absolute!important;left:-9%!important;bottom:-29px!important;width:72%!important;height:43px!important;background:#ffda24!important;border-radius:0 0 90% 0!important;transform:rotate(-8deg)!important;z-index:-1!important;pointer-events:none!important}
 .top::after{content:""!important;position:absolute!important;left:-6%!important;right:-5%!important;bottom:-22px!important;width:112%!important;height:37px!important;background:#0870e9!important;border-radius:0 0 55% 22% / 0 0 70% 40%!important;transform:rotate(-2deg)!important;z-index:-1!important;pointer-events:none!important}
 .wrap{position:relative!important;z-index:1!important;justify-content:flex-start!important;padding-top:clamp(16px,2.4dvh,26px)!important;padding-bottom:clamp(48px,8dvh,80px)!important}
 .hero-card{position:relative!important}
 .result-stage{height:clamp(118px,21dvh,196px)!important}
 .big{font-size:clamp(105px,20.5dvh,188px)!important;letter-spacing:-.075em!important}
 .updated{margin-top:0!important;margin-bottom:clamp(10px,1.4dvh,17px)!important}
 .market{margin:0!important}
 .round-grid{margin-top:clamp(12px,1.8dvh,21px)!important;grid-template-rows:repeat(3,clamp(68px,10.4dvh,105px))!important;row-gap:clamp(8px,1.15dvh,14px)!important}
 .bottom-actions{margin-top:clamp(16px,2.6dvh,28px)!important}
 .wrap::after{content:""!important;position:absolute!important;left:-12%!important;bottom:-26px!important;width:125%!important;height:clamp(58px,9dvh,95px)!important;background:linear-gradient(165deg,#168fff 0%,#0052dc 50%,#0035a7 100%)!important;border-top:6px solid #ffdc27!important;border-radius:48% 55% 0 0 / 40% 40% 0 0!important;transform:rotate(3deg)!important;z-index:-1!important;pointer-events:none!important}
 .round-card{box-shadow:0 4px 10px rgba(0,81,170,.10)!important}
 .history-button,.live3d-button{white-space:nowrap!important;text-decoration:none!important}
}
@media (max-width:700px) and (max-height:730px){
 .wrap{padding-top:12px!important;padding-bottom:35px!important}
 .top::before{bottom:-19px!important;height:28px!important}
 .top::after{bottom:-14px!important;height:24px!important}
 .result-stage{height:clamp(76px,16dvh,110px)!important}
 .big{font-size:clamp(72px,16dvh,106px)!important}
 .round-grid{grid-template-rows:repeat(3,clamp(50px,9.1dvh,68px))!important;row-gap:5px!important;margin-top:8px!important}
 .bottom-actions{margin-top:9px!important}
 .wrap::after{height:39px!important;bottom:-14px!important}
}
</style>

<style>
/* V5: exact upper ribbon geometry, overriding legacy layered pseudo-elements. */
@media(max-width:700px){
 .top{background:linear-gradient(115deg,#0757c9,#00348e)!important;isolation:isolate!important;z-index:5!important;}
 .top::before{content:none!important;display:none!important;}
 .top::after{content:""!important;display:block!important;position:absolute!important;left:0!important;right:0!important;top:calc(100% - 1px)!important;bottom:auto!important;width:100%!important;height:clamp(48px,12vw,85px)!important;background-image:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20690%20120%22%20preserveAspectRatio%3D%22none%22%3E%3Cpath%20d%3D%22M0%200H690V10C610%2078%20490%2050%20364%2034C211%2012%2092%2019%200%2091Z%22%20fill%3D%22%230063df%22%2F%3E%3Cpath%20d%3D%22M0%2049C110%2012%20210%2012%20339%2029C197%2021%2091%2043%200%20113Z%22%20fill%3D%22%23ffda22%22%2F%3E%3Cpath%20d%3D%22M0%2070C121%2017%20249%2020%20373%2035C506%2051%20611%2067%20690%2012V0H0Z%22%20fill%3D%22%230646b5%22%20opacity%3D%22.98%22%2F%3E%3C%2Fsvg%3E")!important;background-size:100% 100%!important;background-repeat:no-repeat!important;border:0!important;border-radius:0!important;transform:none!important;z-index:0!important;pointer-events:none!important;}
 .top>*{position:relative!important;z-index:2!important;}
 .wrap{padding-top:clamp(14px,2.2dvh,23px)!important;}
 .hero-card::after{right:1.5%!important;top:clamp(32px,6dvh,66px)!important;}
 .big{letter-spacing:-.07em!important;}
}
</style>

<style>
/* V6: header ribbon sits behind the result, never on top of digits. */
@media(max-width:700px){
 .top{isolation:auto!important;z-index:2!important;}
 .top::after{top:calc(100% - 1px)!important;height:clamp(34px,8vw,56px)!important;z-index:0!important;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 690 95' preserveAspectRatio='none'%3E%3Cpath d='M0 0H690V2C590 52 485 32 350 17C205 1 98 7 0 69Z' fill='%23044cb9'/%3E%3Cpath d='M0 45C103 4 216 0 340 15C194 8 95 35 0 87Z' fill='%23ffdc23'/%3E%3Cpath d='M0 61C106 14 223 12 350 22C489 38 592 51 690 4L690 0H0Z' fill='%230056c8'/%3E%3C/svg%3E")!important;background-size:100% 100%!important;}
 .wrap{padding-top:clamp(40px,10vw,62px)!important;}
 .result-stage{height:clamp(106px,21dvh,185px)!important;min-height:0!important;padding:0!important;}
 .big{font-size:clamp(100px,20dvh,180px)!important;line-height:.96!important;}
 .hero-card::before{top:2px!important;}
 .hero-card::after{top:clamp(12px,4dvh,45px)!important;}
 .updated{margin-top:0!important;}
}
@media(max-width:700px) and (max-height:730px){
 .wrap{padding-top:clamp(32px,8vw,48px)!important;}
 .result-stage{height:clamp(86px,16dvh,118px)!important;}
 .big{font-size:clamp(75px,15dvh,115px)!important;}
}
</style>
<style>
/* V7: ribbon is painted INSIDE header, not as an overlapping overlay. */
@media(max-width:700px){
 .top{height:clamp(94px,12dvh,126px)!important;padding:0 3.2vw clamp(22px,3.8dvh,38px)!important;align-items:center!important;z-index:2!important;isolation:isolate!important;overflow:hidden!important;background:linear-gradient(115deg,#0755c7,#00338e)!important;}
 .top::before{display:none!important;content:none!important;}
 .top::after{content:""!important;display:block!important;position:absolute!important;left:0!important;right:0!important;top:auto!important;bottom:0!important;width:100%!important;height:clamp(28px,5.5dvh,49px)!important;transform:none!important;border:0!important;border-radius:0!important;z-index:0!important;pointer-events:none!important;background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 690 100' preserveAspectRatio='none'%3E%3Cpath d='M0 68 Q145 3 315 38 Q545 88 690 10 L690 100 L0 100Z' fill='%23f5faff'/%3E%3Cpath d='M0 72 Q155 4 315 37 Q520 72 690 10 Q530 81 313 47 Q151 13 0 92Z' fill='%230477ee'/%3E%3Cpath d='M0 64 Q130 0 315 36 Q149 15 0 83Z' fill='%23ffda21'/%3E%3C/svg%3E") center bottom/100% 100% no-repeat!important;}
 .top>*{position:relative!important;z-index:2!important;}
 .wrap{padding-top:0!important;}
 .result-stage{height:clamp(110px,18dvh,180px)!important;}
 .big{font-size:clamp(94px,18dvh,170px)!important;}
 .hero-card::before{top:12px!important;}
 .hero-card::after{top:clamp(18px,4dvh,45px)!important;}
 .round-grid{margin-top:clamp(8px,1.1dvh,14px)!important;grid-template-rows:repeat(3,clamp(64px,9.5dvh,99px))!important;}
 .bottom-actions{margin-top:clamp(9px,1.4dvh,17px)!important;}
}
@media(max-width:700px) and (max-height:730px){
 .top{height:82px!important;padding-bottom:24px!important;}
 .result-stage{height:95px!important;}.big{font-size:92px!important;}
 .round-grid{grid-template-rows:repeat(3,60px)!important;}
}
/* LIVE: final public stylesheet override; keep the original MAHA layout unchanged. */
body.maha-triple-dim #bigResult,
body.maha-triple-dim #liveSet,
body.maha-triple-dim #liveValue { opacity:.10!important; transition:opacity 90ms linear!important; }
body:not(.maha-triple-dim) #bigResult,
body:not(.maha-triple-dim) #liveSet,
body:not(.maha-triple-dim) #liveValue { transition:opacity 90ms linear!important; }
</style>
<style>
/* JORDAN 2D source: 3500ms ease-in-out, three iterations. */
/* Match Jordan's three SHORT opacity dips (not a full 3.5s fade).
   Use filter:opacity because MAHA's original opacity:1!important
   prevents opacity keyframes from being visible. */
@keyframes mahaJordanNormalBlink {
  0%,23.428571%,100% {opacity:1;transform:scale(1)}
  10.542857%,12.885714% {opacity:0;transform:scale(.96)}
}
#bigResult.maha-jordan-slow-blink,
#liveSet.maha-jordan-slow-blink,
#liveValue.maha-jordan-slow-blink {
  animation:mahaJordanNormalBlink 3500ms ease-in-out 3!important;
  transition:none!important;
}
</style>
<style>
html body, #appViewport {background:#001b13!important;color:#f8e4a4!important}
#appShell.app-shell {background:linear-gradient(180deg,#001b13,#063b29 55%,#001b13)!important;max-width:650px!important;margin:auto!important;}
#appShell .top {background:#001b13 url('/nz-header.jpg') center bottom/100% auto no-repeat!important;border-radius:0!important;height:clamp(105px,17dvh,160px)!important;min-height:0!important;padding:5px 12px 20px!important;grid-template-columns:34px minmax(0,1fr) 40px!important;overflow:hidden!important;}
#appShell .top::before,#appShell .top::after,#appShell .wrap::after,#appShell .hero-card::before,#appShell .hero-card::after,#appShell .round-card::before,#appShell .round-card::after,#appShell .result-orbit::before,#appShell .result-orbit::after {display:none!important}
#appShell .brand {display:flex!important;flex-wrap:wrap!important;justify-content:center!important;align-content:center!important;font-family:Georgia,serif!important;font-size:clamp(16px,5vw,32px)!important;color:#ffe19a!important;text-shadow:0 2px 3px #000!important;white-space:nowrap!important;gap:3px!important;line-height:1!important}
#appShell .brand .maha-crown {display:block!important;flex:0 0 100%!important;width:100%!important;height:38px!important;object-fit:contain!important;margin:0!important;position:static!important;transform:none!important}
#appShell .brand strong {color:#ffe19a!important;-webkit-text-fill-color:#ffe19a!important;font-size:inherit!important;margin:0!important}
#appShell .menu-button {border:1px solid #d9b55e!important;background:#00291d!important;border-radius:10px!important} #appShell .menu-button span {background:#ffe19a!important}
#appShell .status {background:#00291d!important;color:#ffe19a!important;border:1px solid #d9b55e!important;font-size:8px!important;padding:3px!important;min-width:0!important} #appShell .status-wave{display:none!important}
#appShell .wrap {background:transparent!important;padding:5px 12px 12px!important;gap:9px!important;display:flex!important;flex-direction:column!important;justify-content:flex-start!important;flex:1!important;min-height:0!important}
#appShell .hero-card {background:radial-gradient(ellipse at bottom,#0c5137,#001b13 75%)!important;border:3px double #f2ca71!important;border-radius:28px!important;box-shadow:0 0 12px #d8ad5033,inset 0 0 15px #000!important;display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:space-evenly!important;flex:1.15!important;height:auto!important;min-height:0!important;padding:8px!important;gap:4px!important}
#appShell .update-label {display:block!important;color:#ffe19a!important;font-family:Georgia,serif!important;font-size:clamp(18px,5vw,30px)!important;position:static!important;transform:none!important;background:#00271a!important;border:1px solid #e7c16d!important;border-radius:20px!important;padding:4px 18px!important;line-height:1!important} #appShell .update-label .clock-icon {display:none!important}
#appShell .update-label::before {content:'● ';color:#39e05b} #appShell .latest-label,#appShell .status-detail {display:none!important}
#appShell .result-stage,#appShell .result-orbit {background:none!important;border:0!important;box-shadow:none!important;min-height:0!important;height:auto!important;width:100%!important;flex:1!important;display:flex!important;align-items:center!important;justify-content:center!important;padding:0!important;margin:0!important}
#appShell #bigResult {font-family:Georgia,serif!important;font-size:clamp(65px,15dvh,150px)!important;line-height:1!important;letter-spacing:0!important;background:linear-gradient(#fff5c3,#e8ae35 65%,#fff0a0)!important;background-clip:text!important;-webkit-background-clip:text!important;-webkit-text-fill-color:transparent!important;color:#f4cc72!important;text-shadow:none!important;filter:drop-shadow(0 3px 2px #000)!important;padding:0!important}
#appShell .market {display:grid!important;grid-template-columns:1fr 1fr!important;gap:8px!important;background:none!important;width:100%!important;padding:0!important;margin:0!important;flex:0 0 auto!important;border:0!important;box-shadow:none!important}
#appShell .market-box {background:linear-gradient(110deg,#003426 45%,#dcae4c 46%,#ffe9a0)!important;border:1px solid #e6c46d!important;border-radius:12px!important;display:flex!important;flex-direction:row!important;align-items:center!important;justify-content:space-between!important;padding:7px!important;min-height:0!important;height:auto!important;gap:4px!important;box-shadow:none!important}
#appShell .market-label {color:white!important;font-size:clamp(10px,3vw,16px)!important} #appShell .market-value {color:#171307!important;-webkit-text-fill-color:#171307!important;font-size:clamp(12px,3.5vw,20px)!important;white-space:nowrap!important;margin:0!important} #appShell .market-icon,#appShell .trend {display:none!important}
#appShell #updatedAt {position:static!important;transform:none!important;display:block!important;color:#fff!important;background:#001c13!important;border:1px solid #e7c16d!important;border-radius:30px!important;padding:6px!important;margin:0 auto!important;font-size:clamp(10px,3vw,15px)!important;line-height:1.2!important;white-space:nowrap!important;flex:0 0 auto!important;text-align:center!important}
#appShell #roundGrid {display:grid!important;grid-template-columns:repeat(3,minmax(0,1fr))!important;grid-template-rows:repeat(2,minmax(0,1fr))!important;gap:8px!important;flex:1!important;height:auto!important;min-height:0!important;margin:0!important}
#appShell #roundGrid .round-card {background:radial-gradient(ellipse at bottom,#095039,#002218 75%)!important;border:3px double #e9c46d!important;border-radius:14px!important;box-shadow:inset 0 0 10px #000!important;padding:7px 4px!important;display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:space-evenly!important;min-height:0!important;height:100%!important;gap:4px!important}
#appShell #roundGrid .round-card.just-published {box-shadow:0 0 12px #ffd66a!important;border-color:#fff0a0!important}
#appShell .round-time {background:linear-gradient(#fff0a5,#dba23c)!important;color:#171307!important;border-radius:12px!important;font-size:clamp(10px,3vw,16px)!important;padding:4px 2px!important;display:block!important;text-align:center!important;white-space:nowrap!important;width:100%!important;line-height:1.2!important} #appShell .round-time .clock-icon {display:none!important}
#appShell .round-number {font-family:Georgia,serif!important;color:#ffdf83!important;-webkit-text-fill-color:#ffdf83!important;font-size:clamp(25px,5.8dvh,54px)!important;line-height:1!important;background:none!important;margin:0!important} #appShell .round-number.waiting {color:#fff!important;-webkit-text-fill-color:#fff!important}
#appShell .bottom-actions {display:block!important;flex:0 0 auto!important;margin:0!important;padding:0!important} #appShell .history-button {display:flex!important;justify-content:center!important;align-items:center!important;gap:12px!important;width:100%!important;background:linear-gradient(110deg,#00382a,#001b13)!important;color:#ffe19a!important;-webkit-text-fill-color:#ffe19a!important;border:3px double #e7c16d!important;border-radius:32px!important;font-family:Georgia,serif!important;font-size:clamp(17px,5vw,26px)!important;min-height:42px!important;box-shadow:none!important}
</style>

<style>
#appShell.app-shell{height:auto!important;min-height:100dvh!important;background:radial-gradient(ellipse at 50% 15%,#07513b,#001c14 60%)!important;overflow:hidden!important}
#appShell .top{height:clamp(115px,34vw,205px)!important;background-size:100% 100%!important;padding-bottom:25px!important}
#appShell .brand{font-style:normal!important;font-weight:900!important;color:#f7d57c!important;text-shadow:0 2px 2px #000,0 0 9px #d6a84a55!important}
#appShell .brand strong{font-style:normal!important}
#appShell .wrap{gap:clamp(9px,2.5vw,16px)!important;padding:0 4.2% 0!important}
#appShell .hero-card{position:relative!important;flex:none!important;min-height:0!important;height:auto!important;aspect-ratio:1.98!important;overflow:visible!important;border:5px double #e8bf68!important;border-radius:18% 18% 12% 12% / 23% 23% 18% 18%!important;background:radial-gradient(ellipse at 50% 100%,#086144,#00251a 70%)!important;box-shadow:0 0 8px #ffce6555,inset 0 0 22px #000!important;padding:12px 8% 10px!important;gap:2px!important}
#appShell .update-label{position:relative!important;margin-top:-22px!important;z-index:3!important;border:2px solid #e8bf68!important;border-radius:12px!important;padding:5px 20px!important;background:#00251a!important;box-shadow:0 4px 10px #f5c75844!important}
#appShell .result-orbit{position:relative!important;isolation:isolate!important}
#appShell .result-orbit::before,#appShell .result-orbit::after{content:''!important;display:block!important;position:absolute!important;top:15%!important;bottom:8%!important;width:18%!important;height:auto!important;border:0!important;box-shadow:none!important;background:url('/nz-leaf.svg') center/contain no-repeat!important;z-index:-1!important;left:8%!important;right:auto!important;transform:scaleX(-1)!important}
#appShell .result-orbit::after{left:auto!important;right:8%!important;transform:none!important}
#appShell #bigResult{font-size:clamp(70px,23vw,155px)!important;font-weight:900!important;font-style:italic!important;background:linear-gradient(#fff9d4 5%,#f8d26b 40%,#b97519 55%,#ffe59a 85%)!important;background-clip:text!important;-webkit-background-clip:text!important;filter:drop-shadow(0 3px 0 #8b5315) drop-shadow(0 5px 3px #000)!important}
#appShell .market-box{border:1px solid #f4d480!important;background:linear-gradient(112deg,#002b20 44%,#fff0a2 45%,#d49a35)!important;padding:6px!important}
#appShell #updatedAt{border:2px solid #d9b45d!important;padding:7px 12px!important}
#appShell #updatedAt::before{content:'✓  ';color:#39d768!important}
#appShell #roundGrid{flex:none!important;grid-template-rows:repeat(2,auto)!important;gap:10px!important}
#appShell #roundGrid .round-card{position:relative!important;isolation:isolate!important;aspect-ratio:1.12!important;height:auto!important;min-height:0!important;border:4px double #e8c36d!important;border-radius:0!important;clip-path:polygon(10% 0,90% 0,100% 10%,100% 90%,90% 100%,10% 100%,0 90%,0 10%)!important;padding:8px 6px!important;background:radial-gradient(ellipse at bottom,#0a4b35,#001e15 75%)!important}
#appShell #roundGrid .round-card::before{display:block!important;content:''!important;position:absolute!important;left:0!important;bottom:0!important;top:auto!important;width:35%!important;height:55%!important;background:url('/nz-leaf.svg') center/contain no-repeat!important;opacity:.45!important;transform:scaleX(-1)!important;z-index:-1!important;border:0!important}
#appShell #roundGrid .round-card.just-published{background:radial-gradient(ellipse,#176043,#00251a)!important;border-color:#fff3a0!important;box-shadow:inset 0 0 13px #eac75d!important}
#appShell #roundGrid .round-card.just-published::after{display:block!important;content:'♛'!important;position:absolute!important;top:-5px!important;left:45%!important;color:#ffdf83!important;font-size:16px!important;background:none!important;border:0!important;width:auto!important;height:auto!important;transform:none!important}
#appShell .round-time{background:linear-gradient(#fff1ad,#e0a43b)!important;color:#100e06!important;clip-path:polygon(8% 0,92% 0,100% 50%,92% 100%,8% 100%,0 50%)!important;font-weight:900!important}
#appShell .round-number{width:90%!important;text-align:center!important;border:1px solid #236047!important;border-radius:15px!important;padding:5px 0!important;font-style:italic!important;font-size:clamp(28px,8vw,55px)!important}
#appShell .history-button{position:relative!important;width:90%!important;margin:0 auto!important;border:5px double #e8bf68!important;min-height:50px!important;background:linear-gradient(120deg,#07533a,#001c13 83%,#d8a13d 84%,#ffdf83)!important}
#appShell .history-button::after{content:'›'!important;position:absolute!important;right:5%!important;color:#171307!important;font-size:28px!important}
#appShell .wrap::after{display:block!important;content:''!important;position:static!important;width:109%!important;height:clamp(65px,17vw,115px)!important;margin:0 -4.5%!important;background:url('/nz-footer.jpg') center/cover no-repeat!important;transform:none!important;border:0!important;flex:none!important}
.side-menu{background:linear-gradient(#003326,#001b13)!important;color:#ffe19a!important}.menu-links a{background:#063b29!important;border-color:#b68b37!important;color:#ffe19a!important}
</style>

<style>
#appViewport{height:auto!important;min-height:100dvh!important;overflow:visible!important;display:block!important}
#appShell.app-shell{position:relative!important;container-type:inline-size;display:block!important;width:100%!important;max-width:650px!important;min-height:0!important;height:auto!important;aspect-ratio:865/1488!important;margin:0 auto!important;padding:0!important;background:#001b13 url('/reference-ui.jpg') center/100% 100% no-repeat!important;overflow:hidden!important;transform:none!important}
#appShell .top,#appShell .wrap,#appShell .hero-card,#appShell .result-stage,#appShell .result-orbit,#appShell .market,#appShell .market-box,#appShell .bottom-actions{display:contents!important;background:none!important;border:0!important;box-shadow:none!important;position:static!important;transform:none!important}
#appShell .wrap::after,#appShell .hero-card::before,#appShell .hero-card::after,#appShell .result-orbit::before,#appShell .result-orbit::after,#appShell .update-label,#appShell .brand,#appShell .market-head,#appShell .trend,#appShell .status-detail,#appShell .latest-label{display:none!important}
#appShell .menu-button,#appShell .status,#appShell .history-button{position:absolute!important;display:block!important;opacity:0!important;z-index:5!important;margin:0!important;min-height:0!important;transform:none!important}
#appShell .menu-button{left:3.4%!important;top:2.5%!important;width:9%!important;height:5%!important}
#appShell .status{left:87.5%!important;top:2.5%!important;width:9%!important;height:5%!important}
#appShell #bigResult,#appShell #liveSet,#appShell #liveValue,#appShell #updatedAt{position:absolute!important;display:flex!important;align-items:center!important;justify-content:center!important;margin:0!important;padding:0!important;transform:none!important;line-height:1!important;white-space:nowrap!important;min-height:0!important;border:0!important;box-shadow:none!important;letter-spacing:0!important}
#appShell #bigResult{left:34%!important;top:20.5%!important;width:32%!important;height:10.7%!important;font:italic 900 21cqw Georgia,serif!important;background:linear-gradient(#fffbd2 10%,#ffe28b 43%,#b97516 67%,#fff1a0 92%)!important;background-clip:text!important;-webkit-background-clip:text!important;-webkit-text-fill-color:transparent!important;filter:drop-shadow(0 2px 0 #9b651d) drop-shadow(0 3px 3px #000)!important}
#appShell #liveSet,#appShell #liveValue{top:32.15%!important;width:14%!important;height:4.2%!important;font:900 3.3cqw Arial,sans-serif!important;color:#171006!important;-webkit-text-fill-color:#171006!important;background:none!important;filter:none!important}
#appShell #liveSet{left:30%!important} #appShell #liveValue{left:71%!important}
#appShell #updatedAt{left:30.8%!important;top:40.6%!important;width:47%!important;height:4%!important;background:none!important;color:#fff!important;-webkit-text-fill-color:#fff!important;font:500 2.9cqw Arial,sans-serif!important;filter:none!important}
#appShell #updatedAt::before{content:'UPDATED : '!important;color:#fff!important;position:static!important;margin-right:.5cqw!important;background:none!important}
#appShell #roundGrid{position:absolute!important;left:4.2%!important;top:46.9%!important;width:91.6%!important;height:31.7%!important;display:grid!important;grid-template-columns:repeat(3,minmax(0,1fr))!important;grid-template-rows:repeat(2,minmax(0,1fr))!important;gap:4.5% 2.2%!important;margin:0!important;padding:0!important}
#appShell #roundGrid .round-card{position:relative!important;display:block!important;width:100%!important;height:100%!important;min-height:0!important;aspect-ratio:auto!important;background:none!important;border:0!important;box-shadow:none!important;clip-path:none!important;padding:0!important;margin:0!important;overflow:visible!important;transform:none!important}
#appShell #roundGrid .round-card::before,#appShell #roundGrid .round-card::after,#appShell .published-check{display:none!important}
#appShell #roundGrid .round-card.just-published{filter:drop-shadow(0 0 6px #ffce48)!important;outline:2px solid #ffe48b!important;outline-offset:-3px!important;border-radius:12px!important}
#appShell #roundGrid .round-card.just-published::after{display:block!important;content:'♛'!important;position:absolute!important;top:-9%!important;left:40%!important;color:#ffe18a!important;font-size:5cqw!important;z-index:4!important}
#appShell #roundGrid .round-time,#appShell #roundGrid .round-number{position:absolute!important;display:flex!important;align-items:center!important;justify-content:center!important;left:10%!important;width:80%!important;margin:0!important;padding:0!important;border:0!important;background:none!important;box-shadow:none!important;clip-path:none!important;transform:none!important;line-height:1!important;white-space:nowrap!important;filter:none!important}
#appShell #roundGrid .round-time{top:10%!important;height:23%!important;color:#100e06!important;-webkit-text-fill-color:#100e06!important;font:900 3.35cqw Arial,sans-serif!important}
#appShell #roundGrid .round-number{top:40%!important;height:43%!important;font:italic 900 8.8cqw Georgia,serif!important;color:#ffda72!important;-webkit-text-fill-color:#ffda72!important;text-shadow:0 2px 2px #000!important}
#appShell #roundGrid .round-number.waiting{color:#fff!important;-webkit-text-fill-color:#fff!important}
#appShell .history-button{left:9.5%!important;top:81.3%!important;width:81%!important;height:8%!important}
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
<div id="telegramModal" class="telegram-modal" role="dialog" aria-modal="true" aria-labelledby="telegramTitle">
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
  shell.style.maxWidth="none";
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
