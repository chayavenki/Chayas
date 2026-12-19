import "dotenv/config";
import { createServer } from "node:http";
import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import protobuf from "protobufjs";
import WebSocket, { WebSocketServer } from "ws";
import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

const port = Number(process.env.PORT ?? 8787);
const production = process.env.NODE_ENV === "production";
const distRoot = resolve(process.cwd(), "dist");
const masterUrl = "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz";
const tokenCookie = "pulseoptimus_upstox";
const appCookie = "pulseoptimus_app";
const tokenLifetimeSeconds = 12 * 60 * 60;
const appSessionLifetimeSeconds = 60 * 60;
const masterCacheMs = 24 * 60 * 60 * 1000;
const oauthStateCookie = "pulseoptimus_oauth_state";
let instrumentsCache = null;
let instrumentsCacheTime = 0;
const profileCache = new Map();
const marketClients = new Set();
const loginAttempts = new Map();
let upstreamSocket = null;
let upstreamTokenHash = null;
let upstreamToken = null;
let upstreamKeys = new Set();
let upstreamRetryTimer = null;
let upstreamRetryCount = 0;
let upstreamClosing = false;
let idleDisconnectTimer = null;

const indexAliases = [
  { symbol: "NIFTY", name: "Nifty 50" },
  { symbol: "SENSEX", name: "BSE SENSEX" },
  { symbol: "BANKNIFTY", name: "Nifty Bank" },
  { symbol: "MIDCPNIFTY", name: "NIFTY MID SELECT" },
  { symbol: "FINNIFTY", name: "Nifty Fin Service" },
];

const commodityAliases = [
  { symbol: "CRUDEOIL", name: "Crude Oil", contractPrefix: "CRUDEOIL FUT" },
  { symbol: "NATURALGAS", name: "Natural Gas", contractPrefix: "NATURALGAS FUT" },
  { symbol: "GOLD", name: "Gold", contractPrefix: "GOLD FUT" },
  { symbol: "SILVER", name: "Silver", contractPrefix: "SILVER FUT" },
  { symbol: "COPPER", name: "Copper", contractPrefix: "COPPER FUT" },
];

const feedSchema = `
syntax = "proto3";
package com.upstox.marketdatafeederv3udapi.rpc.proto;
message LTPC { double ltp = 1; int64 ltt = 2; int64 ltq = 3; double cp = 4; }
message OHLC { string interval = 1; double open = 2; double high = 3; double low = 4; double close = 5; int64 vol = 6; int64 ts = 7; }
message MarketOHLC { repeated OHLC ohlc = 1; }
message OptionGreeks { double delta = 1; double theta = 2; double gamma = 3; double vega = 4; double rho = 5; }
message MarketFullFeed { LTPC ltpc = 1; OptionGreeks optionGreeks = 3; MarketOHLC marketOHLC = 4; int64 vtt = 5; double oi = 6; double iv = 7; }
message IndexFullFeed { LTPC ltpc = 1; MarketOHLC marketOHLC = 2; }
message FullFeed { oneof fullFeedUnion { MarketFullFeed marketFF = 1; IndexFullFeed indexFF = 2; } }
message Feed { oneof feedUnion { LTPC ltpc = 1; FullFeed fullFeed = 2; } }
enum Type { initial_feed = 0; live_feed = 1; market_info = 2; }
message FeedResponse { Type type = 1; map<string, Feed> feeds = 2; int64 currentTs = 3; }
`;
const feedResponseType = protobuf.parse(feedSchema).root.lookupType(
  "com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse",
);

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function signingSecret() {
  const value = process.env.APP_SESSION_SECRET;
  return value ? createHash("sha256").update(value).digest() : null;
}

