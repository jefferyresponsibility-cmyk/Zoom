#!/usr/bin/env node
/**
 * Meeting Access server
 * ---------------------
 * Zero-dependency Node.js server that:
 *   • serves the meeting-access site (index.html, join.html, joining.html)
 *   • records visits and downloads in data/events/YYYY-MM-DD.jsonl
 *   • sends Telegram notifications for each visit and download
 *   • sends an automatic daily report and saves a copy to reports/
 *   • answers bot commands (/stats, /week, /export, ...)
 *
 * Run:      node server.js
 * Open:     node server.js --open
 * Reports:  node server.js report today | yesterday | week | month | all
 * Cron:     node server.js daily
 * Test:     node server.js test-telegram
 */

"use strict";

const http = require("node:http");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const EVENTS_DIR = path.join(DATA_DIR, "events");
const REPORTS_DIR = path.join(ROOT, "reports");
const CONFIG_FILE = path.join(ROOT, "telegram.config.json");
const EXAMPLE_CONFIG = path.join(ROOT, "telegram.config.example.json");
const LEGACY_STATE_FILE = path.join(DATA_DIR, "analytics.json");
const OFFSET_FILE = path.join(DATA_DIR, "telegram-offset.json");
const REPORT_STATE_FILE = path.join(DATA_DIR, "report-state.json");
const REPORT_LOCK_FILE = path.join(DATA_DIR, "report.lock");
const REPORT_LOCK_STALE_MS = 10 * 60 * 1000;
const OUTBOX_FILE = path.join(DATA_DIR, "telegram-outbox.json");

for (const dir of [DATA_DIR, EVENTS_DIR, REPORTS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                      */
/* ------------------------------------------------------------------ */

const IS_WINDOWS = process.platform === "win32";
const SERVER_STARTED_AT = Date.now();
const DRY_RUN =
  /^(1|true|yes|on)$/i.test(String(process.env.DRY_RUN || "")) ||
  process.argv.includes("--dry-run");

// cPanel (Passenger) and some other process managers pass a Unix socket path
// or a Windows named pipe in PORT instead of a TCP port number.
const PORT_ENV = String(process.env.PORT || "").trim();
const PORT_IS_SOCKET = PORT_ENV !== "" && /[\\/]/.test(PORT_ENV);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(n) {
  return String(n).padStart(2, "0");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJson(file, fallback) {
  try {
    // Strip a UTF-8 BOM: editors and cPanel's file manager can add one, which
    // makes JSON.parse fail and silently disables Telegram.
    const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(text);
  } catch (err) {
    return fallback;
  }
}

function toBool(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  return !/^(0|false|no|off)$/i.test(String(value).trim());
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cleanText(value, maxLength) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength || 240);
}

function stripHtml(text) {
  return String(text)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function plural(count, singular, pluralForm) {
  return count === 1 ? singular : pluralForm || `${singular}s`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}m ${pad2(total % 60)}s`;
}

/* ------------------------------------------------------------------ */
/* Configuration                                                      */
/* ------------------------------------------------------------------ */

let rawConfig = {};

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE) && fs.existsSync(EXAMPLE_CONFIG)) {
    try {
      fs.copyFileSync(EXAMPLE_CONFIG, CONFIG_FILE);
      console.log("[config] Created telegram.config.json from the example — add your bot token.");
    } catch (err) {
      console.warn(`[config] Could not create telegram.config.json: ${err.message}`);
    }
  }

  rawConfig = readJson(CONFIG_FILE, {}) || {};
  const env = process.env;
  const pick = (envName, jsonValue, fallback) => {
    if (env[envName] !== undefined && env[envName] !== "") return env[envName];
    return jsonValue !== undefined && jsonValue !== null ? jsonValue : fallback;
  };

  const instant = rawConfig.instant || {};
  const config = {
    botToken: String(pick("TELEGRAM_BOT_TOKEN", rawConfig.botToken, "")).trim(),
    chatId: String(pick("TELEGRAM_CHAT_ID", rawConfig.chatId, "")).trim(),
    siteName: String(pick("SITE_NAME", rawConfig.siteName, "Meeting Access")).trim() || "Meeting Access",
    timezone: String(pick("TIMEZONE", rawConfig.timezone, "")).trim(),
    reportTime: String(pick("REPORT_TIME", rawConfig.reportTime, "21:00")).trim(),
    trackVisits: toBool(pick("TRACK_VISITS", rawConfig.trackVisits, true), true),
    geoLookup: toBool(pick("GEO_LOOKUP", rawConfig.geoLookup, true), true),
    geoLocalFallback: toBool(pick("GEO_LOCAL_FALLBACK", rawConfig.geoLocalFallback, true), true),
    notifyVisits: toBool(pick("NOTIFY_VISITS", instant.visits, true), true),
    notifyDownloads: toBool(pick("NOTIFY_DOWNLOADS", instant.downloads, true), true),
    dailyReport: toBool(pick("DAILY_REPORT", rawConfig.dailyReport, true), true),
    dailyReportEmpty: toBool(pick("DAILY_REPORT_EMPTY", rawConfig.dailyReportEmpty, true), true),
    startupMessage: toBool(pick("STARTUP_MESSAGE", rawConfig.startupMessage, false), false),
    botEnabled: toBool(pick("BOT_ENABLED", rawConfig.botEnabled, true), true),
    retentionDays: Math.max(0, Number.parseInt(pick("EVENT_RETENTION_DAYS", rawConfig.retentionDays, 0), 10) || 0),
    trustProxy: toBool(pick("TRUST_PROXY", rawConfig.trustProxy, false), false),
    publicUrl: String(pick("PUBLIC_URL", rawConfig.publicUrl, "")).replace(/\/+$/, ""),
    host: String(pick("HOST", rawConfig.host, "")).trim(),
    port: Math.min(65535, Math.max(1, Number.parseInt(pick("PORT", rawConfig.port, 3000), 10) || 3000)),
  };

  if (!config.timezone) {
    config.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: config.timezone });
  } catch (err) {
    console.warn(`[config] Unknown timezone "${config.timezone}" — falling back to UTC.`);
    config.timezone = "UTC";
  }

  const timeMatch = config.reportTime.match(/^(\d{1,2}):(\d{2})$/);
  if (timeMatch) {
    const hour = Math.min(23, Math.max(0, Number(timeMatch[1])));
    const minute = Math.min(59, Math.max(0, Number(timeMatch[2])));
    config.reportTime = `${pad2(hour)}:${pad2(minute)}`;
  } else {
    config.reportTime = "21:00";
  }

  if (!/^https?:\/\//i.test(config.publicUrl)) config.publicUrl = "";

  config.chatIds = config.chatId
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  return config;
}

let cfg = loadConfig();

function saveConfig() {
  const out = {
    ...rawConfig,
    botToken: cfg.botToken,
    chatId: cfg.chatId,
    siteName: cfg.siteName,
    timezone: cfg.timezone,
    reportTime: cfg.reportTime,
    trackVisits: cfg.trackVisits,
    geoLookup: cfg.geoLookup,
    geoLocalFallback: cfg.geoLocalFallback,
    instant: { visits: cfg.notifyVisits, downloads: cfg.notifyDownloads },
    dailyReport: cfg.dailyReport,
    dailyReportEmpty: cfg.dailyReportEmpty,
    startupMessage: cfg.startupMessage,
    botEnabled: cfg.botEnabled,
    retentionDays: cfg.retentionDays,
    trustProxy: cfg.trustProxy,
    publicUrl: cfg.publicUrl,
    host: cfg.host,
    port: cfg.port,
  };
  try {
    fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(out, null, 2)}\n`, "utf8");
    rawConfig = out;
  } catch (err) {
    console.warn(`[config] Could not save telegram.config.json: ${err.message}`);
  }
}

function isChatAllowed(chatId) {
  return cfg.chatIds.includes(String(chatId));
}

/* ------------------------------------------------------------------ */
/* Time zone aware dates                                              */
/* ------------------------------------------------------------------ */

function tzParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: cfg.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type) => parts.find((part) => part.type === type)?.value || "00";
  let hour = get("hour");
  if (hour === "24") hour = "00";

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour,
    minute: get("minute"),
    second: get("second"),
    dateKey: `${get("year")}-${get("month")}-${get("day")}`,
    hhmm: `${hour}:${get("minute")}`,
  };
}