function cookieOptions(maxAge) {
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${production ? "; Secure" : ""}`;
}

function parseCookies(request) {
  const result = {};
  for (const chunk of (request.headers.cookie ?? "").split(";")) {
    const separator = chunk.indexOf("=");
    if (separator <= 0) continue;
    result[chunk.slice(0, separator).trim()] = decodeURIComponent(chunk.slice(separator + 1).trim());
  }
  return result;
}

function appSessionValue(uid, expiresAt, identity = {}) {
  const secret = signingSecret();
  if (!secret) return null;
  const payload = Buffer.from(JSON.stringify({
    uid,
    email: identity.email,
    displayName: identity.displayName,
    expiresAt,
    nonce: randomBytes(24).toString("base64url"),
  })).toString("base64url");
  const signature = createHmac("sha256", secret).update(`app:${payload}`).digest("base64url");
  return `${payload}.${signature}`;
}

function getAppSession(request) {
  const secret = signingSecret();
  const value = parseCookies(request)[appCookie];
  if (!secret || !value) return null;
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra) return null;
  const expected = createHmac("sha256", secret).update(`app:${payload}`).digest("base64url");
  if (!safeEqual(signature, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof session.uid !== "string" || !session.uid
      || !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= Date.now()) return null;
    return session;
  } catch {
    return null;
  }
}

function hasAppSession(request) {
  return getAppSession(request) !== null;
}

function encryptToken(token, expiresAt, uid) {
  const secret = signingSecret();
  if (!secret) throw new Error("APP_SESSION_SECRET is not configured.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ token, expiresAt, uid }), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

function decryptToken(request) {
  const secret = signingSecret();
  const value = parseCookies(request)[tokenCookie];
  if (!secret || !value) return null;
  try {
    const data = Buffer.from(value, "base64url");
    if (data.length < 29) return null;
    const decipher = createDecipheriv("aes-256-gcm", secret, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8"));
    const session = getAppSession(request);
    if (!session || payload.uid !== session.uid || typeof payload.token !== "string" || payload.expiresAt <= Date.now()) return null;
    return payload.token;
  } catch {
    return null;
  }
}

function appNotReadyReason() {
  const firebaseSettings = [
    "FIREBASE_PROJECT_ID",
    "FIREBASE_API_KEY",
    "FIREBASE_AUTH_DOMAIN",
    "FIREBASE_APP_ID",
  ];
  const missing = firebaseSettings.filter((key) => !process.env[key]);
  if (missing.length > 0) return `Set ${missing.join(", ")} in the server environment.`;
  if (!process.env.APP_SESSION_SECRET || process.env.APP_SESSION_SECRET.length < 32) {
    return "Set APP_SESSION_SECRET to a random value of at least 32 characters.";
  }
  return null;
}

function firebaseAdminApp() {
  if (!process.env.FIREBASE_PROJECT_ID) throw new Error("FIREBASE_PROJECT_ID is not configured.");
  return getApps().find((app) => app.name === "pulseoptimus-prime")
    ?? initializeApp({
      credential: applicationDefault(),
      projectId: process.env.FIREBASE_PROJECT_ID,
    }, "pulseoptimus-prime");
}

function firebaseAuth() {
  return getAuth(firebaseAdminApp());
}

function firestore() {
  return getFirestore(firebaseAdminApp());
}

function getOAuthError() {
  if (!process.env.UPSTOX_CLIENT_ID) return "Set UPSTOX_CLIENT_ID in the server environment.";
  if (!process.env.UPSTOX_CLIENT_SECRET) return "Set UPSTOX_CLIENT_SECRET in the server environment.";
  if (!process.env.UPSTOX_REDIRECT_URI) return "Set UPSTOX_REDIRECT_URI to the exact callback registered in Upstox.";
  if (!process.env.APP_BASE_URL) return "Set APP_BASE_URL to the app's public origin.";
  return null;
}

async function readJsonBody(request, maximumBytes = 16_384) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maximumBytes) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function fetchInstrumentMaster() {
  if (instrumentsCache && Date.now() - instrumentsCacheTime < masterCacheMs) return instrumentsCache;
  const response = await fetch(masterUrl, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Upstox instrument master request failed (${response.status}).`);
  const compressed = Buffer.from(await response.arrayBuffer());
  if (compressed.byteLength > 50_000_000) throw new Error("Upstox instrument master exceeded the 50 MB limit.");
  const rows = JSON.parse(gunzipSync(compressed).toString("utf8"));
  if (!Array.isArray(rows)) throw new Error("Upstox instrument master had an unexpected format.");
  instrumentsCache = rows;
  instrumentsCacheTime = Date.now();
  return rows;
}

function normalizeInstrument(item, group) {
  return {
    instrumentKey: item.instrument_key,
    symbol: item.trading_symbol,
    name: item.name || item.short_name || item.trading_symbol,
    group,
    exchange: item.exchange,
    lotSize: Number(item.lot_size) || 1,
    expiry: Number.isFinite(Number(item.expiry)) ? new Date(Number(item.expiry)).toISOString().slice(0, 10) : undefined,
  };
}

async function getInstrumentCatalog(group, query = "") {
  const rows = await fetchInstrumentMaster();
  const normalizedQuery = query.trim().toLowerCase();
  if (group === "equity") {
    return indexAliases.map((alias) => {
      const item = rows.find((row) => row.instrument_type === "INDEX"
        && (row.trading_symbol?.toUpperCase() === alias.symbol
          || row.name?.toLowerCase() === alias.name.toLowerCase()));
      return item ? normalizeInstrument(item, "equity") : null;
    }).filter(Boolean);
  }
  if (group === "commodity") {
    const now = Date.now();
    return commodityAliases.map((alias) => {
      const item = rows
        .filter((row) => row.segment === "MCX_FO"
          && row.instrument_type === "FUT"
          && row.trading_symbol?.toUpperCase().startsWith(alias.contractPrefix)
          && Number(row.expiry) > now)
        .sort((left, right) => Number(left.expiry) - Number(right.expiry))[0];
      return item ? { ...normalizeInstrument(item, "commodity"), name: alias.name, symbol: alias.symbol } : null;
    }).filter(Boolean);
  }
  if (group === "stocks") {
    if (normalizedQuery.length < 2) return [];
    return rows
      .filter((row) => ["NSE_EQ", "BSE_EQ"].includes(row.segment)
        && row.instrument_type === "EQ"
        && `${row.trading_symbol} ${row.name} ${row.short_name}`.toLowerCase().includes(normalizedQuery))
      .slice(0, 50)
      .map((row) => normalizeInstrument(row, "stocks"));
  }
  if (group === "all") {
    return [
      ...await getInstrumentCatalog("equity"),
      ...await getInstrumentCatalog("commodity"),
    ];
  }
  throw new Error("Unsupported instrument group.");
}

function hasAppAccess(request, response) {
  if (!hasAppSession(request)) {
    sendJson(response, 401, { error: "Sign in to this private workspace first." });
    return false;
  }
  return true;
}

async function upstoxJson(path, token, options = {}) {
  const response = await fetch(`https://api.upstox.com${path}`, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...options.headers,
    },
    signal: AbortSignal.timeout(20_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const message = response.status === 401
      ? "Upstox session expired. Connect Upstox again."
      : `Upstox API request failed (${response.status}).`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return result;
}

function createOAuthState(uid) {
  const secret = signingSecret();
  if (!secret) throw new Error("APP_SESSION_SECRET is not configured.");
  const timestamp = Date.now().toString();
  const nonce = randomBytes(20).toString("base64url");
  const uidHash = createHash("sha256").update(uid).digest("hex");
  const value = `${timestamp}.${nonce}.${uidHash}`;
  const signature = createHmac("sha256", secret).update(`oauth:${value}`).digest("base64url");
  return `${value}.${signature}`;
}

function validateOAuthState(value, uid) {
  const secret = signingSecret();
  if (!secret || typeof value !== "string") return false;
  const [timestamp, nonce, sessionUidHash, signature, extra] = value.split(".");
  const time = Number(timestamp);
  const expectedUidHash = createHash("sha256").update(uid).digest("hex");
  if (!timestamp || !nonce || !sessionUidHash || !safeEqual(sessionUidHash, expectedUidHash) || !signature || extra
    || !Number.isFinite(time) || Math.abs(Date.now() - time) > 5 * 60 * 1000) return false;
  const expected = createHmac("sha256", secret).update(`oauth:${timestamp}.${nonce}.${sessionUidHash}`).digest("base64url");
  return safeEqual(signature, expected);
}

function setCookie(response, name, value, maxAge) {
  const existing = response.getHeader("Set-Cookie");
  const cookies = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
  response.setHeader("Set-Cookie", [...cookies, `${name}=${encodeURIComponent(value)}; ${cookieOptions(maxAge)}`]);
}

function clearCookie(response, name) {
  setCookie(response, name, "", 0);
}

function sendToClient(client, value) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(value));
}

function broadcastStatus(status, detail) {
  for (const client of marketClients) sendToClient(client.socket, { type: "status", status, detail });
}

function subscribeRequest(keys, method = "sub") {
  return Buffer.from(JSON.stringify({
    guid: randomUUID(),
    method,
    data: { mode: "full", instrumentKeys: keys },
  }));
}

function connectUpstream(token) {
  if (!token || upstreamSocket || marketClients.size === 0) return;
  upstreamToken = token;
  upstreamTokenHash = createHash("sha256").update(token).digest("hex");
  upstreamClosing = false;
  broadcastStatus("connecting", "Opening Upstox market-data stream.");
  const socket = new WebSocket("wss://api.upstox.com/v3/feed/market-data-feed", {
    headers: { Authorization: `Bearer ${token}`, Accept: "*/*" },
    followRedirects: true,
    handshakeTimeout: 15_000,
    maxPayload: 16 * 1024 * 1024,
  });
  upstreamSocket = socket;
  socket.on("open", () => {
    upstreamRetryCount = 0;
    if (upstreamKeys.size > 0) socket.send(subscribeRequest([...upstreamKeys]));
    broadcastStatus("connected", "Receiving Upstox market ticks.");
  });
  socket.on("message", (data) => {
    try {
      const decoded = feedResponseType.decode(data);
      const message = feedResponseType.toObject(decoded, { longs: String, enums: String });
      for (const client of marketClients) {
        const clientFeeds = Object.fromEntries(Object.entries(message.feeds ?? {})
          .filter(([instrumentKey]) => client.keys.has(instrumentKey)));
        if (Object.keys(clientFeeds).length > 0) {
          sendToClient(client.socket, { type: "feed", currentTs: message.currentTs, feeds: clientFeeds });
        }
      }
    } catch (error) {
      console.error("Could not decode an Upstox market-data message:", error.message);
      broadcastStatus("error", "Could not decode an Upstox market-data message.");
    }
  });
  socket.on("error", (error) => {
    console.error("Upstox market stream error:", error.message);
    broadcastStatus("error", "Upstox market stream connection failed.");
  });
  socket.on("close", (code) => {
    if (upstreamSocket === socket) upstreamSocket = null;
    if (upstreamClosing) return;
    broadcastStatus("disconnected", `Upstox market stream closed (${code}).`);
    if (marketClients.size > 0 && upstreamRetryCount < 8) {
      const delay = Math.min(30_000, 1000 * (2 ** upstreamRetryCount));
      upstreamRetryCount += 1;
      upstreamRetryTimer = setTimeout(() => connectUpstream(upstreamToken), delay);
    }
  });
}

function stopUpstream() {
  clearTimeout(upstreamRetryTimer);
  upstreamRetryTimer = null;
  upstreamClosing = true;
  const socket = upstreamSocket;
  upstreamSocket = null;
  upstreamToken = null;
  upstreamTokenHash = null;
  upstreamKeys.clear();
  if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "No active subscribers");
}