function dayKey(date = new Date()) {
  return tzParts(date).dateKey;
}

function hhmm(date = new Date()) {
  return tzParts(date).hhmm;
}

function formatDateTime(date) {
  const parts = tzParts(date);
  return `${pad2(parts.day)} ${MONTHS[Number(parts.month) - 1]} ${parts.year}, ${parts.hour}:${parts.minute}`;
}

function formatDateLong(date) {
  const parts = tzParts(date);
  const weekday = new Intl.DateTimeFormat("en-GB", {
    timeZone: cfg.timezone,
    weekday: "short",
  }).format(date);
  return `${weekday}, ${pad2(parts.day)} ${MONTHS[Number(parts.month) - 1]} ${parts.year}`;
}

function dateFromKey(key) {
  return new Date(`${key}T12:00:00Z`);
}

function formatKeyLong(key) {
  const date = dateFromKey(key);
  if (Number.isNaN(date.getTime())) return key;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(date);
}

function addDaysToKey(key, days) {
  const date = dateFromKey(key);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* User agent + request metadata                                      */
/* ------------------------------------------------------------------ */

function parseUserAgent(ua) {
  const text = String(ua || "");
  let browser = "Unknown";
  let version = "";

  const checks = [
    ["Edge", /Edg(?:e|A|iOS)?\/([\d.]+)/],
    ["Opera", /(?:OPR|Opera)\/([\d.]+)/],
    ["Samsung Internet", /SamsungBrowser\/([\d.]+)/],
    ["Firefox", /Firefox\/([\d.]+)/],
    ["Chrome", /(?:Chrome|CriOS)\/([\d.]+)/],
    ["Safari", /Version\/([\d.]+)[^)]*Safari/],
    ["curl", /curl\/([\d.]+)/],
  ];

  for (const [name, pattern] of checks) {
    const match = text.match(pattern);
    if (match) {
      browser = name;
      version = match[1].split(".")[0];
      break;
    }
  }

  if (browser === "Unknown" && /Safari\//.test(text)) browser = "Safari";
  if (browser === "Unknown" && /python-requests/i.test(text)) browser = "Python";
  if (browser === "Unknown" && /bot|crawler|spider|preview/i.test(text)) browser = "Bot";

  let os = "Unknown";
  if (/Windows NT 10/.test(text)) os = "Windows";
  else if (/Windows/.test(text)) os = "Windows";
  else if (/Android/.test(text)) os = "Android";
  else if (/iPhone|iPad|iPod/.test(text)) os = "iOS";
  else if (/Mac OS X|Macintosh/.test(text)) os = "macOS";
  else if (/CrOS/.test(text)) os = "ChromeOS";
  else if (/Linux/.test(text)) os = "Linux";

  let device = "Desktop";
  if (/iPad|Tablet/i.test(text)) device = "Tablet";
  else if (/Mobi|iPhone|iPod|Android.*Mobile/i.test(text)) device = "Mobile";
  else if (/Android/.test(text)) device = "Tablet";

  return { browser: version ? `${browser} ${version}` : browser, os, device };
}

function normalizeIp(value) {
  let ip = String(value || "").trim();
  if (!ip) return "";
  if (ip.includes("%")) ip = ip.split("%")[0];
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip.startsWith("[") && ip.includes("]")) ip = ip.slice(1, ip.indexOf("]"));
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.split(":")[0];
  if (!/^[0-9a-fA-F:.]+$/.test(ip)) return "";
  return ip;
}

function clientIp(req) {
  if (cfg.trustProxy) {
    const candidates = [
      req.headers["cf-connecting-ip"],
      req.headers["true-client-ip"],
      req.headers["x-real-ip"],
      req.headers["x-client-ip"],
      String(req.headers["x-forwarded-for"] || "").split(",")[0],
    ];
    for (const candidate of candidates) {
      const ip = normalizeIp(candidate);
      if (ip) return ip;
    }
  }
  return normalizeIp(req.socket?.remoteAddress || "") || "";
}

function clientCountry(req) {
  if (!cfg.trustProxy) return "";
  return cleanText(req.headers["cf-ipcountry"] || req.headers["x-vercel-ip-country"] || "", 8).toUpperCase();
}