function ensureUpstream(token, keys) {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  if (upstreamTokenHash && upstreamTokenHash !== tokenHash) {
    throw new Error("Only one Upstox market-data account can stream through this service at a time.");
  }
  const addedKeys = keys.filter((key) => !upstreamKeys.has(key));
  for (const key of addedKeys) upstreamKeys.add(key);
  if (!upstreamSocket) {
    connectUpstream(token);
  } else if (upstreamSocket.readyState === WebSocket.OPEN && addedKeys.length > 0) {
    upstreamSocket.send(subscribeRequest(addedKeys));
  }
}

function updateClientSubscriptions(client, keys) {
  const oldKeys = client.keys;
  client.keys = new Set(keys);
  const retained = new Set([...marketClients].flatMap((entry) => [...entry.keys]));
  const removed = [...oldKeys].filter((key) => !retained.has(key));
  for (const key of removed) upstreamKeys.delete(key);
  if (removed.length > 0 && upstreamSocket?.readyState === WebSocket.OPEN) {
    upstreamSocket.send(subscribeRequest(removed, "unsub"));
  }
}

async function getAuthorizedKeys(keys) {
  const rows = await fetchInstrumentMaster();
  const validKeys = new Set(rows.map((item) => item.instrument_key));
  return keys.filter((key) => typeof key === "string" && validKeys.has(key));
}

function parseQuote(instrumentKey, data) {
  const lastPrice = Number(data.last_price);
  if (!Number.isFinite(lastPrice)) return null;
  return {
    instrumentKey,
    lastPrice,
    previousClose: Number.isFinite(Number(data.prev_close_price)) ? Number(data.prev_close_price) : null,
    netChange: Number.isFinite(Number(data.net_change)) ? Number(data.net_change) : null,
    volume: Number.isFinite(Number(data.volume)) ? Number(data.volume) : null,
    openInterest: Number.isFinite(Number(data.oi)) ? Number(data.oi) : null,
    previousOpenInterest: Number.isFinite(Number(data.prev_oi)) ? Number(data.prev_oi) : null,
    high: Number.isFinite(Number(data.ohlc?.high)) ? Number(data.ohlc.high) : null,
    low: Number.isFinite(Number(data.ohlc?.low)) ? Number(data.ohlc.low) : null,
    lastTradeTime: Number.isFinite(Number(data.last_trade_time)) ? Number(data.last_trade_time) : null,
    receivedAt: Date.now(),
  };
}

async function serveApi(request, response, url) {
  if (url.pathname === "/api/health" && request.method === "GET") {
    return sendJson(response, 200, { ok: true, service: "pulseoptimus-prime" });
  }
  if (url.pathname === "/api/config" && request.method === "GET") {
    const firebaseConfig = {
      apiKey: process.env.FIREBASE_API_KEY,
      authDomain: process.env.FIREBASE_AUTH_DOMAIN,
      projectId: process.env.FIREBASE_PROJECT_ID,
      appId: process.env.FIREBASE_APP_ID,
      messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
    };
    const ready = ["apiKey", "authDomain", "projectId", "appId"]
      .every((key) => typeof firebaseConfig[key] === "string" && firebaseConfig[key].length > 0);
    return sendJson(response, 200, { firebaseConfig: ready ? firebaseConfig : null });
  }
  if (url.pathname === "/api/auth/session" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    const clientIp = request.headers["x-forwarded-for"]?.split(",")[0]?.trim() ?? request.socket.remoteAddress ?? "unknown";
    const attempt = loginAttempts.get(clientIp);
    if (attempt && attempt.blockedUntil > Date.now()) {
      return sendJson(response, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." });
    }
    const body = await readJsonBody(request);
    if (typeof body.idToken !== "string" || body.idToken.length > 12_000) {
      return sendJson(response, 400, { error: "A valid Firebase sign-in token is required." });
    }
    let decoded;
    try {
      decoded = await firebaseAuth().verifyIdToken(body.idToken);
    } catch (error) {
      const invalidTokenCodes = new Set([
        "auth/argument-error",
        "auth/invalid-id-token",
        "auth/id-token-expired",
        "auth/id-token-revoked",
        "auth/invalid-user-token",
      ]);
      if (!invalidTokenCodes.has(error.code)) throw error;
      const current = attempt && Date.now() - attempt.windowStarted < 15 * 60 * 1000
        ? attempt
        : { windowStarted: Date.now(), failures: 0, blockedUntil: 0 };
      current.failures += 1;
      if (current.failures >= 5) current.blockedUntil = Date.now() + 15 * 60 * 1000;
      loginAttempts.set(clientIp, current);
      return sendJson(response, 401, { error: "The sign-in token was rejected. Sign in again." });
    }
    if (typeof decoded.uid !== "string" || !decoded.uid || !Number.isFinite(decoded.exp)) {
      return sendJson(response, 401, { error: "The sign-in token is incomplete or expired." });
    }
    loginAttempts.delete(clientIp);
    const expiresAt = Math.min(Date.now() + appSessionLifetimeSeconds * 1000, decoded.exp * 1000);
    const maxAge = Math.floor((expiresAt - Date.now()) / 1000);
    if (maxAge <= 0) return sendJson(response, 401, { error: "The sign-in token has expired. Sign in again." });
    const identity = {
      email: typeof decoded.email === "string" ? decoded.email.slice(0, 256) : null,
      displayName: typeof decoded.name === "string" ? decoded.name.slice(0, 256) : null,
    };
    setCookie(response, appCookie, appSessionValue(decoded.uid, expiresAt, identity), maxAge);
    return sendJson(response, 200, { authenticated: true, uid: decoded.uid, ...identity });
  }
  if (url.pathname === "/api/logout" && request.method === "POST") {
    const uid = getAppSession(request)?.uid;
    clearCookie(response, appCookie);
    clearCookie(response, tokenCookie);
    if (uid) profileCache.delete(uid);
    for (const client of marketClients) {
      if (uid && client.uid === uid) client.socket.close(1000, "Account signed out");
    }
    if (uid && marketClients.size === 0) stopUpstream();
    return sendJson(response, 200, { authenticated: false });
  }
  if (url.pathname === "/api/status" && request.method === "GET") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 200, { appReady: false, error: notReady, authenticated: false });
    const session = getAppSession(request);
    if (!session) return sendJson(response, 200, { appReady: true, authenticated: false });
    const token = decryptToken(request);
    const user = {
      uid: session.uid,
      email: session.email ?? null,
      displayName: session.displayName ?? null,
    };
    if (!token) return sendJson(response, 200, { appReady: true, authenticated: true, user, upstoxConnected: false });
    try {
      const cached = profileCache.get(session.uid);
      if (!cached || cached.expiresAt <= Date.now()) {
        const result = await upstoxJson("/v2/user/profile", token);
        profileCache.set(session.uid, { profile: result.data, expiresAt: Date.now() + 60_000 });
      }
      return sendJson(response, 200, {
        appReady: true,
        authenticated: true,
        user,
        upstoxConnected: true,
        profile: profileCache.get(session.uid).profile,
      });
    } catch (error) {
      if (error.status === 401) {
        clearCookie(response, tokenCookie);
        profileCache.delete(session.uid);
        return sendJson(response, 200, { appReady: true, authenticated: true, user, upstoxConnected: false, error: "Upstox session expired. Connect again." });
      }
      throw error;
    }
  }
  if (url.pathname === "/api/ai/gemini" && request.method === "POST") {
    if (!hasAppAccess(request, response)) return;
    if (!process.env.GEMINI_API_KEY) {
      return sendJson(response, 503, { error: "Gemini is not configured. Add GEMINI_API_KEY to the server environment." });
    }
    const body = await readJsonBody(request, 32 * 1024);
    if (typeof body.message !== "string" || !body.message.trim() || body.message.length > 2_000) {
      return sendJson(response, 400, { error: "Enter a message between 1 and 2,000 characters." });
    }
    let contextText = "";\n    if (body.context && typeof body.context === "object") {\n      try {\n        contextText = JSON.stringify(body.context).slice(0, 20_000);\n      } catch {\n        return sendJson(response, 400, { error: "Dashboard context must be valid JSON data." });\n      }\n    } else if (typeof body.context === "string") {\n      contextText = body.context.slice(0, 20_000);\n    }
    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const prompt = [
      "You are the market research assistant inside PulseOptimus Prime, an India-markets dashboard.",
      "Explain the supplied market observations clearly and distinguish measured facts from interpretation.",
      "Use only the supplied context; never invent prices, news, events, indicators, or missing data.",
      "If data is missing or stale, say so. Do not make guaranteed predictions or personalized investment recommendations.",
      "This application is paper-trading only and does not place broker orders. Encourage risk controls and explain uncertainty.",
      "Answer in concise, practical language. This is educational market analysis, not financial advice.",
      contextText ? "Current dashboard context (JSON):\\n" + contextText : "No dashboard context was supplied.",
      "User question: " + body.message.trim(),
    ].join("\\n\\n");
    let result;
    try {
      const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.35, maxOutputTokens: 900 },
        }),
        signal: AbortSignal.timeout(35_000),
      });
      result = await upstream.json().catch(() => null);
      if (!upstream.ok) {
        console.error("Gemini API request failed:", upstream.status, result?.error?.message ?? "Unknown upstream error");
        return sendJson(response, upstream.status === 429 ? 429 : 502, {
          error: upstream.status === 429
            ? "Gemini rate limit reached. Wait briefly and try again."
            : "Gemini could not complete the request. Check the server API key and model configuration.",
        });
      }
    } catch (error) {
      console.error("Gemini API request error:", error.message);
      return sendJson(response, 502, { error: "Could not reach Gemini. Try again in a moment." });
    }
    const answer = result?.candidates?.[0]?.content?.parts
      ?.map((part) => typeof part.text === "string" ? part.text : "")
      .join("\\n")
      .trim();
    if (!answer) return sendJson(response, 502, { error: "Gemini returned no text. Try rephrasing your question." });
    return sendJson(response, 200, { answer, model });
  }
  if (url.pathname === "/api/model-state" && ["GET", "PUT"].includes(request.method)) {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Account session expired. Sign in again." });
    const instrumentKey = url.searchParams.get("instrumentKey") ?? "";
    if (!instrumentKey || instrumentKey.length > 200) {
      return sendJson(response, 400, { error: "Provide a valid instrumentKey." });
    }
    const authorized = await getAuthorizedKeys([instrumentKey]);
    if (authorized.length !== 1) {
      return sendJson(response, 400, { error: "Instrument key is not in the current Upstox instrument master." });
    }
    const userId = createHash("sha256").update(session.uid).digest("hex");
    const instrumentId = createHash("sha256").update(instrumentKey).digest("hex");
    let document;
    try {
      document = firestore().collection("accounts").doc(userId).collection("models").doc(instrumentId);
    } catch (error) {
      console.error("Could not initialize Firestore model storage:", error.message);
      return sendJson(response, 503, { error: "Persistent model storage is unavailable. Check Firestore setup and service permissions." });
    }
    if (request.method === "GET") {
      try {
        const saved = await document.get();
        return sendJson(response, 200, { state: saved.exists ? saved.get("state") : null });
      } catch (error) {
        console.error("Could not load persisted model state:", error.message);
        return sendJson(response, 503, { error: "Persistent model storage is unavailable. Check Firestore setup and service permissions." });
      }
    }
    const body = await readJsonBody(request, 64 * 1024);
    if (!isSavedModelState(body.state, instrumentKey)) {
      return sendJson(response, 400, { error: "Model checkpoint has an invalid shape or does not match the instrument." });
    }
    try {
      await document.set({
        instrumentKey,
        state: body.state,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return sendJson(response, 200, { saved: true, instrumentKey });
    } catch (error) {
      console.error("Could not save persisted model state:", error.message);
      return sendJson(response, 503, { error: "Persistent model storage is unavailable. Check Firestore setup and service permissions." });
    }
  }
  if (url.pathname === "/api/auth/upstox" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    const oauthError = getOAuthError();
    if (oauthError) return sendJson(response, 503, { error: oauthError });
    const loginUrl = new URL("https://api.upstox.com/v2/login/authorization/dialog");
    loginUrl.searchParams.set("response_type", "code");
    loginUrl.searchParams.set("client_id", process.env.UPSTOX_CLIENT_ID);
    loginUrl.searchParams.set("redirect_uri", process.env.UPSTOX_REDIRECT_URI);
    const state = createOAuthState(session.uid);
    loginUrl.searchParams.set("state", state);
    setCookie(response, oauthStateCookie, state, 300);
    response.writeHead(302, { Location: loginUrl.toString(), "Cache-Control": "no-store" });
    return response.end();
  }
  if (url.pathname === "/api/auth/callback" && request.method === "GET") {
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Account session expired. Sign in and connect again." });
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const providerError = url.searchParams.get("error");
    const savedState = parseCookies(request)[oauthStateCookie];
    clearCookie(response, oauthStateCookie);
    if (providerError || !code || !validateOAuthState(state, session.uid) || !savedState || !safeEqual(state, savedState)) {
      response.writeHead(302, { Location: `${process.env.APP_BASE_URL ?? "/"}?connection_error=upstox_auth_failed` });
      return response.end();
    }
    const oauthError = getOAuthError();
    if (oauthError) return sendJson(response, 503, { error: oauthError });
    const form = new URLSearchParams({
      code,
      client_id: process.env.UPSTOX_CLIENT_ID,
      client_secret: process.env.UPSTOX_CLIENT_SECRET,
      redirect_uri: process.env.UPSTOX_REDIRECT_URI,
      grant_type: "authorization_code",
    });
    const result = await upstoxJson("/v2/login/authorization/token", "", { method: "POST", body: form });
    if (typeof result.access_token !== "string" || result.access_token.length < 20) {
      throw new Error("Upstox token exchange did not return a valid access token.");
    }
    const expiresIn = Math.max(300, Math.min(Number(result.expires_in) || tokenLifetimeSeconds, tokenLifetimeSeconds));
    setCookie(response, tokenCookie, encryptToken(result.access_token, Date.now() + expiresIn * 1000, session.uid), expiresIn);
    profileCache.delete(session.uid);
    response.writeHead(302, { Location: `${process.env.APP_BASE_URL}/?connected=1`, "Cache-Control": "no-store" });
    return response.end();
  }
  if (url.pathname === "/api/instruments" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const group = url.searchParams.get("group") ?? "";
    const query = url.searchParams.get("q") ?? "";
    const instruments = await getInstrumentCatalog(group, query);
    return sendJson(response, 200, { instruments, source: "Upstox instrument master", updatedAt: instrumentsCacheTime });
  }
  if (url.pathname === "/api/quotes" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const token = decryptToken(request);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox before requesting quotes." });
    const requested = (url.searchParams.get("keys") ?? "").split(",").filter(Boolean);
    if (requested.length === 0 || requested.length > 100) return sendJson(response, 400, { error: "Request between 1 and 100 instrument keys." });
    const authorized = await getAuthorizedKeys(requested);
    if (authorized.length !== requested.length) return sendJson(response, 400, { error: "One or more instrument keys are not in the current Upstox instrument master." });
    const query = new URLSearchParams({ instrument_key: authorized.join(",") });
    const result = await upstoxJson(`/v3/market-quote/quotes?${query}`, token);
    const quotes = {};
    for (const [key, quote] of Object.entries(result.data ?? {})) {
      const instrumentKey = quote.instrument_token ?? key.replace(":", "|");
      const parsed = parseQuote(instrumentKey, quote);
      if (parsed) quotes[instrumentKey] = parsed;
    }
    return sendJson(response, 200, { quotes, receivedAt: Date.now() });
  }
  if (url.pathname === "/api/candles" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const token = decryptToken(request);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox before requesting historical candles." });
    const instrumentKey = url.searchParams.get("instrumentKey") ?? "";
    const timeframe = url.searchParams.get("timeframe") ?? "";
    const frame = {
      "5m": ["minutes", "5", 30],
      "15m": ["minutes", "15", 30],
      "30m": ["minutes", "30", 90],
      "1h": ["hours", "1", 90],
      "4h": ["hours", "4", 90],
      "1D": ["days", "1", 365],
      "1M": ["months", "1", 365 * 5],
    }[timeframe];
    if (!frame) return sendJson(response, 400, { error: "Unsupported candle timeframe." });
    const authorized = await getAuthorizedKeys([instrumentKey]);
    if (authorized.length !== 1) return sendJson(response, 400, { error: "Instrument key is not in the current Upstox instrument master." });
    const toDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const from = new Date(Date.now() - frame[2] * 24 * 60 * 60 * 1000);
    const fromDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(from);
    const path = `/v3/historical-candle/${encodeURIComponent(instrumentKey)}/${frame[0]}/${frame[1]}/${toDate}/${fromDate}`;
    const result = await upstoxJson(path, token);
    const candles = (result.data?.candles ?? []).map((row) => ({
      time: Date.parse(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]) || 0,
      oi: Number(row[6]) || 0,
    })).filter((candle) => Number.isFinite(candle.time) && Number.isFinite(candle.close));
    return sendJson(response, 200, { candles, source: "Upstox historical candle API", timeframe, instrumentKey });
  }
  if (url.pathname === "/api/option-chain" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const token = decryptToken(request);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox before requesting an option chain." });
    const instrumentKey = url.searchParams.get("instrumentKey") ?? "";
    const authorized = await getAuthorizedKeys([instrumentKey]);
    if (authorized.length !== 1) return sendJson(response, 400, { error: "Instrument key is not in the current Upstox instrument master." });
    const master = await fetchInstrumentMaster();
    const expiries = [...new Set(master
      .filter((item) => item.underlying_key === instrumentKey
        && ["NSE_FO", "BSE_FO"].includes(item.segment)
        && Number(item.expiry) > Date.now())
      .map((item) => new Date(Number(item.expiry)).toISOString().slice(0, 10)))]
      .sort();
    if (expiries.length === 0) {
      return sendJson(response, 404, { error: "No active option expiries for this underlying were found in the Upstox instrument master." });
    }
    const requestedExpiry = url.searchParams.get("expiry");
    const expiry = requestedExpiry ?? expiries[0];
    if (!expiries.includes(expiry)) return sendJson(response, 400, { error: "Expiry date is not available for this underlying in the current Upstox instrument master." });
    const query = new URLSearchParams({ instrument_key: instrumentKey, expiry_date: expiry });
    const result = await upstoxJson(`/v2/option/chain?${query}`, token);
    const strikes = (result.data ?? []).map((row) => ({
      strike: row.strike_price,
      expiry: row.expiry,
      pcr: row.pcr,
      underlyingSpotPrice: row.underlying_spot_price,
      call: parseOptionLeg(row.call_options),
      put: parseOptionLeg(row.put_options),
    }));
    return sendJson(response, 200, { strikes, expiry, expiries, source: "Upstox option chain API" });
  }
  return sendJson(response, 404, { error: "API route not found." });
}