function isPrivateIp(ip) {
  const value = String(ip || "").toLowerCase();
  if (!value) return true;
  if (value === "::1" || value === "::" || value === "0.0.0.0") return true;
  if (/^127\./.test(value)) return true;
  if (/^10\./.test(value)) return true;
  if (/^192\.168\./.test(value)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(value)) return true;
  if (/^169\.254\./.test(value)) return true;
  if (/^(fc|fd|fe80)/.test(value)) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* IP location + ISP (optional, cached)                               */
/* ------------------------------------------------------------------ */

const GEO_CACHE_TTL = 24 * 60 * 60 * 1000;
const GEO_FAILURE_TTL = 10 * 60 * 1000;
const geoCache = new Map();
const geoPending = new Map();
let lastGeoLog = 0;

function cacheGeo(address, value, ttl) {
  geoCache.set(address, { value, expires: Date.now() + ttl });
  if (geoCache.size <= 1000) return;
  for (const [key, entry] of geoCache) {
    if (geoCache.size <= 1000) break;
    if (entry.expires <= Date.now()) geoCache.delete(key);
  }
  while (geoCache.size > 1000) {
    geoCache.delete(geoCache.keys().next().value);
  }
}

const LOCAL_GEO_TTL = 6 * 60 * 60 * 1000;
let localGeo = { value: null, expires: 0 };
let localGeoPending = null;
let lastLocalGeoLog = 0;

function normalizeGeoData(data) {
  const connection = data.connection || {};
  const asn = Number(connection.asn);
  return {
    country: cleanText(data.country, 80),
    countryCode: cleanText(data.country_code, 8).toUpperCase(),
    region: cleanText(data.region, 80),
    city: cleanText(data.city, 80),
    isp: cleanText(connection.isp, 100),
    org: cleanText(connection.org, 100),
    asn: Number.isFinite(asn) && asn > 0 ? `AS${asn}` : "",
  };
}

async function fetchGeo(query) {
  const response = await fetch(
    `https://ipwho.is/${query}?fields=success,country,country_code,region,city,connection`,
    { signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" } }
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  if (!data || data.success !== true) {
    throw new Error(cleanText(data && data.message, 120) || "lookup failed");
  }
  return normalizeGeoData(data);
}

async function fetchGeoFallback(ip) {
  const response = await fetch(
    `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,countryCode,regionName,city,isp,org,as`,
    { signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" } }
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  if (!data || data.status !== "success") throw new Error("lookup failed");
  return {
    country: cleanText(data.country, 80),
    countryCode: cleanText(data.countryCode, 8).toUpperCase(),
    region: cleanText(data.regionName, 80),
    city: cleanText(data.city, 80),
    isp: cleanText(data.isp, 100),
    org: cleanText(data.org, 100),
    asn: data.as ? `AS${data.as}` : "",
  };
}

async function lookupIp(ip) {
  const address = normalizeIp(ip);
  if (!cfg.geoLookup || !address || isPrivateIp(address) || net.isIP(address) === 0) {
    return null;
  }

  const cached = geoCache.get(address);
  if (cached && cached.expires > Date.now()) return cached.value;
  if (geoPending.has(address)) return geoPending.get(address);

  const pending = (async () => {
    try {
      let value = null;
      try {
        value = await fetchGeo(encodeURIComponent(address));
      } catch (err) {
        value = await fetchGeoFallback(address);
      }
      cacheGeo(address, value, GEO_CACHE_TTL);
      return value;
    } catch (err) {
      cacheGeo(address, null, GEO_FAILURE_TTL);
      if (Date.now() - lastGeoLog > 60000) {
        lastGeoLog = Date.now();
        console.error(`[geo] lookup failed for ${address}: ${err.message}`);
      }
      return null;
    } finally {
      geoPending.delete(address);
    }
  })();

  geoPending.set(address, pending);
  return pending;
}

async function lookupLocalNetwork() {
  if (!cfg.geoLookup || !cfg.geoLocalFallback) return null;
  if (localGeo.value && localGeo.expires > Date.now()) return localGeo.value;
  if (localGeoPending) return localGeoPending;

  localGeoPending = (async () => {
    try {
      const value = await fetchGeo("");
      localGeo = { value, expires: Date.now() + LOCAL_GEO_TTL };
      return value;
    } catch (err) {
      localGeo = { value: null, expires: Date.now() + GEO_FAILURE_TTL };
      if (Date.now() - lastLocalGeoLog > 60000) {
        lastLocalGeoLog = Date.now();
        console.error(`[geo] local network lookup failed: ${err.message}`);
      }
      return null;
    } finally {
      localGeoPending = null;
    }
  })();

  return localGeoPending;
}

function locationText(event) {
  const parts = [];
  if (event.city) parts.push(event.city);
  if (event.region && event.region !== event.city) parts.push(event.region);
  if (event.country) parts.push(event.country);
  if (parts.length) return parts.join(", ");
  return event.local ? "Local network" : "";
}

function ispText(event) {
  const name = event.isp || event.org;
  if (!name) return "";
  return event.asn ? `${name} (${event.asn})` : name;
}

function referrerHost(referrer) {
  if (!referrer) return "";
  try {
    return new URL(referrer).hostname.replace(/^www\./, "").slice(0, 120);
  } catch (err) {
    return "";
  }
}

function normalizePage(value) {
  let page = cleanText(value, 120).split(/[?#]/)[0];
  if (!page) return "/";
  if (!page.startsWith("/")) page = `/${page}`;
  return page;
}

/* ------------------------------------------------------------------ */
/* Event storage                                                      */
/* ------------------------------------------------------------------ */

let writeChain = Promise.resolve();

function appendEvent(event) {
  const file = path.join(EVENTS_DIR, `${dayKey(new Date(event.ts))}.jsonl`);
  const line = JSON.stringify(event) + "\n";
  writeChain = writeChain
    .then(() => fsp.appendFile(file, line, "utf8"))
    .catch((err) => console.error(`[storage] could not write event: ${err.message}`));
  return writeChain;
}

async function readDay(key) {
  const file = path.join(EVENTS_DIR, `${key}.jsonl`);
  let text;
  try {
    text = await fsp.readFile(file, "utf8");
  } catch (err) {
    return [];
  }
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (
        parsed &&
        (parsed.type === "visit" || parsed.type === "download") &&
        !Number.isNaN(new Date(parsed.ts).getTime())
      ) {
        events.push(parsed);
      }
    } catch (err) {
      // Skip a partial/corrupt line; the rest of the file is still usable.
    }
  }
  return events;
}

async function listEventDays() {
  try {
    const files = await fsp.readdir(EVENTS_DIR);
    return files
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .map((name) => name.slice(0, 10))
      .sort();
  } catch (err) {
    return [];
  }
}

const RANGES = {
  today: { title: "Daily report", days: 1 },
  yesterday: { title: "Daily report", days: 1, offset: 1 },
  week: { title: "Weekly report", days: 7 },
  month: { title: "Monthly report", days: 30 },
  all: { title: "All-time report", days: null },
};

function resolveRange(rangeName) {
  const name = RANGES[rangeName] ? rangeName : "today";
  return { name, ...RANGES[name] };
}

async function eventsForRange(rangeName) {
  const range = resolveRange(rangeName);

  if (range.days === null) {
    const days = await listEventDays();
    const batches = await Promise.all(days.map(readDay));
    return { range, events: batches.flat(), days };
  }

  const today = dayKey(new Date());
  const end = addDaysToKey(today, -(range.offset || 0));
  const keys = [];
  for (let i = range.days - 1; i >= 0; i -= 1) {
    keys.push(addDaysToKey(end, -i));
  }
  const batches = await Promise.all(keys.map(readDay));
  return { range, events: batches.flat(), days: keys };
}

function rangeLabel(rangeName, days) {
  if (rangeName === "all") {
    if (!days || !days.length) return "All time";
    return `All time · since ${formatKeyLong(days[0])}`;
  }

  const today = dayKey(new Date());
  const range = resolveRange(rangeName);
  const end = addDaysToKey(today, -(range.offset || 0));
  const start = addDaysToKey(end, -(range.days - 1));

  if (start === end) return formatKeyLong(end);

  const startDate = dateFromKey(start);
  const endDate = dateFromKey(end);
  const sameYear = startDate.getUTCFullYear() === endDate.getUTCFullYear();
  const left = `${pad2(startDate.getUTCDate())} ${MONTHS[startDate.getUTCMonth()]}${sameYear ? "" : ` ${startDate.getUTCFullYear()}`}`;
  const right = `${pad2(endDate.getUTCDate())} ${MONTHS[endDate.getUTCMonth()]} ${endDate.getUTCFullYear()}`;
  return `${left} – ${right}`;
}

/* ------------------------------------------------------------------ */
/* Report computation                                                 */
/* ------------------------------------------------------------------ */

function visitorKey(event) {
  return event.visitorId || event.sessionId || `${event.ip || "?"}|${event.ua || "?"}`;
}

function countBy(items, selector) {
  const map = new Map();
  for (const item of items) {
    const key = selector(item);
    if (!key) continue;
    map.set(key, (map.get(key) || 0) + 1);
  }
  return map;
}

function topEntries(map, limit) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limit || 3);
}

function computeStats(events) {
  const visits = events.filter((event) => event.type === "visit");
  const downloads = events.filter((event) => event.type === "download");
  const uniqueVisitors = new Set(visits.map(visitorKey)).size;
  const uniqueDownloaders = new Set(downloads.map(visitorKey)).size;

  const delays = downloads
    .map((event) => Number(event.secondsOnPage))
    .filter((value) => Number.isFinite(value) && value >= 0 && value <= 900);
  const avgDelay = delays.length ? delays.reduce((sum, value) => sum + value, 0) / delays.length : null;

  const conversion = visits.length ? (downloads.length / visits.length) * 100 : null;

  return {
    total: events.length,
    visits: visits.length,
    downloads: downloads.length,
    uniqueVisitors,
    uniqueDownloaders,
    conversion,
    avgDelay,
    pages: topEntries(countBy(visits, (event) => event.page), 5),
    labels: topEntries(countBy(downloads, (event) => event.label || event.fileName || "Download"), 5),
    locations: topEntries(
      countBy(visits, (event) => {
        if (event.local && !event.region && !event.country && !event.city) return "";
        return locationText(event);
      }),
      4
    ),
    isps: topEntries(countBy(visits, (event) => cleanText(event.isp || event.org, 100)), 3),
    browsers: topEntries(countBy(events, (event) => event.browser), 3),
    devices: topEntries(countBy(events, (event) => event.device), 3),
    hours: topEntries(countBy(events, (event) => `${pad2(Number(tzParts(new Date(event.ts)).hour))}:00`), 1),
    lastEvent: events.length ? events[events.length - 1] : null,
  };
}

function listLine(entries, emptyLabel) {
  if (!entries.length) return emptyLabel;
  return entries.map(([name, count]) => `${name} ${count}`).join(" · ");
}

function eventDetailLines(event) {
  const icon = event.type === "download" ? "📥" : "👀";
  const action =
    event.type === "download"
      ? `${icon} ${event.label || event.fileName || "Download"} — ${event.page}`
      : `${icon} ${event.page}`;

  const people = [
    event.ip || "no IP",
    locationText(event),
    event.isp || event.org,
    [event.browser, event.os, event.device].filter(Boolean).join(" · "),
  ].filter(Boolean);

  return [`• ${formatDateTime(new Date(event.ts))} ${escapeHtml(action)}`, `   ${escapeHtml(people.join(" · "))}`];
}

function buildReport(rangeName, events, days) {
  const range = resolveRange(rangeName);
  const stats = computeStats(events);
  const label = rangeLabel(range.name, days || []);
  const lines = [];

  lines.push(`📊 <b>${escapeHtml(cfg.siteName)} — ${range.title}</b>`);
  lines.push(`🗓 <b>${escapeHtml(label)}</b>`);
  lines.push("────────────────────");

  if (!events.length) {
    lines.push("No visits or downloads were recorded in this period.");
    return {
      html: lines.join("\n"),
      plain: stripHtml(lines.join("\n")),
      stats,
      label,
      title: range.title,
    };
  }

  lines.push(`👀 Visits: <b>${stats.visits}</b>  ·  Unique visitors: <b>${stats.uniqueVisitors}</b>`);
  lines.push(`📥 Downloads: <b>${stats.downloads}</b>  ·  Unique downloaders: <b>${stats.uniqueDownloaders}</b>`);
  lines.push(`📈 Download rate: <b>${stats.conversion === null ? "—" : stats.conversion.toFixed(1) + "%"}</b>`);
  if (stats.avgDelay !== null) {
    lines.push(`⏱ Avg. time to download: <b>${formatDuration(stats.avgDelay)}</b>`);
  }

  lines.push("────────────────────");
  if (stats.pages.length) lines.push(`📄 Pages: ${escapeHtml(listLine(stats.pages, "—"))}`);
  if (stats.labels.length) lines.push(`🔘 Download buttons: ${escapeHtml(listLine(stats.labels, "—"))}`);
  lines.push(`📍 Locations: ${escapeHtml(listLine(stats.locations, "—"))}`);
  lines.push(`📡 ISPs: ${escapeHtml(listLine(stats.isps, "—"))}`);
  lines.push(`💻 Browsers: ${escapeHtml(listLine(stats.browsers, "—"))}`);
  lines.push(`📱 Devices: ${escapeHtml(listLine(stats.devices, "—"))}`);
  if (stats.hours.length) {
    lines.push(
      `🕘 Busiest hour: ${escapeHtml(stats.hours[0][0])} (${stats.hours[0][1]} ${plural(stats.hours[0][1], "event")})`
    );
  }

  if (range.name === "today" || range.name === "yesterday") {
    const recent = events.slice(-8).reverse();
    if (recent.length) {
      lines.push("────────────────────");
      lines.push("🕘 <b>Latest activity</b>");
      for (const event of recent) lines.push(...eventDetailLines(event));
    }
  }

  const html = lines.join("\n");
  return { html, plain: stripHtml(html), stats, label, title: range.title };
}

async function saveReportFile(report, suffix) {
  const stamp = dayKey(new Date());
  const name = `${stamp}-${suffix || "report"}.txt`;
  const target = path.join(REPORTS_DIR, name);
  const header = `${report.title} — ${report.label}\nGenerated ${formatDateTime(new Date())}\n\n`;
  try {
    await fsp.writeFile(target, header + report.plain + "\n", "utf8");
    return name;
  } catch (err) {
    console.error(`[reports] could not save report: ${err.message}`);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Telegram                                                           */
/* ------------------------------------------------------------------ */

function telegramConfigured() {
  return Boolean(cfg.botToken && cfg.chatIds.length);
}

function telegramApi(method) {
  return `https://api.telegram.org/bot${cfg.botToken}/${method}`;
}

async function telegramCall(method, payload, timeoutMs = 25000) {
  if (DRY_RUN) {
    console.log(`[telegram:dry-run] ${method} ${JSON.stringify(payload).slice(0, 300)}`);
    return { ok: true, result: {} };
  }

  const response = await fetch(telegramApi(method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  let data = null;
  try {
    data = await response.json();
  } catch (err) {
    // Telegram occasionally returns non-JSON on gateway errors.
  }

  if (!response.ok || !data || data.ok !== true) {
    const description = data && data.description ? data.description : `HTTP ${response.status}`;
    const error = new Error(description);
    error.status = response.status;
    error.telegram = data;
    throw error;
  }
  return data.result;
}

async function sendMessage(chatId, html) {
  const text = String(html).length > 4000 ? `${String(html).slice(0, 3990)}…` : String(html);
  return telegramCall("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

async function sendDocument(chatId, filename, content, caption) {
  if (DRY_RUN) {
    console.log(`[telegram:dry-run] sendDocument ${filename} ${String(content).length} bytes`);
    return { ok: true, result: {} };
  }

  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (caption) form.set("caption", caption.slice(0, 1000));
  form.set("document", new Blob([content], { type: "text/csv;charset=utf-8" }), filename);

  const response = await fetch(telegramApi("sendDocument"), {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(45000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok !== true) {
    throw new Error((data && data.description) || `HTTP ${response.status}`);
  }
  return data.result;
}

let lastTelegramErrorLog = 0;

function logTelegramError(context, err) {
  const now = Date.now();
  if (now - lastTelegramErrorLog < 15000) return;
  lastTelegramErrorLog = now;
  console.error(`[telegram] ${context} failed: ${err.message}`);
}

/* --------------------------- retry outbox --------------------------- */

let outbox = [];
(() => {
  const loaded = readJson(OUTBOX_FILE, []);
  if (Array.isArray(loaded)) {
    outbox = loaded.filter((item) => item && item.chatId && item.text);
  }
})();

function saveOutbox() {
  try {
    fs.writeFileSync(OUTBOX_FILE, JSON.stringify(outbox.slice(-100)), "utf8");
  } catch (err) {
    console.warn(`[telegram] could not save retry queue: ${err.message}`);
  }
}

function enqueueOutbox(chatId, text) {
  outbox.push({
    chatId: String(chatId),
    text: String(text).slice(0, 4000),
    at: Date.now(),
    attempts: 0,
  });
  if (outbox.length > 100) outbox.splice(0, outbox.length - 100);
  saveOutbox();
  console.warn(`[telegram] delivery failed — queued for retry (${outbox.length} pending)`);
}

let flushingOutbox = false;

async function flushOutbox() {
  if (flushingOutbox || !telegramConfigured() || !outbox.length) return;
  flushingOutbox = true;

  try {
    let changed = false;
    for (const item of [...outbox]) {
      if (Date.now() - item.at < 45000) continue;

      try {
        await sendMessage(item.chatId, item.text);
        outbox = outbox.filter((pending) => pending !== item);
        changed = true;
        console.log("[telegram] queued message delivered");
      } catch (err) {
        item.attempts = (item.attempts || 0) + 1;
        item.at = Date.now();
        changed = true;
        if (item.attempts >= 20) {
          outbox = outbox.filter((pending) => pending !== item);
          console.warn("[telegram] dropping a message after 20 failed attempts");
        }
      }
    }

    if (changed) saveOutbox();
  } finally {
    flushingOutbox = false;
  }
}

/* --------------------------- notifications -------------------------- */

let notificationChain = Promise.resolve();

function queueNotification(html) {
  if (!telegramConfigured()) return notificationChain;

  notificationChain = notificationChain
    .then(async () => {
      for (const chatId of cfg.chatIds) {
        try {
          await sendMessage(chatId, html);
        } catch (err) {
          logTelegramError("notification", err);
          enqueueOutbox(chatId, html);
        }
        await sleep(120);
      }
      await sleep(180);
    })
    .catch((err) => logTelegramError("notification queue", err));

  return notificationChain;
}

function eventFooter() {
  if (!cfg.publicUrl) return "";
  return `\n🔗 <a href="${escapeHtml(cfg.publicUrl)}">Open site</a>`;
}

const lastVisitAlert = new Map();
const VISIT_ALERT_WINDOW = 90000;

// The landing page always alerts. The automatic index → join → joining chain
// alerts only once, so one visitor does not produce three messages.
function shouldAlertVisit(event) {
  const key = event.visitorId || event.sessionId || event.ip || "anonymous";
  const now = Date.now();
  const isLandingPage = event.page === "/" || event.page === "/index.html";

  if (isLandingPage) {
    lastVisitAlert.set(key, now);
    return true;
  }

  const last = lastVisitAlert.get(key) || 0;
  if (now - last < VISIT_ALERT_WINDOW) return false;

  lastVisitAlert.set(key, now);
  if (lastVisitAlert.size > 2000) {
    for (const [visitor, at] of lastVisitAlert) {
      if (now - at > 6 * 60 * 60 * 1000) lastVisitAlert.delete(visitor);
    }
    while (lastVisitAlert.size > 2000) {
      lastVisitAlert.delete(lastVisitAlert.keys().next().value);
    }
  }
  return true;
}

function notifyVisit(event) {
  if (!cfg.notifyVisits || !telegramConfigured()) return;

  const html = [
    "👀 <b>New visit</b>",
    `🕒 ${formatDateTime(new Date(event.ts))}`,
    `📍 Location: ${escapeHtml(locationText(event) || "Unavailable")}`,
    ispText(event) ? `📡 ISP: ${escapeHtml(ispText(event))}` : "",
    event.ip ? `🌐 IP: ${escapeHtml(event.ip)}${event.local ? " (local)" : ""}` : "",
    `💻 ${escapeHtml([event.browser, event.os, event.device].filter(Boolean).join(" · "))}`,
    event.referrerHost ? `↗️ From ${escapeHtml(event.referrerHost)}` : "",
    `📄 ${escapeHtml(event.page || "/")}`,
  ]
    .filter(Boolean)
    .join("\n") + eventFooter();

  queueNotification(html);
}

function notifyDownload(event) {
  if (!cfg.notifyDownloads || !telegramConfigured()) return;

  const label = event.label || event.fileName || "Download";
  const html = [
    "📥 <b>Download clicked</b>",
    `📄 ${escapeHtml(label)}`,
    `🕒 ${formatDateTime(new Date(event.ts))}`,
    `📍 Location: ${escapeHtml(locationText(event) || "Unavailable")}`,
    ispText(event) ? `📡 ISP: ${escapeHtml(ispText(event))}` : "",
    event.ip ? `🌐 IP: ${escapeHtml(event.ip)}${event.local ? " (local)" : ""}` : "",
    `💻 ${escapeHtml([event.browser, event.os, event.device].filter(Boolean).join(" · "))}`,
    `📄 ${escapeHtml(event.page || "/")}`,
    event.secondsOnPage != null
      ? `⏱ ${formatDuration(Number(event.secondsOnPage))} after opening · ${event.source === "button" ? "button" : "automatic"}`
      : "",
  ]
    .filter(Boolean)
    .join("\n") + eventFooter();

  queueNotification(html);
}

/* ------------------------------------------------------------------ */
/* Bot commands                                                       */
/* ------------------------------------------------------------------ */

const HELP_TEXT = [
  "🤖 <b>Meeting Access bot</b>",
  "",
  "<b>Reports</b>",
  "/stats — today's report",
  "/yesterday — yesterday's report",
  "/week — last 7 days",
  "/month — last 30 days",
  "/all — all time",
  "",
  "<b>Activity</b>",
  "/last — latest visits and downloads",
  "/export — CSV of the last 30 days",
  "/export week — CSV for today, week, month or all",
  "",
  "/id — show this chat's ID",
  "/help — this message",
].join("\n");

async function readOffset() {
  try {
    const parsed = JSON.parse(await fsp.readFile(OFFSET_FILE, "utf8"));
    return Number.isFinite(parsed.offset) ? parsed.offset : 0;
  } catch (err) {
    return 0;
  }
}

async function writeOffset(offset) {
  try {
    await fsp.writeFile(OFFSET_FILE, JSON.stringify({ offset }), "utf8");
  } catch (err) {
    // Not fatal — the next poll will simply re-fetch some updates.
  }
}

function csvEscape(value) {
  const text = String(value == null ? "" : value);
  return `"${text.replace(/"/g, '""')}"`;
}

async function buildCsv(rangeName) {
  const { events } = await eventsForRange(rangeName);
  const header = [
    "received_at",
    "event",
    "ip",
    "country",
    "country_code",
    "region",
    "city",
    "isp",
    "org",
    "asn",
    "device",
    "browser",
    "os",
    "page",
    "referrer",
    "source",
    "seconds_on_page",
    "label",
    "visitor_id",
  ];
  const rows = [header.map(csvEscape).join(",")];

  for (const event of events) {
    rows.push(
      [
        new Date(event.ts).toISOString(),
        event.type,
        event.ip || "",
        event.country || "",
        event.countryCode || "",
        event.region || "",
        event.city || "",
        event.isp || "",
        event.org || "",
        event.asn || "",
        event.device || "",
        event.browser || "",
        event.os || "",
        event.page || "",
        event.referrerHost || "",
        event.source || "",
        event.secondsOnPage == null ? "" : event.secondsOnPage,
        event.label || event.fileName || "",
        event.visitorId || "",
      ]
        .map(csvEscape)
        .join(",")
    );
  }

  return rows.join("\r\n");
}

async function sendReport(chatId, rangeName) {
  const { range, events, days } = await eventsForRange(rangeName);
  const report = buildReport(range.name, events, days);
  await sendMessage(chatId, report.html);
  await saveReportFile(report, range.name);
}

async function lastActivityText(limit) {
  const { events } = await eventsForRange("all");
  if (!events.length) return "No activity has been recorded yet.";

  const recent = events.slice(-Math.max(1, Math.min(limit || 8, 20))).reverse();
  const rows = recent.map((event) => {
    const icon = event.type === "download" ? "📥" : "👀";
    const details = [
      [event.browser, event.os].filter(Boolean).join(" · "),
      locationText(event),
      ispText(event),
    ]
      .filter(Boolean)
      .join(" · ");
    const what = event.type === "download" ? event.label || event.fileName || "Download" : event.page;
    return `${icon} ${formatDateTime(new Date(event.ts))} — ${escapeHtml(what)}${details ? ` · ${escapeHtml(details)}` : ""}`;
  });

  return ["🕘 <b>Latest activity</b>", ...rows].join("\n");
}

function argumentsText(text) {
  const match = String(text).match(/^\S+\s+(.*)$/s);
  return match ? match[1].trim() : "";
}

async function handleCommand(message) {
  const chatId = message.chat && message.chat.id;
  if (!chatId) return;

  const raw = cleanText(message.text || "", 200);
  if (!raw) return;

  const first = raw.split(/\s+/)[0];
  const command = first.replace(/^\//, "").replace(/@\w+$/, "").toLowerCase();
  const isPrivate = message.chat.type === "private";

  // /id is always available so setup is easy.
  if (command === "id") {
    await sendMessage(
      chatId,
      `🆔 Your chat ID: <code>${escapeHtml(chatId)}</code>\n\nAdd it to <code>chatId</code> in <code>telegram.config.json</code>, then restart the server.`
    );
    return;
  }

  if (!cfg.chatIds.length) {
    if (!isPrivate) {
      await sendMessage(chatId, "Send me a private message (DM) to connect this bot.");
      return;
    }
    cfg.chatId = String(chatId);
    cfg.chatIds = [String(chatId)];
    saveConfig();
    await sendMessage(
      chatId,
      `✅ Connected.\nReports for <b>${escapeHtml(cfg.siteName)}</b> will arrive here.\n\nTry /stats or /week.`
    );
    console.log(`[telegram] Connected to chat ${chatId} — saved to telegram.config.json`);
    return;
  }

  if (!isChatAllowed(chatId)) {
    await sendMessage(
      chatId,
      [
        "🔒 <b>This bot is private.</b>",
        `Your chat ID is <code>${escapeHtml(chatId)}</code>.`,
        "Ask the owner to add it to <code>chatId</code> in <code>telegram.config.json</code>.",
      ].join("\n")
    );
    return;
  }

  switch (command) {
    case "stats":
    case "today":
    case "report":
      await sendReport(chatId, "today");
      return;
    case "yesterday":
      await sendReport(chatId, "yesterday");
      return;
    case "week":
      await sendReport(chatId, "week");
      return;
    case "month":
      await sendReport(chatId, "month");
      return;
    case "all":
      await sendReport(chatId, "all");
      return;
    case "last":
    case "activity":
    case "visitors":
      await sendMessage(chatId, await lastActivityText(8));
      return;
    case "export":
    case "csv": {
      const arg = cleanText(argumentsText(raw), 20).toLowerCase();
      const range = /^(today|yesterday|week|month|all)$/.test(arg) ? arg : "month";
      const { events } = await eventsForRange(range);
      if (!events.length) {
        await sendMessage(chatId, "No events to export for that period.");
        return;
      }
      const csv = await buildCsv(range);
      await sendDocument(
        chatId,
        `meeting-access-${range}-${dayKey(new Date())}.csv`,
        csv,
        `📊 ${cfg.siteName} — ${events.length} events (${range})`
      );
      return;
    }
    case "ping":
      await sendMessage(
        chatId,
        `🏓 Online · up ${formatDuration((Date.now() - SERVER_STARTED_AT) / 1000)} · ${
          telegramConfigured() ? "Telegram ready" : "Telegram not configured"
        }`
      );
      return;
    case "start":
    case "help":
      await sendMessage(chatId, HELP_TEXT);
      return;
    default:
      await sendMessage(chatId, `Unknown command.\n\n${HELP_TEXT}`);
  }
}

/* --------------------------- bot polling ---------------------------- */

let botRunning = false;

async function botLoop() {
  if (DRY_RUN || !cfg.botToken || !cfg.botEnabled) return;
  if (botRunning) return;
  botRunning = true;

  let offset = await readOffset();
  let failures = 0;

  while (botRunning) {
    try {
      const response = await fetch(telegramApi("getUpdates"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          offset,
          timeout: 25,
          allowed_updates: ["message"],
        }),
        signal: AbortSignal.timeout(35000),
      });

      const data = await response.json().catch(() => null);
      if (!response.ok || !data || data.ok !== true) {
        const description = data && data.description ? data.description : `HTTP ${response.status}`;
        if (response.status === 409) {
          console.error(
            "[telegram] getUpdates conflict (409). Another copy of this bot is polling with the same token — stop it and restart this server."
          );
          await sleep(20000);
          continue;
        }
        if (response.status === 401 || response.status === 404) {
          console.error(`[telegram] bot disabled: ${description}. Check botToken in telegram.config.json.`);
          botRunning = false;
          return;
        }
        throw new Error(description);
      }

      failures = 0;
      for (const update of data.result || []) {
        if (update.update_id >= offset) offset = update.update_id + 1;
        const message = update.message;
        if (!message || !message.text) continue;
        try {
          await handleCommand(message);
        } catch (err) {
          logTelegramError("command reply", err);
        }
      }

      if (data.result && data.result.length) await writeOffset(offset);
    } catch (err) {
      failures += 1;
      if (failures === 1 || failures % 6 === 0) {
        console.error(`[telegram] polling error: ${err.message}`);
      }
      await sleep(Math.min(30000, 3000 * failures));
    }
  }
}

async function sendStartupMessage() {
  if (!cfg.startupMessage || !telegramConfigured()) return;
  try {
    for (const chatId of cfg.chatIds) {
      await sendMessage(
        chatId,
        [
          "✅ <b>Meeting Access is online</b>",
          `🖥 ${escapeHtml(cfg.publicUrl || `http://${cfg.host || "localhost"}:${cfg.port}`)}`,
          `👀 Visit alerts: ${cfg.notifyVisits ? "on" : "off"} · 📥 Download alerts: ${cfg.notifyDownloads ? "on" : "off"}`,
          `🗓 Daily report: ${cfg.dailyReport ? `${cfg.reportTime} (${cfg.timezone})` : "off"}`,
        ].join("\n")
      );
    }
  } catch (err) {
    logTelegramError("startup message", err);
  }
}

/* ------------------------------------------------------------------ */
/* Daily report scheduler                                             */
/* ------------------------------------------------------------------ */

let lastDigestDate = "";
(() => {
  const state = readJson(REPORT_STATE_FILE, {});
  if (state && typeof state.lastDigestDate === "string") lastDigestDate = state.lastDigestDate;
})();

function saveReportState() {
  try {
    fs.writeFileSync(REPORT_STATE_FILE, JSON.stringify({ lastDigestDate }), "utf8");
  } catch (err) {
    console.warn(`[reports] could not save report state: ${err.message}`);
  }
}

// The in-app scheduler and the cron job (`node server.js daily`) can run at the
// same moment. Re-read the state file and take an exclusive lock so the report
// is only sent once per day no matter which process gets there first.
function refreshReportState() {
  const state = readJson(REPORT_STATE_FILE, {});
  if (
    state &&
    typeof state.lastDigestDate === "string" &&
    state.lastDigestDate > lastDigestDate
  ) {
    lastDigestDate = state.lastDigestDate;
  }
}

function acquireReportLock() {
  try {
    if (Date.now() - fs.statSync(REPORT_LOCK_FILE).mtimeMs > REPORT_LOCK_STALE_MS) {
      fs.unlinkSync(REPORT_LOCK_FILE);
    }
  } catch (err) {
    // No lock file (or it vanished) — normal.
  }
  try {
    fs.writeFileSync(REPORT_LOCK_FILE, `${process.pid}\n`, { flag: "wx" });
    return true;
  } catch (err) {
    return false;
  }
}

function releaseReportLock() {
  try {
    fs.unlinkSync(REPORT_LOCK_FILE);
  } catch (err) {
    // Already gone.
  }
}

let dailyReportBusy = false;

async function checkDailyReport() {
  if (!cfg.dailyReport) return "disabled";
  if (!telegramConfigured()) return "not-configured";
  if (dailyReportBusy) return "busy";

  const now = tzParts();
  if (now.hhmm < cfg.reportTime) return "early";
  refreshReportState();
  if (lastDigestDate === now.dateKey) return "already-sent";
  if (!acquireReportLock()) return "locked";

  // Another process may have finished between the check above and the lock.
  refreshReportState();
  if (lastDigestDate === now.dateKey) {
    releaseReportLock();
    return "already-sent";
  }

  dailyReportBusy = true;
  try {
    const { range, events, days } = await eventsForRange("today");
    const report = buildReport(range.name, events, days);

    if (events.length || cfg.dailyReportEmpty) {
      for (const chatId of cfg.chatIds) {
        try {
          await sendMessage(chatId, report.html);
        } catch (err) {
          logTelegramError("daily report", err);
          enqueueOutbox(chatId, report.html);
        }
        await sleep(150);
      }
    }

    await saveReportFile(report, "daily");
    lastDigestDate = now.dateKey;
    saveReportState();
    console.log(`[reports] Daily report sent (${events.length} events) and saved to reports/`);
    return "sent";
  } catch (err) {
    console.error(`[reports] daily report failed: ${err.message}`);
    return "error";
  } finally {
    dailyReportBusy = false;
    releaseReportLock();
  }
}

/* ------------------------------------------------------------------ */
/* Legacy data migration                                              */
/* ------------------------------------------------------------------ */

async function migrateLegacyAnalytics() {
  const existing = await listEventDays();
  if (existing.length) return;

  let legacy;
  try {
    legacy = JSON.parse(await fsp.readFile(LEGACY_STATE_FILE, "utf8"));
  } catch (err) {
    return;
  }

  if (!legacy || !Array.isArray(legacy.events) || !legacy.events.length) {
    await migrateLegacyMeta(legacy);
    return;
  }

  const groups = new Map();
  let imported = 0;

  for (const old of legacy.events) {
    const ts = new Date(old.t || old.ts || Date.now());
    if (Number.isNaN(ts.getTime())) continue;

    const key = dayKey(ts);
    const ua = cleanText(old.userAgent || old.ua, 400);
    const parsed = parseUserAgent(ua);
    const geo = old.geo || {};

    const event = {
      id: crypto.randomUUID(),
      ts: ts.toISOString(),
      type: old.type === "download" ? "download" : "visit",
      page: normalizePage(old.page),
      label: cleanText(old.label, 80) || undefined,
      referrerHost: old.ref && old.ref !== "direct" ? cleanText(old.ref, 120) : "",
      visitorId: cleanText(old.vid || old.visitorId || old.sid || old.sessionId, 64) || undefined,
      sessionId: cleanText(old.sid || old.sessionId, 64) || undefined,
      source: old.source || (old.type === "download" ? "button" : undefined),
      secondsOnPage: Number.isFinite(Number(old.secondsOnPage)) ? Number(old.secondsOnPage) : undefined,
      ip: normalizeIp(old.ip) || "",
      local: isPrivateIp(old.ip) || undefined,
      country: cleanText(geo.country || old.country, 80),
      countryCode: cleanText(geo.countryCode || old.country, 8).toUpperCase(),
      region: cleanText(geo.region, 80),
      city: cleanText(geo.city, 80),
      isp: cleanText(geo.isp, 100),
      org: "",
      asn: "",
      ua,
      browser: parsed.browser,
      os: parsed.os,
      device: parsed.device,
    };

    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
    imported += 1;
  }

  for (const [key, events] of groups) {
    const file = path.join(EVENTS_DIR, `${key}.jsonl`);
    await fsp.writeFile(file, events.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
  }

  await migrateLegacyMeta(legacy);

  try {
    await fsp.rename(LEGACY_STATE_FILE, path.join(DATA_DIR, "analytics.legacy.json"));
  } catch (err) {
    // Keeping the old file is harmless; it is not served.
  }

  console.log(`[migrate] Imported ${imported} events from data/analytics.json`);
}

async function migrateLegacyMeta(legacy) {
  if (!legacy) return;

  if (legacy.telegramOffset && !fs.existsSync(OFFSET_FILE)) {
    try {
      // The legacy server stored the last processed update_id; the new
      // poller expects the next offset to fetch.
      await fsp.writeFile(
        OFFSET_FILE,
        JSON.stringify({ offset: Number(legacy.telegramOffset) + 1 }),
        "utf8"
      );
    } catch (err) {
      // Ignore.
    }
  }

  if (legacy.lastDigestDate && !fs.existsSync(REPORT_STATE_FILE)) {
    try {
      await fsp.writeFile(REPORT_STATE_FILE, JSON.stringify({ lastDigestDate: String(legacy.lastDigestDate) }), "utf8");
      lastDigestDate = String(legacy.lastDigestDate);
    } catch (err) {
      // Ignore.
    }
  }
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                        */
/* ------------------------------------------------------------------ */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const BLOCKED_PATHS = [
  /^\/\./, // dotfiles (.env, .git, ...)
  /^\/server\.js$/i,
  /^\/package(?:-lock)?\.json$/i,
  /^\/readme[^/]*\.md$/i,
  /^\/start[^/]*\.bat$/i,
  /^\/telegram\.config(?:\.example)?\.json$/i,
  /^\/analytics\.json$/i,
  /^\/data(?:\/|$)/i,
  /^\/reports(?:\/|$)/i,
  /^\/tools(?:\/|$)/i,
];

function securityHeaders(contentType) {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self' http://*:3000; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "Cache-Control": contentType && contentType.startsWith("text/html") ? "no-store" : "no-cache",
    "Content-Type": contentType || "application/octet-stream",
  };
}

function sendJson(res, status, payload, extraHeaders) {
  const body = status === 204 ? "" : JSON.stringify(payload);
  const headers = {
    ...securityHeaders("application/json; charset=utf-8"),
    ...(extraHeaders || {}),
  };
  if (body) headers["Content-Length"] = Buffer.byteLength(body);
  res.writeHead(status, headers);
  res.end(body || undefined);
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    function fail(err) {
      if (settled) return;
      settled = true;
      reject(err);
    }

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > (limit || 8192)) {
        req.destroy();
        fail(new Error("payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error("invalid JSON"));
      }
    });
    req.on("error", fail);
  });
}

const rateLimits = new Map();

function rateLimitHit(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const max = 120;
  if (rateLimits.size > 1000) pruneRateLimits();
  const entry = rateLimits.get(ip);

  if (!entry || entry.reset < now) {
    rateLimits.set(ip, { count: 1, reset: now + windowMs });
    return false;
  }
  entry.count += 1;
  return entry.count > max;
}

function pruneRateLimits() {
  const now = Date.now();
  for (const [ip, entry] of rateLimits) {
    if (entry.reset < now) rateLimits.delete(ip);
  }
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname;
    const reqHost = String(req.headers.host || "").split(":")[0];
    return (
      host === reqHost ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.endsWith(".localhost")
    );
  } catch (err) {
    return false;
  }
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (!origin) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  res.setHeader("Access-Control-Max-Age", "600");
}

async function handleTrack(req, res) {
  if (!originAllowed(req)) {
    sendJson(res, 403, { ok: false, error: "cross-origin event rejected" });
    return;
  }

  setCorsHeaders(req, res);

  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Cache-Control": "no-store" });
    res.end();
    return;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }

  const ip = clientIp(req);
  if (rateLimitHit(ip)) {
    sendJson(res, 429, { ok: false, error: "too many events" });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req, 8192);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
    return;
  }

  // Accept both the current site's payload ("type") and the statement
  // portal payload ("event"), so existing track.js files keep working.
  const type = cleanText(body.type || body.event, 20).toLowerCase();
  if (type !== "visit" && type !== "download") {
    sendJson(res, 400, { ok: false, error: "unknown event" });
    return;
  }

  if (type === "visit" && !cfg.trackVisits) {
    sendJson(res, 204, { ok: true });
    return;
  }

  const ua = cleanText(req.headers["user-agent"] || "", 400);
  const parsed = parseUserAgent(ua);
  const now = new Date();
  const local = isPrivateIp(ip) || net.isIP(ip) === 0;

  let geo = null;
  let locationSource = "";
  if (local) {
    geo = await lookupLocalNetwork();
    if (geo) locationSource = "server";
  } else {
    geo = await lookupIp(ip);
    if (geo) locationSource = "ip";
  }
  const fallbackCountry = clientCountry(req);

  const secondsOnPage = Number(body.secondsOnPage);
  const event = {
    id: crypto.randomUUID(),
    ts: now.toISOString(),
    type,
    page: normalizePage(body.page),
    label: cleanText(body.label || body.fileName, 80) || undefined,
    href: cleanText(body.href, 200) || undefined,
    referrerHost: referrerHost(cleanText(body.ref || body.referrer, 800)),
    visitorId: cleanText(body.vid || body.visitorId, 64) || undefined,
    sessionId: cleanText(body.sid || body.sessionId, 64) || undefined,
    source: type === "download" ? (cleanText(body.source, 20) === "button" ? "button" : "automatic") : undefined,
    secondsOnPage: Number.isFinite(secondsOnPage) ? Math.max(0, Math.min(3600, secondsOnPage)) : undefined,
    ip,
    local: local || undefined,
    locationSource: locationSource || undefined,
    country: (geo && geo.country) || fallbackCountry || "",
    countryCode: (geo && geo.countryCode) || fallbackCountry || "",
    region: (geo && geo.region) || "",
    city: (geo && geo.city) || "",
    isp: (geo && (geo.isp || geo.org)) || "",
    org: (geo && geo.org) || "",
    asn: (geo && geo.asn) || "",
    ua,
    browser: parsed.browser,
    os: parsed.os,
    device: parsed.device,
  };

  await appendEvent(event);

  const where = locationText(event);
  console.log(
    `[event] ${type.padEnd(8)} ${ip} ${where ? where + " · " : ""}${event.isp ? event.isp + " · " : ""}${parsed.browser}/${parsed.os}`
  );

  if (type === "visit") {
    if (shouldAlertVisit(event)) notifyVisit(event);
  } else {
    notifyDownload(event);
  }

  sendJson(res, 204, { ok: true });
}

async function handleHealth(res) {
  sendJson(res, 200, {
    ok: true,
    telegram: telegramConfigured(),
    bot: Boolean(cfg.botToken && cfg.botEnabled),
    geoLookup: cfg.geoLookup,
    geoLocalFallback: cfg.geoLocalFallback,
    uptimeSeconds: Math.round((Date.now() - SERVER_STARTED_AT) / 1000),
    siteName: cfg.siteName,
    timezone: cfg.timezone,
    reportTime: cfg.reportTime,
  });
}

async function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch (err) {
    res.writeHead(400, securityHeaders("text/plain; charset=utf-8"));
    res.end("Bad request");
    return;
  }

  if (BLOCKED_PATHS.some((pattern) => pattern.test(decoded))) {
    res.writeHead(404, securityHeaders("text/plain; charset=utf-8"));
    res.end("Not found");
    return;
  }

  let relative = decoded.replace(/^\/+/, "");
  if (!relative || relative.endsWith("/")) relative += "index.html";

  const filePath = path.resolve(ROOT, relative);
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    res.writeHead(403, securityHeaders("text/plain; charset=utf-8"));
    res.end("Forbidden");
    return;
  }

  let stats;
  try {
    stats = await fsp.stat(filePath);
  } catch (err) {
    res.writeHead(404, securityHeaders("text/plain; charset=utf-8"));
    res.end("Not found");
    return;
  }

  if (!stats.isFile()) {
    res.writeHead(404, securityHeaders("text/plain; charset=utf-8"));
    res.end("Not found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || "application/octet-stream";
  const headers = {
    ...securityHeaders(contentType),
    "Content-Length": stats.size,
  };

  const wantsDownload = /[?&]download=1(?:&|$)/.test(req.url || "");
  if (wantsDownload) {
    headers["Content-Disposition"] = `attachment; filename="${path.basename(filePath).replace(/"/g, "")}"`;
  } else if (!MIME[ext]) {
    headers["Content-Disposition"] = "attachment";
  }

  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath);
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let status = 200;

  res.on("finish", () => {
    status = res.statusCode;
    if (!/^\/(api\/track)?$/.test(req.url || "")) {
      console.log(`[http] ${req.method} ${req.url} ${status} ${Date.now() - started}ms`);
    }
  });

  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    if (pathname === "/api/track") {
      await handleTrack(req, res);
      return;
    }

    if (pathname === "/api/health") {
      await handleHealth(res);
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, securityHeaders("text/plain; charset=utf-8"));
      res.end("Method not allowed");
      return;
    }

    if (pathname === "/") {
      await serveStatic(req, res, "/index.html");
      return;
    }

    await serveStatic(req, res, pathname);
  } catch (err) {
    console.error(`[http] unhandled error: ${err.stack || err.message}`);
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: "server error" });
    } else {
      res.end();
    }
  }
});