function parseOptionLeg(option) {
  if (!option) return null;
  const data = option.market_data ?? {};
  const greeks = option.option_greeks ?? {};
  return {
    instrumentKey: option.instrument_key,
    ltp: finiteOrNull(data.ltp),
    volume: finiteOrNull(data.volume),
    oi: finiteOrNull(data.oi),
    bid: finiteOrNull(data.bid_price),
    bidQuantity: finiteOrNull(data.bid_qty),
    ask: finiteOrNull(data.ask_price),
    askQuantity: finiteOrNull(data.ask_qty),
    delta: finiteOrNull(greeks.delta),
    gamma: finiteOrNull(greeks.gamma),
    theta: finiteOrNull(greeks.theta),
    vega: finiteOrNull(greeks.vega),
    iv: finiteOrNull(greeks.iv),
  };
}

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isFiniteArray(value, length) {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite);
}

function isSavedModelState(value, instrumentKey) {
  return Boolean(value && typeof value === "object"
    && value.version === 1
    && value.instrumentKey === instrumentKey
    && Number.isSafeInteger(value.observedTicks) && value.observedTicks >= 0
    && Number.isSafeInteger(value.labeledSamples) && value.labeledSamples >= 0
    && Array.isArray(value.firstLayer) && value.firstLayer.length === 8
    && value.firstLayer.every((weights) => isFiniteArray(weights, 4))
    && isFiniteArray(value.firstBias, 8)
    && isFiniteArray(value.outputLayer, 8)
    && Number.isFinite(value.outputBias)
    && isFiniteArray(value.logisticWeights, 4)
    && Number.isFinite(value.logisticBias)
    && Array.isArray(value.recentCorrect) && value.recentCorrect.length <= 100
    && value.recentCorrect.every((item) => typeof item === "boolean")
    && Array.isArray(value.logisticRecentCorrect) && value.logisticRecentCorrect.length <= 100
    && value.logisticRecentCorrect.every((item) => typeof item === "boolean")
    && Array.isArray(value.sampleHistory) && value.sampleHistory.length <= 512
    && value.sampleHistory.every((sample) => sample
      && Number.isFinite(sample.time)
      && isFiniteArray(sample.features, 4)
      && (sample.label === 0 || sample.label === 1)));
}

function isAllowedOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return false;
  const configured = (process.env.ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (configured.includes(origin)) return true;
  const host = request.headers["x-forwarded-host"] ?? request.headers.host;
  const scheme = production ? "https" : "http";
  return origin === `${scheme}://${host}`;
}

async function validateClientKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 50) throw new Error("Subscribe to between 1 and 50 instrument keys.");
  const uniqueKeys = [...new Set(keys)];
  const valid = await getAuthorizedKeys(uniqueKeys);
  if (valid.length !== uniqueKeys.length) throw new Error("One or more instrument keys are not in the Upstox instrument master.");
  return valid;
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      return await serveApi(request, response, url);
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return sendJson(response, 405, { error: "Method not allowed." });
    }
    const pathname = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const file = resolve(distRoot, `.${pathname}`);
    if (!file.startsWith(`${distRoot}${sep}`) && file !== resolve(distRoot, "index.html")) {
      return sendJson(response, 403, { error: "Forbidden." });
    }
    await access(file);
    const contentTypes = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
      ".json": "application/json; charset=utf-8",
      ".ico": "image/x-icon",
    };
    response.writeHead(200, {
      "Content-Type": contentTypes[extname(file)] ?? "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": extname(file) === ".html" ? "no-cache" : "public, max-age=3600",
    });
    if (request.method === "HEAD") return response.end();
    createReadStream(file).pipe(response);
  } catch (error) {
    if (response.headersSent) return response.end();
    const status = Number(error.status) || (error.message.includes("too large") ? 413 : 502);
    sendJson(response, status, { error: error.message || "Unexpected server error." });
  }
});