server.on("clientError", (err, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

/* ------------------------------------------------------------------ */
/* Retention                                                          */
/* ------------------------------------------------------------------ */

async function pruneOldEvents() {
  if (!cfg.retentionDays) return;
  const cutoff = addDaysToKey(dayKey(new Date()), -cfg.retentionDays);
  const days = await listEventDays();
  for (const day of days) {
    if (day < cutoff) {
      try {
        await fsp.unlink(path.join(EVENTS_DIR, `${day}.jsonl`));
        console.log(`[storage] removed events for ${day}`);
      } catch (err) {
        console.error(`[storage] could not remove ${day}: ${err.message}`);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Startup / CLI                                                      */
/* ------------------------------------------------------------------ */

function openBrowser(url) {
  try {
    if (IS_WINDOWS) {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch (err) {
    // Opening a browser is a convenience only.
  }
}

function banner() {
  const line = "─".repeat(58);
  const address = cfg.publicUrl
    ? cfg.publicUrl
    : PORT_IS_SOCKET
      ? `socket ${PORT_ENV}`
      : `http://${cfg.host || "localhost"}:${cfg.port}`;
  console.log(`\n${line}`);
  console.log(`  ${cfg.siteName}`);
  console.log(`  ${address}`);
  console.log(line);
  console.log(
    `  Telegram notifications : ${cfg.notifyVisits || cfg.notifyDownloads ? "on" : "off"}${
      DRY_RUN ? " (dry run)" : ""
    }`
  );

  if (!cfg.botToken) {
    console.log("  Telegram bot           : NOT CONFIGURED");
    console.log("  → Add botToken to telegram.config.json, or copy telegram.config.example.json.");
  } else if (!cfg.chatIds.length) {
    console.log("  Telegram bot           : token ok, chat ID missing");
    console.log("  → Send /start or /id to your bot, then add the reply to chatId in telegram.config.json.");
  } else {
    console.log(
      `  Telegram bot           : ready (${cfg.chatIds.length} chat${cfg.chatIds.length === 1 ? "" : "s"})`
    );
  }

  console.log(
    `  Location + ISP lookup  : ${cfg.geoLookup ? `on (ipwho.is${cfg.geoLocalFallback ? ", local fallback" : ""})` : "off"}`
  );
  console.log(`  Daily report           : ${cfg.dailyReport ? `${cfg.reportTime} (${cfg.timezone})` : "off"}`);
  console.log(`  Event log              : data/events/`);
  console.log(`  Report copies          : reports/`);
  console.log(`${line}\n`);
}

function startServer(shouldOpen) {
  const onListening = async () => {
    banner();
    if (!cfg.botToken) {
      console.log("[server] starting without Telegram — events are still saved to data/events/\n");
    }
    await pruneOldEvents();
    botLoop().catch((err) => console.error(`[telegram] bot loop stopped: ${err.message}`));
    setTimeout(checkDailyReport, 5000);
    setInterval(checkDailyReport, 30000);
    setTimeout(flushOutbox, 15000);
    setInterval(flushOutbox, 60000);
    sendStartupMessage();
    if (shouldOpen) {
      openBrowser(
        cfg.publicUrl ||
          (PORT_IS_SOCKET ? `http://localhost:${cfg.port}` : `http://${cfg.host || "localhost"}:${cfg.port}`)
      );
    }
  };

  if (PORT_IS_SOCKET) {
    // Passenger owns the socket path; do not bind a TCP port or host.
    server.listen(PORT_ENV, onListening);
  } else if (cfg.host) {
    server.listen(cfg.port, cfg.host, onListening);
  } else {
    server.listen(cfg.port, onListening);
  }

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`\n[server] port ${cfg.port} is already in use.`);
      console.error(`[server] stop the other server, or change "port" in telegram.config.json.\n`);
    } else {
      console.error(`[server] ${err.message}`);
    }
    process.exitCode = 1;
  });
}

let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  botRunning = false;
  saveOutbox();
  saveReportState();
  console.log("\n[server] shutting down…");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function main() {
  await migrateLegacyAnalytics();

  const command = (process.argv[2] || "").toLowerCase();
  const geoFlag = process.argv.indexOf("--geo");

  if (geoFlag !== -1) {
    const ip = process.argv[geoFlag + 1] || "";
    if (!ip) {
      console.log("Usage: node server.js --geo 8.8.8.8");
      process.exit(1);
    }
    const info = await lookupIp(ip);
    console.log(info ? JSON.stringify({ ip, ...info }, null, 2) : `No location found for ${ip}`);
    process.exit(0);
  }

  if (command === "daily") {
    // Cron-friendly: sends the daily report only once, and only after reportTime.
    const result = await checkDailyReport();
    const messages = {
      sent: "Daily report sent.",
      early: `Not time yet (reportTime is ${cfg.reportTime} ${cfg.timezone}).`,
      "already-sent": "Daily report was already sent today.",
      locked: "Another process is sending the daily report right now.",
      busy: "Another process is sending the daily report right now.",
      disabled: "Daily reports are disabled (dailyReport: false).",
      "not-configured": "Telegram is not configured — add botToken and chatId.",
    };
    console.log(`[daily] ${messages[result] || result}`);
    process.exit(result === "error" || result === "not-configured" ? 1 : 0);
  }

  if (command === "report" || process.argv.includes("--report")) {
    const rangeName = command === "report" ? process.argv[3] || "today" : "today";
    const { range, events, days } = await eventsForRange(rangeName);
    const report = buildReport(range.name, events, days);
    console.log(`\n${report.plain}\n`);
    const saved = await saveReportFile(report, range.name);
    if (saved) console.log(`Saved reports/${saved}`);

    if (process.argv.includes("--report") && telegramConfigured()) {
      for (const chatId of cfg.chatIds) {
        try {
          await sendMessage(chatId, report.html);
          console.log(`Sent to Telegram chat ${chatId}.`);
        } catch (err) {
          console.error(`Could not send to Telegram chat ${chatId}: ${err.message}`);
        }
      }
    } else if (process.argv.includes("--report")) {
      console.log("Telegram is not configured, so the report was printed only.");
    }
    process.exit(0);
  }

  if (process.argv.includes("--visitors")) {
    const text = await lastActivityText(20);
    console.log(`\n${stripHtml(text)}\n`);
    if (telegramConfigured()) {
      for (const chatId of cfg.chatIds) {
        try {
          await sendMessage(chatId, text);
          console.log(`Sent to Telegram chat ${chatId}.`);
        } catch (err) {
          console.error(`Could not send to Telegram chat ${chatId}: ${err.message}`);
        }
      }
    } else {
      console.log("Telegram is not configured, so the visitors list was printed only.");
    }
    process.exit(0);
  }

  if (command === "test-telegram") {
    if (!telegramConfigured()) {
      console.error("Telegram is not configured. Add botToken and chatId to telegram.config.json.");
      process.exitCode = 1;
      return;
    }
    for (const chatId of cfg.chatIds) {
      await sendMessage(
        chatId,
        `✅ <b>${escapeHtml(cfg.siteName)} test message</b>\nTelegram notifications are working.\n🕒 ${formatDateTime(new Date())}`
      );
      console.log(`Sent test message to chat ${chatId}.`);
    }
    process.exit(0);
  }

  startServer(process.argv.includes("--open"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