const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const session = getAppSession(request);
  if (url.pathname !== "/ws" || !isAllowedOrigin(request) || !session || !decryptToken(request)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  webSocketServer.handleUpgrade(request, socket, head, (clientSocket) => {
    webSocketServer.emit("connection", clientSocket, request);
  });
});

webSocketServer.on("connection", (socket, request) => {
  const token = decryptToken(request);
  const session = getAppSession(request);
  if (!token || !session) {
    socket.close(1008, "Account session expired");
    return;
  }
  const client = {
    socket,
    uid: session.uid,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    keys: new Set(),
  };
  const sessionExpiryTimer = setTimeout(
    () => socket.close(1008, "Account session expired"),
    Math.max(0, session.expiresAt - Date.now()),
  );
  marketClients.add(client);
  clearTimeout(idleDisconnectTimer);
  sendToClient(socket, { type: "status", status: upstreamSocket?.readyState === WebSocket.OPEN ? "connected" : "connecting" });
  socket.on("message", async (message) => {
    try {
      const requestMessage = JSON.parse(message.toString("utf8"));
      if (requestMessage.type === "subscribe") {
        const keys = await validateClientKeys(requestMessage.keys);
        if (upstreamTokenHash && client.tokenHash !== upstreamTokenHash) {
          throw new Error("Only one Upstox market-data account can stream through this service at a time.");
        }
        updateClientSubscriptions(client, keys);
        ensureUpstream(token, keys);
        sendToClient(socket, { type: "subscribed", keys });
      } else if (requestMessage.type === "unsubscribe") {
        updateClientSubscriptions(client, []);
        sendToClient(socket, { type: "subscribed", keys: [] });
      } else {
        throw new Error("Unsupported market-data request.");
      }
    } catch (error) {
      sendToClient(socket, { type: "error", error: error.message });
    }
  });
  socket.on("close", () => {
    clearTimeout(sessionExpiryTimer);
    marketClients.delete(client);
    const unused = [...client.keys].filter((key) => ![...marketClients].some((other) => other.keys.has(key)));
    for (const key of unused) upstreamKeys.delete(key);
    if (unused.length > 0 && upstreamSocket?.readyState === WebSocket.OPEN) {
      upstreamSocket.send(subscribeRequest(unused, "unsub"));
    }
    if (marketClients.size === 0) {
      idleDisconnectTimer = setTimeout(stopUpstream, 30_000);
    }
  });
  socket.on("error", (error) => console.error("Browser market socket error:", error.message));
});

const heartbeat = setInterval(() => {
  for (const client of webSocketServer.clients) {
    if (client.readyState === WebSocket.OPEN) client.ping();
  }
}, 25_000);

server.listen(port, "0.0.0.0", () => {
  console.log(`PulseOptimus Prime server listening on 0.0.0.0:${port}`);
});

function shutdown() {
  clearInterval(heartbeat);
  clearTimeout(idleDisconnectTimer);
  stopUpstream();
  webSocketServer.close();
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
